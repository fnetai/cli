import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');

function buildFlow(flowsYaml, runtime = 'bun', mode = 'file') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `fnet-600-${runtime}-`));
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: par-strategy-600\nfeatures:\n  runtime:\n    type: ${runtime}\n  cli:\n    enabled: true\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  const res = spawnSync(process.execPath, [FNET_CLI, 'build', ...(mode ? ['--mode', mode] : [])], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 120_000,
  });
  return { dir, res, out: `${res.stdout}\n${res.stderr}` };
}

describe('parallel strategy build warnings (#600)', () => {
  test('the four valid strategies produce zero strategy warnings', () => {
    const flowsYaml = `main:
  steps:
    - p_all: { strategy: all, parallel: [{ a: { assign: [{ x: 1 }] } }] }
    - p_race: { strategy: race, parallel: [{ a: { assign: [{ x: 1 }] } }] }
    - p_any: { strategy: any, parallel: [{ a: { assign: [{ x: 1 }] } }] }
    - p_settled: { strategy: allsettled, parallel: [{ a: { assign: [{ x: 1 }] } }] }
`;
    for (const runtime of ['bun', 'rust']) {
      const { dir, res, out } = buildFlow(flowsYaml, runtime, 'file');
      try {
        expect(res.status, out).toBe(0);
        expect(out).not.toMatch(/unknown strategy|expression strategy/i);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 60_000);

  test('unknown strategy warns once per step, calls out allSettled/all-settled, and handles expressions neutrally', () => {
    const flowsYaml = `main:
  steps:
    - p_camel: { strategy: allSettled, parallel: [{ a: { assign: [{ x: 1 }] } }] }
    - p_dash: { strategy: all-settled, parallel: [{ a: { assign: [{ x: 1 }] } }] }
    - p_typo: { strategy: allSetled, parallel: [{ a: { assign: [{ x: 1 }] } }] }
    - p_expr: { strategy: v::mode, parallel: [{ a: { assign: [{ x: 1 }] } }] }
`;
    for (const runtime of ['bun', 'rust']) {
      const { dir, res, out } = buildFlow(flowsYaml, runtime, 'file');
      try {
        expect(res.status, out).toBe(0);
        const lines = out.split(/\r?\n/).filter((l) => /strategy/i.test(l) && /\/main\/p_/.test(l));
        expect(lines.length).toBe(4);
        expect(out).toMatch(/\/main\/p_camel.*use 'allsettled'.*all, race, any, allsettled/);
        expect(out).toMatch(/\/main\/p_dash.*use 'allsettled'.*all, race, any, allsettled/);
        expect(out).toMatch(/\/main\/p_typo.*runs as 'all'.*all, race, any, allsettled/);
        const exprLine = lines.find((l) => l.includes('/main/p_expr'));
        expect(exprLine).toBeDefined();
        expect(exprLine).toContain("runs it as 'all' today");
        expect(exprLine).not.toMatch(/unknown|typo|typing error/i);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 60_000);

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
    for (const runtime of ['bun', 'rust']) {
      const { dir, res, out } = buildFlow(flowsYaml, runtime, '');
      try {
        expect(res.status, out).toBe(0);
        expect(out).toContain("use 'allsettled'");
        const runRes = runtime === 'bun'
          ? spawnSync(process.execPath, [path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js')], { encoding: 'utf8', timeout: 30_000 })
          : spawnSync(path.join(dir, '.workspace', 'rust', '.bin', 'par-strategy-600'), [], { encoding: 'utf8', timeout: 30_000 });
        expect(runRes.status).not.toBe(0);
        expect(runRes.stdout + runRes.stderr).toContain('boom');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 180_000);
});
