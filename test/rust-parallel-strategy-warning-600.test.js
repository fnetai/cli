import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';
import { buildFlow } from './helpers/parallel-strategy-600.js';

describe('parallel strategy build warnings (#600)', () => {
  test('unknown strategy still runs as all on Bun and Rust (throws on first branch error)', () => {
    const flowsYaml = `main:
  steps:
    - p:
        strategy: allSettled
        parallel:
          - bad:
              raise: boom
          - ok:
              assign: [{ v: 1 }]
`;
    const ct = resolveTestCargoTargetDir('fnet-600-target-');
    const exeExt = process.platform === 'win32' ? '.exe' : '';
    try {
      for (const runtime of ['bun', 'rust']) {
        const extraEnv = runtime === 'rust' ? { CARGO_TARGET_DIR: ct.dir } : {};
        const { dir, res, out } = buildFlow(flowsYaml, runtime, '', extraEnv);
        try {
          expect(res.status, out).toBe(0);
          expect(out).toContain("use 'allsettled'");
          const runRes = runtime === 'bun'
            ? spawnSync(process.execPath, [path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js')], { encoding: 'utf8', timeout: 30_000 })
            : spawnSync(path.join(dir, '.workspace', 'rust', '.bin', `par-strategy-600${exeExt}`), [], { encoding: 'utf8', timeout: 30_000 });
          expect(runRes.status).not.toBe(0);
          expect(runRes.stdout + runRes.stderr).toContain('boom');
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }
    } finally {
      ct.cleanup();
    }
  }, 180_000);
});
