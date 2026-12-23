#!/usr/bin/env bun
/**
 * Inner single-OS preflight runner executed on macOS host, inside Linux Docker,
 * and inside Parallels Windows 11 VM.
 *
 * Runs each test file individually so per-file wall times are exact, runs conformance
 * (Bun + Rust), and runs the three codegen/IR compares against `<baseDir>`, then emits
 * a machine-readable JSON summary block between JSON_BEGIN and JSON_END.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  JSON_BEGIN,
  JSON_END,
  ALL_SUITES,
  COMPARES,
  compareFoundDifferences,
  extractWindowsCiTestFiles,
  formatDuration,
  parseBunTestCounts,
  parseConformanceCounts,
} from './lib.mjs';

const IS_WIN = process.platform === 'win32';

function parseArgs(argv) {
  const opts = {
    os: process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux',
    repoDir: process.cwd(),
    baseDir: null,
    suites: [...ALL_SUITES],
    strictCompares: false,
    quiet: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--os' && argv[i + 1]) opts.os = argv[++i];
    else if (a === '--repo-dir' && argv[i + 1]) opts.repoDir = path.resolve(argv[++i]);
    else if (a === '--base-dir' && argv[i + 1]) opts.baseDir = path.resolve(argv[++i]);
    else if (a === '--suites' && argv[i + 1]) opts.suites = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--strict-compares') opts.strictCompares = true;
    else if (a === '--quiet') opts.quiet = true;
  }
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

function runCmd(cmd, args, { cwd, env = process.env, timeout = 300_000 }) {
  const t0 = performance.now();
  const res = spawnSync(cmd, args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout,
    maxBuffer: 32 * 1024 * 1024,
  });
  const ms = Math.round(performance.now() - t0);
  const ok = res.status === 0 && !res.error;
  const combined = `${res.stdout || ''}\n${res.stderr || ''}${res.error ? `\n${res.error.message}` : ''}`;
  return { ok, status: res.status ?? 1, ms, stdout: res.stdout || '', stderr: res.stderr || '', combined };
}

function log(quiet, osName, msg) {
  if (!quiet) {
    process.stderr.write(`[preflight:${osName}] ${msg}\n`);
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const suiteSet = new Set(opts.suites);
  const startedAt = performance.now();
  const { fast: fastFiles, rustE2e: rustE2eFiles } = discoverTestFiles(opts.repoDir);

  const fileTimes = [];
  const failures = [];
  const suites = {};
  let allOk = true;

  // On Windows, mirror CI's Windows jobs: `call-bin (windows)` from regression.yml +
  // `test/process-manager.test.js` from fbin.yml.
  if (opts.os === 'windows') {
    const wfPath = path.join(opts.repoDir, '.github', 'workflows', 'regression.yml');
    const regWinFiles = fs.existsSync(wfPath)
      ? extractWindowsCiTestFiles(fs.readFileSync(wfPath, 'utf8'))
      : [];
    const winFiles = [...new Set([...regWinFiles, 'test/process-manager.test.js'])].filter((rel) =>
      fs.existsSync(path.join(opts.repoDir, rel))
    );
    if (regWinFiles.length === 0) {
      allOk = false;
      suites['windows-ci'] = { pass: 0, fail: 1, files: 0, ms: 0, ok: false };
      failures.push({
        suite: 'windows-ci',
        target: '.github/workflows/regression.yml',
        tail: 'Could not extract unit-call-bin-windows test list from .github/workflows/regression.yml',
      });
    } else {
      let pass = 0;
      let fail = 0;
      let suiteMs = 0;
      log(opts.quiet, opts.os, `running ${winFiles.length} CI Windows test files (regression + fbin)...`);
      for (const rel of winFiles) {
        const r = runCmd(process.execPath, ['test', rel], {
          cwd: opts.repoDir,
          timeout: 600_000,
        });
        suiteMs += r.ms;
        const counts = parseBunTestCounts(r.combined);
        const pCount = counts.pass;
        const fCount = r.ok ? counts.fail : Math.max(1, counts.fail);
        pass += pCount;
        fail += fCount;
        fileTimes.push({ suite: 'windows-ci', file: rel, ms: r.ms, pass: pCount, fail: fCount, ok: r.ok });
        if (!r.ok) {
          allOk = false;
          failures.push({ suite: 'windows-ci', target: rel, tail: tailLines(r.combined) });
          log(opts.quiet, opts.os, `FAIL ${rel} (${formatDuration(r.ms)})`);
        }
      }
      suites['windows-ci'] = { pass, fail, files: winFiles.length, ms: suiteMs, ok: fail === 0 };
      log(opts.quiet, opts.os, `windows-ci: ${pass}/${pass + fail} (${formatDuration(suiteMs)})`);
    }

    const wallMs = Math.round(performance.now() - startedAt);
    const report = { os: opts.os, ok: allOk, wallMs, suites, fileTimes, failures };
    process.stdout.write(`\n${JSON_BEGIN}\n${JSON.stringify(report)}\n${JSON_END}\n`);
    process.exit(allOk ? 0 : 1);
  }

  // 1. Fast suite (undefined-names check + matrix doc check + per-file fast tests)
  if (suiteSet.has('fast')) {
    let pass = 0;
    let fail = 0;
    let suiteMs = 0;

    log(opts.quiet, opts.os, `running undefined-names check + matrix doc check + ${fastFiles.length} fast test files...`);
    const staticChecks = [
      { name: 'scripts/check-undefined-names.mjs', args: ['scripts/check-undefined-names.mjs'] },
      { name: 'scripts/matrix/generate-doc.mjs --check', args: ['scripts/matrix/generate-doc.mjs', '--check'] },
    ];
    for (const chk of staticChecks) {
      const r = runCmd(process.execPath, chk.args, {
        cwd: opts.repoDir,
        timeout: 60_000,
      });
      suiteMs += r.ms;
      fileTimes.push({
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
        allOk = false;
        failures.push({ suite: 'fast', target: chk.name, tail: tailLines(r.combined) });
      }
    }

    for (const rel of fastFiles) {
      const r = runCmd(process.execPath, ['test', rel], {
        cwd: opts.repoDir,
        timeout: 240_000,
      });
      suiteMs += r.ms;
      const counts = parseBunTestCounts(r.combined);
      const pCount = counts.pass;
      const fCount = r.ok ? counts.fail : Math.max(1, counts.fail);
      pass += pCount;
      fail += fCount;
      fileTimes.push({ suite: 'fast', file: rel, ms: r.ms, pass: pCount, fail: fCount, ok: r.ok });
      if (!r.ok) {
        allOk = false;
        failures.push({ suite: 'fast', target: rel, tail: tailLines(r.combined) });
        log(opts.quiet, opts.os, `FAIL ${rel} (${formatDuration(r.ms)})`);
      }
    }
    suites.fast = { pass, fail, files: fastFiles.length + staticChecks.length, ms: suiteMs, ok: fail === 0 };
    log(opts.quiet, opts.os, `fast: ${pass}/${pass + fail} (${formatDuration(suiteMs)})`);
  }

  // 2. Rust e2e suite (per-file)
  if (suiteSet.has('rust-e2e')) {
    let pass = 0;
    let fail = 0;
    let suiteMs = 0;
    log(opts.quiet, opts.os, `running ${rustE2eFiles.length} rust-e2e test files...`);
    for (const rel of rustE2eFiles) {
      const r = runCmd(process.execPath, ['test', rel], {
        cwd: opts.repoDir,
        timeout: 600_000,
      });
      suiteMs += r.ms;
      const counts = parseBunTestCounts(r.combined);
      const pCount = counts.pass;
      const fCount = r.ok ? counts.fail : Math.max(1, counts.fail);
      pass += pCount;
      fail += fCount;
      fileTimes.push({ suite: 'rust-e2e', file: rel, ms: r.ms, pass: pCount, fail: fCount, ok: r.ok });
      if (!r.ok) {
        allOk = false;
        failures.push({ suite: 'rust-e2e', target: rel, tail: tailLines(r.combined) });
        log(opts.quiet, opts.os, `FAIL ${rel} (${formatDuration(r.ms)})`);
      }
    }
    suites['rust-e2e'] = { pass, fail, files: rustE2eFiles.length, ms: suiteMs, ok: fail === 0 };
    log(opts.quiet, opts.os, `rust-e2e: ${pass}/${pass + fail} (${formatDuration(suiteMs)})`);
  }

  // 3. Conformance (Bun + Rust)
  if (suiteSet.has('conformance')) {
    const conf = {};
    let suiteMs = 0;
    for (const rt of ['bun', 'rust']) {
      log(opts.quiet, opts.os, `running conformance (${rt})...`);
      const r = runCmd(process.execPath, ['scripts/conformance/run.mjs', '--runtime', rt], {
        cwd: opts.repoDir,
        timeout: 600_000,
      });
      suiteMs += r.ms;
      const counts = parseConformanceCounts(r.combined);
      const fCount = r.ok ? counts.fail : Math.max(1, counts.fail);
      conf[rt] = { pass: counts.pass, fail: fCount, deviations: counts.deviations, ms: r.ms, ok: r.ok };
      fileTimes.push({
        suite: 'conformance',
        file: `conformance (${rt})`,
        ms: r.ms,
        pass: counts.pass,
        fail: fCount,
        ok: r.ok,
      });
      if (!r.ok) {
        allOk = false;
        failures.push({ suite: 'conformance', target: `conformance (${rt})`, tail: tailLines(r.combined) });
        log(opts.quiet, opts.os, `FAIL conformance (${rt}) (${formatDuration(r.ms)})`);
      }
    }
    conf.ms = suiteMs;
    conf.ok = Boolean(conf.bun?.ok && conf.rust?.ok);
    suites.conformance = conf;
    log(
      opts.quiet,
      opts.os,
      `conformance: bun=${conf.bun.pass}/${conf.bun.pass + conf.bun.fail}, rust=${conf.rust.pass}/${conf.rust.pass + conf.rust.fail} (${formatDuration(suiteMs)})`
    );
  }

  // 4. The compares of the generated code against base (COMPARES in lib.mjs) + baseline harness
  if (suiteSet.has('compares')) {
    if (!opts.baseDir || !fs.existsSync(opts.baseDir)) {
      allOk = false;
      suites.compares = { pass: 0, fail: COMPARES.length + 1, differ: 0, ms: 0, ok: false };
      failures.push({
        suite: 'compares',
        target: 'base-dir',
        tail: `Missing --base-dir (${opts.baseDir || 'none'}) for compares against main.`,
      });
    } else {
      const bashExe = findBashExecutable();
      const strictFlag = opts.strictCompares ? ['--strict'] : [];
      const checks = COMPARES.map((file) => ({
        name: file.replace(/\.(sh|mjs)$/, ''),
        cmd: file.endsWith('.sh') ? bashExe : process.execPath,
        args: [path.join(opts.repoDir, '.github/scripts', file), ...strictFlag, opts.baseDir, opts.repoDir],
      }));
      checks.push({
        name: 'verify-templates-baseline',
        cmd: process.execPath,
        args: [
          path.join(opts.repoDir, 'scripts', 'verify-templates-baseline.mjs'),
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
        const r = runCmd(chk.cmd, chk.args, { cwd: opts.repoDir, timeout: 1_200_000 });
        suiteMs += r.ms;
        fileTimes.push({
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
          allOk = false;
          failures.push({ suite: 'compares', target: chk.name, tail: tailLines(r.combined) });
          log(opts.quiet, opts.os, `FAIL ${chk.name} (${formatDuration(r.ms)})`);
        }
      }
      suites.compares = { pass, fail, differ, ms: suiteMs, ok: fail === 0 };
      log(opts.quiet, opts.os, `compares: ${pass}/${pass + fail}${differ ? `, ${differ} differ` : ''} (${formatDuration(suiteMs)})`);
    }
  }

  const wallMs = Math.round(performance.now() - startedAt);
  const report = {
    os: opts.os,
    ok: allOk,
    wallMs,
    suites,
    fileTimes,
    failures,
  };

  process.stdout.write(`\n${JSON_BEGIN}\n${JSON.stringify(report)}\n${JSON_END}\n`);
  process.exit(allOk ? 0 : 1);
}

main();
