#!/usr/bin/env bun
/**
 * Inner single-OS preflight runner executed on macOS host, inside Linux Docker,
 * and inside Parallels Windows 11 VM.
 *
 * Runs every suite inside an isolated empty temporary HOME (`USERPROFILE` on Windows),
 * preserving only toolchain/cache locations. On macOS and Linux, independent suites run
 * across two lanes (`--repo-dir` and `--bun-repo-dir`) with an explicit barrier ensuring
 * `play` finishes before `rust-e2e` starts so fixed port 8791 never collides.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  JSON_BEGIN,
  JSON_END,
  ALL_SUITES,
  COMPARES,
  PLAY_GROUPS,
  EXAMPLE_COMMANDS,
  FBIN_CHECKS,
  buildIsolatedSuiteEnv,
  compareFoundDifferences,
  extractWindowsCiTestFiles,
  formatDuration,
  parseBunTestCounts,
  parseConformanceCounts,
} from './lib.mjs';

const IS_WIN = process.platform === 'win32';
const REAL_HOME = (IS_WIN ? process.env.USERPROFILE : process.env.HOME) || os.homedir();
const MAX_CAPTURE_BYTES = 32 * 1024 * 1024;

function parseArgs(argv) {
  const opts = {
    os: process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux',
    repoDir: process.cwd(),
    bunRepoDir: null,
    baseDir: null,
    suites: [...ALL_SUITES],
    strictCompares: false,
    quiet: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--os' && argv[i + 1]) opts.os = argv[++i];
    else if (a === '--repo-dir' && argv[i + 1]) opts.repoDir = path.resolve(argv[++i]);
    else if (a === '--bun-repo-dir' && argv[i + 1]) opts.bunRepoDir = path.resolve(argv[++i]);
    else if (a === '--base-dir' && argv[i + 1]) opts.baseDir = path.resolve(argv[++i]);
    else if (a === '--suites' && argv[i + 1]) opts.suites = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--strict-compares') opts.strictCompares = true;
    else if (a === '--quiet') opts.quiet = true;
  }
  if (!opts.bunRepoDir) opts.bunRepoDir = opts.repoDir;
  return opts;
}

function discoverTestFiles(repoDir) {
  const testDir = path.join(repoDir, 'test');
  const all = fs
    .readdirSync(testDir)
    .filter((f) => f.endsWith('.test.js'))
    .sort()
    .map((f) => `test/${f}`);
  const isRustE2e = (rel) => /^test\/rust-.*\.test\.js$/.test(rel) || rel === 'test/default-loopback-host.test.js';
  const fast = all.filter((f) => !isRustE2e(f));
  const rustE2e = all.filter(isRustE2e);
  return { fast, rustE2e };
}

function findBashExecutable() {
  if (!IS_WIN) return 'bash';
  const candidates = [
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return 'bash';
}

function tailLines(text, maxLines = 40) {
  const lines = String(text || '').trim().split('\n');
  return lines.slice(-maxLines).join('\n');
}

function appendCapped(buf, chunk) {
  const next = buf + chunk;
  if (next.length <= MAX_CAPTURE_BYTES) return next;
  return next.slice(next.length - MAX_CAPTURE_BYTES);
}

function runCmdAsync(cmd, args, { cwd, env = process.env, timeout = 300_000 }) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let killTimer = null;

    const child = spawn(cmd, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch {}
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
      }, 2000);
      if (typeof killTimer.unref === 'function') killTimer.unref();
    }, timeout);

    const finish = (status, err = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      const ms = Math.round(performance.now() - t0);
      const exitStatus = timedOut ? 124 : (status ?? 1);
      const ok = !timedOut && exitStatus === 0 && !err;
      const errMsg = timedOut
        ? `timed out after ${Math.round(timeout / 1000)}s`
        : err?.message || '';
      const combined = `${stdout}\n${stderr}${errMsg ? `\n${errMsg}` : ''}`;
      resolve({ ok, status: exitStatus, ms, stdout, stderr, combined, timedOut });
    };

    child.stdout?.on('data', (c) => {
      stdout = appendCapped(stdout, c.toString('utf8'));
    });
    child.stderr?.on('data', (c) => {
      stderr = appendCapped(stderr, c.toString('utf8'));
    });
    child.on('error', (err) => finish(1, err));
    child.on('close', (code) => finish(code));
  });
}

async function withEmptyHome(label, repoDir, fn) {
  const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), `fnet-preflight-home-${label}-`));
  try {
    const entries = fs.readdirSync(emptyHome);
    if (entries.length !== 0) {
      throw new Error(`Expected empty temp HOME for ${label}, found: ${entries.join(', ')}`);
    }
    const env = buildIsolatedSuiteEnv(process.env, emptyHome, repoDir, { realHome: REAL_HOME });
    return await fn(env, emptyHome);
  } finally {
    try { fs.rmSync(emptyHome, { recursive: true, force: true }); } catch {}
  }
}

function log(quiet, osName, msg) {
  if (!quiet) {
    process.stderr.write(`[preflight:${osName}] ${msg}\n`);
  }
}

function makeCollector() {
  return { suites: {}, fileTimes: [], failures: [], ok: true };
}

async function runFbin(opts, repoDir, collector) {
  return withEmptyHome('fbin', repoDir, async (env) => {
    let pass = 0;
    let fail = 0;
    let suiteMs = 0;
    log(opts.quiet, opts.os, `running fbin suite (${FBIN_CHECKS.length} checks)...`);
    for (const chk of FBIN_CHECKS) {
      const cmd = chk.kind === 'bun-test' ? process.execPath : 'node';
      const args = chk.kind === 'bun-test' ? ['test', chk.target] : [chk.target];
      const timeout = chk.kind === 'bun-test' ? 600_000 : 900_000;
      const r = await runCmdAsync(cmd, args, { cwd: repoDir, env, timeout });
      suiteMs += r.ms;
      let pCount = 0;
      let fCount = 0;
      if (chk.kind === 'bun-test') {
        const counts = parseBunTestCounts(r.combined);
        pCount = counts.pass;
        fCount = r.ok ? counts.fail : Math.max(1, counts.fail);
      } else {
        pCount = r.ok ? 1 : 0;
        fCount = r.ok ? 0 : 1;
      }
      pass += pCount;
      fail += fCount;
      collector.fileTimes.push({ suite: 'fbin', file: chk.name, ms: r.ms, pass: pCount, fail: fCount, ok: r.ok });
      if (!r.ok) {
        collector.ok = false;
        collector.failures.push({ suite: 'fbin', target: chk.name, tail: tailLines(r.combined) });
        log(opts.quiet, opts.os, `FAIL fbin ${chk.name} (${formatDuration(r.ms)})`);
      }
    }
    collector.suites.fbin = { pass, fail, checks: FBIN_CHECKS.length, ms: suiteMs, ok: fail === 0 };
    log(opts.quiet, opts.os, `fbin: ${pass}/${pass + fail} (${formatDuration(suiteMs)})`);
  });
}

async function runPlay(opts, repoDir, collector) {
  return withEmptyHome('play', repoDir, async (env) => {
    const frunPath = path.join(repoDir, 'bin', 'frun');
    const playCwd = path.join(repoDir, 'fnet-reference');
    let pass = 0;
    let fail = 0;
    let suiteMs = 0;
    log(opts.quiet, opts.os, `running play groups (${PLAY_GROUPS.join(', ')})...`);
    for (const group of PLAY_GROUPS) {
      const r = await runCmdAsync(process.execPath, [frunPath, group], {
        cwd: playCwd,
        env,
        timeout: 1_500_000,
      });
      suiteMs += r.ms;
      const pCount = r.ok ? 1 : 0;
      const fCount = r.ok ? 0 : 1;
      pass += pCount;
      fail += fCount;
      collector.fileTimes.push({
        suite: 'play',
        file: `play ${group}`,
        ms: r.ms,
        pass: pCount,
        fail: fCount,
        ok: r.ok,
      });
      if (!r.ok) {
        collector.ok = false;
        collector.failures.push({ suite: 'play', target: `play ${group}`, tail: tailLines(r.combined) });
        log(opts.quiet, opts.os, `FAIL play ${group} (${formatDuration(r.ms)})`);
      }
    }
    collector.suites.play = { pass, fail, groups: PLAY_GROUPS.length, ms: suiteMs, ok: fail === 0 };
    log(opts.quiet, opts.os, `play: ${pass}/${pass + fail} (${formatDuration(suiteMs)})`);
  });
}

async function runCompares(opts, repoDir, collector) {
  if (!opts.baseDir || !fs.existsSync(opts.baseDir)) {
    collector.ok = false;
    collector.suites.compares = { pass: 0, fail: COMPARES.length + 1, differ: 0, ms: 0, ok: false };
    collector.failures.push({
      suite: 'compares',
      target: 'base-dir',
      tail: `Missing --base-dir (${opts.baseDir || 'none'}) for compares against main.`,
    });
    return;
  }

  return withEmptyHome('compares', repoDir, async (env) => {
    const bashExe = findBashExecutable();
    const strictFlag = opts.strictCompares ? ['--strict'] : [];
    const checks = COMPARES.map((file) => ({
      name: file.replace(/\.(sh|mjs)$/, ''),
      cmd: file.endsWith('.sh') ? bashExe : process.execPath,
      args: [path.join(repoDir, '.github/scripts', file), ...strictFlag, opts.baseDir, repoDir],
    }));
    checks.push({
      name: 'verify-templates-baseline',
      cmd: process.execPath,
      args: [
        path.join(repoDir, 'scripts', 'verify-templates-baseline.mjs'),
        '--base-dir', opts.baseDir,
        '--code-only',
        '--skip-real',
        ...(opts.strictCompares ? [] : ['--no-fail-on-diff']),
      ],
    });
    let pass = 0;
    let fail = 0;
    let differ = 0;
    let suiteMs = 0;
    log(opts.quiet, opts.os, `running ${checks.length} compares against base...`);
    for (const chk of checks) {
      // The 260 flow examples, built with both CLIs, take about 4 minutes on an idle machine.
      const r = await runCmdAsync(chk.cmd, chk.args, { cwd: repoDir, env, timeout: 1_200_000 });
      suiteMs += r.ms;
      collector.fileTimes.push({
        suite: 'compares',
        file: chk.name,
        ms: r.ms,
        pass: r.ok ? 1 : 0,
        fail: r.ok ? 0 : 1,
        ok: r.ok,
      });
      if (r.ok) {
        pass += 1;
        if (compareFoundDifferences(r.stdout)) {
          differ += 1;
          log(opts.quiet, opts.os, `DIFFERS ${chk.name} (passes without --strict-compares): read its report\n${tailLines(r.stdout)}`);
        }
      } else {
        fail += 1;
        collector.ok = false;
        collector.failures.push({ suite: 'compares', target: chk.name, tail: tailLines(r.combined) });
        log(opts.quiet, opts.os, `FAIL ${chk.name} (${formatDuration(r.ms)})`);
      }
    }
    collector.suites.compares = { pass, fail, differ, ms: suiteMs, ok: fail === 0 };
    log(opts.quiet, opts.os, `compares: ${pass}/${pass + fail}${differ ? `, ${differ} differ` : ''} (${formatDuration(suiteMs)})`);
  });
}

async function runFast(opts, repoDir, fastFiles, collector) {
  return withEmptyHome('fast', repoDir, async (env) => {
    let pass = 0;
    let fail = 0;
    let suiteMs = 0;

    log(opts.quiet, opts.os, `running undefined-names check + matrix doc check + ${fastFiles.length} fast test files...`);
    const staticChecks = [
      { name: 'scripts/check-undefined-names.mjs', args: ['scripts/check-undefined-names.mjs'] },
      { name: 'scripts/matrix/generate-doc.mjs --check', args: ['scripts/matrix/generate-doc.mjs', '--check'] },
    ];
    for (const chk of staticChecks) {
      const r = await runCmdAsync(process.execPath, chk.args, { cwd: repoDir, env, timeout: 60_000 });
      suiteMs += r.ms;
      collector.fileTimes.push({
        suite: 'fast',
        file: chk.name,
        ms: r.ms,
        pass: r.ok ? 1 : 0,
        fail: r.ok ? 0 : 1,
        ok: r.ok,
      });
      if (r.ok) {
        pass += 1;
      } else {
        fail += 1;
        collector.ok = false;
        collector.failures.push({ suite: 'fast', target: chk.name, tail: tailLines(r.combined) });
      }
    }

    for (const rel of fastFiles) {
      const r = await runCmdAsync(process.execPath, ['test', rel], { cwd: repoDir, env, timeout: 240_000 });
      suiteMs += r.ms;
      const counts = parseBunTestCounts(r.combined);
      const pCount = counts.pass;
      const fCount = r.ok ? counts.fail : Math.max(1, counts.fail);
      pass += pCount;
      fail += fCount;
      collector.fileTimes.push({ suite: 'fast', file: rel, ms: r.ms, pass: pCount, fail: fCount, ok: r.ok });
      if (!r.ok) {
        collector.ok = false;
        collector.failures.push({ suite: 'fast', target: rel, tail: tailLines(r.combined) });
        log(opts.quiet, opts.os, `FAIL ${rel} (${formatDuration(r.ms)})`);
      }
    }
    collector.suites.fast = { pass, fail, files: fastFiles.length + staticChecks.length, ms: suiteMs, ok: fail === 0 };
    log(opts.quiet, opts.os, `fast: ${pass}/${pass + fail} (${formatDuration(suiteMs)})`);
  });
}

async function runConformance(opts, repoDir, collector) {
  return withEmptyHome('conformance', repoDir, async (env) => {
    const conf = {};
    let suiteMs = 0;
    for (const rt of ['bun', 'rust']) {
      log(opts.quiet, opts.os, `running conformance (${rt})...`);
      const r = await runCmdAsync(process.execPath, ['scripts/conformance/run.mjs', '--runtime', rt], {
        cwd: repoDir,
        env,
        timeout: 600_000,
      });
      suiteMs += r.ms;
      const counts = parseConformanceCounts(r.combined);
      const fCount = r.ok ? counts.fail : Math.max(1, counts.fail);
      conf[rt] = { pass: counts.pass, fail: fCount, deviations: counts.deviations, ms: r.ms, ok: r.ok };
      collector.fileTimes.push({
        suite: 'conformance',
        file: `conformance (${rt})`,
        ms: r.ms,
        pass: counts.pass,
        fail: fCount,
        ok: r.ok,
      });
      if (!r.ok) {
        collector.ok = false;
        collector.failures.push({ suite: 'conformance', target: `conformance (${rt})`, tail: tailLines(r.combined) });
        log(opts.quiet, opts.os, `FAIL conformance (${rt}) (${formatDuration(r.ms)})`);
      }
    }
    conf.ms = suiteMs;
    conf.ok = Boolean(conf.bun?.ok && conf.rust?.ok);
    collector.suites.conformance = conf;
    log(
      opts.quiet,
      opts.os,
      `conformance: bun=${conf.bun.pass}/${conf.bun.pass + conf.bun.fail}, rust=${conf.rust.pass}/${conf.rust.pass + conf.rust.fail} (${formatDuration(suiteMs)})`
    );
  });
}

async function runExamples(opts, repoDir, collector) {
  return withEmptyHome('examples', repoDir, async (env) => {
    const frunPath = path.join(repoDir, 'bin', 'frun');
    let pass = 0;
    let fail = 0;
    let suiteMs = 0;
    log(opts.quiet, opts.os, `running examples (${EXAMPLE_COMMANDS.length} commands)...`);
    for (const ex of EXAMPLE_COMMANDS) {
      const [, ...cmdArgs] = ex.cmd.split(/\s+/);
      const label = `${ex.dir}: ${ex.cmd}`;
      const r = await runCmdAsync(process.execPath, [frunPath, ...cmdArgs], {
        cwd: path.join(repoDir, ex.dir),
        env,
        timeout: 900_000,
      });
      suiteMs += r.ms;
      const pCount = r.ok ? 1 : 0;
      const fCount = r.ok ? 0 : 1;
      pass += pCount;
      fail += fCount;
      collector.fileTimes.push({ suite: 'examples', file: label, ms: r.ms, pass: pCount, fail: fCount, ok: r.ok });
      if (!r.ok) {
        collector.ok = false;
        collector.failures.push({ suite: 'examples', target: label, tail: tailLines(r.combined) });
        log(opts.quiet, opts.os, `FAIL examples ${label} (${formatDuration(r.ms)})`);
      }
    }
    collector.suites.examples = { pass, fail, commands: EXAMPLE_COMMANDS.length, ms: suiteMs, ok: fail === 0 };
    log(opts.quiet, opts.os, `examples: ${pass}/${pass + fail} (${formatDuration(suiteMs)})`);
  });
}

async function runMatrix(opts, repoDir, collector) {
  return withEmptyHome('matrix', repoDir, async (env) => {
    let pass = 0;
    let fail = 0;
    let suiteMs = 0;
    const checks = [
      { name: 'scripts/matrix/generate-doc.mjs --check', args: ['scripts/matrix/generate-doc.mjs', '--check'], timeout: 60_000 },
      { name: 'scripts/matrix/run.mjs', args: ['scripts/matrix/run.mjs'], timeout: 1_500_000 },
    ];
    log(opts.quiet, opts.os, 'running runtime x feature matrix...');
    for (const chk of checks) {
      const r = await runCmdAsync(process.execPath, chk.args, { cwd: repoDir, env, timeout: chk.timeout });
      suiteMs += r.ms;
      const pCount = r.ok ? 1 : 0;
      const fCount = r.ok ? 0 : 1;
      pass += pCount;
      fail += fCount;
      collector.fileTimes.push({ suite: 'matrix', file: chk.name, ms: r.ms, pass: pCount, fail: fCount, ok: r.ok });
      if (!r.ok) {
        collector.ok = false;
        collector.failures.push({ suite: 'matrix', target: chk.name, tail: tailLines(r.combined) });
        log(opts.quiet, opts.os, `FAIL matrix ${chk.name} (${formatDuration(r.ms)})`);
      }
    }
    collector.suites.matrix = { pass, fail, ms: suiteMs, ok: fail === 0 };
    log(opts.quiet, opts.os, `matrix: ${pass}/${pass + fail} (${formatDuration(suiteMs)})`);
  });
}

async function runRustE2e(opts, repoDir, rustE2eFiles, collector) {
  return withEmptyHome('rust-e2e', repoDir, async (env) => {
    let pass = 0;
    let fail = 0;
    let suiteMs = 0;
    log(opts.quiet, opts.os, `running ${rustE2eFiles.length} rust-e2e test files...`);
    for (const rel of rustE2eFiles) {
      const r = await runCmdAsync(process.execPath, ['test', rel], { cwd: repoDir, env, timeout: 600_000 });
      suiteMs += r.ms;
      const counts = parseBunTestCounts(r.combined);
      const pCount = counts.pass;
      const fCount = r.ok ? counts.fail : Math.max(1, counts.fail);
      pass += pCount;
      fail += fCount;
      collector.fileTimes.push({ suite: 'rust-e2e', file: rel, ms: r.ms, pass: pCount, fail: fCount, ok: r.ok });
      if (!r.ok) {
        collector.ok = false;
        collector.failures.push({ suite: 'rust-e2e', target: rel, tail: tailLines(r.combined) });
        log(opts.quiet, opts.os, `FAIL ${rel} (${formatDuration(r.ms)})`);
      }
    }
    collector.suites['rust-e2e'] = { pass, fail, files: rustE2eFiles.length, ms: suiteMs, ok: fail === 0 };
    log(opts.quiet, opts.os, `rust-e2e: ${pass}/${pass + fail} (${formatDuration(suiteMs)})`);
  });
}

async function runWindowsCi(opts, repoDir, suiteSet, collector) {
  const wfPath = path.join(repoDir, '.github', 'workflows', 'regression.yml');
  const regWinFiles = fs.existsSync(wfPath)
    ? extractWindowsCiTestFiles(fs.readFileSync(wfPath, 'utf8'))
    : [];
  const winList = suiteSet.has('fbin') ? regWinFiles : [...new Set([...regWinFiles, 'test/run-process.test.js'])];
  const winFiles = winList.filter((rel) => fs.existsSync(path.join(repoDir, rel)));

  if (regWinFiles.length === 0) {
    collector.ok = false;
    collector.suites['windows-ci'] = { pass: 0, fail: 1, files: 0, ms: 0, ok: false };
    collector.failures.push({
      suite: 'windows-ci',
      target: '.github/workflows/regression.yml',
      tail: 'Could not extract unit-call-bin-windows test list from .github/workflows/regression.yml',
    });
    return;
  }

  return withEmptyHome('windows-ci', repoDir, async (env) => {
    let pass = 0;
    let fail = 0;
    let suiteMs = 0;
    log(opts.quiet, opts.os, `running ${winFiles.length} CI Windows test files...`);
    for (const rel of winFiles) {
      const r = await runCmdAsync(process.execPath, ['test', rel], {
        cwd: repoDir,
        env,
        timeout: 600_000,
      });
      suiteMs += r.ms;
      const counts = parseBunTestCounts(r.combined);
      const pCount = counts.pass;
      const fCount = r.ok ? counts.fail : Math.max(1, counts.fail);
      pass += pCount;
      fail += fCount;
      collector.fileTimes.push({ suite: 'windows-ci', file: rel, ms: r.ms, pass: pCount, fail: fCount, ok: r.ok });
      if (!r.ok) {
        collector.ok = false;
        collector.failures.push({ suite: 'windows-ci', target: rel, tail: tailLines(r.combined) });
        log(opts.quiet, opts.os, `FAIL ${rel} (${formatDuration(r.ms)})`);
      }
    }
    collector.suites['windows-ci'] = { pass, fail, files: winFiles.length, ms: suiteMs, ok: fail === 0 };
    log(opts.quiet, opts.os, `windows-ci: ${pass}/${pass + fail} (${formatDuration(suiteMs)})`);
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const suiteSet = new Set(opts.suites);
  const startedAt = performance.now();

  let peakLoad1m = os.loadavg()[0];
  const loadTimer = setInterval(() => {
    const l = os.loadavg()[0];
    if (l > peakLoad1m) peakLoad1m = l;
  }, 5000);
  if (typeof loadTimer.unref === 'function') loadTimer.unref();

  try {
    let report;

    if (opts.os === 'windows') {
      const collector = makeCollector();
      const runWinTests = suiteSet.has('fast') || suiteSet.has('rust-e2e') || !suiteSet.has('fbin');
      if (runWinTests) {
        await runWindowsCi(opts, opts.repoDir, suiteSet, collector);
      }
      if (suiteSet.has('fbin')) {
        await runFbin(opts, opts.repoDir, collector);
      }
      const [end1m, end5m, end15m] = os.loadavg();
      const wallMs = Math.round(performance.now() - startedAt);
      report = {
        os: opts.os,
        ok: collector.ok,
        wallMs,
        suites: collector.suites,
        fileTimes: collector.fileTimes,
        failures: collector.failures,
        load: {
          peak1m: Number(peakLoad1m.toFixed(2)),
          end1m: Number(end1m.toFixed(2)),
          end5m: Number(end5m.toFixed(2)),
          end15m: Number(end15m.toFixed(2)),
          cpus: os.cpus().length,
        },
      };
    } else {
      const { fast: fastFiles, rustE2e: rustE2eFiles } = discoverTestFiles(opts.repoDir);
      const lane1 = makeCollector();
      const lane2 = makeCollector();

      let resolvePlayDone;
      const playDone = new Promise((r) => {
        resolvePlayDone = r;
      });
      if (!suiteSet.has('play')) resolvePlayDone();

      const runLane2 = async () => {
        try {
          if (suiteSet.has('fbin')) {
            await runFbin(opts, opts.bunRepoDir, lane2);
          }
          if (suiteSet.has('play')) {
            try {
              await runPlay(opts, opts.bunRepoDir, lane2);
            } finally {
              resolvePlayDone();
            }
          }
          if (suiteSet.has('compares')) {
            await runCompares(opts, opts.bunRepoDir, lane2);
          }
        } finally {
          resolvePlayDone();
        }
      };

      const runLane1 = async () => {
        if (suiteSet.has('fast')) {
          await runFast(opts, opts.repoDir, fastFiles, lane1);
        }
        if (suiteSet.has('conformance')) {
          await runConformance(opts, opts.repoDir, lane1);
        }
        if (suiteSet.has('examples')) {
          await runExamples(opts, opts.repoDir, lane1);
        }
        if (suiteSet.has('matrix')) {
          await runMatrix(opts, opts.repoDir, lane1);
        }
        if (suiteSet.has('rust-e2e')) {
          // Wait until play finishes so fixed port 127.0.0.1:8791 never collides.
          await playDone;
          await runRustE2e(opts, opts.repoDir, rustE2eFiles, lane1);
        }
      };

      await Promise.all([runLane1(), runLane2()]);

      const mergedSuites = {};
      for (const name of ALL_SUITES) {
        if (lane1.suites[name]) mergedSuites[name] = lane1.suites[name];
        else if (lane2.suites[name]) mergedSuites[name] = lane2.suites[name];
      }
      const allOk = lane1.ok && lane2.ok;
      const [end1m, end5m, end15m] = os.loadavg();
      const wallMs = Math.round(performance.now() - startedAt);
      report = {
        os: opts.os,
        ok: allOk,
        wallMs,
        suites: mergedSuites,
        fileTimes: [...lane1.fileTimes, ...lane2.fileTimes],
        failures: [...lane1.failures, ...lane2.failures],
        load: {
          peak1m: Number(peakLoad1m.toFixed(2)),
          end1m: Number(end1m.toFixed(2)),
          end5m: Number(end5m.toFixed(2)),
          end15m: Number(end15m.toFixed(2)),
          cpus: os.cpus().length,
        },
      };
    }

    process.stdout.write(`\n${JSON_BEGIN}\n${JSON.stringify(report)}\n${JSON_END}\n`);
    process.exit(report.ok ? 0 : 1);
  } finally {
    clearInterval(loadTimer);
  }
}

main().catch((err) => {
  process.stderr.write(`[preflight:inner] fatal: ${err?.stack || err}\n`);
  process.exit(1);
});
