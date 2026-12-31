import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import { buildFlow } from './helpers/parallel-strategy-600.js';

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
});
