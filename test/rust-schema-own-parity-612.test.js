/**
 * Single-crate Rust-vs-Bun parity harness for fnetai/cli#612.
 *
 * Compiles ONE Cargo crate containing:
 *   1. Deterministic table covering all 28 RULE_KINDS, formats, multipleOf edges,
 *      zz-if/zz-if2/zz-def own cases, hard keys, 1 vs 1.0, and Arabic digits.
 *   2. ~200 seeded random nested schemas compared on verdict, exact error text,
 *      and default-filled JSON value against Bun's own validator.
 *   3. ~150 seeded random regex patterns translated via translateJsRegexToRust
 *      and checked against JS `new RegExp(p, 'u')` across tricky Unicode strings.
 *
 * Named `rust-*.test.js` so it runs only in the Rust test lane.
 */
import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { decide } from '../src/builder/schema/decide.js';
import { buildBunSchemaView } from '../src/builder/runtimes/bun/schema-view.js';
import { buildRustSchemaView, rustStringLit } from '../src/builder/runtimes/rust/schema-view.js';
import { translateJsRegexToRust } from '../src/builder/runtimes/rust/regex-translate.js';
import { createPartialEnv, compilePartialFile, renderPartialFile, renderTemplate } from '../src/builder/common/render-template.js';
import { describeFault, formatFaultLines, formatSchemaLiteral } from '../template/common/lines.js';
import { parseYargsNumber } from '../template/common/args-yargs.js';

const ROOT = path.resolve(import.meta.dir, '..');
const BUN_TPL_DIR = path.join(ROOT, 'template', 'fnode', 'bun');
const RUST_TPL_DIR = path.join(ROOT, 'template', 'fnode', 'rust');
const RUST_VALIDATE_INDEX = path.join(RUST_TPL_DIR, 'src/bin/cli/core/validate/index.rs.njk');
const RUST_TEXT_SAFE = fs.readFileSync(path.join(RUST_TPL_DIR, 'src/bin/cli/core/text-safe.rs.njk'), 'utf8').replace(/\{#[\s\S]*?#\}\s*/, '');
const RUST_PARSE_VALUE = fs.readFileSync(path.join(RUST_TPL_DIR, 'src/bin/cli/core/args/parse-value.rs.njk'), 'utf8');
const RUST_YARGS_NUM_FN = (() => {
  const start = RUST_PARSE_VALUE.indexOf('fn is_yargs_decimal(');
  const end = RUST_PARSE_VALUE.indexOf('fn parse_untyped(');
  if (start === -1 || end === -1) throw new Error('Could not slice parse_yargs_number from parse-value.rs.njk');
  return RUST_PARSE_VALUE.slice(start, end);
})();
const LINES_FIXTURE = JSON.parse(fs.readFileSync(path.join(ROOT, 'test/fixtures/schema-lines-fixture.json'), 'utf8'));

const _bunEnv = createPartialEnv([BUN_TPL_DIR]);
const _bunTpl = compilePartialFile(path.join(BUN_TPL_DIR, 'src/default/validate_input.js.njk'), _bunEnv);
const _rustEnv = createPartialEnv(RUST_TPL_DIR);

function formatBunErrors(errors, value) {
  return formatFaultLines(errors, { mode: 'pipeline', value }).join('\n');
}

async function compileBunOwn(schema) {
  const decision = decide({ schema, runtime: 'bun' });
  if (decision.mode !== 'own') {
    throw new Error(`Expected Bun own mode for ${JSON.stringify(schema)}: ${decision.reasons.join('; ')}`);
  }
  const code = await renderTemplate(
    _bunTpl,
    { schemaView: buildBunSchemaView({ schema, decision }) },
    'src/default/validate_input.js.njk'
  );
  const js = code
    .replace(/^export const schema = /m, 'const schema = ')
    .replace(/^export default function validate/m, 'return function validate');
  return new Function(js)();
}

async function renderRustOwnModule(schema) {
  const decision = decide({ schema, runtime: 'rust' });
  if (decision.mode !== 'own') {
    throw new Error(`Expected Rust own mode for ${JSON.stringify(schema)}: ${decision.reasons.join('; ')}`);
  }
  const schemaView = buildRustSchemaView({
    schema,
    decision,
  });
  return renderPartialFile(
    RUST_VALIDATE_INDEX,
    _rustEnv,
    { schemaView },
    'src/bin/cli/core/validate/index.rs.njk'
  );
}

function buildDeterministicTable() {
  const cases = [];
  const add = (name, schema, values) => cases.push({ name, schema, values });

  add('bool-true', true, [1, 'x', null, {}, []]);
  add('bool-false', false, [1, 'x', null, {}, []]);
  add('type-single', { type: 'string' }, ['ok', 1, true, null, [], {}]);
  add('type-array', { type: ['string', 'null'] }, ['ok', null, 1, false]);
  add('type-integer', { type: 'integer' }, [0, 1, -5, 1.0, 1.5, '1', true, null]);
  add('const-scalar', { const: 'ok' }, ['ok', 'no', 1]);
  add('const-obj', { const: { a: 1, b: [true, null] } }, [
    { b: [true, null], a: 1 },
    { a: 1.0, b: [true, null] },
    { a: 2, b: [true, null] },
  ]);
  add('enum-mixed', { enum: [1, '1', true, null, { x: 2 }] }, [1, 1.0, '1', true, false, null, { x: 2 }, { x: 3 }]);
  add('number-bounds', { type: 'number', minimum: 1, maximum: 5, exclusiveMinimum: 1, exclusiveMaximum: 5 }, [1, 1.5, 5, 0, 6, 'a']);
  add('multipleOf-edges', { type: 'number', multipleOf: 0.1 }, [0, 0.3, 1.1, 15.700000000000001, 0.35, -0.3]);
  add('multipleOf-big-7', { type: 'number', multipleOf: 7 }, [0, 14, 1e300, 1e22]);
  add('multipleOf-big-2', { type: 'number', multipleOf: 2 }, [0, 4, 1e300, 1e300 + 1]);
  add('multipleOf-big-0.7', { type: 'number', multipleOf: 0.7 }, [0, 1.4, 1.5e21]);
  add('multipleOf-big-3', { type: 'number', multipleOf: 3 }, [0, 9, 1e21]);
  add('multipleOf-0.01', { type: 'number', multipleOf: 0.01 }, [0.07, 19.99, 4.35, 4.355]);
  add('string-length-unicode', { type: 'string', minLength: 2, maxLength: 3 }, ['a', 'ab', 'abc', 'abcd', '👍', '👍👍', '👍👍👍', '👍👍👍👍']);
  add('pattern-ascii-vs-unicode', { type: 'string', pattern: '^\\d{2}-\\w+-.+$' }, ['12-ab-c', '١٢-ab-c', '12-é-c', '12-ab-\u2028']);
  add('pattern-class-dash', { type: 'string', pattern: '^[ --~]+$' }, [' ', '-', '+', '~', 'a', '']);
  add('pattern-class-range', { type: 'string', pattern: '^[a-c-e]$' }, ['a', 'b', 'c', '-', 'e', 'd']);

  const formatSamples = {
    date: ['2024-02-29', '2023-02-29', '2024-13-01', '٢٠٢٤-12-01', '2024-02-29\ufeff', 'bad', 123],
    time: ['12:30:00Z', '12:30:00z', '12:30:00ſ', '23:59:60Z', '12:30:00', '25:00:00Z', '١٢:٣٠:٠٠Z', '12:30:00\u0085', 'bad'],
    'date-time': ['2024-02-29T12:30:00Z', '2024-02-29 12:30:00+02:00', '2024-02-29\ufeff12:30:00Z', '2024-02-29T12:30:00ſ', '2023-02-29T12:30:00Z', '2024-02-29T12:30:00'],
    'iso-time': ['12:30:00', '12:30:00Z', '12:30:00ſ', '99:00:00'],
    'iso-date-time': ['2024-02-29T12:30:00', '2024-02-29 12:30:00Z', '2024-02-29T12:30:00\ufeff', 'bad'],
    duration: ['P1Y2M3DT4H5M6S', 'P2W', 'P', 'PT', 'P٢W', 'bad'],
    uri: ['https://example.com/a?b=1#c', 'HTTPS://EXAMPLE.COM', 'httpſ://a.co', 'Kttp://a.co', 'urn:isbn:0451450523', 'https://a.co/é', 'https://a.co/👍', 'not a uri', 'foo'],
    'uri-reference': ['/a/b', '../x', 'https://a.b', 'Kttp://a.co', 'ſ.html', '/é', '/👍', 'http://bad host'],
    'uri-template': ['https://example.com/{id}', '{+path}/here', '{K}', '{ſ}', '{é}', '{👍}', '{bad'],
    url: ['https://example.com/x', 'https://K.co', 'https://ſ.co', 'httpſ://a.co', 'http://127.0.0.1/a', 'not-a-url'],
    email: ['a@b.co', 'A@B.CO', 'user+tag@sub.example.com', 'Ka@b.co', 'Ka@b.co', 'ſa@b.co', 'a@K.co', 'é@b.co', '👍@b.co', '٣@b.co', 'a@b.co\u0085', 'a@b.co\ufeff', 'bad@', 'nope'],
    hostname: ['example.com', 'EXAMPLE.COM', 'a-b.example', 'K.co', 'ſ.co', 'é.co', '👍.co', '-bad.com', 'bad..com'],
    ipv4: ['127.0.0.1', '255.255.255.0', '256.0.0.1', '1.2.3', '١٢٧.٠.٠.١'],
    ipv6: ['::1', '2001:db8::1', '2001:db8:::1', 'bad'],
    uuid: ['550e8400-e29b-41d4-a716-446655440000', 'URN:UUID:550e8400-e29b-41d4-a716-446655440000', 'ſrn:uuid:550e8400-e29b-41d4-a716-446655440000', 'urn:uuid:550e8400-e29b-41d4-a716-446655440000', 'not-a-uuid'],
    'json-pointer': ['/a/b~0c~1d', '/é/👍/K/ſ', '', 'no-slash', '/bad~2'],
    'json-pointer-uri-fragment': ['#/a/b%20c', '#/K', '#/ſ', '#/é', '#/👍', '#', 'a/b'],
    'relative-json-pointer': ['0', '1/a/b', '0#', '٣/a', '/a'],
    byte: ['aGVsbG8=', '', 'aGVsbG8=\u0085', 'aGVsbG8=\ufeff', 'not base64!'],
    int32: [0, 2147483647, -2147483648, 2147483648, 1.5, '123'],
    int64: [0, 2147483648, 1.5, '123'],
    float: [1.5, 'str'],
    double: [1.5, 'str'],
    password: ['secret', 123],
    binary: ['abc', 123],
    'unknown-custom-format': ['anything', 123],
  };
  for (const [fmt, vals] of Object.entries(formatSamples)) {
    add(`format-${fmt}`, { format: fmt }, vals);
  }
  // Extra 1.0 spelling parity (raw JSON preserves 1.0 distinct from 1 in serde_json).
  cases.push({
    name: 'raw-float-spelling-int',
    schema: { type: 'integer' },
    values: [1, 1.5],
    rawInputs: ['1.0', '0.0', '-0.0', '2.0'],
  });
  cases.push({
    name: 'raw-float-spelling-const',
    schema: { const: { a: 1, b: [1, 2] } },
    values: [{ a: 1, b: [1, 2] }],
    rawInputs: ['{"a":1.0,"b":[1.0,2.0]}'],
  });
  cases.push({
    name: 'raw-float-spelling-unique',
    schema: { type: 'array', uniqueItems: true },
    values: [[1, 2]],
    rawInputs: ['[1,1.0]', '[1.0,2.0]', '[0,-0.0]'],
  });
  cases.push({
    name: 'defs-with-defaults',
    schema: {
      $defs: {
        leaf: { type: 'object', properties: { tag: { type: 'string', default: 'd' }, n: { type: 'integer', default: 1 } } },
        node: { type: 'object', properties: { child: { $ref: '#/$defs/leaf', default: {} }, ok: { type: 'boolean', default: true } } },
      },
      $ref: '#/$defs/node',
    },
    values: [{}, { child: {} }, { child: { tag: 'x', n: 2 }, ok: false }],
  });

  add('array-full', {
    type: 'array',
    minItems: 1,
    maxItems: 4,
    prefixItems: [{ type: 'string' }, { type: 'integer' }],
    items: { type: 'boolean' },
    uniqueItems: true,
  }, [[], ['a'], ['a', 1, true, false], ['a', 1, true, true], [1, 'x'], ['a', 1, true, false, true]]);
  add('items-false', { type: 'array', prefixItems: [{ type: 'number' }], items: false }, [[1], [1, 2], []]);
  add('unique-scalar-1-vs-1.0', { type: 'array', items: { type: 'number' }, uniqueItems: true }, [[1, 2, 1.0], [1, 2, 3], [0, -0]]);
  add('unique-deep', { type: 'array', uniqueItems: true }, [[{ a: 1, b: 2 }, { b: 2, a: 1 }], [{ a: 1 }, { a: 2 }], [1, '1']]);
  add('contains-basic', { type: 'array', contains: { type: 'number' } }, [[], ['a'], [1], ['a', 2]]);
  add('contains-min-max', { type: 'array', contains: { type: 'number' }, minContains: 2, maxContains: 3 }, [[1], ['a', 1], [1, 2], [1, 2, 3], ['a', 1, 2, 3, 4], ['a', 'b']]);
  add('contains-min-0', { type: 'array', contains: { type: 'number' }, minContains: 0, maxContains: 1 }, [[], [1], [1, 2]]);
  add('contains-false', { type: 'array', contains: false }, [[], [1]]);
  add('contains-order', { type: 'array', minItems: 2, contains: { type: 'number' }, uniqueItems: true }, [['a', 'a']]);
  add('contains-no-defaults', { type: 'array', contains: { type: 'object', properties: { a: { default: 1 } } } }, [[{}, {}]]);
  add('propertyNames-basic', { type: 'object', propertyNames: { minLength: 2, pattern: '^[a-z]+$' } }, [{}, { ok: 1 }, { a: 1, B: 2 }]);
  add('propertyNames-false', { type: 'object', propertyNames: false }, [{}, { a: 1 }]);
  add('propertyNames-nested', { propertyNames: { anyOf: [{ minLength: 3 }, { pattern: '^_' }] } }, [{ a: 1 }, { _x: 1, abc: 2 }]);
  add('propertyNames-memo', {
    $defs: {
      e: {
        type: 'object',
        propertyNames: { minLength: 2 },
        properties: { arg: { $ref: '#/$defs/e' } },
        anyOf: [{ properties: { arg: { $ref: '#/$defs/e' } } }],
      },
    },
    $ref: '#/$defs/e',
  }, [{ arg: { ok: 1 } }, { a: 1, arg: { b: 2 } }]);
  add('dependentSchemas-basic', {
    type: 'object',
    dependentSchemas: { a: { required: ['b'], properties: { b: { type: 'number', default: 5 } } } },
  }, [{}, { a: 1 }, { a: 1, b: 'x' }]);
  add('dependencies-mixed-order', {
    type: 'object',
    dependencies: { s1: { required: ['r1'], properties: { d1: { default: 1 } } }, a1: ['m1'], s2: { required: ['r2'] }, a2: ['m2'] },
  }, [{}, { s1: 1, a1: 1, s2: 1, a2: 1 }]);
  add('object-all-deps-order', {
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
  }, [{ a: 1, x: 1 }]);
  add('nullable-single', { type: 'string', nullable: true, minLength: 2 }, [null, 'ab', 'a', 123]);
  add('nullable-enum', { type: 'string', enum: ['a', 'b'], nullable: true }, [null, 'a', 'c', 1]);
  add('nullable-multi', { type: ['string', 'integer'], nullable: true, minLength: 2, format: 'email' }, [null, 'a', 'a@b.co', 5, true]);
  add('nullable-obj', { type: 'object', required: ['x'], nullable: true }, [null, {}, { x: 1 }, 5]);
  add('nullable-obj-prefix-order', { type: 'object', nullable: true, prefixItems: [{ type: 'object' }] }, [[5], null, [{}], 5]);
  add('nullable-str-allof-order', { type: 'string', nullable: true, allOf: [{ minLength: 3 }] }, [null, 'ab', 'abc', 5]);
  add('contains-early-exit-max', { type: 'array', contains: { type: 'number' }, minContains: 1, maxContains: 1 }, [[1, 'a', 2, 'b'], ['a', 1, 'b', 2, 'c']]);
  add('contains-early-exit-min0-max1', { type: 'array', contains: { type: 'number' }, minContains: 0, maxContains: 1 }, [['a', 1, 'b', 2, 'c'], []]);
  add('contains-impossible', { type: 'array', contains: { type: 'number' }, minContains: 3, maxContains: 1 }, [[], ['a', 'b'], [1, 2, 3]]);
  add('contains-early-exit-min1', { type: 'array', contains: { type: 'number' }, minContains: 1 }, [[1, 'a', 'b']]);
  add('nullable-false', { type: 'string', nullable: false }, [null, 'a']);
  add('regress-lookahead', { type: 'string', pattern: '^(?=.*\\d)(?=.*[a-z])[a-z\\d]{3,8}$' }, ['ab1', 'abc', '123', 'ab1cdefgh', 5]);
  add('regress-lookbehind', { type: 'string', pattern: '(?<=foo)bar|(?<!foo)baz' }, ['foobar', 'xbar', 'baz', 'foobaz']);
  add('regress-backref-012-fix', { type: 'string', pattern: '(?<!\\d)(?<g>a|b)?\\1\\k<g>' }, ['', 'a', 'ab', '0', '0ab', 'aa']);
  add('regress-backref-num', { type: 'string', pattern: '^(a|b)\\1$' }, ['aa', 'bb', 'ab', 'a']);
  add('regress-unicode-prop', { type: 'string', pattern: '^\\p{L}+$' }, ['café', 'αβγ', 'abc1', '']);
  add('regress-named-empty-cls', { type: 'string', pattern: '^(?<g>a|b)[^]$' }, ['ax', 'b\n', 'a', 'cx']);
  add('regress-pat-props', { type: 'object', patternProperties: { '^(?=.*x)[a-z]+$': { type: 'integer' } } }, [{ ax: 1, ab: 'ok' }, { ax: 'bad' }]);
  add('format-regex', { type: 'string', format: 'regex' }, ['^https://example.com/private.*$', 'a\\Z', '(', '\\\\Z', '[a-z]+', 123]);
  add('anchor-basic', { $defs: { x: { $anchor: 'x', type: 'string' } }, $ref: '#x' }, [1, 'ok']);
  add('anchor-chained', { $defs: { a: { $anchor: 'a1', $ref: '#b1' }, b: { $anchor: 'b1', type: 'integer' } }, $ref: '#a1' }, ['no', 3]);
  add('anchor-recursive', { $defs: { node: { $anchor: 'n', type: 'object', properties: { v: { type: 'integer' }, next: { $ref: '#n' } } } }, $ref: '#n' }, [{ v: 1, next: { v: 2 } }, { v: 1, next: { v: 'x' } }]);
  add('anchor-defaults', { $defs: { d: { $anchor: 'defA', type: 'object', properties: { x: { default: 7 } } } }, $ref: '#defA' }, [{}]);

  add('object-full', {
    type: 'object',
    minProperties: 1,
    maxProperties: 4,
    required: ['a'],
    dependentRequired: { a: ['b'] },
    properties: {
      a: { type: 'string', default: 'hi' },
      b: { type: 'integer', default: 2 },
      nested: { type: 'object', default: { k: [] } },
    },
    patternProperties: { '^x': { type: 'string' }, 'y$': { type: 'number' } },
    additionalProperties: { type: 'boolean' },
  }, [{}, { a: null }, { a: 'ok', b: 1, xy: 1, z: true }, { a: 'ok', b: 1, z: 'bad' }]);
  add('object-addl-false', {
    type: 'object',
    properties: { a: { type: 'string' } },
    additionalProperties: false,
  }, [{ a: 'ok' }, { a: 'ok', extra: 1 }]);
  add('object-hard-keys', {
    type: 'object',
    properties: {
      'a"b': { type: 'string', default: 'q' },
      'a\\b': { type: 'string', default: 'bs' },
      'a/b~c': { type: 'integer' },
      '{{x}}': { type: 'boolean', default: true },
      '{% if %}': { type: 'string' },
      '{# c #}': { type: 'string' },
      '👍': { type: 'string', default: 'ok' },
    },
    required: ['a/b~c'],
  }, [{}, { 'a/b~c': 1 }, { 'a/b~c': 'bad' }]);

  // Combinators & filling $ref defaults (zz-if / zz-if2 / zz-def own subset)
  const defs = {
    L: { type: 'integer' },
    A: { type: 'object', properties: { x: { $ref: '#/$defs/L' } } },
    B: { type: 'object', properties: { x: { $ref: '#/$defs/L' }, port: { default: 80 } } },
  };
  add('anyOf-runs-all', { $defs: defs, anyOf: [{ $ref: '#/$defs/A' }, { $ref: '#/$defs/B' }] }, [{}, { x: 1 }, { x: 'no' }, 5]);
  add('oneOf-stops-at-2', { $defs: defs, oneOf: [{}, {}, { $ref: '#/$defs/B' }] }, [{}, { x: 1 }, { x: 'no' }]);
  add('oneOf-ref-defaults', { $defs: defs, oneOf: [{ $ref: '#/$defs/A' }, { $ref: '#/$defs/B' }] }, [{}, { x: 1 }]);
  add('allOf-defaults', { allOf: [{ type: 'object', properties: { p: { default: 7 } } }, { type: 'object', required: ['q'] }] }, [{}, { q: 1 }]);
  add('if-then-else', {
    type: 'object',
    if: { properties: { kind: { const: 'a' } }, required: ['kind'] },
    then: { properties: { a: { type: 'integer', default: 1 } }, required: ['a'] },
    else: { properties: { b: { type: 'string', default: 'x' } }, required: ['b'] },
  }, [{ kind: 'a' }, { kind: 'b' }, { kind: 'a', a: 'bad' }]);
  add('not-rule', { not: { type: 'string' } }, [1, 'no', null]);
  add('false-in-then', { if: { type: 'number' }, then: false }, [1, 'ok']);

  return cases;
}

function buildRandomSchemas(count = 200) {
  const KEYS = ['a', 'b', 'c', 'x/y', 'z~ %'];
  const TYPES = ['string', 'number', 'integer', 'boolean', 'null', 'array', 'object'];
  let seed = 61201;
  const R = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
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

  const sch = (d) => {
    if (ch(0.05)) return ch(0.5);
    const s = {};
    if (ch(0.75)) s.type = ch(0.8) ? pick(TYPES) : [...new Set([pick(TYPES), pick(TYPES)])];
    if (ch(0.08)) s.enum = [...new Map(Array.from({ length: 3 }, () => val(1)).map((v) => [JSON.stringify(v), v])).values()];
    if (ch(0.05)) s.const = val(1);
    if (ch(0.12)) s.maximum = pick([1, 2, 3]);
    if (ch(0.12)) s.minimum = pick([0, 1, 2]);
    if (ch(0.08)) s.multipleOf = pick([2, 0.5, 0.1]);
    if (ch(0.12)) s.maxLength = pick([1, 2]);
    if (ch(0.12)) s.minLength = pick([1, 2]);
    if (ch(0.08)) s.pattern = pick(['^a', 'b$', '^\\d+$']);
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
      if (ch(0.08)) s.anyOf = Array.from({ length: 1 + Math.floor(R() * 3) }, () => sch(d - 1));
      if (ch(0.08)) s.oneOf = Array.from({ length: 1 + Math.floor(R() * 3) }, () => sch(d - 1));
      if (ch(0.08)) s.allOf = Array.from({ length: 1 + Math.floor(R() * 3) }, () => sch(d - 1));
      if (ch(0.06)) s.not = sch(d - 1);
      if (ch(0.08)) {
        s.if = sch(d - 1);
        if (ch(0.7)) s.then = sch(d - 1);
        if (ch(0.5)) s.else = sch(d - 1);
      }
    }
    return s;
  };

  const out = [];
  let tries = 0;
  while (out.length < count && tries < count * 5) {
    tries++;
    const schema = sch(2);
    if (decide({ schema, runtime: 'rust' }).mode !== 'own') continue;
    if (decide({ schema, runtime: 'bun' }).mode !== 'own') continue;
    const values = Array.from({ length: 6 }, () => val(2));
    out.push({ name: `rand-${out.length}`, schema, values });
  }
  return out;
}

function buildRandomRegexCases(count = 150) {
  let seed = 61202;
  const R = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
  const pick = (a) => a[Math.floor(R() * a.length)];
  const pieces = [
    'a', 'b', '0', '-', '+', '~', '.', '\\d', '\\D', '\\w', '\\W', '\\s', '\\S',
    '[a-c]', '[a-c-e]', '[ --~]', '[+--a]', '[\\w-]', '[\\-a]', '[[a&~-]', '[^a-c]',
    '[]', '[^]', '(|a)', '(a|b)', '(?:ab)', '\\/\\v\\f\\0',
  ];
  const quants = ['', '', '', '?', '+', '*', '{2}', '{1,3}', '{2}?'];
  const alphabet = ['-', '~', '+', 'a', 'b', '0', '9', '[', '&', ']', ' ', '\n', '\r', '\u0085', '\u2028', '\u2029', '\ufeff', '٣', 'é', '👍'];
  const strings = ['', ...alphabet];
  for (let i = 0; i < 16; i++) {
    const len = 1 + Math.floor(R() * 4);
    let s = '';
    for (let k = 0; k < len; k++) s += pick(alphabet);
    strings.push(s);
  }

  const out = [];
  let attempts = 0;
  while (out.length < count && attempts < count * 20) {
    attempts++;
    const n = 1 + Math.floor(R() * 3);
    let pat = R() < 0.5 ? '^' : '';
    for (let k = 0; k < n; k++) {
      let piece = pick(pieces);
      if (R() < 0.25) piece = `(${piece})`;
      pat += piece + pick(quants);
    }
    if (R() < 0.5) pat += '$';
    let re;
    try { re = new RegExp(pat, 'u'); } catch { continue; }
    const tr = translateJsRegexToRust(pat);
    if (!tr.ok) continue;
    const expected = strings.map((s) => re.test(s));
    out.push({ jsPat: pat, rustPat: tr.pattern, expected });
  }
  return { strings, cases: out };
}

function buildHardRegressCases(count = 300) {
  let seed = 6122026;
  const R = () => { seed = (seed + 0x6d2b79f5) >>> 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const pick = (a) => a[Math.floor(R() * a.length)];
  const atoms = [
    'a', 'b', '0', '_', 'é', 'ſ', 'K', '٣', '👍', '.',
    '\\d', '\\D', '\\w', '\\W', '\\s', '\\S', '\\b', '\\B',
    '[a-z]', '[^a-z]', '[]', '[^]', '\\p{L}', '\\P{Number}',
    '(?=a)', '(?!a)', '(?<=a)', '(?<!\\d)', '(a)', '(a|b)', '(?:a|b)', '(?<g>a|b)',
  ];
  const quants = ['', '', '', '?', '*', '+', '{1,2}', '{0,2}', '*?', '+?'];
  const strings = ['', 'a', 'b', 'ab', 'ba', 'aa', 'a1_b', '123', '   ', 'café', 'é', 'ſ', 'K', '٣', '👍', 'a\nb', 'a\u2028b', 'a\u00a0b', 'αβγ', '00', 'hello world'];
  const patterns = [];
  const seen = new Set();
  const tryAdd = (pat) => {
    if (seen.has(pat)) return;
    try { new RegExp(pat, 'u'); seen.add(pat); patterns.push(pat); } catch {}
  };
  ['(?<!\\d)(?<g>a|b)?\\1\\k<g>', '(a)?b\\1', '^(?:(a)|b)+\\1$', '(?<=a|bbb)x', '(?<n>a+)b\\k<n>', '\\p{L}+', '[]', '[^]'].forEach(tryAdd);
  let tries = 0;
  while (patterns.length < count && tries < 5000) {
    tries++;
    const parts = [];
    const len = 1 + Math.floor(R() * 3);
    let caps = 0;
    let hasNamed = false;
    for (let i = 0; i < len; i++) {
      let atom = pick(atoms);
      if (atom === '(?<g>a|b)') {
        if (hasNamed) atom = '(a|b)';
        else { hasNamed = true; caps++; }
      } else if (atom === '(a)' || atom === '(a|b)') caps++;
      const isAssert = (atom.startsWith('(?') && !atom.startsWith('(?:') && !atom.startsWith('(?<g>')) || atom === '\\b' || atom === '\\B';
      parts.push(atom + (isAssert ? '' : pick(quants)));
    }
    if (caps > 0 && R() < 0.35) parts.push('\\1');
    if (hasNamed && R() < 0.35) parts.push('\\k<g>');
    tryAdd(pick(['', '', '^']) + parts.join('') + pick(['', '', '$']));
  }
  const cases = patterns.map((pat) => {
    const re = new RegExp(pat, 'u');
    return { jsPat: pat, expected: strings.map((s) => re.test(s)) };
  });
  return { strings, cases };
}

describe('Rust own validator single-crate parity (#612)', () => {
  test('deterministic table + 200 random schemas + 150 random regexes + 300 hard regress regexes match Bun in one crate', async () => {
    const allCases = [...buildDeterministicTable(), ...buildRandomSchemas(200)];
    const { strings: rxStrings, cases: rxCases } = buildRandomRegexCases(150);
    const { strings: rgStrings, cases: rgCases } = buildHardRegressCases(300);
    expect(rxCases.length).toBeGreaterThanOrEqual(100);
    expect(rgCases.length).toBe(300);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-612-rust-parity-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, 'Cargo.toml'),
        `[package]
name = "parity_612"
version = "0.1.0"
edition = "2021"

[dependencies]
serde = "1"
serde_json = { version = "1", features = ["preserve_order", "float_roundtrip", "unbounded_depth"] }
regex = "1"
regress = "0.12"
`
      );

      const modLines = [];
      const callLines = [];
      for (let idx = 0; idx < allCases.length; idx++) {
        const c = allCases[idx];
        const bunFn = await compileBunOwn(c.schema);
        const rustMod = await renderRustOwnModule(c.schema);
        modLines.push(`mod case_${idx} {\n    use serde_json::Value;\n    use super::{escape_text, format_name_token};\n${rustMod}\n    pub fn run(v: &mut Value) -> Result<(), String> { validate_input_value(v) }\n}`);

        for (let vi = 0; vi < c.values.length; vi++) {
          const input = c.values[vi];
          const bunCopy = structuredClone(input);
          const ok = bunFn(bunCopy);
          const errText = ok ? '' : formatBunErrors(bunFn.errors, bunCopy);
          const filledJson = JSON.stringify(bunCopy);
          callLines.push(`    check_case(${rustStringLit(`${c.name}[${vi}]`)}, ${rustStringLit(JSON.stringify(input))}, ${ok}, ${rustStringLit(errText)}, ${rustStringLit(filledJson)}, case_${idx}::run, &mut failures);`);
        }
        if (Array.isArray(c.rawInputs)) {
          for (let ri = 0; ri < c.rawInputs.length; ri++) {
            const raw = c.rawInputs[ri];
            const parsed = JSON.parse(raw);
            const ok = bunFn(parsed);
            const errText = ok ? '' : formatBunErrors(bunFn.errors, parsed);
            const filledJson = JSON.stringify(parsed);
            callLines.push(`    check_case(${rustStringLit(`${c.name}[raw:${ri}]`)}, ${rustStringLit(raw)}, ${ok}, ${rustStringLit(errText)}, ${rustStringLit(filledJson)}, case_${idx}::run, &mut failures);`);
          }
        }
      }

      // Memoized 100-deep recursive oneOf expression cases (none / branch1 / branch2 defaults).
      const makeExprSchema = (withDefault) => {
        const branch = (op, extra = {}) => ({
          type: 'object',
          required: ['op'],
          properties: { op: { const: op }, arg: { $ref: '#/$defs/e' }, ...extra },
        });
        // Wrap branches in $defs so they are filling $ref targets (matching Ajv's useDefaults: true).
        return {
          $defs: {
            b1: withDefault === 'branch1'
              ? branch('not', { tag: { type: 'string', default: 'x' } })
              : branch('not'),
            b2: withDefault === 'branch2'
              ? branch('neg', { tag: { type: 'string', default: 'x' } })
              : branch('neg'),
            e: {
              oneOf: [{ $ref: '#/$defs/b1' }, { $ref: '#/$defs/b2' }],
            },
          },
          $ref: '#/$defs/e',
        };
      };
      const buildChain = (depth, leaf) => {
        let cur = leaf;
        for (let i = 0; i < depth; i++) cur = { op: 'neg', arg: cur };
        return cur;
      };
      const memoCalls = [];
      for (const mode of ['none', 'branch1', 'branch2']) {
        const schema = makeExprSchema(mode);
        const modIdx = `memo_${mode}`;
        const rustMod = await renderRustOwnModule(schema);
        modLines.push(`mod ${modIdx} {\n    use serde_json::Value;\n    use super::{escape_text, format_name_token};\n${rustMod}\n    pub fn run(v: &mut Value) -> Result<(), String> { validate_input_value(v) }\n    pub fn raw_count(v: &mut Value) -> usize { __fnet_validate_own::validate_input_errors(v).len() }\n}`);
        const okJson = JSON.stringify(buildChain(100, { op: 'neg' }));
        const badJson = JSON.stringify(buildChain(100, { op: 'bad' }));
        memoCalls.push(`    check_memo(${rustStringLit(`memo-${mode}-ok`)}, ${rustStringLit(okJson)}, true, ${mode !== 'none'}, ${modIdx}::run, ${modIdx}::raw_count, &mut failures);`);
        memoCalls.push(`    check_memo(${rustStringLit(`memo-${mode}-bad`)}, ${rustStringLit(badJson)}, false, ${mode !== 'none'}, ${modIdx}::run, ${modIdx}::raw_count, &mut failures);`);
      }

      // Full zz-deep shape table: 100 deep, good and bad, comparing verdict and exact error count vs Bun.
      const eRef = { $ref: '#/$defs/e' };
      const P = (x) => ({ properties: { arg: x } });
      const deepShapes = [
        ['oneOf_two', { oneOf: [{ required: ['op'], ...P(eRef) }, { required: ['zz'], ...P(eRef) }] }, 'arg'],
        ['props_anyOf1', { ...P(eRef), anyOf: [P(eRef)] }, 'arg'],
        ['props_not', { ...P(eRef), not: { required: ['no'], ...P(eRef) } }, 'arg'],
        ['props_allOf1', { ...P(eRef), allOf: [P(eRef)] }, 'arg'],
        ['props_refBase', { ...P(eRef), $ref: '#/$defs/b' }, 'arg'],
        ['anyOf1_oneOf1', { anyOf: [P(eRef)], oneOf: [P(eRef)] }, 'arg'],
        ['if_props', { ...P(eRef), if: P(eRef), then: { type: 'object' } }, 'arg'],
        ['not_not_allOf', { allOf: [{ not: { required: ['no'], ...P(eRef) } }, { not: { required: ['no'], ...P(eRef) } }] }, 'arg'],
        ['allOf_two', { allOf: [P(eRef), P(eRef)] }, 'arg'],
        ['props_patProps', { ...P(eRef), patternProperties: { '^a': eRef } }, 'arg'],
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
        const bunFn = await compileBunOwn(s);
        const rustMod = await renderRustOwnModule(s);
        const modName = `deep_${name.toLowerCase()}`;
        modLines.push(`mod ${modName} {\n    use serde_json::Value;\n    use super::{escape_text, format_name_token};\n${rustMod}\n    pub fn run(v: &mut Value) -> Result<(), String> { validate_input_value(v) }\n    pub fn raw_count(v: &mut Value) -> usize { __fnet_validate_own::validate_input_errors(v).len() }\n}`);
        for (const bad of [false, true]) {
          let v = bad ? 5 : { op: 1 };
          for (let i = 0; i < 100; i++) v = how === 'kids' ? { kids: [v] } : { op: 1, arg: v };
          const ok = bunFn(structuredClone(v));
          const errCount = ok ? 0 : bunFn.errors.length;
          memoCalls.push(`    check_deep(${rustStringLit(`${name}-${bad ? 'bad' : 'ok'}`)}, ${rustStringLit(JSON.stringify(v))}, ${ok}, ${errCount}, ${modName}::run, ${modName}::raw_count, &mut failures);`);
        }
      }

      // then/else on an already-full (1,000) memoized error list agrees between Bun and Rust.
      const ifFullSchema = {
        $defs: {
          e: { allOf: [P(eRef), P(eRef)] },
        },
        allOf: [
          { $ref: '#/$defs/e' },
          { if: { type: 'object' }, then: { $ref: '#/$defs/e' } },
        ],
      };
      {
        const bunFn = await compileBunOwn(ifFullSchema);
        const rustMod = await renderRustOwnModule(ifFullSchema);
        modLines.push(`mod deep_if_full {\n    use serde_json::Value;\n    use super::{escape_text, format_name_token};\n${rustMod}\n    pub fn run(v: &mut Value) -> Result<(), String> { validate_input_value(v) }\n    pub fn raw_count(v: &mut Value) -> usize { __fnet_validate_own::validate_input_errors(v).len() }\n}`);
        let v = 5;
        for (let i = 0; i < 20; i++) v = { arg: v };
        const ok = bunFn(structuredClone(v));
        const errCount = ok ? 0 : bunFn.errors.length;
        memoCalls.push(`    check_deep("if-full-list", ${rustStringLit(JSON.stringify(v))}, ${ok}, ${errCount}, deep_if_full::run, deep_if_full::raw_count, &mut failures);`);
      }

      // 1,000 branch-error cap check (1,500 wrong items -> 1,001 errors).
      const capSchema = { anyOf: [{ type: 'array', items: { type: 'string' } }] };
      const capMod = await renderRustOwnModule(capSchema);
      modLines.push(`mod cap_any {\n    use serde_json::Value;\n    use super::{escape_text, format_name_token};\n${capMod}\n    pub fn run(v: &mut Value) -> Result<(), String> { validate_input_value(v) }\n    pub fn raw_count(v: &mut Value) -> usize { __fnet_validate_own::validate_input_errors(v).len() }\n}`);
      const capInput = JSON.stringify(new Array(1500).fill(1));
      memoCalls.push(`    check_err_cap("cap-any-1500", ${rustStringLit(capInput)}, 1001, cap_any::raw_count, &mut failures);`);

      // Shared lines fixture (both flags and pipeline modes) against rendered Rust format_own_errors.
      const linesMod = await renderRustOwnModule({ type: 'object' });
      modLines.push(`mod lines_fixture_mod {\n    use serde_json::Value;\n    use std::borrow::Cow;\n    use super::{escape_text, format_name_token};\n${linesMod}\n    pub fn fmt(errs: Vec<__fnet_validate_own::OwnErr>, flags_mode: bool, value_json: Option<&str>) -> String {\n        let items: Vec<__fnet_validate_own::ErrItem> = errs.into_iter().map(std::rc::Rc::new).collect();\n        let val = value_json.map(|s| serde_json::from_str::<Value>(s).unwrap());\n        __fnet_validate_own::format_own_errors(&items, flags_mode, val.as_ref())\n    }\n    pub fn make_err(ip: &str, sp: &'static str, kind: __fnet_validate_own::ErrKind, phrase: &'static str, extra_prop: Option<String>, pn: Option<String>) -> __fnet_validate_own::OwnErr {\n        __fnet_validate_own::OwnErr {\n            instance_path: ip.to_string(),\n            schema_path: sp,\n            kind,\n            phrase,\n            extra_prop: extra_prop.map(Cow::Owned),\n            property_name: pn,\n        }\n    }\n}`);
      const makeRustErrKind = (f) => {
        const p = f.params || {};
        if (f.keyword === 'if') return { kind: 'lines_fixture_mod::__fnet_validate_own::ErrKind::If', phrase: '""', extraProp: null };
        if (f.keyword === 'contains') return { kind: 'lines_fixture_mod::__fnet_validate_own::ErrKind::Contains', phrase: rustStringLit(describeFault(f, 'pipeline')), extraProp: null };
        if (f.keyword === 'propertyNames') return { kind: 'lines_fixture_mod::__fnet_validate_own::ErrKind::PropertyNames', phrase: '"has an invalid property name"', extraProp: p.propertyName ?? null, isPropNameSummary: true };
        if (f.keyword === 'type') {
          const rawTypes = Array.isArray(p.type) ? p.type : [p.type];
          return { kind: `lines_fixture_mod::__fnet_validate_own::ErrKind::Type { allows_array: ${rawTypes.includes('array')} }`, phrase: rustStringLit(describeFault(f, 'pipeline')), extraProp: null };
        }
        if (f.keyword === 'const') return { kind: `lines_fixture_mod::__fnet_validate_own::ErrKind::Const(${rustStringLit(formatSchemaLiteral(p.allowedValue))})`, phrase: '""', extraProp: null };
        if (f.keyword === 'enum') {
          const vals = Array.isArray(p.allowedValues) ? p.allowedValues : [];
          return { kind: `lines_fixture_mod::__fnet_validate_own::ErrKind::Enum(std::borrow::Cow::Borrowed(&[${vals.map((v) => rustStringLit(formatSchemaLiteral(v))).join(', ')}]))`, phrase: '""', extraProp: null };
        }
        if (f.keyword === 'anyOf') return { kind: 'lines_fixture_mod::__fnet_validate_own::ErrKind::AnyOf', phrase: '"does not fit any of the allowed forms"', extraProp: null };
        if (f.keyword === 'oneOf') {
          const multi = Array.isArray(p.passingSchemas) && p.passingSchemas.length > 1;
          return { kind: `lines_fixture_mod::__fnet_validate_own::ErrKind::OneOf { multi_match: ${multi} }`, phrase: '""', extraProp: null };
        }
        if (f.keyword === 'uniqueItems') {
          const pair = typeof p.i === 'number' && typeof p.j === 'number' ? `Some((${p.i}, ${p.j}))` : 'None';
          return { kind: `lines_fixture_mod::__fnet_validate_own::ErrKind::UniqueItems(${pair})`, phrase: '"must not have duplicate items"', extraProp: null };
        }
        if (f.keyword === 'dependentRequired' || f.keyword === 'dependencies') {
          return { kind: `lines_fixture_mod::__fnet_validate_own::ErrKind::DependentRequired { trigger: ${rustStringLit(p.property ?? '')} }`, phrase: '""', extraProp: p.missingProperty ?? null };
        }
        if (f.keyword === 'required') return { kind: 'lines_fixture_mod::__fnet_validate_own::ErrKind::Other', phrase: '"is required"', extraProp: p.missingProperty ?? null };
        if (f.keyword === 'additionalProperties') return { kind: 'lines_fixture_mod::__fnet_validate_own::ErrKind::Other', phrase: '"is not known here"', extraProp: p.additionalProperty ?? null };
        return { kind: 'lines_fixture_mod::__fnet_validate_own::ErrKind::Other', phrase: rustStringLit(describeFault(f, 'pipeline')), extraProp: null };
      };
      const fixtureCalls = [];
      for (const c of LINES_FIXTURE.cases) {
        const valExpr = c.value !== undefined ? `Some(${rustStringLit(JSON.stringify(c.value))})` : 'None';
        const errsExpr = c.faults.map((f) => {
          const meta = makeRustErrKind(f);
          const epExpr = !meta.isPropNameSummary && meta.extraProp !== null && meta.extraProp !== undefined
            ? `Some(${rustStringLit(meta.extraProp)}.to_string())`
            : 'None';
          const pnVal = meta.isPropNameSummary ? meta.extraProp : f.propertyName;
          const pnExpr = pnVal !== undefined && pnVal !== null ? `Some(${rustStringLit(pnVal)}.to_string())` : 'None';
          return `lines_fixture_mod::make_err(${rustStringLit(f.instancePath || '')}, ${rustStringLit(f.schemaPath || '')}, ${meta.kind}, ${meta.phrase}, ${epExpr}, ${pnExpr})`;
        }).join(', ');
        const expFlags = c.flags.join('\n');
        const expPipe = c.pipeline.join('\n');
        fixtureCalls.push(`    { let got = lines_fixture_mod::fmt(vec![${errsExpr}], true, ${valExpr}); if got != ${rustStringLit(expFlags)} { failures.push(format!("LINES_FIXTURE_FLAGS {}: expected {:?}, got {:?}", ${rustStringLit(c.name)}, ${rustStringLit(expFlags)}, got)); } }`);
        fixtureCalls.push(`    { let got = lines_fixture_mod::fmt(vec![${errsExpr}], false, ${valExpr}); if got != ${rustStringLit(expPipe)} { failures.push(format!("LINES_FIXTURE_PIPE {}: expected {:?}, got {:?}", ${rustStringLit(c.name)}, ${rustStringLit(expPipe)}, got)); } }`);
      }

      // Untyped number table parity: Rust parse_yargs_number vs template/common/args-yargs.js parseYargsNumber.
      const numEdges = [
        '0', '-0', '1', '-5', '-012', '00', '007', '08', '0.5', '-0.5', '0e5',
        '.5', '-.5', '1.', '-1.', '5.', '+5', '+4912345678', '1e5', '1E5', '1e-5', '1e+5',
        '1e15', '1e16', '1e20', '1e30', '1e309', '0x0', '0x10', '0XFF',
        '0x' + '1'.repeat(40), '0x' + 'f'.repeat(20), '0x20000000000000',
        '9007199254740991', '-9007199254740991', '9007199254740992', '-9007199254740992', '9007199254740993',
        '1 ', ' 1', '1\t', 'NaN', 'Infinity', '-Infinity', '1_000', '', 'hello', '0x', '-0x10',
      ];
      const numCalls = numEdges.map((raw) => {
        const exp = parseYargsNumber(raw);
        const expExpr = typeof exp === 'number'
          ? `serde_json::from_str::<Value>(${rustStringLit(JSON.stringify(exp))}).unwrap()`
          : `Value::String(${rustStringLit(raw)}.to_string())`;
        return `    { let got = parse_yargs_number(${rustStringLit(raw)}).unwrap_or_else(|| Value::String(${rustStringLit(raw)}.to_string())); let exp = ${expExpr}; if !json_eq(&got, &exp) { failures.push(format!("YARGS_NUM {:?}: expected {exp}, got {got}", ${rustStringLit(raw)})); } }`;
      });

      const rxLines = rxCases.map((rc, i) => {
        const expBool = rc.expected.map((b) => (b ? 'true' : 'false')).join(',');
        return `    check_regex(${i}, ${rustStringLit(rc.jsPat)}, ${rustStringLit(rc.rustPat)}, &[${expBool}], &rx_strings, &mut failures);`;
      });
      const rgLines = rgCases.map((rc, i) => {
        const expBool = rc.expected.map((b) => (b ? 'true' : 'false')).join(',');
        return `    check_regress(${i}, ${rustStringLit(rc.jsPat)}, &[${expBool}], &rg_strings, &mut failures);`;
      });

      const mainRs = `use serde_json::Value;
use std::borrow::Cow;

${RUST_TEXT_SAFE}
${RUST_YARGS_NUM_FN}

${modLines.join('\n\n')}

fn json_eq(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Null, Value::Null) => true,
        (Value::Bool(x), Value::Bool(y)) => x == y,
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::String(x), Value::String(y)) => x == y,
        (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y.iter()).all(|(u, v)| json_eq(u, v)),
        (Value::Object(x), Value::Object(y)) => x.len() == y.len() && x.iter().all(|(k, v)| y.get(k).is_some_and(|w| json_eq(v, w))),
        _ => false,
    }
}

fn check_case(
    name: &str,
    input_json: &str,
    expected_ok: bool,
    expected_err: &str,
    expected_filled_json: &str,
    run: fn(&mut Value) -> Result<(), String>,
    failures: &mut Vec<String>,
) {
    let mut de = serde_json::Deserializer::from_str(input_json);
    de.disable_recursion_limit();
    let mut val: Value = serde::Deserialize::deserialize(&mut de).unwrap();
    let res = run(&mut val);
    let actual_ok = res.is_ok();
    if actual_ok != expected_ok {
        failures.push(format!("VERDICT {name}: expected {expected_ok}, got {actual_ok}, err={res:?}"));
        return;
    }
    if !expected_ok {
        let actual_err = res.unwrap_err();
        if actual_err != expected_err {
            failures.push(format!("ERROR {name}:\\nEXPECTED:\\n{expected_err}\\nACTUAL:\\n{actual_err}"));
        }
    }
    let expected_val: Value = serde_json::from_str(expected_filled_json).unwrap();
    if !json_eq(&val, &expected_val) {
        failures.push(format!("DEFAULTS {name}: expected {expected_filled_json}, got {}", val));
    }
}

fn check_regex(
    idx: usize,
    js_pat: &str,
    rust_pat: &str,
    expected: &[bool],
    strings: &[&str],
    failures: &mut Vec<String>,
) {
    let re = match regex::RegexBuilder::new(rust_pat).size_limit(32 * 1024 * 1024).build() {
        Ok(r) => r,
        Err(e) => {
            failures.push(format!("REGEX_COMPILE [{idx}] js={js_pat:?} rust={rust_pat:?}: {e}"));
            return;
        }
    };
    for (si, s) in strings.iter().enumerate() {
        let actual = re.is_match(s);
        if actual != expected[si] {
            failures.push(format!("REGEX_MATCH [{idx}] js={js_pat:?} rust={rust_pat:?} str={s:?}: expected {}, got {actual}", expected[si]));
        }
    }
}

fn check_regress(
    idx: usize,
    js_pat: &str,
    expected: &[bool],
    strings: &[&str],
    failures: &mut Vec<String>,
) {
    let re = match regress::Regex::with_flags(js_pat, "u") {
        Ok(r) => r,
        Err(e) => {
            failures.push(format!("REGRESS_COMPILE [{idx}] js={js_pat:?}: {e}"));
            return;
        }
    };
    for (si, s) in strings.iter().enumerate() {
        let actual = re.find(s).is_some();
        if actual != expected[si] {
            failures.push(format!("REGRESS_MATCH [{idx}] js={js_pat:?} str={s:?}: expected {}, got {actual}", expected[si]));
        }
    }
}

fn check_memo(
    name: &str,
    input_json: &str,
    expected_ok: bool,
    expect_tag: bool,
    run: fn(&mut Value) -> Result<(), String>,
    raw_count: fn(&mut Value) -> usize,
    failures: &mut Vec<String>,
) {
    let mut de = serde_json::Deserializer::from_str(input_json);
    de.disable_recursion_limit();
    let mut val: Value = serde::Deserialize::deserialize(&mut de).unwrap();
    let t0 = std::time::Instant::now();
    let res = run(&mut val);
    let elapsed_ms = t0.elapsed().as_millis();
    if elapsed_ms >= 1000 {
        failures.push(format!("MEMO_SLOW {name}: {elapsed_ms}ms >= 1000ms"));
    }
    if res.is_ok() != expected_ok {
        failures.push(format!("MEMO_VERDICT {name}: expected {expected_ok}, got {}", res.is_ok()));
    }
    if expect_tag && val.get("tag").and_then(|v| v.as_str()) != Some("x") {
        failures.push(format!("MEMO_DEFAULT {name}: missing root tag=x"));
    }
    if !expected_ok {
        let mut cval: Value = serde_json::from_str(input_json).unwrap();
        let count = raw_count(&mut cval);
        if count > 1001 {
            failures.push(format!("MEMO_CAP {name}: got {count} errors > 1001"));
        }
    }
}

fn check_deep(
    name: &str,
    input_json: &str,
    expected_ok: bool,
    expected_count: usize,
    run: fn(&mut Value) -> Result<(), String>,
    raw_count: fn(&mut Value) -> usize,
    failures: &mut Vec<String>,
) {
    let mut de = serde_json::Deserializer::from_str(input_json);
    de.disable_recursion_limit();
    let mut val: Value = serde::Deserialize::deserialize(&mut de).unwrap();
    let t0 = std::time::Instant::now();
    let res = run(&mut val);
    let elapsed_ms = t0.elapsed().as_millis();
    if elapsed_ms >= 1000 {
        failures.push(format!("DEEP_SLOW {name}: {elapsed_ms}ms >= 1000ms"));
    }
    if res.is_ok() != expected_ok {
        failures.push(format!("DEEP_VERDICT {name}: expected {expected_ok}, got {}", res.is_ok()));
        return;
    }
    let mut cde = serde_json::Deserializer::from_str(input_json);
    cde.disable_recursion_limit();
    let mut cval: Value = serde::Deserialize::deserialize(&mut cde).unwrap();
    let count = if expected_ok { 0 } else { raw_count(&mut cval) };
    if count != expected_count {
        failures.push(format!("DEEP_COUNT {name}: expected {expected_count}, got {count}"));
    }
    if count > 1001 {
        failures.push(format!("DEEP_CAP {name}: {count} > 1001"));
    }
}

fn check_err_cap(
    name: &str,
    input_json: &str,
    expected_count: usize,
    raw_count: fn(&mut Value) -> usize,
    failures: &mut Vec<String>,
) {
    let mut de = serde_json::Deserializer::from_str(input_json);
    de.disable_recursion_limit();
    let mut val: Value = serde::Deserialize::deserialize(&mut de).unwrap();
    let count = raw_count(&mut val);
    if count != expected_count {
        failures.push(format!("ERR_CAP {name}: expected {expected_count}, got {count}"));
    }
}

fn main() {
    let mut failures: Vec<String> = Vec::new();
    let _unused: Cow<'static, str> = Cow::Borrowed("");
${callLines.join('\n')}
${memoCalls.join('\n')}
${fixtureCalls.join('\n')}
${numCalls.join('\n')}
    let rx_strings: Vec<&str> = vec![${rxStrings.map(rustStringLit).join(', ')}];
${rxLines.join('\n')}
    let rg_strings: Vec<&str> = vec![${rgStrings.map(rustStringLit).join(', ')}];
${rgLines.join('\n')}
    if !failures.is_empty() {
        for f in failures.iter().take(40) {
            eprintln!("{f}");
        }
        eprintln!("TOTAL_FAILURES={}", failures.len());
        std::process::exit(1);
    }
    println!("PARITY_OK cases={} regexes={} regress={}", ${allCases.length}, ${rxCases.length}, ${rgCases.length});
}
`;
      fs.writeFileSync(path.join(tmpDir, 'src/main.rs'), mainRs);

      const out = execFileSync('cargo', ['run', '--quiet'], {
        cwd: tmpDir,
        encoding: 'utf8',
        timeout: 180_000,
      });
      expect(out.trim()).toMatch(/^PARITY_OK cases=\d+ regexes=\d+ regress=300$/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 240_000);
});
