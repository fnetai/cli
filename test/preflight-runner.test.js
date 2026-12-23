import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  COMPARES,
  DOCKER_LABEL,
  JSON_BEGIN,
  JSON_END,
  SHARED_CACHE_VOLUMES,
  compareFoundDifferences,
  encodePowerShellCommand,
  extractWindowsCiTestFiles,
  formatDuration,
  parseBunTestCounts,
  parseConformanceCounts,
  extractPreflightJson,
  formatOsSummaryLine,
  computeSlowestFiles,
  formatPrPreflightLine,
  parsePreflightArgs,
  requiredDockerFreeSpaceMb,
  selectLeftoverPreflightVolumes,
} from '../scripts/preflight/lib.mjs';

const REPO_ROOT = path.resolve(import.meta.dir, '..');

describe('preflight harness helpers & repo wiring', () => {
  test('Dockerfile (with pinned Node 24 + Rust) and package.json preflight script exist', () => {
    const dockerfile = fs.readFileSync(path.join(REPO_ROOT, 'scripts/preflight/Dockerfile'), 'utf8');
    expect(dockerfile).toContain('FROM oven/bun:1.5.0');
    expect(dockerfile).toContain(`LABEL ${DOCKER_LABEL}`);
    expect(dockerfile).toContain('NODE_VERSION=24.');
    expect(dockerfile).toContain('sha256sum -c -');
    expect(dockerfile).toContain('sh.rustup.rs');

    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    expect(pkg.scripts.preflight).toBe('bun scripts/preflight/run.mjs');

    const regYml = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/regression.yml'), 'utf8');
    const winFiles = extractWindowsCiTestFiles(regYml);
    expect(winFiles).toContain('test/call-bin.test.js');
    expect(winFiles).toContain('test/pipeline-block.test.js');
    expect(winFiles).toContain('test/rust-windows-call-bin.test.js');
    expect(winFiles).toContain('test/bun-no-install-guard.test.js');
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
    expect(parsePreflightArgs(['--suites', 'install-no-node']).suites).toEqual(['install-no-node']);

    expect(requiredDockerFreeSpaceMb(['fast', 'rust-e2e'])).toBe(6144);
    expect(requiredDockerFreeSpaceMb(['fast', 'compares'])).toBe(2048);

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
        [runScript, '--os', 'windows', '--suites', 'fast', '--vm', 'nonexistent-preflight-test-vm'],
        { cwd: REPO_ROOT, env, encoding: 'utf8', timeout: 30_000 }
      );
      expect(rClean.status).toBe(1);
      const afterClean = fs.existsSync(cacheRoot)
        ? fs.readdirSync(cacheRoot).filter((d) => d.startsWith('run-'))
        : [];
      expect(afterClean).toEqual([]);

      const rKeep = spawnSync(
        process.execPath,
        [runScript, '--os', 'windows', '--suites', 'fast', '--vm', 'nonexistent-preflight-test-vm', '--keep-temp'],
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
});
