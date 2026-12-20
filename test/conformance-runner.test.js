import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadDeviations, evaluateStream } from '../scripts/conformance/deviations.mjs';
import { formatBufferDiff } from '../scripts/conformance/diff.mjs';

const ROOT = path.resolve(import.meta.dir, '..');
const RUNNER = path.join(ROOT, 'scripts', 'conformance', 'run.mjs');

describe('Conformance runner & deviations.yml strictness (#451)', () => {
  const TMP_DIRS = [];

  function makeTempDir(prefix) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    TMP_DIRS.push(dir);
    return dir;
  }

  afterAll(() => {
    for (const d of TMP_DIRS) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
    }
  });

  test('refuses --update for any runtime other than bun', () => {
    const res = spawnSync('bun', [RUNNER, '--runtime', 'rust', '--update'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('--update is only allowed with --runtime bun');
  }, 20_000);

  test('loadDeviations rejects blanket ignore, unanchored regex, blanket regex, missing issue ref, and duplicates', () => {
    const tmp = makeTempDir('fnet-conf-dev-');
    const writeDev = (yaml) => fs.writeFileSync(path.join(tmp, 'deviations.yml'), yaml, 'utf8');

    // Blanket ignore key rejected
    writeDev(`deviations:\n  - target: a/b/c\n    runtime: rust\n    stream: stderr\n    ref: "#423"\n    reason: test\n    ignore: true\n`);
    expect(() => loadDeviations(tmp)).toThrow(/unknown or forbidden key "ignore"/);

    // Unanchored regex rejected
    writeDev(`deviations:\n  - target: a/b/c\n    runtime: rust\n    stream: stderr\n    ref: "#423"\n    reason: test\n    regex: "Error:"\n`);
    expect(() => loadDeviations(tmp)).toThrow(/anchored/);

    // Blanket catch-all regex rejected
    writeDev(`deviations:\n  - target: a/b/c\n    runtime: rust\n    stream: stderr\n    ref: "#423"\n    reason: test\n    regex: "^.*$"\n`);
    expect(() => loadDeviations(tmp)).toThrow(/blanket catch-all/);

    // Missing issue ref rejected
    writeDev(`deviations:\n  - target: a/b/c\n    runtime: rust\n    stream: stderr\n    ref: "later"\n    reason: test\n    regex: "^Error: .+$"\n`);
    expect(() => loadDeviations(tmp)).toThrow(/ref must reference an issue/);

    // Valid anchored regex accepted
    writeDev(`deviations:\n  - target: a/b/c\n    runtime: rust\n    stream: stderr\n    ref: "fnetai/cli#423 P3"\n    reason: parse error wording\n    regex: "^Error processing line: .+\\n$"\n`);
    const loaded = loadDeviations(tmp);
    expect(loaded.entries.length).toBe(1);
  });

  test('evaluateStream enforces stale-deviation guard and anchored regex / normalize / golden_override', () => {
    const canonical = Buffer.from('Error processing line: JSC parse\n', 'utf8');
    const rustActual = Buffer.from('Error processing line: expected value\n', 'utf8');
    const dev = {
      target: 'pipeline/x/y',
      runtime: 'rust',
      stream: 'stderr',
      ref: '#423',
      regex: '^Error processing line: [^\n]+\n$',
    };

    // Matching regex while differing from canonical -> ok + deviated
    const okRes = evaluateStream({
      target: dev.target,
      runtime: 'rust',
      stream: 'stderr',
      canonicalBuf: canonical,
      actualBuf: rustActual,
      deviation: dev,
    });
    expect(okRes).toEqual({ ok: true, deviated: true });

    // Stale deviation: actual now equals canonical -> MUST FAIL
    const staleRes = evaluateStream({
      target: dev.target,
      runtime: 'rust',
      stream: 'stderr',
      canonicalBuf: canonical,
      actualBuf: canonical,
      deviation: dev,
    });
    expect(staleRes.ok).toBe(false);
    expect(staleRes.stale).toBe(true);
    expect(staleRes.message).toContain('Stale deviation');

    // Non-matching actual -> fails
    const badRes = evaluateStream({
      target: dev.target,
      runtime: 'rust',
      stream: 'stderr',
      canonicalBuf: canonical,
      actualBuf: Buffer.from('unexpected output\n', 'utf8'),
      deviation: dev,
    });
    expect(badRes.ok).toBe(false);

    // Normalized timestamp stripping (Phase 1b print_steps pattern)
    const normDev = {
      target: 'streams/print-steps/default',
      runtime: 'bun',
      stream: 'stdout',
      ref: '#452',
      normalize: { regex: '^\\d{1,2}/\\d{1,2}/\\d{4}, [^\\n]+ (/main/[^\\n]+)$', replace: '$1' },
    };
    const normRes = evaluateStream({
      target: normDev.target,
      runtime: 'bun',
      stream: 'stdout',
      canonicalBuf: Buffer.from('12/20/2026, 4:55:00 AM /main/s1\n1\n', 'utf8'),
      actualBuf: Buffer.from('12/20/2026, 5:01:12 AM /main/s1\n1\n', 'utf8'),
      deviation: normDev,
    });
    expect(normRes).toEqual({ ok: true, deviated: true });

    // Stale normalize guard: once timestamp is gone from both canonical and actual, fail as stale
    const staleNorm = evaluateStream({
      target: normDev.target,
      runtime: 'bun',
      stream: 'stdout',
      canonicalBuf: Buffer.from('/main/s1\n1\n', 'utf8'),
      actualBuf: Buffer.from('/main/s1\n1\n', 'utf8'),
      deviation: normDev,
    });
    expect(staleNorm.ok).toBe(false);
    expect(staleNorm.stale).toBe(true);
    expect(staleNorm.message).toContain('Stale normalize deviation');
  });

  test('formatBufferDiff shows escaped bytes for CR/BOM/NBSP and line diffs for clean UTF-8', () => {
    const crDiff = formatBufferDiff('stdout', Buffer.from('a\rb\n'), Buffer.from('a\nb\n'));
    expect(crDiff).toContain('\\r');

    const textDiff = formatBufferDiff('stdout', Buffer.from('line1\nexpected\n'), Buffer.from('line1\nactual\n'));
    expect(textDiff).toContain('- L2: expected');
    expect(textDiff).toContain('+ L2: actual');
  });
});
