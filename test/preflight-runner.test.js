import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import YAML from 'yaml';
import {
  ALL_SUITES,
  COMPARES,
  DOCKER_LABEL,
  EXAMPLE_COMMANDS,
  EXTRA_WINDOWS_PREFLIGHT_TESTS,
  FBIN_CHECKS,
  JSON_BEGIN,
  JSON_END,
  LINUX_STANDALONE_RUST_TESTS,
  PLAY_GROUPS,
  SOLO_PLAY_TARGETS,
  REGRESSION_JOB_COVERAGE,
  SHARED_CACHE_VOLUMES,
  buildIsolatedSuiteEnv,
  cleanLocalCargoCrates,
  compareFoundDifferences,
  computeTimeoutWarnings,
  createSleepMonitor,
  encodePowerShellCommand,
  extractFbinLifecycleCommands,
  extractFnodeReferenceCommands,
  extractPlayGroupsFromWorkflow,
  extractWindowsCiTestFiles,
  formatDuration,
  formatSkippedTestLines,
  formatSoloPlaySummaryLines,
  parseDepInfoSources,
  snapshotCargoTarget,
  stripSoloPlaySteps,
  needsTwoLanes,
  parseBunTestCounts,
  parseConformanceCounts,
  parseSkippedTestNames,
  extractPreflightJson,
  formatOsSummaryLine,
  computeSlowestFiles,
  formatPrPreflightLine,
  parsePmsetBatteryOutput,
  parsePreflightArgs,
  parseWorkflowJobShardCounts,
  parseWorkflowJobTimeouts,
  requiredDockerFreeSpaceMb,
  runCmdAsync,
  selectLeftoverPreflightVolumes,
  selectStaleStageDirs,
  selectStaleTmpFnetDirs,
  parseGitWorktreePaths,
  isPathReferencedByProcess,
  shouldClearCargoCache,
  DEFAULT_TMP_SWEEP_MAX_AGE_MS,
  DEFAULT_CARGO_CACHE_CAP_BYTES,
  verifyWorkflowParity,
} from '../scripts/preflight/lib.mjs';
import { normalizeText } from '../scripts/verify-templates-baseline.mjs';

const REPO_ROOT = path.resolve(import.meta.dir, '..');

describe('preflight harness helpers & repo wiring', () => {
  test('Dockerfile (with pinned Node 24 + Rust) and package.json preflight script exist', () => {
    const dockerfile = fs.readFileSync(path.join(REPO_ROOT, 'scripts/preflight/Dockerfile'), 'utf8');
    expect(dockerfile).toContain('FROM oven/bun:1.5.0');
    expect(dockerfile).toContain(`LABEL ${DOCKER_LABEL}`);
    expect(dockerfile).toContain('NODE_VERSION=24.');
    expect(dockerfile).toContain('sha256sum -c -');
    expect(dockerfile).toContain('sh.rustup.rs');
    expect(dockerfile).toContain('rustup target add x86_64-pc-windows-gnu');
    expect(dockerfile).toContain('libwebkit2gtk-4.1-dev');
    expect(dockerfile).toContain('libgtk-3-dev');
    expect(dockerfile).toContain('libayatana-appindicator3-dev');
    expect(dockerfile).toContain('librsvg2-dev');

    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    expect(pkg.scripts.preflight).toBe('bun scripts/preflight/run.mjs');

    const regYml = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/regression.yml'), 'utf8');
    const winFiles = extractWindowsCiTestFiles(regYml);
    expect(winFiles).toContain('test/call-bin.test.js');
    expect(winFiles).toContain('test/pipeline-block.test.js');
    expect(winFiles).toContain('test/rust-windows-call-bin.test.js');
    expect(winFiles).toContain('test/bun-no-install-guard.test.js');
    expect(winFiles).toContain('test/boxes-aot-650.test.js');
    expect(winFiles).toContain('test/boxes-binary-650.test.js');
    expect(winFiles).toContain('test/boxes-image-650.test.js');
    expect(winFiles).toContain('test/rust-boxes-aot-650.test.js');
    expect(winFiles).toContain('test/rust-boxes-binary-650.test.js');
    expect(winFiles).toContain('test/rust-dotenv-655.test.js');
    expect(winFiles).toContain('test/deploy-dry-run-unified.test.js');
    expect(winFiles).toContain('test/deploy-gcs-npm-fake.test.js');
    expect(winFiles).toContain('test/deploy-removed-types.test.js');
  });

  test('encodePowerShellCommand encodes UTF-16LE base64 round-trip cleanly', () => {
    const script = `$x = "hello 'world' \\"quoted\\""\nWrite-Output $x`;
    const b64 = encodePowerShellCommand(script);
    expect(Buffer.from(b64, 'base64').toString('utf16le')).toBe(script);
  });

  test('parseBunTestCounts and parseConformanceCounts extract totals cleanly', () => {
    expect(parseBunTestCounts(' 16 pass\n 2 fail\n 1 skip\nRan 19 tests')).toEqual({
      pass: 16,
      fail: 2,
      skip: 1,
    });
    expect(
      parseConformanceCounts('Conformance (rust): 139 passed, 0 failed, 47 via deviations.yml (12 cases, 52.1s)')
    ).toEqual({
      pass: 139,
      fail: 0,
      deviations: 47,
    });
  });

  test('extractPreflightJson parses delimited summary payload', () => {
    const payload = { os: 'linux', ok: true, wallMs: 1234 };
    const stdout = `some noisy logs\n${JSON_BEGIN}\n${JSON.stringify(payload)}\n${JSON_END}\ntrailing`;
    expect(extractPreflightJson(stdout)).toEqual(payload);
    expect(extractPreflightJson('no markers here')).toBeNull();
  });

  test('the compares cover Bun and Rust output, and one that passes with differences is told apart', () => {
    for (const file of COMPARES) expect(fs.existsSync(path.join(REPO_ROOT, '.github', 'scripts', file))).toBe(true);
    expect(fs.existsSync(path.join(REPO_ROOT, 'scripts', 'verify-templates-baseline.mjs'))).toBe(true);
    expect(COMPARES).toContain('compare-generated.sh');
    expect(COMPARES).toContain('compare-generated-packages.sh');
    expect(compareFoundDifferences('6 packages\n\nNo generated file differs.\n')).toBe(false);
    expect(compareFoundDifferences('No generated src/flows/*.rs file differs.')).toBe(false);
    expect(compareFoundDifferences('CODE_ONLY: ZERO_DIFF (exact match on transpiled JS, non-JS files, exitCode, stdout, and stderr).\n')).toBe(false);
    expect(compareFoundDifferences('ZERO_DIFF: exact match on files, exitCode, stdout, and stderr.\n')).toBe(false);
    expect(compareFoundDifferences('CODE_ONLY: Added: 0, Removed: 0, Changed: 2\n  S:x: CHANGED a.js (1B -> 2B)\n')).toBe(true);
    expect(compareFoundDifferences('Files that differ:\n```\n 1 yaml: build.js\n```')).toBe(true);
    expect(compareFoundDifferences('No generated file differs.\n\nBuilt with neither CLI, so not compared (base/pr): x(1/1)')).toBe(true);
    expect(compareFoundDifferences('')).toBe(true);

    const innerSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts/preflight/inner.mjs'), 'utf8');
    expect(innerSrc).toContain('scripts/check-undefined-names.mjs');
    expect(innerSrc).toContain('verify-templates-baseline.mjs');
    expect(innerSrc).toContain("'--base-dir'");
    expect(innerSrc).toContain("'--code-only'");
    expect(innerSrc).toContain("'--no-fail-on-diff'");

    const runSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts/preflight/run.mjs'), 'utf8');
    expect(runSrc).toContain('merge-base');
  });

  test('formatOsSummaryLine, computeSlowestFiles, and formatPrPreflightLine produce concise summaries', () => {
    const results = [
      {
        os: 'macos',
        ok: true,
        wallMs: 192_000,
        suites: {
          fast: { pass: 100, fail: 0 },
          'rust-e2e': { pass: 50, fail: 0 },
          conformance: { bun: { pass: 70, fail: 0 }, rust: { pass: 70, fail: 0 } },
          compares: { pass: 5, fail: 0, differ: 2 },
          'install-no-node': { pass: 3, fail: 0 },
        },
        fileTimes: [
          { suite: 'rust-e2e', file: 'test/rust-flow-calls.test.js', ms: 88_000, ok: true },
          { suite: 'fast', file: 'test/flow-frontend.test.js', ms: 12_000, ok: true },
        ],
      },
      {
        os: 'linux',
        ok: false,
        wallMs: 45_200,
        suites: {
          fast: { pass: 99, fail: 1 },
        },
        fileTimes: [
          { suite: 'fast', file: 'test/bad.test.js', ms: 5_000, ok: false },
        ],
      },
    ];

    expect(formatOsSummaryLine(results[0])).toBe(
      'macos:    PASS  fast=100/100  rust-e2e=50/50  conformance=bun:70/70,rust:70/70  compares=5/5 (2 differ)  no-node=3/3  (3m12s)'
    );
    expect(formatOsSummaryLine(results[1])).toBe('linux:    FAIL  fast=99/100  (45.2s)');

    const slowest = computeSlowestFiles(results, 2);
    expect(slowest).toHaveLength(2);
    expect(slowest[0].file).toBe('test/rust-flow-calls.test.js');
    expect(slowest[0].pct).toBeCloseTo(88.0, 1);

    const prLine = formatPrPreflightLine(results, { headSha: 'abc1234', baseSha: 'def5678' });
    expect(prLine).toContain('Preflight: FAIL');
    expect(prLine).toContain('macOS ✓ (3m12s');
    expect(prLine).toContain('cmp 5/5 (2 differ)');
    expect(prLine).toContain('no-node 3/3');
    expect(prLine).toContain('Linux ✗ (45.2s');
    expect(prLine).toContain('[abc1234 vs def5678]');
    expect(formatDuration(59_999)).toBe('60.0s');
    expect(formatDuration(125_000)).toBe('2m05s');
  });

  test('parsePreflightArgs handles flags and validates OS/suite names', () => {
    const parsed = parsePreflightArgs([
      '--os', 'macos,linux',
      '--suites=fast,compares',
      '--base', 'main',
      '--strict-compares',
    ]);
    expect(parsed.oses).toEqual(['macos', 'linux']);
    expect(parsed.suites).toEqual(['fast', 'compares']);
    expect(parsed.baseRef).toBe('main');
    expect(parsed.strictCompares).toBe(true);
    expect(parsed.keepCache).toBe(false);

    expect(parsePreflightArgs(['--keep-cache']).keepCache).toBe(true);
    expect(parsePreflightArgs(['--on-battery']).onBattery).toBe(true);
    expect(parsePreflightArgs([]).onBattery).toBe(false);
    expect(parsePreflightArgs(['--suites', 'install-no-node']).suites).toEqual(['install-no-node']);

    expect(requiredDockerFreeSpaceMb(['fast', 'rust-e2e'])).toBe(6144);
    expect(requiredDockerFreeSpaceMb(['conformance'])).toBe(6144);
    expect(requiredDockerFreeSpaceMb(['examples'])).toBe(6144);
    expect(requiredDockerFreeSpaceMb(['matrix'])).toBe(6144);
    expect(requiredDockerFreeSpaceMb(['compares'])).toBe(6144);
    expect(requiredDockerFreeSpaceMb(['fast', 'compares'])).toBe(6144);
    expect(requiredDockerFreeSpaceMb(['fast'])).toBe(2048);
    expect(requiredDockerFreeSpaceMb(['play', 'fbin'])).toBe(2048);

    expect(needsTwoLanes(['fast', 'play'])).toBe(true);
    expect(needsTwoLanes(['fast', 'rust-e2e'])).toBe(false);
    expect(needsTwoLanes(['fbin', 'play', 'compares'])).toBe(false);

    expect(
      selectLeftoverPreflightVolumes(['fnet-preflight-linux-cargo-target-123', SHARED_CACHE_VOLUMES[0]], { keepCache: false })
    ).toEqual([
      'fnet-preflight-linux-cargo-target-123',
      SHARED_CACHE_VOLUMES[0],
      SHARED_CACHE_VOLUMES[1],
    ]);
    expect(
      selectLeftoverPreflightVolumes(['fnet-preflight-linux-cargo-target-123', SHARED_CACHE_VOLUMES[0]], { keepCache: true })
    ).toEqual(['fnet-preflight-linux-cargo-target-123']);

    expect(() => parsePreflightArgs(['--os', 'freebsd'])).toThrow(/Unknown OS/);
    expect(() => parsePreflightArgs(['--suites', 'unknown'])).toThrow(/Unknown suite/);
    expect(() => parsePreflightArgs(['--bogus'])).toThrow(/Unknown preflight argument/);
  });

  test('run.mjs uses --frozen-lockfile on all OSes, never symlinks repo node_modules, and cleans up stage dirs unless --keep-temp', () => {
    const runSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts/preflight/run.mjs'), 'utf8');
    expect(runSrc).not.toContain('symlinkSync');
    expect(runSrc).toContain("'--label', DOCKER_LABEL");
    expect(runSrc).toContain("'image', 'prune', '-f', '--filter'");
    expect(runSrc).toContain('removePreflightVolumes([cargoVol, bunVol])');
    expect(runSrc).not.toMatch(/volume['",\s]+prune/);
    expect(runSrc).not.toMatch(/prune[^\n]*(['"]-a['"]|['"]--all['"])/);
    const frozenMatches = runSrc.match(/--frozen-lockfile/g) || [];
    expect(frozenMatches.length).toBeGreaterThanOrEqual(4);

    const runScript = path.join(REPO_ROOT, 'scripts/preflight/run.mjs');
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-preflight-cleanup-test-'));
    try {
      const env = { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome };
      const cacheRoot = path.join(tmpHome, '.cache', 'fnet-preflight');

      const rClean = spawnSync(
        process.execPath,
        [runScript, '--os', 'windows', '--suites', 'fast', '--vm', 'nonexistent-preflight-test-vm', '--on-battery'],
        { cwd: REPO_ROOT, env, encoding: 'utf8', timeout: 30_000 }
      );
      expect(rClean.status).toBe(1);
      const afterClean = fs.existsSync(cacheRoot)
        ? fs.readdirSync(cacheRoot).filter((d) => d.startsWith('run-'))
        : [];
      expect(afterClean).toEqual([]);

      const rKeep = spawnSync(
        process.execPath,
        [runScript, '--os', 'windows', '--suites', 'fast', '--vm', 'nonexistent-preflight-test-vm', '--on-battery', '--keep-temp'],
        { cwd: REPO_ROOT, env, encoding: 'utf8', timeout: 30_000 }
      );
      expect(rKeep.status).toBe(1);
      const afterKeep = fs.existsSync(cacheRoot)
        ? fs.readdirSync(cacheRoot).filter((d) => d.startsWith('run-'))
        : [];
      expect(afterKeep).toHaveLength(1);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }, 60_000);

  test('regression.yml and fbin.yml stay in 1:1 step-level parity with preflight and detect CI mutations', () => {
    const regYml = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/regression.yml'), 'utf8');
    const fbinYml = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/fbin.yml'), 'utf8');

    const baseParity = verifyWorkflowParity(regYml, fbinYml);
    expect(baseParity.mismatches).toEqual([]);
    expect(baseParity.ok).toBe(true);

    // Every job in regression.yml must be mapped and no stale keys may linger.
    const regDoc = YAML.parse(regYml);
    expect(Object.keys(REGRESSION_JOB_COVERAGE).sort()).toEqual(Object.keys(regDoc.jobs || {}).sort());
    expect(extractPlayGroupsFromWorkflow(regYml)).toEqual(PLAY_GROUPS);
    expect(extractFnodeReferenceCommands(regYml)).toEqual(EXAMPLE_COMMANDS);
    const expectedFbinCmds = FBIN_CHECKS.map((c) =>
      c.kind === 'bun-test' ? `bun test ${c.target}` : c.kind === 'bun' ? `bun ${c.target}` : `node ${c.target}`
    );
    expect(extractFbinLifecycleCommands(fbinYml)).toEqual(expectedFbinCmds);

    // Mutation (a): extra command in runtime-matrix must fail parity.
    const mutMatrix = regYml.replace(
      'bun scripts/matrix/run.mjs --markdown-summary | tee -a "$GITHUB_STEP_SUMMARY"',
      'bun scripts/matrix/run.mjs --markdown-summary | tee -a "$GITHUB_STEP_SUMMARY"\n          echo extra-check'
    );
    expect(mutMatrix).not.toBe(regYml);
    const pMatrix = verifyWorkflowParity(mutMatrix, fbinYml);
    expect(pMatrix.ok).toBe(false);
    expect(pMatrix.mismatches.some((m) => m.includes('runtime-matrix'))).toBe(true);

    // Mutation (b): --strict added to conformance --runtime rust must fail parity.
    const mutConf = regYml.replace(
      'bun scripts/conformance/run.mjs --runtime rust',
      'bun scripts/conformance/run.mjs --runtime rust --strict'
    );
    expect(mutConf).not.toBe(regYml);
    const pConf = verifyWorkflowParity(mutConf, fbinYml);
    expect(pConf.ok).toBe(false);
    expect(pConf.mismatches.some((m) => m.includes('conformance'))).toBe(true);

    // Mutation (c): another --path-ignore-patterns added to unit must fail parity.
    const mutUnit = regYml.replace(
      "--path-ignore-patterns 'test/default-loopback-host.test.js'",
      "--path-ignore-patterns 'test/default-loopback-host.test.js' \\\n            --path-ignore-patterns 'test/extra.test.js'"
    );
    expect(mutUnit).not.toBe(regYml);
    const pUnit = verifyWorkflowParity(mutUnit, fbinYml);
    expect(pUnit.ok).toBe(false);
    expect(pUnit.mismatches.some((m) => m.includes("'unit'"))).toBe(true);

    // inner.mjs judges play strictly by exit code (never greps for DIFFERS) and waits on playDone before rust-e2e.
    const innerSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts/preflight/inner.mjs'), 'utf8');
    const playStart = innerSrc.indexOf('async function runPlay(');
    const playEnd = innerSrc.indexOf('async function runCompares(');
    expect(playStart).toBeGreaterThan(-1);
    expect(playEnd).toBeGreaterThan(playStart);
    const playBody = innerSrc.slice(playStart, playEnd);
    expect(playBody).not.toContain('DIFFERS');
    expect(playBody).not.toContain('compareFoundDifferences');
    expect(innerSrc).toContain('await playDone;');
    expect(innerSrc).toContain('withEmptyHome(');
  });

  test('runCmdAsync resolves promptly with leftoverStreams when a grandchild keeps stdout open', async () => {
    const killPid = (pid) => {
      if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    };

    // Case 1: direct child exits 0 while a detached grandchild holds stdout open.
    const scriptExit = `
      import { spawn } from 'node:child_process';
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], {
        detached: true,
        stdio: ['ignore', 'inherit', 'inherit'],
      });
      console.log('PID=' + child.pid);
      child.unref();
      process.exit(0);
    `;
    let pid1 = null;
    try {
      const r = await runCmdAsync(process.execPath, ['-e', scriptExit], {
        cwd: REPO_ROOT,
        timeout: 3_000,
        streamGraceMs: 300,
      });
      const m = /PID=(\d+)/.exec(r.stdout);
      pid1 = m ? Number(m[1]) : null;
      expect(r.ok).toBe(true);
      expect(r.status).toBe(0);
      expect(r.leftoverStreams).toBe(true);
      expect(r.ms).toBeLessThan(2_000);
    } finally {
      killPid(pid1);
    }

    // Case 2: direct child times out while a detached grandchild holds stdout open.
    const scriptTimeout = `
      import { spawn } from 'node:child_process';
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], {
        detached: true,
        stdio: ['ignore', 'inherit', 'inherit'],
      });
      console.log('PID=' + child.pid);
      child.unref();
      setTimeout(() => {}, 15000);
    `;
    let pid2 = null;
    try {
      const r = await runCmdAsync(process.execPath, ['-e', scriptTimeout], {
        cwd: REPO_ROOT,
        timeout: 300,
        streamGraceMs: 300,
      });
      const m = /PID=(\d+)/.exec(r.stdout);
      pid2 = m ? Number(m[1]) : null;
      expect(r.ok).toBe(false);
      expect(r.timedOut).toBe(true);
      expect(r.leftoverStreams).toBe(true);
      expect(r.ms).toBeLessThan(3_500);
    } finally {
      killPid(pid2);
    }
  }, 15_000);

  test('normalizeText strips Cargo status lines while keeping warnings and errors verbatim', () => {
    const raw = [
      '    Blocking waiting for file lock on build directory',
      '     Locking 12 packages to latest compatible versions',
      '    Checking serde v1.0.0',
      '   Compiling exist-fn-rust v0.1.0 (/tmp/proj/.workspace/rust)',
      '       Fresh tokio v1.40.0',
      'warning: unused variable: `x`',
      'error[E0308]: mismatched types',
      '    Finished `release` profile [optimized] target(s) in 12.34s',
    ].join('\n');
    expect(normalizeText(raw)).toBe(
      ['warning: unused variable: `x`', 'error[E0308]: mismatched types'].join('\n')
    );
  });

  test('selectStaleStageDirs picks only run-* directories whose PID is dead and skips currentRunDir', () => {
    const entries = [
      'run-1000-111',
      'run-2000-222',
      'run-3000-333',
      'not-a-run-dir',
      'run-bad',
    ];
    const picked = selectStaleStageDirs(entries, {
      currentRunDir: 'run-2000-222',
      isPidAlive: (pid) => pid === 333,
    });
    expect(picked).toEqual(['run-1000-111']);
  });

  test('buildIsolatedSuiteEnv isolates HOME/USERPROFILE, drops CI on Windows, preserves toolchain vars, and prepends repo bin', () => {
    const posixEnv = buildIsolatedSuiteEnv(
      {
        HOME: '/real/home',
        PATH: '/usr/bin:/bin',
        CARGO_TARGET_DIR: '/shared/cargo-target',
        FNET_TEST_CARGO_TARGET_DIR: '/shared/fnet-cargo-target',
      },
      '/tmp/empty-home',
      '/work/pr',
      { realHome: '/real/home', isWin: false, execDir: '/opt/bun/bin' }
    );
    expect(posixEnv.HOME).toBe('/tmp/empty-home');
    expect(posixEnv.RUSTUP_HOME).toBe('/real/home/.rustup');
    expect(posixEnv.CARGO_HOME).toBe('/real/home/.cargo');
    expect(posixEnv.BUN_INSTALL_CACHE_DIR).toBe('/real/home/.bun/install/cache');
    expect(posixEnv.CARGO_TARGET_DIR).toBe('/shared/cargo-target');
    expect(posixEnv.FNET_TEST_CARGO_TARGET_DIR).toBe('/shared/fnet-cargo-target');
    expect(posixEnv.PATH).toBe('/work/pr/bin:/opt/bun/bin:/usr/bin:/bin');

    const winEnv = buildIsolatedSuiteEnv(
      {
        USERPROFILE: 'C:\\real\\profile',
        Path: 'C:\\Windows\\System32',
        CI: 'true',
      },
      'C:\\temp\\empty-home',
      'C:\\work\\pr',
      { realHome: 'C:\\real\\profile', isWin: true, execDir: 'C:\\bun\\bin' }
    );
    expect(winEnv.HOME).toBe('C:\\temp\\empty-home');
    expect(winEnv.USERPROFILE).toBe('C:\\temp\\empty-home');
    expect(winEnv.CI).toBeUndefined();
    expect(winEnv.RUSTUP_HOME).toBe('C:\\real\\profile\\.rustup');
    expect(winEnv.CARGO_HOME).toBe('C:\\real\\profile\\.cargo');
    expect(winEnv.BUN_INSTALL_CACHE_DIR).toBe('C:\\real\\profile\\.bun\\install\\cache');
    expect(winEnv.Path).toBeUndefined();
    expect(winEnv.PATH).toBe('C:\\work\\pr\\bin;C:\\bun\\bin;C:\\Windows\\System32');

    const unsetEnv = buildIsolatedSuiteEnv(
      {
        HOME: '/real/home',
        RUSTUP_HOME: '/usr/local/rustup',
        CARGO_HOME: '/usr/local/cargo',
        PATH: '/usr/bin:/bin',
      },
      '/tmp/empty-home',
      '/work/pr',
      { realHome: '/real/home', isWin: false, execDir: '/opt/bun/bin', unsetCargoEnv: true }
    );
    expect(unsetEnv.HOME).toBe('/tmp/empty-home');
    expect(unsetEnv.RUSTUP_HOME).toBeUndefined();
    expect(unsetEnv.CARGO_HOME).toBeUndefined();
    expect(unsetEnv.BUN_INSTALL_CACHE_DIR).toBe('/real/home/.bun/install/cache');
  });

  test('Cargo 1.101+ cleanup parses dep-info, checks written & resolved registry paths, and keeps ambiguous/shared crates', () => {
    expect(parseDepInfoSources('')).toBeNull();
    expect(parseDepInfoSources('/t/debug/foo: \\\n /tmp/my\\ dir/src/main.rs /tmp/p/src/lib.rs\n')).toEqual([
      '/tmp/my dir/src/main.rs',
      '/tmp/p/src/lib.rs',
    ]);

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-clean-unit-'));
    try {
      const realCargo = path.join(root, 'real-cargo');
      const realReg = path.join(realCargo, 'registry', 'src', 'tokio');
      const realRustup = path.join(root, 'real-rustup');
      const emptyHome = path.join(root, 'empty-home');
      fs.mkdirSync(realReg, { recursive: true });
      fs.mkdirSync(realRustup, { recursive: true });
      fs.mkdirSync(emptyHome, { recursive: true });
      fs.writeFileSync(path.join(realReg, 'lib.rs'), 'pub fn x() {}');
      fs.symlinkSync(realCargo, path.join(emptyHome, '.cargo'), 'dir');
      fs.symlinkSync(realRustup, path.join(emptyHome, '.rustup'), 'dir');

      const targetDir = path.join(root, 'target');
      const dbg = path.join(targetDir, 'debug');
      const preHash = path.join(dbg, 'build', 'pre-local', 'h0', 'out');
      fs.mkdirSync(preHash, { recursive: true });
      fs.writeFileSync(path.join(preHash, 'pre.d'), `${path.join(dbg, 'pre')}: ${path.join(root, 'pre.rs')}\n`);
      const before = snapshotCargoTarget(targetDir);

      // Written symlink spelling and resolved real path of registry crates must both stay.
      const regSymHash = path.join(dbg, 'build', 'tokio-sym', 'h1', 'out');
      fs.mkdirSync(regSymHash, { recursive: true });
      fs.writeFileSync(path.join(regSymHash, 'tokio.d'), `${path.join(regSymHash, 'libtokio.rlib')}: ${path.join(emptyHome, '.cargo', 'registry', 'src', 'tokio', 'lib.rs')}\n`);
      const regRealHash = path.join(dbg, 'build', 'tokio-real', 'h1', 'out');
      fs.mkdirSync(regRealHash, { recursive: true });
      fs.writeFileSync(path.join(regRealHash, 'tokio.d'), `${path.join(regRealHash, 'libtokio.rlib')}: ${path.join(realReg, 'lib.rs')}\n`);
      const ambHash = path.join(dbg, 'build', 'mystery', 'h2', 'out');
      fs.mkdirSync(ambHash, { recursive: true });
      fs.writeFileSync(path.join(ambHash, 'mystery.bin'), 'keep');
      const localHash = path.join(dbg, 'build', 'synth-local', 'h3', 'out');
      const localOutBin = path.join(localHash, 'synth_bin');
      const localTopBin = path.join(dbg, 'synth_bin');
      const localTopDep = path.join(dbg, 'synth_bin.d');
      fs.mkdirSync(localHash, { recursive: true });
      fs.writeFileSync(localOutBin, 'synth-binary-bytes');
      fs.linkSync(localOutBin, localTopBin);
      fs.writeFileSync(localTopDep, `${localTopBin}: ${path.join(root, 'synth', 'src', 'main.rs')}\n`);

      const freed = cleanLocalCargoCrates(targetDir, before, {
        cargoHome: realCargo,
        rustupHome: realRustup,
        realHome: root,
        emptyHome,
      });
      expect(freed).toBeGreaterThan(0);
      expect(fs.existsSync(path.join(dbg, 'build', 'synth-local'))).toBe(false);
      expect(fs.existsSync(localTopBin)).toBe(false);
      expect(fs.existsSync(localTopDep)).toBe(false);
      expect(fs.existsSync(preHash)).toBe(true);
      expect(fs.existsSync(regSymHash)).toBe(true);
      expect(fs.existsSync(regRealHash)).toBe(true);
      expect(fs.existsSync(ambHash)).toBe(true);
    } finally {
      try { fs.unlinkSync(path.join(root, 'empty-home', '.cargo')); } catch {}
      try { fs.unlinkSync(path.join(root, 'empty-home', '.rustup')); } catch {}
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform !== 'linux')('Cargo 1.101+ real build, cleanup, and rebuild succeeds (Linux container layout)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-clean-real-'));
    try {
      const targetDir = path.join(root, 'target');
      const proj = path.join(root, 'local-proj');
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'Cargo.toml'), '[package]\nname = "preflight_clean_demo"\nversion = "0.1.0"\nedition = "2021"\n');
      fs.writeFileSync(path.join(proj, 'src', 'main.rs'), 'fn main() {}\n');
      const before = snapshotCargoTarget(targetDir);
      const cargoEnv = { ...process.env, CARGO_TARGET_DIR: targetDir, CARGO_INCREMENTAL: '0' };
      const b1 = spawnSync('cargo', ['build', '--manifest-path', path.join(proj, 'Cargo.toml'), '--quiet'], { env: cargoEnv, encoding: 'utf8' });
      expect(b1.status, b1.stderr).toBe(0);
      const binPath = path.join(targetDir, 'debug', 'preflight_clean_demo');
      expect(fs.existsSync(binPath)).toBe(true);

      const freed = cleanLocalCargoCrates(targetDir, before, {
        cargoHome: process.env.CARGO_HOME,
        rustupHome: process.env.RUSTUP_HOME,
        realHome: os.homedir(),
      });
      expect(freed).toBeGreaterThan(0);
      expect(fs.existsSync(binPath)).toBe(false);
      expect(fs.existsSync(path.join(targetDir, 'debug', 'build', 'preflight_clean_demo'))).toBe(false);

      const b2 = spawnSync('cargo', ['build', '--manifest-path', path.join(proj, 'Cargo.toml'), '--quiet'], { env: cargoEnv, encoding: 'utf8' });
      expect(b2.status, b2.stderr).toBe(0);
      expect(fs.existsSync(binPath)).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('computeTimeoutWarnings warns strictly above 70% and formats new suites in summaries', () => {
    const regYml = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/regression.yml'), 'utf8');
    const fbinYml = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/fbin.yml'), 'utf8');
    const timeouts = parseWorkflowJobTimeouts(regYml, fbinYml);
    expect(timeouts.unit).toBe(20);
    expect(timeouts.play).toBe(45);
    expect(timeouts.fbin).toBe(25);
    expect(timeouts.generated).toBe(60);

    const results = [
      {
        os: 'macos',
        ok: true,
        wallMs: 600_000,
        suites: {
          fast: { pass: 10, fail: 0, ms: 14 * 60_000 }, // exact 70% -> silent
          'rust-e2e': { pass: 5, fail: 0, ms: 22 * 60_000 }, // 73.3% of 30m -> warn
          play: { pass: 5, fail: 0 },
          examples: { pass: 3, fail: 0 },
          matrix: { pass: 2, fail: 0 },
          fbin: { pass: 2, fail: 0 },
        },
        fileTimes: [
          { suite: 'play', file: 'play all', ms: 32 * 60_000, ok: true }, // 71.1% of 45m -> warn
          { suite: 'compares', file: 'compare-generated', ms: 45 * 60_000, ok: true }, // 75% of 60m -> warn
          { suite: 'compares', file: 'compare-rust-flow-ir', ms: 7 * 60_000, ok: true }, // exact 70% -> silent
        ],
      },
    ];

    const warnings = computeTimeoutWarnings(results, timeouts, 0.7);
    expect(warnings.map((w) => w.target)).toEqual(['compare-generated', 'rust-e2e', 'play all']);
    expect(warnings[0].pct).toBeCloseTo(75.0, 1);

    const shardCounts = parseWorkflowJobShardCounts(regYml);
    expect(shardCounts.unit).toBe(2);
    expect(shardCounts['unit-call-bin-windows']).toBe(2);
    expect(shardCounts['unit-rust']).toBe(4);

    // With workflow shard counts, 54m / 4 = 13.5m stays silent; 90m / 4 = 22.5m (75% of 30m) warns.
    const shardedResults = [
      { os: 'linux', suites: { 'rust-e2e': { pass: 10, fail: 0, ms: 54 * 60_000 } } },
      { os: 'macos', suites: { 'rust-e2e': { pass: 10, fail: 0, ms: 90 * 60_000 } } },
    ];
    const shardedWarnings = computeTimeoutWarnings(shardedResults, timeouts, 0.7, shardCounts);
    expect(shardedWarnings.length).toBe(1);
    expect(shardedWarnings[0]).toMatchObject({ os: 'macos', target: 'rust-e2e', shardCount: 4 });
    expect(shardedWarnings[0].pct).toBeCloseTo(75.0, 1);

    expect(formatOsSummaryLine(results[0])).toBe(
      'macos:    PASS  fast=10/10  rust-e2e=5/5  play=5/5  examples=3/3  matrix=2/2  fbin=2/2  (10m00s)'
    );
    const prLine = formatPrPreflightLine(results, { headSha: 'aaa', baseSha: 'bbb' });
    expect(prLine).toContain('play 5/5');
    expect(prLine).toContain('ex 3/3');
    expect(prLine).toContain('mx 2/2');
    expect(prLine).toContain('fbin 2/2');
  });

  test('selectStaleTmpFnetDirs skips recent, non-fnet, excluded, worktree, and in-use dirs', () => {
    const now = 1_700_000_000_000;
    const oldMtime = now - DEFAULT_TMP_SWEEP_MAX_AGE_MS - 1_000;
    const freshMtime = now - DEFAULT_TMP_SWEEP_MAX_AGE_MS + 1_000;
    const wt = parseGitWorktreePaths([
      'worktree /tmp/fnet-wt-registered',
      'HEAD abcdef',
      'branch refs/heads/feat',
      '',
    ].join('\n'));
    expect(wt.has('/tmp/fnet-wt-registered')).toBe(true);
    expect(isPathReferencedByProcess('/tmp/fnet-busy', ['bun test /tmp/fnet-busy/run.js'])).toBe(true);
    expect(isPathReferencedByProcess('/tmp/fnet-bus', ['bun test /tmp/fnet-busy/run.js'])).toBe(false);

    const entries = [
      { name: 'fnet-old-orphan', fullPath: '/tmp/fnet-old-orphan', realPath: '/tmp/fnet-old-orphan', mtimeMs: oldMtime, newestMtimeMs: oldMtime },
      { name: 'fnet-old-active-child', fullPath: '/tmp/fnet-old-active-child', realPath: '/tmp/fnet-old-active-child', mtimeMs: oldMtime, newestMtimeMs: freshMtime },
      { name: 'fnet-other-repo-wt', fullPath: '/tmp/fnet-other-repo-wt', realPath: '/tmp/fnet-other-repo-wt', mtimeMs: oldMtime, newestMtimeMs: oldMtime, hasDotGitFile: true },
      { name: 'fnet-recent', fullPath: '/tmp/fnet-recent', realPath: '/tmp/fnet-recent', mtimeMs: freshMtime },
      { name: 'other-old', fullPath: '/tmp/other-old', realPath: '/tmp/other-old', mtimeMs: oldMtime },
      { name: 'fnet-preflight-macos-cargo-target', fullPath: '/tmp/fnet-preflight-macos-cargo-target', realPath: '/tmp/fnet-preflight-macos-cargo-target', mtimeMs: oldMtime },
      { name: 'fnet-wt-registered', fullPath: '/tmp/fnet-wt-registered', realPath: '/tmp/fnet-wt-registered', mtimeMs: oldMtime },
      { name: 'fnet-busy', fullPath: '/tmp/fnet-busy', realPath: '/tmp/fnet-busy', mtimeMs: oldMtime },
    ];
    const picked = selectStaleTmpFnetDirs(entries, {
      nowMs: now,
      registeredWorktrees: wt,
      activeProcessLines: ['bun test /tmp/fnet-busy/run.js'],
      excludedNames: new Set(['fnet-preflight-macos-cargo-target']),
    });
    expect(picked.map((e) => e.name)).toEqual(['fnet-old-orphan']);
  });

  test('shouldClearCargoCache triggers strictly above 15 GiB cap', () => {
    expect(shouldClearCargoCache(DEFAULT_CARGO_CACHE_CAP_BYTES)).toBe(false);
    expect(shouldClearCargoCache(DEFAULT_CARGO_CACHE_CAP_BYTES + 1)).toBe(true);
    expect(shouldClearCargoCache(1024)).toBe(false);
    expect(shouldClearCargoCache(NaN)).toBe(false);
  });

  test('macOS power guard, caffeinate wiring, and injected-clock sleep monitor', () => {
    expect(parsePmsetBatteryOutput("Now drawing from 'Battery Power'\n -InternalBattery-0 77%; discharging")).toEqual({
      onBattery: true,
      source: 'Battery Power',
    });
    expect(parsePmsetBatteryOutput("Now drawing from 'AC Power'\n -InternalBattery-0 100%; charged")).toEqual({
      onBattery: false,
      source: 'AC Power',
    });
    expect(parsePmsetBatteryOutput('')).toEqual({ onBattery: false, source: null });

    // Normal run (diff = 0) and small drift (diff = 50s <= 60s) stay clean.
    let wall = 1_000_000;
    let mono = 0;
    const clean = createSleepMonitor({ wallNow: () => wall, monoNow: () => mono });
    wall += 120_000;
    mono += 120_000;
    expect(clean.measure()).toBe(0);
    expect(clean.formatVoidMessage()).toBeNull();
    wall += 50_000; // cumulative diff = 50s
    expect(clean.measure()).toBe(0);
    expect(clean.formatVoidMessage()).toBeNull();

    // Exact 60s diff stays clean; strictly >60s triggers void message rounded to >= 1 min.
    wall += 10_000; // cumulative diff = 60s
    expect(clean.measure()).toBe(0);
    expect(clean.formatVoidMessage()).toBeNull();
    wall += 1_000; // cumulative diff = 61s
    expect(clean.measure()).toBe(61_000);
    expect(clean.sleptMinutes()).toBe(1);
    expect(clean.formatVoidMessage()).toBe('the machine slept 1 min: this run is void');

    // Short naps accumulate (8s + 27s + 75s = 110s -> 2 min).
    let napWall = 0;
    let napMono = 0;
    const naps = createSleepMonitor({ wallNow: () => napWall, monoNow: () => napMono });
    for (const [workSec, sleepSec] of [[100, 8], [200, 27], [300, 75]]) {
      napMono += workSec * 1_000;
      napWall += (workSec + sleepSec) * 1_000;
    }
    expect(naps.measure()).toBe(110_000);
    expect(naps.sleptMinutes()).toBe(2);
    expect(naps.formatVoidMessage()).toBe('the machine slept 2 min: this run is void');

    // Void-run profile (wall = 3614s, mono = 1910s -> 1704s ≈ 28 min).
    let voidWall = 0;
    let voidMono = 0;
    const voidRun = createSleepMonitor({ wallNow: () => voidWall, monoNow: () => voidMono });
    voidWall += 3_614_000;
    voidMono += 1_910_000;
    expect(voidRun.measure()).toBe(1_704_000);
    expect(voidRun.sleptMinutes()).toBe(28);
    expect(voidRun.formatVoidMessage()).toBe('the machine slept 28 min: this run is void');

    // Static wiring check in run.mjs.
    const runSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts/preflight/run.mjs'), 'utf8');
    expect(runSrc).toContain("spawn('caffeinate', ['-i', '-w', String(process.pid)]");
    expect(runSrc).toContain("spawnSync('pmset', ['-g', 'batt']");
    expect(runSrc).toContain('!opts.onBattery');
    expect(runSrc).toContain('sleepMonitor?.measure()');
    expect(runSrc).toContain('formatVoidMessage()');
  });

  test('stripSoloPlaySteps removes only solo frun step lines and preserves command definitions', () => {
    const sample = [
      'commands:',
      '  mcp:',
      '    steps:',
      '      - frun mcp-14',
      '      - frun mcp-15',
      '      - frun mcp-16',
      '  mcp-15: frun play --category mcp --index 15',
    ].join('\n');
    const stripped = stripSoloPlaySteps(sample, SOLO_PLAY_TARGETS);
    expect(stripped).toContain('- frun mcp-14');
    expect(stripped).not.toContain('- frun mcp-15');
    expect(stripped).toContain('- frun mcp-16');
    expect(stripped).toContain('mcp-15: frun play --category mcp --index 15');
  });

  test('formatSoloPlaySummaryLines, formatOsSummaryLine, and formatPrPreflightLine report play-solo clearly', () => {
    const passRes = {
      os: 'macos',
      ok: true,
      wallMs: 60_000,
      suites: {
        play: { pass: 5, fail: 0 },
        'play-solo': { pass: 1, fail: 0, ok: true, ms: 11_400, results: [{ target: 'mcp-15', ok: true, ms: 11_400 }] },
      },
    };
    const failRes = {
      os: 'linux',
      ok: false,
      wallMs: 60_000,
      suites: {
        play: { pass: 5, fail: 0 },
        'play-solo': { pass: 0, fail: 1, ok: false, ms: 15_200, results: [{ target: 'mcp-15', ok: false, ms: 15_200 }] },
      },
    };
    expect(formatSoloPlaySummaryLines([passRes, failRes])).toEqual([
      'play-solo (macos): PASS  mcp-15=1/1  (11.4s)',
      'play-solo (linux): FAIL  mcp-15=0/1  (15.2s)',
    ]);
    expect(formatOsSummaryLine(passRes)).toContain('play=5/5  play-solo=1/1');
    expect(formatPrPreflightLine([passRes], { headSha: 'a', baseSha: 'b' })).toContain('play 5/5, play-solo 1/1');
  });

  test('window crate test runs standalone on Linux and via extra Windows list, and skipped test names are printed', () => {
    expect(ALL_SUITES).toContain('window');
    expect(parsePreflightArgs(['--suites', 'window']).suites).toEqual(['window']);
    expect(requiredDockerFreeSpaceMb(['window'])).toBe(6144);
    expect(EXTRA_WINDOWS_PREFLIGHT_TESTS).toContain('test/rust-window-642.test.js');
    expect(LINUX_STANDALONE_RUST_TESTS).toContain('test/rust-window-642.test.js');

    const sampleOut = [
      'test/example.test.js:',
      '(skip) skipped one',
      '(pass) passed one [0.10ms]',
      '  » skipped two',
      '  \x1b[2m(skip)\x1b[0m skipped three',
      '(skip) skipped one',
    ].join('\n');
    expect(parseSkippedTestNames(sampleOut)).toEqual(['skipped one', 'skipped two', 'skipped three']);

    const lines = formatSkippedTestLines([
      {
        os: 'linux',
        skippedTests: [{ suite: 'window', file: 'test/rust-window-642.test.js', names: ['skipped one'] }],
      },
      { os: 'macos', skippedTests: [] },
    ]);
    expect(lines).toEqual([
      '  SKIP [linux  ] window test/rust-window-642.test.js: skipped one',
    ]);

    const winRes = {
      os: 'linux',
      ok: true,
      wallMs: 12_000,
      suites: {
        'rust-e2e': { pass: 10, fail: 0 },
        window: { pass: 2, fail: 0 },
      },
    };
    expect(formatOsSummaryLine(winRes)).toBe('linux:    PASS  rust-e2e=10/10  window=2/2  (12.0s)');
    expect(formatPrPreflightLine([winRes], { headSha: 'aaa', baseSha: 'bbb' })).toContain('rust 10/10, win-crate 2/2');

    const innerSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts/preflight/inner.mjs'), 'utf8');
    expect(innerSrc).toContain('EXTRA_WINDOWS_PREFLIGHT_TESTS');
    expect(innerSrc).toContain('LINUX_STANDALONE_RUST_TESTS');
    expect(innerSrc).toContain('runWindowCrate(');
    expect(innerSrc).toContain('recordSkipped(');

    const runSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts/preflight/run.mjs'), 'utf8');
    expect(runSrc).toContain('formatSkippedTestLines(results)');
    expect(runSrc).toContain('=== Skipped Tests ===');
  });

  test('image suite is optional (outside ALL_SUITES) and selectable via --suites image', () => {
    expect(ALL_SUITES).not.toContain('image');
    expect(parsePreflightArgs(['--suites', 'image']).suites).toEqual(['image']);
    const imgRes = {
      os: 'macos',
      ok: true,
      wallMs: 5_000,
      suites: { image: { pass: 4, fail: 0 } },
    };
    expect(formatOsSummaryLine(imgRes)).toBe('macos:    PASS  image=4/4  (5.0s)');
    expect(formatPrPreflightLine([imgRes], { headSha: 'aaa', baseSha: 'bbb' })).toContain('image 4/4');
  });
});
