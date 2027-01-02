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
import {
  JSON_BEGIN,
  JSON_END,
  ALL_SUITES,
  IMAGE_SUITE_FILES,
  COMPARES,
  CONFORMANCE_RUNTIMES,
  PLAY_GROUPS,
  SOLO_PLAY_TARGETS,
  EXTRA_WINDOWS_PREFLIGHT_TESTS,
  LINUX_STANDALONE_RUST_TESTS,
  EXAMPLE_COMMANDS,
  FBIN_CHECKS,
  RUST_WINDOWS_TARGET_SCRIPT,
  buildIsolatedSuiteEnv,
  cleanLocalCargoCrates,
  compareFoundDifferences,
  extractWindowsCiTestFiles,
  formatDuration,
  parseBunTestCounts,
  parseSkippedTestNames,
  parseConformanceCounts,
  runCmdAsync,
  snapshotCargoTarget,
  stripSoloPlaySteps,
} from './lib.mjs';

const IS_WIN = process.platform === 'win32';
const REAL_HOME = (IS_WIN ? process.env.USERPROFILE : process.env.HOME) || os.homedir();

function parseArgs(argv) {
  const opts = {
    os: process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux',
    repoDir: process.cwd(),
    bunRepoDir: null,
    baseDir: null,
    suites: [...ALL_SUITES],
    strictCompares: false,
    quiet: false,
    skipSoloPlay: false,
    soloPlayOnly: false,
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
    else if (a === '--skip-solo-play') opts.skipSoloPlay = true;
    else if (a === '--solo-play-only') opts.soloPlayOnly = true;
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

async function execCheck(opts, collector, suite, target, cmd, args, runOpts) {
  const r = await runCmdAsync(cmd, args, runOpts);
  if (r.leftoverStreams) {
    collector.warnings.push({ suite, target, status: r.status, ok: r.ok });
    log(
      opts.quiet,
      opts.os,
      `WARN [${suite}] ${target}: command exited ${r.status} but a program was left running (stdout/stderr still open after 5s)`
    );
  }
  return r;
}

async function withEmptyHome(label, repoDir, fn) {
  const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), `fnet-preflight-home-${label}-`));
  const createdLinks = [];
  try {
    const entries = fs.readdirSync(emptyHome);
    if (entries.length !== 0) {
      throw new Error(`Expected empty temp HOME for ${label}, found: ${entries.join(', ')}`);
    }
    // Match GitHub Actions: keep RUSTUP_HOME/CARGO_HOME unset so tests that replace HOME
    // without forwarding them fail here instead of only in CI. Only .rustup and .cargo are
    // linked into emptyHome (never ~/.fnet or any other user config).
    const rustupDir = process.env.RUSTUP_HOME || path.join(REAL_HOME, '.rustup');
    const cargoDir = process.env.CARGO_HOME || path.join(REAL_HOME, '.cargo');
    let unsetCargoEnv = false;
    if (fs.existsSync(rustupDir) && fs.existsSync(cargoDir)) {
      const linkType = IS_WIN ? 'junction' : 'dir';
      for (const [name, target] of [['.rustup', rustupDir], ['.cargo', cargoDir]]) {
        const linkPath = path.join(emptyHome, name);
        fs.symlinkSync(target, linkPath, linkType);
        createdLinks.push(linkPath);
      }
      unsetCargoEnv = true;
    } else {
      process.stderr.write(
        `[preflight] toolchain dir missing (.rustup=${rustupDir}, .cargo=${cargoDir}); keeping RUSTUP_HOME/CARGO_HOME set for ${label}.\n`
      );
    }
    const env = buildIsolatedSuiteEnv(process.env, emptyHome, repoDir, {
      realHome: REAL_HOME,
      unsetCargoEnv,
    });
    return await fn(env, emptyHome);
  } finally {
    // Unlink toolchain symlinks/junctions explicitly before removing emptyHome so targets are never touched.
    for (const linkPath of createdLinks) {
      try {
        if (IS_WIN) fs.rmdirSync(linkPath);
        else fs.unlinkSync(linkPath);
      } catch {}
    }
    try { fs.rmSync(emptyHome, { recursive: true, force: true }); } catch {}
  }
}

function log(quiet, osName, msg) {
  if (!quiet) {
    process.stderr.write(`[preflight:${osName}] ${msg}\n`);
  }
}

function makeCollector() {
  return { suites: {}, fileTimes: [], failures: [], warnings: [], skippedTests: [], ok: true };
}

function recordSkipped(collector, suite, file, combined) {
  const names = parseSkippedTestNames(combined);
  if (names.length > 0) {
    collector.skippedTests.push({ suite, file, names });
  }
}

async function runFbin(opts, repoDir, collector) {
  return withEmptyHome('fbin', repoDir, async (env) => {
    let pass = 0;
    let fail = 0;
    let suiteMs = 0;
    log(opts.quiet, opts.os, `running fbin suite (${FBIN_CHECKS.length} checks)...`);
    for (const chk of FBIN_CHECKS) {
      const cmd = chk.kind === 'node' ? 'node' : process.execPath;
      const args = chk.kind === 'bun-test' ? ['test', chk.target] : [chk.target];
      const timeout = chk.kind === 'bun-test' ? 600_000 : 900_000;
      const r = await execCheck(opts, collector, 'fbin', chk.name, cmd, args, { cwd: repoDir, env, timeout });
      suiteMs += r.ms;
      let pCount = 0;
      let fCount = 0;
      if (chk.kind === 'bun-test') {
        const counts = parseBunTestCounts(r.combined);
        pCount = counts.pass;
        fCount = r.ok ? counts.fail : Math.max(1, counts.fail);
        recordSkipped(collector, 'fbin', chk.name, r.combined);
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
    const fnetYmlPath = path.join(playCwd, 'fnet.yml');
    const origFnetYml = fs.readFileSync(fnetYmlPath, 'utf8');
    let pass = 0;
    let fail = 0;
    let suiteMs = 0;
    fs.writeFileSync(fnetYmlPath, stripSoloPlaySteps(origFnetYml, SOLO_PLAY_TARGETS), 'utf8');
    try {
      log(opts.quiet, opts.os, `running play groups (${PLAY_GROUPS.join(', ')}; solo deferred: ${SOLO_PLAY_TARGETS.join(', ')})...`);
      for (const group of PLAY_GROUPS) {
        const r = await execCheck(opts, collector, 'play', `play ${group}`, process.execPath, [frunPath, group], {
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
    } finally {
      fs.writeFileSync(fnetYmlPath, origFnetYml, 'utf8');
    }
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
      const r = await execCheck(opts, collector, 'compares', chk.name, chk.cmd, chk.args, {
        cwd: repoDir,
        env,
        timeout: 1_200_000,
      });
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

async function runSoloPlay(opts, repoDir, collector) {
  return withEmptyHome('play-solo', repoDir, async (env) => {
    const frunPath = path.join(repoDir, 'bin', 'frun');
    const playCwd = path.join(repoDir, 'fnet-reference');
    let pass = 0;
    let fail = 0;
    let suiteMs = 0;
    const results = [];
    log(opts.quiet, opts.os, `running solo play (${SOLO_PLAY_TARGETS.join(', ')}) after lanes...`);
    for (const target of SOLO_PLAY_TARGETS) {
      const r = await execCheck(opts, collector, 'play-solo', `play ${target} (solo)`, process.execPath, [frunPath, target], {
        cwd: playCwd,
        env,
        timeout: 300_000,
      });
      suiteMs += r.ms;
      const pCount = r.ok ? 1 : 0;
      const fCount = r.ok ? 0 : 1;
      pass += pCount;
      fail += fCount;
      results.push({ target, ok: r.ok, ms: r.ms });
      collector.fileTimes.push({
        suite: 'play-solo',
        file: `play ${target} (solo)`,
        ms: r.ms,
        pass: pCount,
        fail: fCount,
        ok: r.ok,
      });
      if (!r.ok) {
        collector.ok = false;
        collector.failures.push({ suite: 'play-solo', target: `play ${target} (solo)`, tail: tailLines(r.combined) });
        log(opts.quiet, opts.os, `FAIL play ${target} (solo) (${formatDuration(r.ms)})`);
      }
    }
    collector.suites['play-solo'] = { pass, fail, results, ms: suiteMs, ok: fail === 0 };
    log(opts.quiet, opts.os, `play-solo: ${pass}/${pass + fail} (${formatDuration(suiteMs)})`);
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
      const r = await execCheck(opts, collector, 'fast', chk.name, process.execPath, chk.args, {
        cwd: repoDir,
        env,
        timeout: 60_000,
      });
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
      const r = await execCheck(opts, collector, 'fast', rel, process.execPath, ['test', rel], {
        cwd: repoDir,
        env,
        timeout: 240_000,
      });
      suiteMs += r.ms;
      const counts = parseBunTestCounts(r.combined);
      const pCount = counts.pass;
      const fCount = r.ok ? counts.fail : Math.max(1, counts.fail);
      pass += pCount;
      fail += fCount;
      recordSkipped(collector, 'fast', rel, r.combined);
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
    for (const rt of CONFORMANCE_RUNTIMES) {
      log(opts.quiet, opts.os, `running conformance (${rt})...`);
      const r = await execCheck(
        opts,
        collector,
        'conformance',
        `conformance (${rt})`,
        process.execPath,
        ['scripts/conformance/run.mjs', '--runtime', rt],
        { cwd: repoDir, env, timeout: 600_000 }
      );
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

const freeBytesOf = (dir) => { try { const st = fs.statfsSync(dir); return Number(st.bavail) * Number(st.bsize); } catch { return null; } };
const formatMb = (bytes) => (Number.isFinite(bytes) ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : 'n/a');
function cleanTargetAfterRun(opts, label, targetDir, beforeSnap, env, emptyHome) {
  if (!targetDir || !beforeSnap) return 0;
  const freed = cleanLocalCargoCrates(targetDir, beforeSnap, { cargoHome: env.CARGO_HOME, rustupHome: env.RUSTUP_HOME, realHome: REAL_HOME, emptyHome });
  if (freed > 0) log(opts.quiet, opts.os, `freed ${formatMb(freed)} after ${label}`);
  return freed;
}

async function runExamples(opts, repoDir, collector) {
  return withEmptyHome('examples', repoDir, async (env, emptyHome) => {
    const frunPath = path.join(repoDir, 'bin', 'frun');
    const targetDir = opts.os === 'linux' ? env.CARGO_TARGET_DIR : null;
    const beforeSnap = targetDir ? snapshotCargoTarget(targetDir) : null;
    let pass = 0;
    let fail = 0;
    let suiteMs = 0;
    log(opts.quiet, opts.os, `running examples (${EXAMPLE_COMMANDS.length} commands)...`);
    for (const ex of EXAMPLE_COMMANDS) {
      const [, ...cmdArgs] = ex.cmd.split(/\s+/);
      const label = `${ex.dir}: ${ex.cmd}`;
      const r = await execCheck(opts, collector, 'examples', label, process.execPath, [frunPath, ...cmdArgs], {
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
    if (fail === 0) cleanTargetAfterRun(opts, 'examples', targetDir, beforeSnap, env, emptyHome);
    else if (targetDir) log(opts.quiet, opts.os, 'kept newly built Cargo crates for examples (suite failed)');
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
      const r = await execCheck(opts, collector, 'matrix', chk.name, process.execPath, chk.args, {
        cwd: repoDir,
        env,
        timeout: chk.timeout,
      });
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
  return withEmptyHome('rust-e2e', repoDir, async (env, emptyHome) => {
    let pass = 0;
    let fail = 0;
    let suiteMs = 0;
    let extraFiles = 0;
    const targetDir = opts.os === 'linux' ? env.CARGO_TARGET_DIR : null;
    let minFreeBytes = targetDir ? freeBytesOf(targetDir) : null;
    let totalFreedBytes = 0;
    const trackFree = () => {
      const fb = targetDir ? freeBytesOf(targetDir) : null;
      if (fb !== null && (minFreeBytes === null || fb < minFreeBytes)) minFreeBytes = fb;
      return fb;
    };

    // Mirror regression.yml `unit-rust` Windows-target compile check without silently installing
    // rustup targets on the macOS host.
    let runWinTargetCheck = opts.os === 'linux';
    if (opts.os === 'macos') {
      const targetRes = await runCmdAsync('rustup', ['target', 'list', '--installed'], {
        cwd: repoDir,
        env,
        timeout: 15_000,
      });
      const hasTarget = targetRes.ok && targetRes.stdout.split(/\r?\n/).some((l) => l.trim() === 'x86_64-pc-windows-gnu');
      if (hasTarget) {
        log(opts.quiet, opts.os, 'rust-windows-target: running check (x86_64-pc-windows-gnu installed)');
        runWinTargetCheck = true;
      } else {
        log(
          opts.quiet,
          opts.os,
          'rust-windows-target: skipped (x86_64-pc-windows-gnu not installed on host; covered in Linux container)'
        );
      }
    }
    if (runWinTargetCheck) {
      extraFiles += 1;
      const wr = await execCheck(
        opts,
        collector,
        'rust-e2e',
        RUST_WINDOWS_TARGET_SCRIPT,
        process.execPath,
        [RUST_WINDOWS_TARGET_SCRIPT],
        { cwd: repoDir, env, timeout: 300_000 }
      );
      suiteMs += wr.ms;
      const wp = wr.ok ? 1 : 0;
      const wf = wr.ok ? 0 : 1;
      pass += wp;
      fail += wf;
      collector.fileTimes.push({
        suite: 'rust-e2e',
        file: RUST_WINDOWS_TARGET_SCRIPT,
        ms: wr.ms,
        pass: wp,
        fail: wf,
        ok: wr.ok,
      });
      if (!wr.ok) {
        collector.ok = false;
        collector.failures.push({ suite: 'rust-e2e', target: RUST_WINDOWS_TARGET_SCRIPT, tail: tailLines(wr.combined) });
        log(opts.quiet, opts.os, `FAIL ${RUST_WINDOWS_TARGET_SCRIPT} (${formatDuration(wr.ms)})`);
      }
    }

    log(opts.quiet, opts.os, `running ${rustE2eFiles.length} rust-e2e test files...`);
    for (const rel of rustE2eFiles) {
      const beforeSnap = targetDir ? snapshotCargoTarget(targetDir) : null;
      const r = await execCheck(opts, collector, 'rust-e2e', rel, process.execPath, ['test', rel], {
        cwd: repoDir,
        env,
        timeout: 600_000,
      });
      trackFree();
      suiteMs += r.ms;
      const counts = parseBunTestCounts(r.combined);
      const pCount = counts.pass;
      const fCount = r.ok ? counts.fail : Math.max(1, counts.fail);
      pass += pCount;
      fail += fCount;
      recordSkipped(collector, 'rust-e2e', rel, r.combined);
      collector.fileTimes.push({ suite: 'rust-e2e', file: rel, ms: r.ms, pass: pCount, fail: fCount, ok: r.ok });
      if (!r.ok) {
        collector.ok = false;
        collector.failures.push({ suite: 'rust-e2e', target: rel, tail: tailLines(r.combined) });
        log(opts.quiet, opts.os, `FAIL ${rel} (${formatDuration(r.ms)})`);
        if (targetDir) log(opts.quiet, opts.os, `kept newly built Cargo crates for ${rel} (test failed)`);
      } else {
        totalFreedBytes += cleanTargetAfterRun(opts, rel, targetDir, beforeSnap, env, emptyHome);
      }
    }
    const endFree = trackFree();
    collector.suites['rust-e2e'] = { pass, fail, files: rustE2eFiles.length + extraFiles, ms: suiteMs, ok: fail === 0 };
    const extra = targetDir ? `; freed ${formatMb(totalFreedBytes)}, free min=${formatMb(minFreeBytes)}, end=${formatMb(endFree)}` : '';
    log(opts.quiet, opts.os, `rust-e2e: ${pass}/${pass + fail} (${formatDuration(suiteMs)}${extra})`);
  });
}

async function runWindowCrate(opts, repoDir, files, collector) {
  return withEmptyHome('window', repoDir, async (env) => {
    let pass = 0;
    let fail = 0;
    let suiteMs = 0;
    log(opts.quiet, opts.os, `running standalone window crate tests (${files.join(', ')})...`);
    for (const rel of files) {
      const r = await execCheck(opts, collector, 'window', rel, process.execPath, ['test', rel], {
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
      recordSkipped(collector, 'window', rel, r.combined);
      collector.fileTimes.push({ suite: 'window', file: rel, ms: r.ms, pass: pCount, fail: fCount, ok: r.ok });
      if (!r.ok) {
        collector.ok = false;
        collector.failures.push({ suite: 'window', target: rel, tail: tailLines(r.combined) });
        log(opts.quiet, opts.os, `FAIL window ${rel} (${formatDuration(r.ms)})`);
      }
    }
    collector.suites.window = { pass, fail, files: files.length, ms: suiteMs, ok: fail === 0 };
    log(opts.quiet, opts.os, `window: ${pass}/${pass + fail} (${formatDuration(suiteMs)})`);
  });
}

async function runImageSuite(opts, repoDir, collector) {
  return withEmptyHome('image', repoDir, async (env) => {
    // Under an empty HOME the Docker CLI cannot see ~/.docker/config.json (e.g. a Colima
    // context), so read the active endpoint with REAL_HOME unless DOCKER_HOST is already set.
    if (!env.DOCKER_HOST) {
      const ctx = await runCmdAsync(
        'docker',
        ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'],
        { env: { ...process.env, HOME: REAL_HOME }, timeout: 10_000 }
      );
      const endpoint = (ctx.stdout || '').trim();
      if (ctx.ok && endpoint) {
        env.DOCKER_HOST = endpoint;
      }
    }
    const suiteT0 = performance.now();
    let pass = 0;
    let fail = 0;
    const files = IMAGE_SUITE_FILES.filter((rel) => fs.existsSync(path.join(repoDir, rel)));
    log(opts.quiet, opts.os, `running real Docker image suite (${files.join(', ')})...`);
    for (const rel of files) {
      const target = rel.startsWith('./') ? rel : `./${rel}`;
      const r = await execCheck(opts, collector, 'image', rel, process.execPath, ['test', target], {
        cwd: repoDir,
        env,
        timeoutMs: 900_000,
      });
      const { pass: pCount, fail: fCount } = parseBunTestCounts(r.combined, r.ok);
      pass += pCount;
      fail += fCount;
      recordSkipped(collector, 'image', rel, r.combined);
      collector.fileTimes.push({ suite: 'image', file: rel, ms: r.ms, pass: pCount, fail: fCount, ok: r.ok });
      if (!r.ok) {
        collector.ok = false;
        collector.failures.push({ suite: 'image', target: rel, tail: tailLines(r.combined) });
        log(opts.quiet, opts.os, `FAIL image ${rel} (${formatDuration(r.ms)})`);
      }
    }
    const suiteMs = Math.round(performance.now() - suiteT0);
    collector.suites.image = { pass, fail, files: files.length, ms: suiteMs, ok: fail === 0 };
    log(opts.quiet, opts.os, `image: ${pass}/${pass + fail} (${formatDuration(suiteMs)})`);
  });
}

async function runWindowsCi(opts, repoDir, suiteSet, collector) {
  const wfPath = path.join(repoDir, '.github', 'workflows', 'regression.yml');
  const regWinFiles = fs.existsSync(wfPath)
    ? extractWindowsCiTestFiles(fs.readFileSync(wfPath, 'utf8'))
    : [];
  const baseWinList = suiteSet.has('fbin') ? regWinFiles : [...new Set([...regWinFiles, 'test/run-process.test.js'])];
  const winList = suiteSet.has('window')
    ? baseWinList
    : [...new Set([...baseWinList, ...EXTRA_WINDOWS_PREFLIGHT_TESTS])];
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
      const r = await execCheck(opts, collector, 'windows-ci', rel, process.execPath, ['test', rel], {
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
      recordSkipped(collector, 'windows-ci', rel, r.combined);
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

    if (opts.soloPlayOnly) {
      const solo = makeCollector();
      await runSoloPlay(opts, opts.repoDir, solo);
      const [end1m, end5m, end15m] = os.loadavg();
      const wallMs = Math.round(performance.now() - startedAt);
      report = {
        os: opts.os,
        ok: solo.ok,
        wallMs,
        suites: solo.suites,
        fileTimes: solo.fileTimes,
        failures: solo.failures,
        warnings: solo.warnings,
        skippedTests: solo.skippedTests,
        load: {
          peak1m: Number(peakLoad1m.toFixed(2)),
          end1m: Number(end1m.toFixed(2)),
          end5m: Number(end5m.toFixed(2)),
          end15m: Number(end15m.toFixed(2)),
          cpus: os.cpus().length,
        },
      };
    } else if (opts.os === 'windows') {
      const collector = makeCollector();
      const runWinTests = suiteSet.has('fast') || suiteSet.has('rust-e2e') || (!suiteSet.has('fbin') && !suiteSet.has('window'));
      if (runWinTests) {
        await runWindowsCi(opts, opts.repoDir, suiteSet, collector);
      }
      if (suiteSet.has('window')) {
        const winWindowFiles = EXTRA_WINDOWS_PREFLIGHT_TESTS.filter((rel) => fs.existsSync(path.join(opts.repoDir, rel)));
        if (winWindowFiles.length > 0) {
          await runWindowCrate(opts, opts.repoDir, winWindowFiles, collector);
        }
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
        warnings: collector.warnings,
        skippedTests: collector.skippedTests,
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
          const standaloneSet = new Set(LINUX_STANDALONE_RUST_TESTS);
          const mainRustFiles = rustE2eFiles.filter((f) => !standaloneSet.has(f));
          await runRustE2e(opts, opts.repoDir, mainRustFiles, lane1);
        }
        if (suiteSet.has('window')) {
          const standaloneSet = new Set(LINUX_STANDALONE_RUST_TESTS);
          const windowFiles = rustE2eFiles.filter((f) => standaloneSet.has(f));
          if (windowFiles.length > 0) {
            await runWindowCrate(opts, opts.repoDir, windowFiles, lane1);
          }
        }
        if (suiteSet.has('image')) {
          await runImageSuite(opts, opts.repoDir, lane1);
        }
      };

      await Promise.all([runLane1(), runLane2()]);

      const solo = makeCollector();
      if (suiteSet.has('play') && !opts.skipSoloPlay) {
        await runSoloPlay(opts, opts.bunRepoDir, solo);
      }

      const mergedSuites = {};
      for (const name of ALL_SUITES) {
        if (lane1.suites[name]) mergedSuites[name] = lane1.suites[name];
        else if (lane2.suites[name]) mergedSuites[name] = lane2.suites[name];
      }
      if (solo.suites['play-solo']) mergedSuites['play-solo'] = solo.suites['play-solo'];
      if (lane1.suites.window) mergedSuites.window = lane1.suites.window;
      if (lane1.suites.image) mergedSuites.image = lane1.suites.image;
      const allOk = lane1.ok && lane2.ok && solo.ok;
      const [end1m, end5m, end15m] = os.loadavg();
      const wallMs = Math.round(performance.now() - startedAt);
      report = {
        os: opts.os,
        ok: allOk,
        wallMs,
        suites: mergedSuites,
        fileTimes: [...lane1.fileTimes, ...lane2.fileTimes, ...solo.fileTimes],
        failures: [...lane1.failures, ...lane2.failures, ...solo.failures],
        warnings: [...lane1.warnings, ...lane2.warnings, ...solo.warnings],
        skippedTests: [...lane1.skippedTests, ...lane2.skippedTests, ...solo.skippedTests],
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
