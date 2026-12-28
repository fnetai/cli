/**
 * Compound parity tests for fnetai/cli#612 (Bun own validator vs Ajv 2020-12).
 */
import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Glob, YAML } from 'bun';
import Ajv from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { decide } from '../src/builder/schema/decide.js';
import { hasUnguardedSameValueCycle } from '../src/builder/schema/read.js';
import { buildBunSchemaView } from '../src/builder/runtimes/bun/schema-view.js';
import { createPartialEnv, compilePartialFile, renderFromOverlay, renderTemplate } from '../src/builder/common/render-template.js';
import createInputArgs from '../src/builder/api/create-input-args/index.js';
import { stripForbiddenForAjv } from './helpers/schema-ajv-parity.js';

const ROOT = path.resolve(import.meta.dir, '..');
const BUN_TPL_DIR = path.join(ROOT, 'template', 'fnode', 'bun');

function compileAjv(schema) {
  const ajv = new Ajv({ allErrors: true, useDefaults: true, strict: false, logger: false });
  addFormats(ajv);
  return ajv.compile(schema);
}

const _sharedEnv = createPartialEnv([BUN_TPL_DIR]);
const _sharedValidateTpl = compilePartialFile(path.join(BUN_TPL_DIR, 'src/default/validate_input.js.njk'), _sharedEnv);

async function compileOwn(schema) {
  const decision = decide({ schema, runtime: 'bun' });
  expect(decision.mode, `expected own mode for ${JSON.stringify(schema)}: ${decision.reasons.join('; ')}`).toBe('own');
  const schemaView = buildBunSchemaView({ schema, decision });
  const code = await renderTemplate(_sharedValidateTpl, { schemaView }, 'src/default/validate_input.js.njk');
  const js = code
    .replace(/^export const schema = /m, 'const schema = ')
    .replace(/^export default function validate/m, 'return function validate');
  return new Function(js)();
}

describe('schema own validator — compound Ajv parity (#612)', () => {
  test('uncovered keywords and invalid schemas fail the build naming keyword, path, and validate_input: false', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-612-err-'));
    fs.mkdirSync(path.join(tmpDir, 'src', 'default'), { recursive: true });
    try {
      await expect(
        createInputArgs({
          atom: {
            doc: {
              features: { cli: { enabled: true } },
              input: { type: 'object', unevaluatedProperties: false },
            },
          },
          setProgress: async () => {},
          context: { kind: 'fnode', templateDirs: [BUN_TPL_DIR], projectDir: tmpDir },
        })
      ).rejects.toThrow(/\/unevaluatedProperties \(unevaluatedProperties\).*features\.runtime\.validate_input: false/s);

      await expect(
        createInputArgs({
          atom: {
            doc: {
              features: { cli: { enabled: true } },
              input: { minLength: 2.5 },
            },
          },
          setProgress: async () => {},
          context: { kind: 'fnode', templateDirs: [BUN_TPL_DIR], projectDir: tmpDir },
        })
      ).rejects.toThrow(/\/minLength \(minLength\)/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('oneOf over $ref targets that contain $ref fills defaults matching Ajv', async () => {
    const schema = {
      $defs: {
        C: { type: 'object', properties: { y: { default: 5 } } },
        N: {
          type: 'object',
          properties: {
            kind: { const: 'a' },
            port: { default: 80 },
            c: { $ref: '#/$defs/C' },
          },
        },
      },
      oneOf: [{ $ref: '#/$defs/N' }, { type: 'null' }],
    };
    const ajv = compileAjv(schema);
    const own = await compileOwn(schema);
    const d1 = { kind: 'a', c: {} };
    const d2 = { kind: 'a', c: {} };
    expect(own(d2)).toBe(ajv(d1));
    expect(d2).toEqual({ kind: 'a', c: { y: 5 }, port: 80 });
    expect(d2).toEqual(d1);
  });

  test('anyOf and oneOf cap collected branch errors at 1,000 (+1 summary) for 1,000,000 item errors', async () => {
    const huge = new Array(1_000_000).fill(1);
    // Intentional difference vs Ajv above 1,000 branch errors: prevents exponential error blowup.
    const anySchema = { anyOf: [{ type: 'array', items: { type: 'string' } }] };
    const anyOwn = await compileOwn(anySchema);
    expect(anyOwn(huge)).toBe(false);
    expect(anyOwn.errors.length).toBe(1_001);

    const oneSchema = { oneOf: [{ type: 'array', items: { type: 'string' } }] };
    const oneOwn = await compileOwn(oneSchema);
    expect(oneOwn(huge)).toBe(false);
    expect(oneOwn.errors.length).toBe(1_001);
  });

  test('cyclic multi-branch $ref memoizes 100-deep expressions with and without defaults', async () => {
    const makeExprSchema = (withDefault) => {
      const branch = (op, extra = {}) => ({
        type: 'object',
        required: ['op'],
        properties: { op: { const: op }, arg: { $ref: '#/$defs/e' }, ...extra },
      });
      // Wrap branches in $defs so they are filling $ref targets (matching Ajv's useDefaults: true).
      const defs = {
        b1: withDefault === 'branch1'
          ? branch('not', { tag: { type: 'string', default: 'x' } })
          : branch('not'),
        b2: withDefault === 'branch2'
          ? branch('neg', { tag: { type: 'string', default: 'x' } })
          : branch('neg'),
        e: {
          oneOf: [{ $ref: '#/$defs/b1' }, { $ref: '#/$defs/b2' }],
        },
      };
      return { $defs: defs, $ref: '#/$defs/e' };
    };
    const buildChain = (depth, leaf) => {
      let cur = leaf;
      for (let i = 0; i < depth; i++) cur = { op: 'neg', arg: cur };
      return cur;
    };

    for (const mode of ['none', 'branch1', 'branch2']) {
      const schema = makeExprSchema(mode);
      const own = await compileOwn(schema);

      const okVal = buildChain(100, { op: 'neg' });
      const t0 = performance.now();
      expect(own(okVal), `valid mode=${mode}`).toBe(true);
      expect(performance.now() - t0, `valid time mode=${mode}`).toBeLessThan(1000);
      if (mode !== 'none') {
        expect(okVal.tag).toBe('x');
        expect(okVal.arg.tag).toBe('x');
      }

      const badVal = buildChain(100, { op: 'bad' });
      const t1 = performance.now();
      expect(own(badVal), `invalid mode=${mode}`).toBe(false);
      expect(performance.now() - t1, `invalid time mode=${mode}`).toBeLessThan(1000);
      expect(own.errors.length).toBeLessThanOrEqual(1_001);
    }

    // Disjoint properties do not trigger memo helper.
    const disjoint = {
      $defs: {
        e: {
          oneOf: [
            { type: 'object', properties: { left: { $ref: '#/$defs/e' } } },
            { type: 'object', properties: { right: { $ref: '#/$defs/e' } } },
          ],
        },
      },
      $ref: '#/$defs/e',
    };
    expect(buildBunSchemaView({ schema: disjoint, decision: decide({ schema: disjoint, runtime: 'bun' }) }).own.helpers.memo).toBe(false);

    // Same-place disjoint properties ({ left: $ref e, right: $ref e }) also stay unmarked.
    const sameDisjoint = {
      $defs: {
        e: {
          type: 'object',
          properties: { left: { $ref: '#/$defs/e' }, right: { $ref: '#/$defs/e' } },
        },
      },
      $ref: '#/$defs/e',
    };
    expect(buildBunSchemaView({ schema: sameDisjoint, decision: decide({ schema: sameDisjoint, runtime: 'bun' }) }).own.helpers.memo).toBe(false);

    // Full zz-deep shape table: 100 deep, good and bad, fast and bounded errors.
    const eRef = { $ref: '#/$defs/e' };
    const P = (x) => ({ properties: { arg: x } });
    const deepShapes = [
      ['oneOf-two', { oneOf: [{ required: ['op'], ...P(eRef) }, { required: ['zz'], ...P(eRef) }] }, 'arg'],
      ['props+anyOf1', { ...P(eRef), anyOf: [P(eRef)] }, 'arg'],
      ['props+not', { ...P(eRef), not: { required: ['no'], ...P(eRef) } }, 'arg'],
      ['props+allOf1', { ...P(eRef), allOf: [P(eRef)] }, 'arg'],
      ['props+refBase', { ...P(eRef), $ref: '#/$defs/b' }, 'arg'],
      ['anyOf1+oneOf1', { anyOf: [P(eRef)], oneOf: [P(eRef)] }, 'arg'],
      ['if+props', { ...P(eRef), if: P(eRef), then: { type: 'object' } }, 'arg'],
      ['not+not-allOf', { allOf: [{ not: { required: ['no'], ...P(eRef) } }, { not: { required: ['no'], ...P(eRef) } }] }, 'arg'],
      ['allOf-two', { allOf: [P(eRef), P(eRef)] }, 'arg'],
      ['props+patProps', { ...P(eRef), patternProperties: { '^a': eRef } }, 'arg'],
      ['extends', { type: 'object', allOf: [{ $ref: '#/$defs/b' }], properties: { kids: { type: 'array', items: eRef } } }, 'kids'],
    ];
    for (const [name, d, how] of deepShapes) {
      const s = {
        $ref: '#/$defs/e',
        $defs: {
          e: { type: 'object', ...d },
          b: how === 'kids'
            ? { type: 'object', properties: { kids: { type: 'array', items: { $ref: '#/$defs/b' } } } }
            : P(eRef),
        },
      };
      const own = await compileOwn(s);
      for (const bad of [false, true]) {
        let v = bad ? 5 : { op: 1 };
        for (let i = 0; i < 100; i++) v = how === 'kids' ? { kids: [v] } : { op: 1, arg: v };
        const t0 = performance.now();
        own(v);
        expect(performance.now() - t0, `${name} bad=${bad}`).toBeLessThan(1000);
        expect(own.errors?.length ?? 0, `${name} bad=${bad} errs`).toBeLessThanOrEqual(1_001);
      }
    }
  });

  test('contains, minContains, and maxContains match Ajv exactly', async () => {
    const cases = [
      [{ type: 'array', contains: { type: 'number' } }, [[], ['a'], [1], ['a', 2]]],
      [{ type: 'array', contains: { type: 'number' }, minContains: 2, maxContains: 3 }, [[1], ['a', 1], [1, 2], [1, 2, 3], ['a', 1, 2, 3, 4], ['a', 'b']]],
      [{ type: 'array', contains: { type: 'number' }, maxContains: 2 }, [[], ['a'], [1, 2, 3], ['a', 1, 2, 3]]],
      [{ type: 'array', contains: { type: 'number' }, minContains: 0 }, [[], ['a'], [1]]],
      [{ type: 'array', contains: { type: 'number' }, minContains: 0, maxContains: 1 }, [[], [1], [1, 2], ['a', 1, 'b', 2, 'c']]],
      [{ type: 'array', contains: { type: 'number' }, minContains: 1, maxContains: 1 }, [[1, 'a', 2, 'b'], ['a', 1, 'b', 2, 'c']]],
      [{ type: 'array', contains: { type: 'number' }, minContains: 3, maxContains: 1 }, [[], ['a', 'b'], [1, 2, 3]]],
      [{ type: 'array', contains: { type: 'number' }, minContains: 1 }, [[1, 'a', 'b']]],
      [{ type: 'array', contains: false }, [[], [1]]],
      [{ type: 'array', contains: false, minContains: 0 }, [[], [1]]],
      [{ type: 'array', contains: { type: 'object', properties: { a: { default: 1 } } } }, [[{}, {}]]],
      [{ type: 'array', minItems: 2, contains: { type: 'number' }, uniqueItems: true }, [['a', 'a']]],
      [{ type: 'array', minContains: 2 }, [[], [1]]],
    ];
    for (const [schema, vals] of cases) {
      const ajv = compileAjv(schema);
      const own = await compileOwn(schema);
      for (const v of vals) {
        const d1 = structuredClone(v);
        const d2 = structuredClone(v);
        expect(own(d2), `${JSON.stringify(schema)} ${JSON.stringify(v)}`).toBe(ajv(d1));
        expect(JSON.stringify(d2)).toBe(JSON.stringify(d1));
        expect(JSON.stringify(stripForbiddenForAjv(own.errors))).toBe(JSON.stringify(ajv.errors));
      }
    }

    // Known Ajv bug: inside `if`, `contains: {}` beside `prefixItems` wrongly evaluates true on `[]`.
    // Ours follows JSON Schema 2020-12: `[]` has 0 matching items, so `else` runs and fails `contains`.
    const ajvBugSchema = {
      if: { prefixItems: [{ $ref: '#/$defs/a' }], contains: {} },
      else: { contains: {} },
      $defs: { a: {} },
    };
    const ajvBug = compileAjv(ajvBugSchema);
    const ownBug = await compileOwn(ajvBugSchema);
    expect(ajvBug([])).toBe(true);
    expect(ownBug([])).toBe(false);
  });

  test('propertyNames matches Ajv including inside recursive memoized schemas', async () => {
    const cases = [
      [{ type: 'object', propertyNames: { minLength: 2, pattern: '^[a-z]+$' } }, [{}, { ok: 1 }, { a: 1, B: 2 }]],
      [{ type: 'object', propertyNames: {} }, [{ a: 1 }]],
      [{ type: 'object', propertyNames: false }, [{}, { a: 1 }]],
      [{ propertyNames: { anyOf: [{ minLength: 3 }, { pattern: '^_' }] } }, [{ a: 1 }, { _x: 1, abc: 2 }]],
      [{
        $defs: {
          e: {
            type: 'object',
            propertyNames: { minLength: 2 },
            properties: { arg: { $ref: '#/$defs/e' } },
            anyOf: [{ properties: { arg: { $ref: '#/$defs/e' } } }],
          },
        },
        $ref: '#/$defs/e',
      }, [{ arg: { ok: 1 } }, { a: 1, arg: { b: 2 } }]],
    ];
    for (const [schema, vals] of cases) {
      const ajv = compileAjv(schema);
      const own = await compileOwn(schema);
      for (const v of vals) {
        const d1 = structuredClone(v);
        const d2 = structuredClone(v);
        expect(own(d2), `${JSON.stringify(schema)} ${JSON.stringify(v)}`).toBe(ajv(d1));
        expect(JSON.stringify(stripForbiddenForAjv(own.errors))).toBe(JSON.stringify(ajv.errors));
      }
    }
  });

  test('$anchor resolves local recursive, chained, default, and invalid anchors', async () => {
    const ajvCases = [
      [{ $defs: { x: { $anchor: 'x', type: 'string' } }, $ref: '#x' }, [1, 'ok']],
      [{ type: 'object', properties: { a: { $anchor: 'a1', type: 'integer' }, b: { $ref: '#a1' } } }, [{ a: 1, b: 'no' }, { a: 1, b: 2 }]],
      [{ $defs: { a: { $anchor: 'a1', $ref: '#b1' }, b: { $anchor: 'b1', type: 'integer' } }, $ref: '#a1' }, ['no', 3]],
      [{ $defs: { d: { $anchor: 'defA', type: 'object', properties: { x: { default: 7 } } } }, $ref: '#defA' }, [{}]],
      [{ $defs: { a: { $anchor: 'ok' } }, $ref: '#ok' }, [123]],
      [{ $defs: { node: { $anchor: 'n', type: 'object', properties: { v: { type: 'integer' }, next: { $ref: '#n' } } } }, $ref: '#n' }, [{ v: 1, next: { v: 2 } }, { v: 1, next: { v: 'x' } }]],
    ];
    for (const [schema, vals] of ajvCases) {
      const ajv = compileAjv(schema);
      const own = await compileOwn(schema);
      for (const v of vals) {
        const d1 = structuredClone(v);
        const d2 = structuredClone(v);
        expect(own(d2), `${JSON.stringify(schema)} ${JSON.stringify(v)}`).toBe(ajv(d1));
        expect(JSON.stringify(d2)).toBe(JSON.stringify(d1));
        expect(JSON.stringify(stripForbiddenForAjv(own.errors))).toBe(JSON.stringify(ajv.errors));
      }
    }
    // Root $anchor works per JSON Schema 2020-12.
    const rootAnchorOwn = await compileOwn({ $anchor: 'r', type: 'object', properties: { a: { $ref: '#r' } } });
    expect(rootAnchorOwn({ a: {} })).toBe(true);
    expect(rootAnchorOwn({ a: 1 })).toBe(false);
    // Invalid and duplicate anchors are rejected.
    expect(decide({ schema: { $defs: { a: { $anchor: '1bad', type: 'string' } }, $ref: '#1bad' }, runtime: 'bun' }).mode).toBe('error');
    expect(decide({ schema: { $defs: { a: { $anchor: 'dup', type: 'string' }, b: { $anchor: 'dup', type: 'number' } }, $ref: '#dup' }, runtime: 'bun' }).mode).toBe('error');
  });

  test('nullable matches Ajv across single/multi types, enum/const, and invalid uses', async () => {
    const cases = [
      [{ type: 'string', nullable: true, minLength: 2 }, [null, 'ab', 'a', 123]],
      [{ type: 'string', enum: ['a', 'b'], nullable: true }, [null, 'a', 'c', 1]],
      [{ type: 'string', const: 'a', nullable: true }, [null, 'a', 'b']],
      [{ type: 'object', required: ['x'], nullable: true }, [null, {}, { x: 1 }, 5]],
      [{ type: 'object', nullable: true, prefixItems: [{ type: 'object' }] }, [[5], null, [{}], 5]],
      [{ type: 'string', nullable: true, allOf: [{ minLength: 3 }] }, [null, 'ab', 'abc', 5]],
      [{ type: ['string', 'integer'], nullable: true, minLength: 2, format: 'email' }, [null, 'a', 'a@b.co', 5, true]],
      [{ type: 'null', nullable: true }, [null, 1]],
      [{ type: 'string', nullable: false }, [null, 'a']],
    ];
    for (const [schema, vals] of cases) {
      const ajv = compileAjv(schema);
      const own = await compileOwn(schema);
      for (const v of vals) {
        expect(own(structuredClone(v)), `${JSON.stringify(schema)} ${JSON.stringify(v)}`).toBe(ajv(structuredClone(v)));
        expect(JSON.stringify(stripForbiddenForAjv(own.errors))).toBe(JSON.stringify(ajv.errors));
      }
    }
    expect(decide({ schema: { nullable: true, minLength: 2 }, runtime: 'bun' }).mode).toBe('error');
    expect(decide({ schema: { type: 'null', nullable: false }, runtime: 'bun' }).mode).toBe('error');
  });

  test('dependentSchemas and dependencies match Ajv order and defaults', async () => {
    const cases = [
      [{ type: 'object', dependentSchemas: { a: { required: ['b'], properties: { b: { type: 'number', default: 5 } } } } }, [{}, { a: 1 }, { a: 1, b: 'x' }]],
      [{ type: 'object', dependencies: { s1: { required: ['r1'], properties: { d1: { default: 1 } } }, a1: ['m1'], s2: { required: ['r2'] }, a2: ['m2'] } }, [{}, { s1: 1, a1: 1, s2: 1, a2: 1 }]],
      [{
        type: 'object',
        minProperties: 3,
        required: ['r'],
        additionalProperties: false,
        properties: { a: { type: 'number' } },
        patternProperties: { '^a': { type: 'string' } },
        propertyNames: { minLength: 2 },
        dependentRequired: { a: ['b'] },
        dependentSchemas: { a: { required: ['c'] } },
        dependencies: { a: ['d'], x: { required: ['y'] } },
      }, [{ a: 1, x: 1 }]],
      [{
        type: 'object',
        dependentSchemas: { a: { properties: { b: { type: 'integer' } } } },
        dependencies: { a: { properties: { c: { type: 'string' } } } },
        properties: { a: { type: 'number' } },
      }, [{ a: 1, b: 'bad', c: 2 }, { a: 'bad', b: 'bad', c: 2 }]],
    ];
    for (const [schema, vals] of cases) {
      const ajv = compileAjv(schema);
      const own = await compileOwn(schema);
      for (const v of vals) {
        const d1 = structuredClone(v);
        const d2 = structuredClone(v);
        expect(own(d2), `${JSON.stringify(schema)} ${JSON.stringify(v)}`).toBe(ajv(d1));
        expect(JSON.stringify(d2)).toBe(JSON.stringify(d1));
        expect(JSON.stringify(stripForbiddenForAjv(own.errors))).toBe(JSON.stringify(ajv.errors));
      }
    }
  });

  test('patternProperties checks pattern by pattern matching Ajv error order', async () => {
    const schema = {
      type: 'object',
      patternProperties: {
        '^a': { type: 'string' },
        'b$': { type: 'number' },
      },
    };
    const ajv = compileAjv(schema);
    const own = await compileOwn(schema);
    const val = { ab: true, ax: 1, xb: 's' };
    expect(own(structuredClone(val))).toBe(ajv(structuredClone(val)));
    expect(JSON.stringify(stripForbiddenForAjv(own.errors))).toBe(JSON.stringify(ajv.errors));
  });

  test('filling $ref defaults in anyOf/oneOf match Ajv; if/not never fill defaults (intentional difference vs Ajv)', async () => {
    const defs = {
      L: { type: 'integer' },
      A: { type: 'object', properties: { x: { $ref: '#/$defs/L' } } },
      B: { type: 'object', properties: { x: { $ref: '#/$defs/L' }, port: { default: 80 } } },
      P: { type: 'object', properties: { $ref: { type: 'string' }, port: { default: 80 } } },
      Q: { type: 'object', properties: { k: { enum: [{ $ref: 'z' }] }, port: { default: 80 } } },
    };
    const B = { $ref: '#/$defs/B' };
    const A = { $ref: '#/$defs/A' };
    const cases = {
      'anyOf A,B (A passes)': { anyOf: [A, B] },
      'anyOf {},B': { anyOf: [{}, B] },
      'anyOf true,B': { anyOf: [true, B] },
      'anyOf plain,B': { anyOf: [{ type: 'object' }, B] },
      'anyOf B,A': { anyOf: [B, A] },
      'oneOf A,B': { oneOf: [A, B] },
      'oneOf A,A,B': { oneOf: [A, A, B] },
      'oneOf {},B': { oneOf: [{}, B] },
      'oneOf {},{},B': { oneOf: [{}, {}, B] },
      'if B only': { if: B },
      'if B then {}': { if: B, then: {} },
      'if B then true': { if: B, then: true },
      'if B then {} else {}': { if: B, then: {}, else: {} },
      'if B then real': { if: B, then: { type: 'object' } },
      'if B else real': { if: B, else: { type: 'object' } },
      'if B then {desc}': { if: B, then: { description: 'd' } },
      'if true then B': { if: true, then: B },
      'if {} then B': { if: {}, then: B },
      'not B': { not: B },
      'not not B': { not: { not: B } },
      'not {}': { not: {} },
      'closed+anyOf': { additionalProperties: true, anyOf: [A, B] },
      'anyOf in anyOf': { anyOf: [{ type: 'object' }, { anyOf: [A, B] }] },
      'props+items true': { type: ['object', 'array'], items: {}, additionalProperties: {}, anyOf: [A, B] },
      'ref sibling + anyOf': { $ref: '#/$defs/A', anyOf: [{ type: 'object' }, B] },
      'target with prop named $ref': { anyOf: [{ $ref: '#/$defs/P' }] },
      'target with $ref in enum': { anyOf: [{ $ref: '#/$defs/Q' }] },
    };
    const noDefaultIfNot = new Set(['if B then real', 'if B else real', 'not B', 'not not B']);
    const values = [{}, { x: 1 }, { x: 'no' }, 5];

    for (const [name, s0] of Object.entries(cases)) {
      const schema = { ...s0, $defs: defs };
      const decision = decide({ schema, runtime: 'bun' });
      expect(decision.mode, `${name} should use own`).toBe('own');
      const ajv = compileAjv(schema);
      const own = await compileOwn(schema);
      for (const v of values) {
        const d1 = structuredClone(v);
        const d2 = structuredClone(v);
        expect(own(d2), `${name} verdict for ${JSON.stringify(v)}`).toBe(ajv(d1));
        if (noDefaultIfNot.has(name)) {
          // Intentional difference vs Ajv: `if` and `not` only ask a question, so $ref defaults inside them stay unfilled.
          expect(JSON.stringify(d2), `${name} must not fill defaults for ${JSON.stringify(v)}`).toBe(JSON.stringify(v));
        } else {
          expect(JSON.stringify(d2), `${name} defaults for ${JSON.stringify(v)}`).toBe(JSON.stringify(d1));
        }
        expect(JSON.stringify(stripForbiddenForAjv(own.errors)), `${name} errors for ${JSON.stringify(v)}`).toBe(JSON.stringify(ajv.errors));
      }
    }
  });

  test('root $ref with defaults inside active if/not uses own without mutating nested value (zz-if2 matrix)', async () => {
    const D = { c: { default: 'q' } };
    const cases = {
      'if a:# then{}': { properties: D, if: { properties: { a: { $ref: '#' } } }, then: {} },
      'if a:#': { properties: D, if: { properties: { a: { $ref: '#' } } } },
      'if a:# then real': { properties: D, if: { properties: { a: { $ref: '#' } } }, then: { type: 'object' } },
      'if a:# else real': { properties: D, if: { properties: { a: { $ref: '#' } } }, else: { type: 'object' } },
      'if a:# required': { properties: D, required: ['z'], if: { properties: { a: { $ref: '#' } } }, then: { type: 'object' } },
      'if a:# type': { type: 'object', properties: D, if: { properties: { a: { $ref: '#' } } }, then: { type: 'object' } },
      'if a:# typed if': { properties: D, if: { type: 'object', properties: { a: { $ref: '#' } } }, then: { minProperties: 1 } },
      'if first fails': { properties: D, if: { minProperties: 5, properties: { a: { $ref: '#' } } }, then: { type: 'object' } },
      'if required fails': { properties: D, if: { required: ['zz'], properties: { a: { $ref: '#' } } }, then: { type: 'object' } },
      'if type fails': { properties: D, if: { maximum: 1, properties: { a: { $ref: '#' } } }, then: { type: 'object' } },
      'not with a:#': { properties: D, not: { required: ['zz'], properties: { a: { $ref: '#' } } } },
      'anyOf fails before': { properties: D, anyOf: [{ required: ['zz'], properties: { a: { $ref: '#' } } }, {}] },
      'if two props': { properties: D, if: { properties: { b: { type: 'string' }, a: { $ref: '#' } } }, then: { type: 'object' } },
      'not two props': { properties: D, not: { properties: { b: { type: 'string' }, a: { $ref: '#' } } } },
      'if items': { properties: D, if: { items: { $ref: '#' } }, then: true, else: { type: ['object', 'array'] } },
    };
    const ajvMatchesDefaults = new Set(['if a:# then{}', 'if a:#', 'anyOf fails before']);
    const values = [{ a: {} }, { b: 5, a: {} }, [5, {}]];

    for (const [name, schema] of Object.entries(cases)) {
      const decision = decide({ schema, runtime: 'bun' });
      expect(decision.mode, `${name} should use own`).toBe('own');
      const ajv = compileAjv(schema);
      const own = await compileOwn(schema);
      for (const v of values) {
        const d1 = structuredClone(v);
        const d2 = structuredClone(v);
        expect(own(d2), `${name} verdict for ${JSON.stringify(v)}`).toBe(ajv(d1));
        if (ajvMatchesDefaults.has(name)) {
          expect(JSON.stringify(d2), `${name} defaults for ${JSON.stringify(v)}`).toBe(JSON.stringify(d1));
        } else if (v && typeof v === 'object' && !Array.isArray(v)) {
          // Intentional difference vs Ajv: root property default fills `c`, while `a` checked inside `if`/`not` is never mutated.
          expect(d2.c, `${name} root default`).toBe('q');
          expect(Object.hasOwn(d2.a, 'c'), `${name} nested value inside if/not stays unfilled`).toBe(false);
        }
        expect(JSON.stringify(stripForbiddenForAjv(own.errors)), `${name} errors for ${JSON.stringify(v)}`).toBe(JSON.stringify(ajv.errors));
      }
    }
  });

  test('defaults, combinators, and intentional Ajv departures', async () => {
    // 1. Defaults filled in properties, allOf, then, else, items, prefixItems, additionalProperties, patternProperties
    //    and NOT inside anyOf, oneOf, not, if.
    const defSchema = {
      type: 'object',
      allOf: [{ type: 'object', properties: { al: { default: 1 } } }],
      anyOf: [{ type: 'object', properties: { an: { default: 1 } } }],
      oneOf: [{ type: 'object', properties: { on: { default: 1 } } }],
      if: { properties: { k: { const: 1 } } },
      then: { type: 'object', properties: { th: { default: 1 } } },
      else: { type: 'object', properties: { el: { default: 1 } } },
      properties: {
        arr: { type: 'array', items: { type: 'object', properties: { c: { default: 3 } } } },
        tup: { type: 'array', prefixItems: [{ type: 'object', properties: { t: { default: 9 } } }] },
        map: { type: 'object', additionalProperties: { type: 'object', properties: { m: { default: 4 } } } },
        pat: { type: 'object', patternProperties: { '^x': { type: 'object', properties: { p: { default: 5 } } } } },
        nested: { type: 'object', default: { items: [] } },
      },
    };
    const defOwn = await compileOwn(defSchema);
    const defAjv = compileAjv(defSchema);
    for (const v of [
      {},
      { k: 1 },
      { k: 2, arr: [{}], tup: [{}], map: { z: {} }, pat: { x1: {} } },
    ]) {
      const d1 = structuredClone(v);
      const d2 = structuredClone(v);
      expect(defOwn(d2)).toBe(defAjv(d1));
      expect(d2).toEqual(d1);
    }

    // Object defaults must be cloned per call so mutating one run never leaks into the next.
    const r1 = {};
    const r2 = {};
    expect(defOwn(r1)).toBe(true);
    r1.nested.items.push('mutated');
    expect(defOwn(r2)).toBe(true);
    expect(r2.nested.items).toEqual([]);

    // 2. Own-property required check (Ajv falsely accepts prototype keys like "toString").
    const reqOwn = await compileOwn({ type: 'object', required: ['toString'] });
    expect(reqOwn({})).toBe(false);
    expect(reqOwn({ toString: 'mine' })).toBe(true);

    // 3. $ref inside `not` does not fill defaults in the input value.
    const refNotOwn = await compileOwn({
      $defs: { d: { type: 'object', properties: { x: { default: 1 } } } },
      not: { $ref: '#/$defs/d' },
    });
    const refNotVal = {};
    expect(refNotOwn(refNotVal)).toBe(false);
    expect(refNotVal).toEqual({});

    // 4. Schema where Ajv crashes (`anyOf` around `oneOf: [false]`).
    const crashOwn = await compileOwn({ anyOf: [{ oneOf: [false] }] });
    expect(crashOwn(123)).toBe(false);
    expect(crashOwn.errors.length).toBeGreaterThan(0);
  });

  test('all fnet-reference/ schemas use own validator and match Ajv exactly', async () => {
    const refRoot = path.join(ROOT, 'fnet-reference');
    let checked = 0;
    let seed = 7;
    const R = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const pick = (a) => a[Math.floor(R() * a.length)];
    const junk = () => pick(['x', '', 1, 0, -3, 1.5, true, false, null, [], ['a', 'a'], [1], {}, { a: 1 }]);
    const fit = (s, d = 0) => {
      if (!s || typeof s !== 'object' || R() < 0.15) return junk();
      if (s.default !== undefined && R() < 0.3) return structuredClone(s.default);
      if ('const' in s) return s.const;
      if (s.enum) return pick(s.enum);
      const t = pick([].concat(s.type ?? (s.properties ? 'object' : ['string', 'number'])));
      if (t === 'string') return pick(['abc', 'https://a.b/c', 'a@b.co', '2024-01-01']);
      if (t === 'integer' || t === 'number') return pick([0, 1, 5, 8080, 3.5]);
      if (t === 'boolean') return R() < 0.5;
      if (t === 'null') return null;
      if (t === 'array') return Array.from({ length: Math.floor(R() * 3) }, () => fit(s.items, d + 1));
      const o = {};
      for (const [k, v] of Object.entries(s.properties || {})) {
        if (R() < (s.required?.includes(k) ? 0.9 : 0.5)) o[k] = fit(v, d + 1);
      }
      if (R() < 0.15) o.zz = junk();
      return o;
    };

    for await (const f of new Glob('**/{fnode,fnet,node,flow}.{yml,yaml}').scan({ cwd: refRoot, absolute: true })) {
      if (/node_modules|\.workspace|\.git\//.test(f)) continue;
      let doc = YAML.parse(fs.readFileSync(f, 'utf8'));
      if (Array.isArray(doc)) doc = doc[0];
      let input = doc?.input;
      if (typeof input === 'string' && input.startsWith('g::file://')) {
        input = YAML.parse(fs.readFileSync(path.resolve(path.dirname(f), input.slice(10)), 'utf8'));
      }
      if (!input || typeof input !== 'object') continue;
      checked++;
      const ajv = compileAjv(input);
      const own = await compileOwn(input);
      for (let j = 0; j < 100; j++) {
        const v = fit(input);
        const d1 = structuredClone(v);
        const d2 = structuredClone(v);
        expect(own(d2), `verdict in ${f} for ${JSON.stringify(v)}`).toBe(ajv(d1));
        expect(JSON.stringify(stripForbiddenForAjv(own.errors)), `errors in ${f} for ${JSON.stringify(v)}`).toBe(JSON.stringify(ajv.errors));
        expect(JSON.stringify(d2), `defaults in ${f} for ${JSON.stringify(v)}`).toBe(JSON.stringify(d1));
      }
    }
    expect(checked).toBeGreaterThan(0);
  });

  test('5 seeds x 150 random nested schemas match Ajv (verdict, errors, defaults)', async () => {
    const KEYS = ['a', 'b', 'c', 'x/y', 'z~ %'];
    const TYPES = ['string', 'number', 'integer', 'boolean', 'null', 'array', 'object'];

    for (let seedInit = 1; seedInit <= 5; seedInit++) {
      let seed = seedInit * 10007;
      const R = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 2 ** 32;
      };
      const pick = (a) => a[Math.floor(R() * a.length)];
      const ch = (p) => R() < p;
      const val = (d) => {
        const r = R();
        if (r < 0.25) return pick(['', 'a', 'ab', 'abc', '👍', '2024-02-29', '2023-02-29', 'q@w.co', '1']);
        if (r < 0.5) return pick([0, 1, 2, 3, -1, 1.5, 0.3, 5]);
        if (r < 0.6) return ch(0.5);
        if (r < 0.66) return null;
        if (d <= 0) return 1;
        if (r < 0.8) return Array.from({ length: Math.floor(R() * 4) }, () => val(d - 1));
        const o = {};
        for (const k of KEYS) if (ch(0.4)) o[k] = val(d - 1);
        return o;
      };
      let hasDefs = false;
      const pickRef = () => (ch(0.65) ? { $ref: pick(['#/$defs/p', '#/$defs/q', '#']) } : sch(1));
      const sch = (d) => {
        if (ch(0.04)) return ch(0.5);
        const s = {};
        if (d > 0 && hasDefs && ch(0.18)) {
          s.$ref = pick(['#/$defs/p', '#/$defs/q', '#']);
          if (ch(0.6)) return s;
        }
        if (ch(0.75)) s.type = ch(0.8) ? pick(TYPES) : [...new Set([pick(TYPES), pick(TYPES)])];
        if (ch(0.08)) s.enum = [...new Map(Array.from({ length: 3 }, () => val(1)).map((v) => [JSON.stringify(v), v])).values()];
        if (ch(0.05)) s.const = val(1);
        if (ch(0.12)) s.maximum = pick([1, 2, 3]);
        if (ch(0.12)) s.minimum = pick([0, 1, 2]);
        if (ch(0.08)) s.multipleOf = pick([2, 0.5, 0.1]);
        if (ch(0.12)) s.maxLength = pick([1, 2]);
        if (ch(0.12)) s.minLength = pick([1, 2]);
        if (ch(0.08)) s.pattern = pick(['^a', 'b$', '\\d']);
        if (ch(0.1)) s.format = pick(['email', 'date', 'time', 'uri', 'ipv4', 'int32', 'uuid', 'byte', 'date-time']);
        if (ch(0.1)) s.maxItems = 2;
        if (ch(0.1)) s.minItems = 1;
        if (ch(0.1)) s.uniqueItems = ch(0.9);
        if (ch(0.1)) s.maxProperties = 2;
        if (ch(0.1)) s.minProperties = 1;
        if (ch(0.25)) s.required = KEYS.filter(() => ch(0.4));
        if (ch(0.06)) s.dependentRequired = { a: ['b', 'c'].filter(() => ch(0.7)), b: ['x/y'] };
        if (d > 0) {
          if (ch(0.45)) {
            s.properties = {};
            for (const q of KEYS) if (ch(0.5)) {
              let x = sch(d - 1);
              if (typeof x === 'object' && ch(0.35)) x = { ...x, default: val(1) };
              s.properties[q] = x;
            }
          }
          if (ch(0.15)) s.additionalProperties = ch(0.5) ? false : sch(d - 1);
          if (ch(0.08)) s.patternProperties = { '^[ab]': sch(d - 1), '[bc]$': sch(d - 1) };
          if (ch(0.2)) s.items = ch(0.1) ? false : sch(d - 1);
          if (ch(0.07)) s.prefixItems = Array.from({ length: 1 + Math.floor(R() * 2) }, () => sch(d - 1));
          if (ch(0.12)) s.anyOf = hasDefs && ch(0.5) ? [pickRef(), pickRef(), ...(ch(0.5) ? [pickRef()] : [])] : Array.from({ length: 1 + Math.floor(R() * 3) }, () => sch(d - 1));
          if (ch(0.12)) s.oneOf = hasDefs && ch(0.5) ? [pickRef(), pickRef(), ...(ch(0.5) ? [pickRef()] : [])] : Array.from({ length: 1 + Math.floor(R() * 3) }, () => sch(d - 1));
          if (ch(0.08)) s.allOf = Array.from({ length: 1 + Math.floor(R() * 3) }, () => sch(d - 1));
          if (ch(0.1)) s.not = hasDefs && ch(0.5) ? pickRef() : sch(d - 1);
          if (ch(0.12)) {
            s.if = hasDefs && ch(0.5) ? pickRef() : sch(d - 1);
            if (ch(0.7)) s.then = sch(d - 1);
            if (ch(0.5)) s.else = sch(d - 1);
          }
        }
        return s;
      };

      for (let i = 0; i < 150; i++) {
        hasDefs = ch(0.45);
        const s0 = sch(2);
        const s = hasDefs && typeof s0 === 'object'
          ? {
              ...s0,
              $defs: {
                leaf: { type: 'integer' },
                p: { type: 'object', properties: { x: { $ref: '#/$defs/leaf' }, port: { default: 80 } } },
                q: { type: 'object', properties: { x: { $ref: '#/$defs/leaf' }, p: { $ref: '#/$defs/p' }, b: { default: 'q' } } },
              },
            }
          : s0;
        const decision = decide({ schema: s, runtime: 'bun' });
        if (decision.mode !== 'own') continue;
        // Unguarded same-value `$ref` cycles are undefined in JSON Schema (may overflow stack on both Ajv and own).
        if (hasUnguardedSameValueCycle(s)) continue;
        const ajv = compileAjv(s);
        const own = await compileOwn(s);
        for (let j = 0; j < 6; j++) {
          const v = val(2);
          const d1 = structuredClone(v);
          const d2 = structuredClone(v);
          let r1, r2;
          try { r1 = ajv(d1); } catch { continue; }
          r2 = own(d2);
          // Known differences vs Ajv:
          // - Exact-decimal multipleOf can accept a branch where Ajv's float division fails
          //   (including inside anyOf/oneOf/not/if). Verify exact equality whenever the schema
          //   does not contain `multipleOf`.
          // - Unguarded self-recursive cycles on the same value (e.g. `not: { anyOf: [{ $ref: '#' }] }`)
          //   are undefined in JSON Schema: ours overflows the stack, while Ajv also overflows on
          //   the matching inputs (though it may stop early on an earlier failing rule inside `if`/`not`).
          const sJson = JSON.stringify(s);
          const hasMulOf = sJson.includes('"multipleOf"');
          const hasQueryRef = (n, q = false) => {
            if (!n || typeof n !== 'object') return false;
            if (Array.isArray(n)) return n.some((x) => hasQueryRef(x, q));
            if (q && Object.hasOwn(n, '$ref')) return true;
            for (const [k, x] of Object.entries(n)) {
              if (hasQueryRef(x, q || k === 'if' || k === 'not')) return true;
            }
            return false;
          };
          // Intentional difference vs Ajv: `$ref` inside `if` or `not` never fills defaults,
          // which can also change downstream `required`/`maxProperties`/`additionalProperties` errors.
          const queryRef = hasQueryRef(s);
          if (!hasMulOf && !queryRef) {
            expect(r2, `seed=${seedInit} verdict schema=${sJson} val=${JSON.stringify(v)}`).toBe(r1);
            expect(JSON.stringify(stripForbiddenForAjv(own.errors)), `seed=${seedInit} errors schema=${sJson} val=${JSON.stringify(v)}`).toBe(JSON.stringify(ajv.errors));
          } else if (!queryRef && r1 === true && r2 === false) {
            throw new Error(`seed=${seedInit} own refused what Ajv accepted with multipleOf: ${sJson} val=${JSON.stringify(v)} ownErr=${JSON.stringify(own.errors)}`);
          }
          if (!queryRef) {
            expect(JSON.stringify(d2), `seed=${seedInit} defaults schema=${sJson} val=${JSON.stringify(v)}`).toBe(JSON.stringify(d1));
          }
        }
      }
    }
  }, 30_000);
});
