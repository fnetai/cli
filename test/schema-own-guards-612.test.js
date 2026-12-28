/**
 * Section 8 guards & keyword-completeness tests for fnetai/cli#612 (Bun own validator).
 */
import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Ajv from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { decide } from '../src/builder/schema/decide.js';
import { hasUnsupportedRustRegex, inspectSchema, UNCOVERED_KEYWORDS } from '../src/builder/schema/read.js';
import { buildSchemaModel, RULE_KINDS } from '../src/builder/schema/model.js';
import { buildBunSchemaView, lowerBunSchemaModel } from '../src/builder/runtimes/bun/schema-view.js';
import { renderFromOverlay } from '../src/builder/common/render-template.js';
import { stripForbiddenForAjv } from './helpers/schema-ajv-parity.js';

const ROOT = path.resolve(import.meta.dir, '..');
const BUN_TPL_DIR = path.join(ROOT, 'template', 'fnode', 'bun');
const PLACE_TPL_PATH = path.join(BUN_TPL_DIR, 'src/default/validate/own/place.js.njk');
const RUST_PLACE_TPL_PATH = path.join(ROOT, 'template/fnode/rust/src/bin/cli/core/validate/own/place.rs.njk');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-612-own-'));
let modSeq = 0;

const COVERED_KEYWORDS = new Set([
  'type', 'nullable', 'enum', 'const',
  'maximum', 'minimum', 'exclusiveMaximum', 'exclusiveMinimum', 'multipleOf',
  'maxLength', 'minLength', 'pattern', 'format',
  'maxItems', 'minItems', 'uniqueItems', 'prefixItems', 'items', 'contains', 'minContains', 'maxContains',
  'maxProperties', 'minProperties', 'required', 'additionalProperties',
  'properties', 'patternProperties', 'propertyNames', 'dependentRequired', 'dependentSchemas', 'dependencies',
  'allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else', '$ref', '$anchor',
]);

const ANNOTATION_OR_NOOP_KEYWORDS = new Set([
  '$schema', '$id', '$comment', '$defs', 'definitions',
  'title', 'description', 'default', 'examples',
  'deprecated', 'readOnly', 'writeOnly', 'contentEncoding',
  'contentMediaType', 'contentSchema', '$vocabulary',
]);

async function renderOwnCode(schema, modelOverride) {
  const decision = modelOverride ? { mode: 'own', reasons: [] } : decide({ schema, runtime: 'bun' });
  const schemaView = buildBunSchemaView({ schema, decision, model: modelOverride });
  return renderFromOverlay({
    dirs: [BUN_TPL_DIR],
    file: 'src/default/validate_input.js.njk',
    context: { schemaView },
    name: 'src/default/validate_input.js.njk',
  });
}

async function loadOwnValidator(code) {
  const file = path.join(TMP_DIR, `v_${++modSeq}.mjs`);
  fs.writeFileSync(file, code, 'utf8');
  return import(pathToFileURL(file).href);
}

function compileInMemory(code) {
  const js = code
    .replace(/^export const schema = /m, 'const schema = ')
    .replace(/^export default function validate/m, 'return function validate');
  return new Function(js)();
}

function compileAjv(schema) {
  const ajv = new Ajv({ allErrors: true, useDefaults: true, strict: false, logger: false });
  addFormats(ajv);
  return ajv.compile(schema);
}

function ruleFingerprints(rule) {
  switch (rule.kind) {
    case 'ref':
      return [`fn_${rule.placeId}(`];
    case 'allOf':
      return rule.branchPlaceIds.map((id) => `fn_${id}(`);
    case 'prefixItems':
      return rule.items.map((it) => `fn_${it.placeId}(`);
    case 'items':
      return [`fn_${rule.placeId}(`];
    case 'contains':
      return [`fn_${rule.placeId}(`, JSON.stringify(rule.schemaPath)];
    case 'defaults':
      return rule.items.map((it) => JSON.stringify(it.key));
    case 'required':
      return rule.items.map((it) => JSON.stringify(it.key));
    case 'propertyNames':
      return [`fn_${rule.placeId}(`, JSON.stringify(rule.schemaPath)];
    case 'additionalPropertiesSchema':
      return [`fn_${rule.placeId}(`];
    case 'properties':
      return rule.items.map((it) => `fn_${it.placeId}(`);
    case 'patternProperties':
      return rule.items.map((it) => `fn_${it.placeId}(`);
    case 'dependentRequired':
      return rule.items.map((it) => JSON.stringify(it.key));
    case 'dependentSchemas':
      return rule.items.flatMap((it) => [JSON.stringify(it.key), `fn_${it.placeId}(`]);
    case 'ifThenElse':
      return [
        `fn_${rule.ifPlaceId}(`,
        ...(rule.thenPlaceId !== null ? [`fn_${rule.thenPlaceId}(`] : []),
        ...(rule.elsePlaceId !== null ? [`fn_${rule.elsePlaceId}(`] : []),
      ];
    case 'anyOf':
    case 'oneOf':
      return [JSON.stringify(rule.schemaPath), ...rule.branchPlaceIds.map((id) => `fn_${id}`)];
    default:
      return [JSON.stringify(rule.schemaPath), JSON.stringify(rule.keyword)];
  }
}

describe('schema own validator — Section 8 guards (#612)', () => {
  test('ajv.RULES completeness: every Ajv 2020-12 + ajv-formats keyword is accounted for', () => {
    const ajv = new Ajv({ allErrors: true, useDefaults: true, strict: false, logger: false });
    addFormats(ajv);
    const all = new Set([...Object.keys(ajv.RULES.all), ...Object.keys(ajv.RULES.keywords)]);
    const unknown = [];
    for (const kw of all) {
      if (!COVERED_KEYWORDS.has(kw) && !UNCOVERED_KEYWORDS.has(kw) && !ANNOTATION_OR_NOOP_KEYWORDS.has(kw)) {
        unknown.push(kw);
      }
    }
    expect(unknown).toEqual([]);
  });

  test('Guard 1: unknown rule kind fails closed in place.js.njk via unhandledKind', async () => {
    const model = buildSchemaModel({ type: 'string' });
    model.places[0].groups[0].rules.push({ kind: 'bogusRule' });
    const schemaView = {
      mode: 'own',
      library: null,
      own: lowerBunSchemaModel(model),
    };
    await expect(
      renderFromOverlay({
        dirs: [BUN_TPL_DIR],
        file: 'src/default/validate_input.js.njk',
        context: { schemaView },
        name: 'src/default/validate_input.js.njk',
      })
    ).rejects.toThrow(/Unknown key "unhandledKind"/);
  });

  test('Guard 2: RULE_KINDS matches Bun place.js.njk and Rust place.rs.njk dispatch arms exactly', () => {
    for (const tplPath of [PLACE_TPL_PATH, RUST_PLACE_TPL_PATH]) {
      const src = fs.readFileSync(tplPath, 'utf8').replace(/\{#[\s\S]*?#\}/g, '');
      const templateKinds = [...src.matchAll(/rule\.kind\s*==\s*'([^']+)'/g)].map((m) => m[1]);
      expect(templateKinds.length, tplPath).toBe(new Set(templateKinds).size);
      expect(new Set(templateKinds), tplPath).toEqual(new Set(RULE_KINDS));
      expect(src, tplPath).toContain('rule.unhandledKind');
    }
  });

  test('Guard 3: every rule in 100 random nested models appears in generated JS (no silent drop)', async () => {
    let seed = 42;
    const R = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const pick = (a) => a[Math.floor(R() * a.length)];
    const KEYS = ['a', 'b', 'x/y', 'z~ %'];
    const TYPES = ['string', 'number', 'integer', 'boolean', 'null', 'array', 'object'];

    const genSchema = (d) => {
      if (R() < 0.05) return R() < 0.5;
      const s = {};
      if (d > 0 && R() < 0.1) return { $ref: pick(['#/$defs/p', '#']) };
      if (R() < 0.7) s.type = R() < 0.8 ? pick(TYPES) : [...new Set([pick(TYPES), pick(TYPES)])];
      if (R() < 0.1) s.const = pick(['x', 1, { a: 1 }]);
      if (R() < 0.1) s.enum = ['x', 1, { a: 1 }];
      if (R() < 0.15) s.minimum = 0;
      if (R() < 0.15) s.multipleOf = 2;
      if (R() < 0.15) s.minLength = 1;
      if (R() < 0.15) s.pattern = '^a';
      if (R() < 0.15) s.format = pick(['email', 'int32']);
      if (R() < 0.15) s.minItems = 1;
      if (R() < 0.15) s.uniqueItems = true;
      if (R() < 0.2) s.required = ['a'];
      if (R() < 0.1) s.dependentRequired = { a: ['b'] };
      if (d > 0) {
        if (R() < 0.4) {
          s.properties = {};
          for (const k of KEYS) if (R() < 0.5) s.properties[k] = { ...genSchema(d - 1), ...(R() < 0.3 ? { default: 1 } : {}) };
        }
        if (R() < 0.2) s.additionalProperties = R() < 0.5 ? false : genSchema(d - 1);
        if (R() < 0.15) s.patternProperties = { '^[ab]': genSchema(d - 1) };
        if (R() < 0.25) s.items = R() < 0.15 ? false : genSchema(d - 1);
        if (R() < 0.15) s.prefixItems = [genSchema(d - 1)];
        if (R() < 0.15) s.allOf = [genSchema(d - 1)];
        if (R() < 0.15) s.anyOf = [genSchema(d - 1), genSchema(d - 1)];
        if (R() < 0.15) s.oneOf = [genSchema(d - 1), genSchema(d - 1)];
        if (R() < 0.1) s.not = genSchema(d - 1);
        if (R() < 0.15) {
          s.if = genSchema(d - 1);
          s.then = genSchema(d - 1);
          if (R() < 0.5) s.else = genSchema(d - 1);
        }
      }
      return s;
    };

    for (let i = 0; i < 100; i++) {
      const base = genSchema(2);
      const s = typeof base === 'object' ? { ...base, $defs: { p: genSchema(1) } } : base;
      if (decide({ schema: s, runtime: 'bun' }).mode !== 'own') continue;
      const model = buildSchemaModel(s);
      const code = await renderOwnCode(s, model);
      for (const place of model.places) {
        for (const group of place.groups) {
          for (const rule of group.rules) {
            for (const fp of ruleFingerprints(rule)) {
              expect(code, `missing ${fp} for ${rule.kind} in ${JSON.stringify(s)}`).toContain(fp);
            }
          }
        }
      }
    }
  });

  test('Guard 4: every rule kind refuses its bad value (or fills default), and removing it flips behavior', async () => {
    const cases = [
      { kind: 'falseSchema', schema: false, badValue: 'x' },
      { kind: 'type', schema: { type: 'string' }, badValue: 123, inElse: true },
      { kind: 'type', schema: { type: ['string', 'null'] }, badValue: 123 },
      { kind: 'ref', schema: { $defs: { s: { type: 'string' } }, $ref: '#/$defs/s' }, badValue: 123 },
      { kind: 'const', schema: { const: 'ok' }, badValue: 'no' },
      { kind: 'enum', schema: { enum: ['a', 'b'] }, badValue: 'c' },
      { kind: 'not', schema: { not: { type: 'string' } }, badValue: 'hi' },
      { kind: 'anyOf', schema: { anyOf: [{ type: 'string' }, { type: 'number' }] }, badValue: true },
      { kind: 'oneOf', schema: { oneOf: [{ type: 'string' }, { minLength: 1 }] }, badValue: 'a' },
      { kind: 'allOf', schema: { allOf: [{ type: 'string' }, { minLength: 3 }] }, badValue: 'hi' },
      { kind: 'ifThenElse', schema: { if: { type: 'string' }, then: { minLength: 3 } }, badValue: 'hi' },
      { kind: 'numberBound', schema: { minimum: 5 }, badValue: 3 },
      { kind: 'multipleOf', schema: { multipleOf: 2 }, badValue: 3 },
      { kind: 'stringLength', schema: { minLength: 3 }, badValue: 'hi' },
      { kind: 'pattern', schema: { pattern: '^ok' }, badValue: 'no' },
      { kind: 'format', schema: { format: 'email' }, badValue: 'bad' },
      { kind: 'arrayLength', schema: { minItems: 2 }, badValue: [1] },
      { kind: 'prefixItems', schema: { prefixItems: [{ type: 'string' }] }, badValue: [1] },
      { kind: 'itemsMax', schema: { prefixItems: [{ type: 'number' }], items: false }, badValue: [1, 2] },
      { kind: 'items', schema: { items: { type: 'number' } }, badValue: ['a'] },
      { kind: 'contains', schema: { contains: { type: 'number' } }, badValue: ['a'] },
      { kind: 'uniqueItems', schema: { uniqueItems: true }, badValue: [1, 1] },
      { kind: 'defaults', schema: { type: 'object', properties: { a: { default: 7 } } }, badValue: {}, isDefault: true },
      { kind: 'propertyCount', schema: { minProperties: 2 }, badValue: { a: 1 } },
      { kind: 'required', schema: { required: ['a'] }, badValue: {} },
      { kind: 'propertyNames', schema: { propertyNames: { minLength: 2 } }, badValue: { a: 1 } },
      { kind: 'additionalPropertiesFalse', schema: { additionalProperties: false }, badValue: { x: 1 } },
      { kind: 'additionalPropertiesSchema', schema: { additionalProperties: { type: 'number' } }, badValue: { x: 'a' } },
      { kind: 'properties', schema: { properties: { a: { type: 'number' } } }, badValue: { a: 'x' } },
      { kind: 'patternProperties', schema: { patternProperties: { '^x': { type: 'number' } } }, badValue: { x1: 'a' } },
      { kind: 'dependentRequired', schema: { dependentRequired: { a: ['b'] } }, badValue: { a: 1 } },
      { kind: 'dependentSchemas', schema: { dependentSchemas: { a: { required: ['b'] } } }, badValue: { a: 1 } },
    ];

    const coveredKinds = new Set();
    for (const { kind, schema, badValue, inElse, isDefault } of cases) {
      coveredKinds.add(kind);
      const model = buildSchemaModel(schema);
      const fn = compileInMemory(await renderOwnCode(schema, model));
      if (isDefault) {
        const d1 = structuredClone(badValue);
        expect(fn(d1)).toBe(true);
        expect(d1).toEqual({ a: 7 });
      } else {
        expect(fn(structuredClone(badValue)), `${kind} must refuse ${JSON.stringify(badValue)}`).toBe(false);
      }

      const mutated = buildSchemaModel(schema);
      let removed = false;
      for (const group of mutated.places[0].groups) {
        if (inElse && group.elseTypeError?.kind === kind) {
          group.elseTypeError = null;
          removed = true;
          break;
        }
        const idx = group.rules.findIndex((r) => r.kind === kind);
        if (idx >= 0) {
          group.rules.splice(idx, 1);
          removed = true;
          break;
        }
      }
      expect(removed, `could not remove ${kind} from model`).toBe(true);
      const mutatedFn = compileInMemory(await renderOwnCode(schema, mutated));
      if (isDefault) {
        const d2 = structuredClone(badValue);
        expect(mutatedFn(d2)).toBe(true);
        expect(d2).toEqual({});
      } else {
        expect(mutatedFn(structuredClone(badValue)), `removing ${kind} must accept ${JSON.stringify(badValue)}`).toBe(true);
      }
    }
    expect(coveredKinds).toEqual(new Set(RULE_KINDS));
  });

  test('Guard 5: hard-to-write strings, property names, __proto__, and colliding identifiers', async () => {
    const hardKeys = [
      'a"b',
      "a'b",
      'a\\b',
      '{{x}}',
      'a\nb\rc',
      'u\u2028\u2029',
      '`tick`',
      '${interp}',
      'a/b~c',
      'a b%',
      '__proto__',
      'constructor',
      'toString',
      'foo-bar',
      'foo_bar',
    ];
    const props = {};
    for (const k of hardKeys) {
      Object.defineProperty(props, k, {
        value: { type: 'string', default: k },
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    const schema = {
      type: 'object',
      properties: props,
      required: ['toString', 'constructor', '__proto__'],
    };
    expect(decide({ schema, runtime: 'bun' })).toEqual({ mode: 'own', reasons: [] });
    const mod = await loadOwnValidator(await renderOwnCode(schema));
    const input = {};
    expect(mod.default(input)).toBe(true);
    for (const k of hardKeys) {
      expect(Object.hasOwn(input, k), `default missing for ${JSON.stringify(k)}`).toBe(true);
      expect(input[k]).toBe(k);
    }
    expect(Object.hasOwn(mod.schema.properties, '__proto__')).toBe(true);

    const bad = {};
    Object.defineProperty(bad, 'a/b~c', { value: 42, enumerable: true, writable: true, configurable: true });
    expect(mod.default(bad)).toBe(false);
    expect(mod.default.errors.some((e) => e.instancePath === '/a~1b~0c')).toBe(true);
  });
});

describe('schema reader & Rust regex detection (#612)', () => {
  test('hasUnsupportedRustRegex detects lookaround and backreferences outside character classes', () => {
    expect(hasUnsupportedRustRegex('^foo[a-z]+$')).toBe(false);
    expect(hasUnsupportedRustRegex('[(?=a)]')).toBe(false);
    expect(hasUnsupportedRustRegex('\\(?!a\\)')).toBe(false);
    expect(hasUnsupportedRustRegex('(?=a)b')).toBe(true);
    expect(hasUnsupportedRustRegex('(?!a)b')).toBe(true);
    expect(hasUnsupportedRustRegex('(?<=a)b')).toBe(true);
    expect(hasUnsupportedRustRegex('(?<!a)b')).toBe(true);
    expect(hasUnsupportedRustRegex('(a)\\1')).toBe(true);
    expect(hasUnsupportedRustRegex('(?<x>a)\\k<x>')).toBe(true);
    expect(hasUnsupportedRustRegex('[\\1]')).toBe(false);
  });

  test('inspectSchema catches draft-07 $schema, bad patterns, array items, and $ref targets', () => {
    expect(inspectSchema({ $schema: 'http://json-schema.org/draft-07/schema#', type: 'string' }).ok).toBe(false);
    expect(inspectSchema({ pattern: '(' }).ok).toBe(false);
    expect(inspectSchema({ items: [{ type: 'string' }] }).ok).toBe(false);
    expect(inspectSchema({ properties: { x: { unevaluatedProperties: false } } }).ok).toBe(false);
    expect(inspectSchema({ components: { X: { unevaluatedProperties: false } }, $ref: '#/components/X' }).ok).toBe(false);
    expect(inspectSchema({ pattern: '(?=a)' }, { runtime: 'bun' }).ok).toBe(true);
    expect(inspectSchema({ pattern: '(?=a)' }, { runtime: 'rust' }).ok).toBe(true);
    expect(inspectSchema({ pattern: '(a)\\1' }, { runtime: 'rust' }).ok).toBe(true);
    expect(inspectSchema({ $ref: '#/$defs/missing' }).ok).toBe(false);
  });
});

describe('schema own validator — scalar Ajv parity (#612)', () => {
  test('boolean schemas input: true and input: false build and export schema cleanly', async () => {
    const modTrue = await loadOwnValidator(await renderOwnCode(true));
    expect(modTrue.schema).toBe(true);
    expect(modTrue.default(123)).toBe(true);
    expect(modTrue.default.errors).toBe(null);

    const modFalse = await loadOwnValidator(await renderOwnCode(false));
    expect(modFalse.schema).toBe(false);
    expect(modFalse.default(123)).toBe(false);
    expect(modFalse.default.errors).toEqual([
      { instancePath: '', schemaPath: '#/false schema', keyword: 'false schema', params: {}, message: 'boolean schema is false' },
    ]);
  });

  test('multipleOf accepts exact decimal OR Ajv float division (never refuses what Ajv accepts)', async () => {
    const fn01 = compileInMemory(await renderOwnCode({ multipleOf: 0.1 }));
    expect(fn01(0.3)).toBe(true);
    expect(fn01(1.1)).toBe(true);
    expect(fn01(15.700000000000001)).toBe(true);
    expect(fn01(0)).toBe(true);
    expect(fn01(1e300)).toBe(true);
    expect(fn01(0.35)).toBe(false);
    expect(fn01(NaN)).toBe(false);
    expect(fn01(Infinity)).toBe(false);

    const fn001 = compileInMemory(await renderOwnCode({ multipleOf: 0.01 }));
    expect(fn001(0.07)).toBe(true);
    expect(fn001(19.99)).toBe(true);
    expect(fn001(4.35)).toBe(true);
    expect(fn001(4.355)).toBe(false);
  });

  test('all ajv-formats fullFormats + unknown format match Ajv', async () => {
    const samples = {
      date: ['2024-02-29', '2023-02-29', '2024-13-01', 'bad', 123],
      time: ['12:30:00Z', '23:59:60Z', '12:30:00', '25:00:00Z', 'bad'],
      'date-time': ['2024-02-29T12:30:00Z', '2024-02-29 12:30:00+02:00', '2023-02-29T12:30:00Z', '2024-02-29T12:30:00'],
      'iso-time': ['12:30:00', '12:30:00Z', '99:00:00'],
      'iso-date-time': ['2024-02-29T12:30:00', '2024-02-29 12:30:00Z', 'bad'],
      duration: ['P1Y2M3DT4H5M6S', 'P2W', 'P', 'bad'],
      uri: ['https://example.com/a?b=1#c', 'urn:isbn:0451450523', 'not a uri', 'foo'],
      'uri-reference': ['/a/b', '../x', 'https://a.b', 'http://bad host'],
      'uri-template': ['https://example.com/{id}', '{+path}/here', '{bad'],
      url: ['https://example.com/x', 'http://127.0.0.1/a', 'not-a-url'],
      email: ['a@b.co', 'user+tag@sub.example.com', 'bad@', 'nope'],
      hostname: ['example.com', 'a-b.example', '-bad.com', 'bad..com'],
      ipv4: ['127.0.0.1', '255.255.255.0', '256.0.0.1', '1.2.3'],
      ipv6: ['::1', '2001:db8::1', '2001:db8:::1', 'bad'],
      regex: ['^[a-z]+$', '(', 'a\\Z'],
      uuid: ['550e8400-e29b-41d4-a716-446655440000', 'urn:uuid:550e8400-e29b-41d4-a716-446655440000', 'not-a-uuid'],
      'json-pointer': ['/a/b~0c~1d', '', 'no-slash', '/bad~2'],
      'json-pointer-uri-fragment': ['#/a/b%20c', '#', 'a/b'],
      'relative-json-pointer': ['0', '1/a/b', '0#', '/a'],
      byte: ['aGVsbG8=', '', 'not base64!'],
      int32: [0, 2147483647, -2147483648, 2147483648, 1.5, '123'],
      int64: [0, 2147483648, 1.5, '123'],
      float: [1.5, 'str'],
      double: [1.5, 'str'],
      password: ['secret', 123],
      binary: ['abc', 123],
      'unknown-custom-format': ['anything', 123],
    };

    for (const [fmt, vals] of Object.entries(samples)) {
      const schema = { format: fmt };
      const ajv = compileAjv(schema);
      const own = compileInMemory(await renderOwnCode(schema));
      for (const v of vals) {
        expect(own(v), `format=${fmt} value=${JSON.stringify(v)}`).toBe(ajv(v));
        expect(JSON.stringify(stripForbiddenForAjv(own.errors)), `format=${fmt} errors for ${JSON.stringify(v)}`).toBe(JSON.stringify(ajv.errors));
      }
    }
  });
});
