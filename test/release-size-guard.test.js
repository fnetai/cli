import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  formatBytes,
  globToRegExp,
  parsePrBodyAllowances,
  evaluateArchiveSizes,
  formatSizeTable,
  loadPreviousRelease,
} from '../scripts/release/check-archive-sizes.mjs';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'release', 'check-archive-sizes.mjs');
const ALLOWANCE_CFG = path.join(REPO_ROOT, 'scripts', 'release', 'size-allowance.json');

describe('release archive size guard (#477)', () => {
  test('formatBytes, globToRegExp, and parsePrBodyAllowances work cleanly', () => {
    expect(formatBytes(32_200_000)).toBe('32.2 MB');
    expect(formatBytes(354_982)).toBe('355.0 KB');

    expect(globToRegExp('fnet-*.tar.gz').test('fnet-darwin-arm64.tar.gz')).toBe(true);
    expect(globToRegExp('fnet-*.tar.gz').test('fbin-darwin-arm64.tar.gz')).toBe(false);
    expect(globToRegExp('fnet-linux-x64.tar.gz').test('fnet-linux-x64Xtar.gz')).toBe(false);

    expect(
      parsePrBodyAllowances([
        '## Release notes',
        'size-allowance: fnet-*.tar.gz — Bun 1.5.0 runtime upgrade',
        'size-allowance: fbin-windows-x64.zip: Windows linker update',
        'size-allowance: badlinewithoutreason',
      ].join('\n'))
    ).toEqual([
      { pattern: 'fnet-*.tar.gz', reason: 'Bun 1.5.0 runtime upgrade', source: 'pr-body' },
      { pattern: 'fbin-windows-x64.zip', reason: 'Windows linker update', source: 'pr-body' },
    ]);
  });

  test('evaluateArchiveSizes enforces +10% limit, allowances, small-asset exemption, shrinkage, and new assets', () => {
    const base = [
      { name: 'fnet-darwin-arm64.tar.gz', size: 30_000_000 },
      { name: 'fbin-linux-x64.tar.gz', size: 40_000_000 },
      { name: 'fservice-linux-x64.tar.gz', size: 50_000_000 },
      { name: 'fnet-templates.tar.gz', size: 350_000 },
    ];
    const curr = [
      { name: 'fnet-darwin-arm64.tar.gz', size: 33_000_000 }, // exact +10.0% -> OK
      { name: 'fbin-linux-x64.tar.gz', size: 48_000_000 }, // +20.0% -> FAIL unless allowed
      { name: 'fservice-linux-x64.tar.gz', size: 32_000_000 }, // -36.0% -> OK
      { name: 'fnet-templates.tar.gz', size: 500_000 }, // +42.9% but < 1 MB -> OK
      { name: 'new-tool-linux-x64.tar.gz', size: 10_000_000 }, // new -> NEW
      { name: 'checksums.txt', size: 1234 }, // ignored
    ];

    const failed = evaluateArchiveSizes({
      currentAssets: curr,
      previousAssets: base,
      previousTag: 'v1.70.0',
      currentTag: 'v1.71.0',
    });
    expect(failed.ok).toBe(false);
    expect(failed.failures.map((f) => f.name)).toEqual(['fbin-linux-x64.tar.gz']);
    expect(failed.rows.find((r) => r.name === 'new-tool-linux-x64.tar.gz')?.status).toBe('new');
    expect(failed.rows.find((r) => r.name === 'fnet-templates.tar.gz')?.status).toBe('ok');
    expect(failed.rows.some((r) => r.name === 'checksums.txt')).toBe(false);
    expect(formatSizeTable(failed)).toContain('FAIL (> +10%)');
    expect(formatSizeTable(failed)).toContain('size-allowance.json');

    // Wrong tag allowance must NOT silence failure
    const wrongTag = evaluateArchiveSizes({
      currentAssets: curr,
      previousAssets: base,
      previousTag: 'v1.70.0',
      currentTag: 'v1.71.0',
      allowances: [{ tag: 'v1.70.0', pattern: 'fbin-*', reason: 'old release' }],
    });
    expect(wrongTag.ok).toBe(false);

    // Matching tag + glob allowance passes and records the Download size reason
    const allowed = evaluateArchiveSizes({
      currentAssets: curr,
      previousAssets: base,
      previousTag: 'v1.70.0',
      currentTag: 'v1.71.0',
      allowances: [{ tag: 'v1.71.0', pattern: 'fbin-*.tar.gz', reason: 'Bun 1.5.0 bump' }],
    });
    expect(allowed.ok).toBe(true);
    expect(allowed.allowed).toHaveLength(1);
    const md = formatSizeTable(allowed);
    expect(md).toContain('ALLOWED: Bun 1.5.0 bump');
    expect(md).toContain('Download size allowances applied');
  });

  test('CLI runs identically under node and bun, writes GITHUB_STEP_SUMMARY, and respects PR body allowance', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-477-size-guard-'));
    try {
      const relDir = path.join(tmp, 'release');
      fs.mkdirSync(relDir, { recursive: true });
      fs.writeFileSync(path.join(relDir, 'fnet-darwin-arm64.tar.gz'), Buffer.alloc(12_000_000));
      const baseline = path.join(tmp, 'baseline.json');
      fs.writeFileSync(
        baseline,
        JSON.stringify({ tagName: 'v1.70.0', assets: [{ name: 'fnet-darwin-arm64.tar.gz', size: 10_000_000 }] })
      );
      const prBodyFile = path.join(tmp, 'pr-body.md');
      fs.writeFileSync(prBodyFile, 'size-allowance: fnet-*.tar.gz — expected test growth\n');

      for (const runner of ['bun', 'node']) {
        const summaryPath = path.join(tmp, `summary-${runner}.md`);
        const rFail = spawnSync(
          runner,
          [SCRIPT, '--dir', relDir, '--tag', 'v1.71.0', '--allowance', ALLOWANCE_CFG, '--baseline-json', baseline],
          { encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: summaryPath }, timeout: 30_000 }
        );
        expect(rFail.status, `${runner} stderr: ${rFail.stderr}`).toBe(1);
        expect(rFail.stdout).toContain('FAIL (> +10%)');
        expect(fs.readFileSync(summaryPath, 'utf8')).toContain('Release Archive Sizes');

        const rOk = spawnSync(
          runner,
          [SCRIPT, '--dir', relDir, '--tag', 'v1.71.0', '--allowance', ALLOWANCE_CFG, '--baseline-json', baseline, '--pr-body-file', prBodyFile],
          { encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: summaryPath }, timeout: 30_000 }
        );
        expect(rOk.status, `${runner} stderr: ${rOk.stderr}`).toBe(0);
        expect(rOk.stdout).toContain('ALLOWED: expected test growth');

        // Empty release directory MUST fail (exit 1), never PASS silently
        const emptyDir = path.join(tmp, `empty-${runner}`);
        fs.mkdirSync(emptyDir, { recursive: true });
        const rEmpty = spawnSync(
          runner,
          [SCRIPT, '--dir', emptyDir, '--tag', 'v1.71.0', '--allowance', ALLOWANCE_CFG, '--baseline-json', baseline],
          { encoding: 'utf8', timeout: 30_000 }
        );
        expect(rEmpty.status).toBe(1);
        expect(rEmpty.stdout).toContain('no .tar.gz or .zip archives found');

        // gh failing (e.g. 401) MUST fail (exit 1), never PASS silently
        const fakeBin = path.join(tmp, `fake-gh-${runner}`);
        fs.mkdirSync(fakeBin, { recursive: true });
        const ghPath = path.join(fakeBin, 'gh');
        fs.writeFileSync(ghPath, '#!/bin/sh\necho "HTTP 401: Bad credentials" >&2\nexit 1\n', { mode: 0o755 });
        const r401 = spawnSync(
          runner,
          [SCRIPT, '--dir', relDir, '--repo', 'fnetai/cli', '--tag', 'v1.71.0', '--allowance', ALLOWANCE_CFG],
          { encoding: 'utf8', env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH || ''}` }, timeout: 30_000 }
        );
        expect(r401.status).toBe(1);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test('missing archives fail unless allowed, and loadPreviousRelease fails closed on API error', () => {
    const missing = evaluateArchiveSizes({
      currentAssets: [{ name: 'fnet-darwin-arm64.tar.gz', size: 30_000_000 }],
      previousAssets: [
        { name: 'fnet-darwin-arm64.tar.gz', size: 30_000_000 },
        { name: 'fbin-linux-x64.tar.gz', size: 40_000_000 },
      ],
      previousTag: 'v1.70.0',
      currentTag: 'v1.71.0',
    });
    expect(missing.ok).toBe(false);
    expect(missing.missing).toEqual([{ name: 'fbin-linux-x64.tar.gz', prevBytes: 40_000_000 }]);
    expect(formatSizeTable(missing)).toContain('FAIL (MISSING)');

    const missingAllowed = evaluateArchiveSizes({
      currentAssets: [{ name: 'fnet-darwin-arm64.tar.gz', size: 30_000_000 }],
      previousAssets: [
        { name: 'fnet-darwin-arm64.tar.gz', size: 30_000_000 },
        { name: 'fbin-linux-x64.tar.gz', size: 40_000_000 },
      ],
      previousTag: 'v1.70.0',
      currentTag: 'v1.71.0',
      allowances: [{ tag: 'v1.71.0', pattern: 'fbin-linux-x64.tar.gz', reason: 'retired platform' }],
    });
    expect(missingAllowed.ok).toBe(true);
    expect(formatSizeTable(missingAllowed)).toContain('ALLOWED: removed: retired platform');

    // Empty gh release list -> valid first-release empty baseline
    expect(loadPreviousRelease({ repo: 'fnetai/cli', currentTag: 'v1.0.0', runGh: () => [] })).toEqual({
      previousTag: null,
      previousAssets: [],
    });

    // Missing repo -> throws
    expect(() => loadPreviousRelease({ repo: '', currentTag: 'v1.0.0' })).toThrow(/missing --repo/);

    // gh error (e.g. 401) -> propagates error (never swallows)
    expect(() =>
      loadPreviousRelease({
        repo: 'fnetai/cli',
        currentTag: 'v1.71.0',
        runGh: () => { throw new Error('HTTP 401: Bad credentials'); },
      })
    ).toThrow(/401/);
  });
});
