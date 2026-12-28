/**
 * Step 3 self-check tests (#612):
 * 1. Exact disjoint keyword partition across all Ajv 2020-12 keywords (+ $anchor).
 * 2. Deterministic invalid meta-schema table + single-pass multi-fault collection with JSON Pointer paths.
 * 3. Seeded differential fuzzer comparing inspectSchema().invalid against Ajv 2020-12 validateSchema().
 */
import { describe, test, expect } from 'bun:test';
import Ajv from 'ajv/dist/2020.js';
import Ajv2019 from 'ajv/dist/2019.js';
import Ajv7 from 'ajv';
import addFormats from 'ajv-formats';
import { decide } from '../src/builder/schema/decide.js';
import { normalizeToDraft2020_12 } from '../src/builder/schema/normalize.js';
import { buildSchemaModel } from '../src/builder/schema/model.js';
import { buildBunSchemaView } from '../src/builder/runtimes/bun/schema-view.js';
import { buildRustMcpSchemaViews } from '../src/builder/runtimes/rust/schema-view.js';
import { createPartialEnv, compilePartialFile, renderTemplate } from '../src/builder/common/render-template.js';
import path from 'node:path';
import { checkToolSchemas } from '../src/builder/common/tool-schemas.js';
import {
  ANNOTATION_KEYWORDS,
  KNOWN_KEYWORDS,
  STRUCTURAL_KEYWORDS,
  UNCOVERED_KEYWORDS,
  inspectSchema,
} from '../src/builder/schema/read.js';

function createAjv() {
  const ajv = new Ajv({ allErrors: true, useDefaults: true, strict: false, logger: false });
  addFormats(ajv);
  return ajv;
}

describe('schema self-check (#612)', () => {
  test('Ajv 2020-12 keywords form an exact disjoint partition', () => {
    const ajv = createAjv();
    const sets = [
      ['KNOWN_KEYWORDS', KNOWN_KEYWORDS],
      ['STRUCTURAL_KEYWORDS', STRUCTURAL_KEYWORDS],
      ['ANNOTATION_KEYWORDS', ANNOTATION_KEYWORDS],
      ['UNCOVERED_KEYWORDS', UNCOVERED_KEYWORDS],
    ];
    for (let i = 0; i < sets.length; i++) {
      for (let j = i + 1; j < sets.length; j++) {
        const overlap = [...sets[i][1]].filter((kw) => sets[j][1].has(kw));
        expect(overlap, `${sets[i][0]} overlaps ${sets[j][0]}`).toEqual([]);
      }
    }
    const allOur = new Set([
      ...KNOWN_KEYWORDS,
      ...STRUCTURAL_KEYWORDS,
      ...ANNOTATION_KEYWORDS,
      ...UNCOVERED_KEYWORDS,
    ]);
    const ajvKeywords = Object.keys(ajv.RULES.keywords);
    const missing = ajvKeywords.filter((kw) => !allOur.has(kw));
    expect(missing).toEqual([]);

    // Unknown keywords are ignored under strict: false.
    expect(inspectSchema({ type: 'string', 'x-custom': 123, fooBar: { a: 1 } })).toEqual({
      ok: true,
      reasons: [],
      uncoveredLabels: [],
      invalid: false,
      faults: [],
    });
    expect(decide({ schema: { type: 'string', 'x-custom': 123 }, runtime: 'bun' })).toEqual({
      mode: 'own',
      reasons: [],
    });
  });

  test('catches all invalid meta-schema cases with JSON Pointer paths and collects every fault', () => {
    const invalidCases = [
      [{ type: ['string', 'string'] }, '/type', 'type'],
      [{ type: [] }, '/type', 'type'],
      [{ required: ['a', 'a'] }, '/required', 'required'],
      [{ dependentRequired: { a: ['b', 'b'] } }, '/dependentRequired/a', 'dependentRequired'],
      [{ dependencies: { a: ['b', 'b'] } }, '/dependencies/a', 'dependencies'],
      [{ dependencies: { a: 123 } }, '/dependencies/a', 'schema'],
      [{ minLength: 2.5 }, '/minLength', 'minLength'],
      [{ maxLength: 1.1 }, '/maxLength', 'maxLength'],
      [{ minItems: -1 }, '/minItems', 'minItems'],
      [{ maxItems: 3.7 }, '/maxItems', 'maxItems'],
      [{ minProperties: 0.5 }, '/minProperties', 'minProperties'],
      [{ maxProperties: '2' }, '/maxProperties', 'maxProperties'],
      [{ allOf: [] }, '/allOf', 'allOf'],
      [{ anyOf: [] }, '/anyOf', 'anyOf'],
      [{ oneOf: [] }, '/oneOf', 'oneOf'],
      [{ prefixItems: [] }, '/prefixItems', 'prefixItems'],
      [{ $defs: 123 }, '/$defs', '$defs'],
      [{ definitions: [] }, '/definitions', 'definitions'],
      [{ format: 123 }, '/format', 'format'],
      [{ title: 123 }, '/title', 'title'],
      [{ description: 123 }, '/description', 'description'],
      [{ $comment: 123 }, '/$comment', '$comment'],
      [{ examples: 'not-array' }, '/examples', 'examples'],
      [{ deprecated: 'yes' }, '/deprecated', 'deprecated'],
      [{ readOnly: 'yes' }, '/readOnly', 'readOnly'],
      [{ writeOnly: 'yes' }, '/writeOnly', 'writeOnly'],
      [{ contentEncoding: 123 }, '/contentEncoding', 'contentEncoding'],
      [{ contentMediaType: 123 }, '/contentMediaType', 'contentMediaType'],
      [{ contentSchema: 123 }, '/contentSchema', 'schema'],
      [{ $id: 123 }, '/$id', '$id'],
      [{ $id: 'http://example.com/a#frag' }, '/$id', '$id'],
      [{ $vocabulary: { 'https://example.com/v': 'yes' } }, '/$vocabulary/https:~1~1example.com~1v', '$vocabulary'],
      [{ enum: [] }, '/enum', 'enum'],
      [{ pattern: '(' }, '/pattern', 'pattern'],
      [{ patternProperties: { '(': {} } }, '/patternProperties/(', 'patternProperties'],
      [{ $defs: { a: { $anchor: '1bad' }, b: { $anchor: 'dup' }, c: { $anchor: 'dup' } } }, '/$defs/a/$anchor', '$anchor'],
      [{ nullable: true }, '/nullable', 'nullable'],
      [{ type: 'null', nullable: false }, '/nullable', 'nullable'],
    ];

    for (const [schema, expectedPath, expectedKeyword] of invalidCases) {
      const res = inspectSchema(schema);
      expect(res.ok, JSON.stringify(schema)).toBe(false);
      expect(res.invalid, JSON.stringify(schema)).toBe(true);
      expect(
        res.faults.some((f) => f.invalid && f.path === expectedPath && f.keyword === expectedKeyword),
        `${JSON.stringify(schema)} -> ${JSON.stringify(res.faults)}`
      ).toBe(true);
    }

    // Valid edge cases accepted by 2020-12 meta-schema.
    expect(inspectSchema({ $id: 'http://example.com/a#' }).ok).toBe(true);
    expect(inspectSchema({ contentSchema: { type: 'object' }, title: 'ok', examples: [1, 'a'] }).ok).toBe(true);

    // Multi-fault single-pass collection: does not stop at the first fault.
    const multi = inspectSchema({
      title: 99,
      minLength: 1.5,
      allOf: [],
      required: ['x', 'x'],
      properties: {
        age: { type: ['integer', 'integer'], examples: 'bad' },
      },
      $defs: {
        a: { $anchor: 'bad anchor' },
        b: { $anchor: 'same' },
        c: { $anchor: 'same' },
      },
    });
    expect(multi.invalid).toBe(true);
    const faultKeys = multi.faults.map((f) => `${f.path}:${f.keyword}`);
    expect(faultKeys).toContain('/title:title');
    expect(faultKeys).toContain('/minLength:minLength');
    expect(faultKeys).toContain('/allOf:allOf');
    expect(faultKeys).toContain('/required:required');
    expect(faultKeys).toContain('/properties/age/type:type');
    expect(faultKeys).toContain('/properties/age/examples:examples');
    expect(faultKeys).toContain('/$defs/a/$anchor:$anchor');
    expect(faultKeys).toContain('/$defs/c/$anchor:$anchor');
  });

  test('unused $defs ignore uncovered keywords, bad patterns, and unresolved $ref, but still enforce shape faults', () => {
    const unusedOk = inspectSchema({
      type: 'object',
      $defs: {
        unusedUncovered: { unevaluatedProperties: false },
        unusedPattern: { pattern: '(' },
        unusedRef: { $ref: '#/$defs/missing' },
        unusedExternal: { $ref: 'https://example.com/other.json' },
      },
    });
    expect(unusedOk.ok).toBe(true);
    expect(unusedOk.invalid).toBe(false);
    expect(unusedOk.faults).toEqual([]);

    // Once referenced from root, the same definition IS checked.
    const usedBad = inspectSchema({
      $ref: '#/$defs/unusedUncovered',
      $defs: {
        unusedUncovered: { unevaluatedProperties: false },
      },
    });
    expect(usedBad.ok).toBe(false);
    expect(usedBad.uncoveredLabels).toContain('"unevaluatedProperties"');

    // Plain meta-schema shape fault inside unused $defs is still invalid.
    const unusedBadShape = inspectSchema({
      type: 'object',
      $defs: {
        bad: { minLength: 'a' },
      },
    });
    expect(unusedBadShape.invalid).toBe(true);
    expect(unusedBadShape.faults.some((f) => f.path === '/$defs/bad/minLength' && f.keyword === 'minLength')).toBe(true);
  });

  test('differential fuzzer: 300 mutations agree with Ajv 2020-12 validateSchema', () => {
    const ajv = createAjv();
    let seed = 61203;
    const R = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
    const pick = (a) => a[Math.floor(R() * a.length)];

    const mutations = [
      () => ({ type: pick(['string', 'integer', 'bogus', ['string', 'number'], ['string', 'string'], [], 123]) }),
      () => ({ enum: pick([[], [1, 2], 'not-arr', [null]]) }),
      () => ({ minLength: pick([0, 2, -1, 2.5, '2', null]) }),
      () => ({ maxLength: pick([0, 5, -2, 1.2, false]) }),
      () => ({ minItems: pick([0, 1, -1, 0.5, {}]) }),
      () => ({ maxItems: pick([0, 3, -1, 2.1, 'x']) }),
      () => ({ minProperties: pick([0, 1, -1, 1.5]) }),
      () => ({ maxProperties: pick([0, 2, -3, 2.5]) }),
      () => ({ minContains: pick([0, 1, -1, 1.5]) }),
      () => ({ maxContains: pick([0, 2, -1, 1.5]) }),
      () => ({ multipleOf: pick([0.5, 2, 0, -1, '2']) }),
      () => ({ maximum: pick([0, 10, -5, '10', null]) }),
      () => ({ minimum: pick([0, 10, -5, true]) }),
      () => ({ exclusiveMinimum: pick([0, 1, '1']) }),
      () => ({ exclusiveMaximum: pick([0, 1, []]) }),
      () => ({ required: pick([[], ['a'], ['a', 'a'], [1], 'a']) }),
      () => ({ uniqueItems: pick([true, false, 'yes', 1]) }),
      () => ({ format: pick(['email', 'date', 'unknown-fmt', 123, null]) }),
      () => ({ title: pick(['hi', 123, false]) }),
      () => ({ description: pick(['desc', 42, []]) }),
      () => ({ $comment: pick(['note', 7, {}]) }),
      () => ({ examples: pick([[], [1, 2], 'nope', {}]) }),
      () => ({ deprecated: pick([true, false, 'yes', 0]) }),
      () => ({ readOnly: pick([true, false, 1]) }),
      () => ({ writeOnly: pick([true, false, 'no']) }),
      () => ({ contentEncoding: pick(['base64', 123]) }),
      () => ({ contentMediaType: pick(['application/json', false]) }),
      () => ({ contentSchema: pick([{ type: 'object' }, true, 123, { minLength: 1.5 }]) }),
      () => ({ $vocabulary: pick([{ 'https://example.com/v': true }, { 'https://example.com/v': 'yes' }, 'bad']) }),
      () => ({ $id: pick(['https://example.com/s', 'https://example.com/s#', 'https://example.com/s#frag', 123]) }),
      () => ({ $defs: pick([{ a: { type: 'string' } }, { a: 123 }, 123, []]) }),
      () => ({ definitions: pick([{ a: { type: 'number' } }, 'bad']) }),
      () => ({ allOf: pick([[{ type: 'string' }], [], 'bad', [123]]) }),
      () => ({ anyOf: pick([[{ type: 'string' }], [], [false]]) }),
      () => ({ oneOf: pick([[{ type: 'string' }], [], [null]]) }),
      () => ({ prefixItems: pick([[{ type: 'string' }], [], [42]]) }),
      () => ({ properties: pick([{ a: { type: 'string' } }, { a: 123 }, []]) }),
      () => ({ dependentRequired: pick([{ a: ['b'] }, { a: ['b', 'b'] }, { a: [1] }, 123]) }),
      () => ({ dependentSchemas: pick([{ a: { type: 'object' } }, { a: 123 }, []]) }),
      () => ({ dependencies: pick([{ a: ['b'] }, { a: ['b', 'b'] }, { a: { required: ['b'] } }, { a: 123 }, []]) }),
      () => ({ pattern: pick(['^[a-z]+$', 'a\\Z', '(', 123]) }),
      () => ({ patternProperties: pick([{ '^a': { type: 'string' } }, { '(': {} }, 123]) }),
      () => ({ 'x-unknown-kw': pick([1, 'a', { nested: true }]) }),
    ];

    const isDocumentedStricter = (s) => {
      if (Object.hasOwn(s, 'enum') && Array.isArray(s.enum) && s.enum.length === 0) return true;
      if (Object.hasOwn(s, 'pattern') && typeof s.pattern === 'string') {
        try { new RegExp(s.pattern, 'u'); } catch { return true; }
      }
      if (Object.hasOwn(s, 'patternProperties') && s.patternProperties && typeof s.patternProperties === 'object' && !Array.isArray(s.patternProperties)) {
        for (const k of Object.keys(s.patternProperties)) {
          try { new RegExp(k, 'u'); } catch { return true; }
        }
      }
      return false;
    };

    for (let i = 0; i < 300; i++) {
      const schema = {};
      const parts = 1 + Math.floor(R() * 3);
      for (let p = 0; p < parts; p++) {
        Object.assign(schema, pick(mutations)());
      }
      // Optionally nest one mutation under properties.n
      if (R() < 0.25 && (!Object.hasOwn(schema, 'properties') || (schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)))) {
        const sub = pick(mutations)();
        if (!Object.hasOwn(sub, '$id')) {
          schema.properties = { ...(schema.properties || {}), n: sub };
        }
      }

      let ajvValid = false;
      try { ajvValid = Boolean(ajv.validateSchema(schema)); } catch { ajvValid = false; }
      const ours = inspectSchema(schema, { runtime: 'bun' });

      if (!ajvValid) {
        expect(ours.invalid, `missed invalid schema #${i}: ${JSON.stringify(schema)} -> ${JSON.stringify(ours)}`).toBe(true);
      } else if (!isDocumentedStricter(schema) && !(schema.properties?.n && isDocumentedStricter(schema.properties.n))) {
        expect(ours.invalid, `false positive invalid schema #${i}: ${JSON.stringify(schema)} -> ${JSON.stringify(ours)}`).toBe(false);
      }
    }
  });

  test('checkToolSchemas accepts MCP dialects (2020-12, 2019-09, draft-07, draft-06) and rejects invalid tool schemas', () => {
    const mkFeatures = (schema, { sdk = 2, enabled = true } = {}) => ({
      cli: { mcp: { enabled, sdk } },
      mcp_tools: [{ name: 't1', flow: 'f1', input: schema }],
    });

    for (const uri of [
      undefined,
      'https://json-schema.org/draft/2020-12/schema',
      'https://json-schema.org/draft/2019-09/schema',
      'http://json-schema.org/draft-07/schema#',
      'http://json-schema.org/draft-06/schema#',
    ]) {
      const schema = uri ? { $schema: uri, type: 'object', properties: { a: { type: 'string' } } } : { type: 'object' };
      expect(() => checkToolSchemas({ features: mkFeatures(schema), runtime: 'bun' })).not.toThrow();
      expect(() => checkToolSchemas({ features: mkFeatures(schema, { sdk: 1 }), runtime: 'rust' })).not.toThrow();
    }

    // Bun SDK v1 and MCP disabled skip checks.
    expect(() => checkToolSchemas({ features: mkFeatures({ pattern: '(' }, { sdk: 1 }), runtime: 'bun' })).not.toThrow();
    expect(() => checkToolSchemas({ features: mkFeatures({ pattern: '(' }, { enabled: false }), runtime: 'rust' })).not.toThrow();

    // Uncovered keywords (e.g. unevaluatedProperties, $dynamicRef) NOW throw in checkToolSchemas.
    expect(() => checkToolSchemas({ features: mkFeatures({ unevaluatedProperties: false }), runtime: 'bun' }))
      .toThrow(/tool 't1'.*unevaluatedProperties/);
    expect(() => checkToolSchemas({ features: mkFeatures({ $dynamicRef: '#x' }), runtime: 'rust' }))
      .toThrow(/tool 't1'.*\$dynamicRef/);

    // Unsupported dialect throws exact message.
    expect(() => checkToolSchemas({
      features: mkFeatures({ $schema: 'http://json-schema.org/draft-04/schema#' }),
      runtime: 'bun',
    })).toThrow(/tool 't1' \(flow 'f1'\).*a dialect the MCP SDK does not take \(2020-12, 2019-09, draft-07 or draft-06\)/);

    // Invalid schema throws with fault detail.
    expect(() => checkToolSchemas({ features: mkFeatures({ pattern: '(' }), runtime: 'bun' })).toThrow(/tool 't1'.*invalid pattern/);
    expect(() => checkToolSchemas({ features: mkFeatures({ $ref: '#/$defs/missing' }), runtime: 'rust' })).toThrow(/tool 't1'.*unresolved \$ref/);
    expect(() => checkToolSchemas({ features: mkFeatures({ minLength: 'bad' }), runtime: 'bun' })).toThrow(/tool 't1'.*minLength/);
  });

  test('normalizeToDraft2020_12 matches Ajv draft-07 and 2019-09 across tuples, $id anchors, $ref rewrites, and siblings', async () => {
    const bunTplDir = path.resolve(import.meta.dir, '../template/fnode/bun');
    const env = createPartialEnv([bunTplDir]);
    const tpl = compilePartialFile(path.join(bunTplDir, 'src/default/validate_input.js.njk'), env);
    const compileOwn = async (s) => {
      const sv = buildBunSchemaView({ schema: s, decision: { mode: 'own', reasons: [] }, model: buildSchemaModel(s) });
      const code = await renderTemplate(tpl, { schemaView: sv }, 'src/default/validate_input.js.njk');
      const js = code.replace(/^export const schema = /m, 'const schema = ').replace(/^export default function validate/m, 'return function validate');
      return new Function(js)();
    };

    const a7 = new Ajv7({ strict: false, validateSchema: false, allErrors: true });
    const a19 = new Ajv2019({ strict: false, validateSchema: false, allErrors: true });

    const cases = [
      ['draft-07 tuple', a7, { $schema: 'http://json-schema.org/draft-07/schema#', properties: { a: { items: [{ type: 'string' }], additionalItems: false } } }, [{ a: ['x'] }, { a: ['x', 1] }, { a: [1] }]],
      ['2019-09 tuple', a19, { $schema: 'https://json-schema.org/draft/2019-09/schema', properties: { a: { items: [{ type: 'string' }], additionalItems: false } } }, [{ a: ['x'] }, { a: ['x', 1] }, { a: [1] }]],
      ['draft-07 $id #a anchor', a7, { $schema: 'http://json-schema.org/draft-07/schema#', definitions: { x: { $id: '#a', type: 'string' } }, $ref: '#a' }, ['ok', 5]],
      ['draft-07 $ref /items/0 and /additionalItems', a7, { $schema: 'http://json-schema.org/draft-07/schema#', items: [{ type: 'string' }], additionalItems: { type: 'integer' }, properties: { x: { $ref: '#/items/0' }, y: { $ref: '#/additionalItems' } } }, [{ x: 'a', y: 1 }, { x: 1, y: 1 }, { x: 'a', y: 'no' }]],
      ['draft-07 additionalItems without array items', a7, { $schema: 'http://json-schema.org/draft-07/schema#', items: { type: 'string' }, additionalItems: false }, [['a', 'b'], ['a', 1]]],
      ['draft-07 ignores unknown 2020-12 prefixItems', a7, { $schema: 'http://json-schema.org/draft-07/schema#', prefixItems: [true], items: false }, [[1], []]],
      ['draft-07 ignores unknown dependentRequired', a7, { $schema: 'http://json-schema.org/draft-07/schema#', dependentRequired: { a: ['b'] } }, [{ a: 1 }]],
      ['draft-07 ignores unknown unevaluatedProperties', a7, { $schema: 'http://json-schema.org/draft-07/schema#', unevaluatedProperties: false }, [{ extra: 1 }]],
      ['draft-07 ignores unknown $anchor and still maps $id #a', a7, { $schema: 'http://json-schema.org/draft-07/schema#', definitions: { x: { $anchor: 'ignored', $id: '#a', type: 'string' } }, $ref: '#a' }, ['ok', 5]],
      ['2019-09 ignores unknown prefixItems', a19, { $schema: 'https://json-schema.org/draft/2019-09/schema', prefixItems: [true], items: false }, [[1], []]],
      ['draft-07 percent-encoded pointer #/definitions/a%20b/items/0', a7, { $schema: 'http://json-schema.org/draft-07/schema#', definitions: { 'a b': { items: [{ type: 'string' }] } }, properties: { x: { $ref: '#/definitions/a%20b/items/0' } } }, [{ x: 'ok' }, { x: 1 }]],
      ['draft-07 $ref with valid sibling type enforced', a7, { $schema: 'http://json-schema.org/draft-07/schema#', $defs: { x: { type: 'string' } }, $ref: '#/$defs/x', type: 'integer' }, ['ok', 5]],
    ];

    for (const [name, ajv, rawSchema, values] of cases) {
      const snapshot = JSON.stringify(rawSchema);
      const norm = normalizeToDraft2020_12(rawSchema);
      expect(norm.ok, name).toBe(true);
      expect(JSON.stringify(rawSchema), `${name} mutated`).toBe(snapshot);
      expect(inspectSchema(norm.schema).ok, name).toBe(true);

      const ajvFn = ajv.compile(rawSchema);
      const ownFn = await compileOwn(norm.schema);
      for (const v of values) {
        expect(ownFn(structuredClone(v)), `${name} ${JSON.stringify(v)}`).toBe(ajvFn(structuredClone(v)));
      }
    }

    // Invalid sibling beside $ref (type: 5) is rejected in draft-07 just like Ajv 8.
    const badSibling = { $schema: 'http://json-schema.org/draft-07/schema#', $defs: { x: { type: 'string' } }, $ref: '#/$defs/x', type: 5 };
    expect(() => a7.compile(badSibling)).toThrow();
    const normBad = normalizeToDraft2020_12(badSibling);
    expect(normBad.ok).toBe(true);
    expect(inspectSchema(normBad.schema).invalid).toBe(true);
  });

  test('buildSchemaModel({ useDefaults: false }) disables defaults including recursive $ref targets', async () => {
    const schema = {
      type: 'object',
      properties: {
        port: { type: 'integer', default: 80 },
        child: { $ref: '#' },
      },
      required: ['port'],
    };

    const withDefaults = buildSchemaModel(schema);
    const withoutDefaults = buildSchemaModel(schema, { useDefaults: false });

    const countDefaults = (model) => model.places.reduce(
      (n, place) => n + place.groups.reduce(
        (m, group) => m + group.rules.filter((r) => r.kind === 'defaults').length,
        0
      ),
      0
    );

    expect(countDefaults(withDefaults)).toBeGreaterThan(0);
    expect(countDefaults(withoutDefaults)).toBe(0);

    // Rust MCP schema view must also disable defaults so {} is rejected even when default: 80 exists.
    const rustMcp = buildRustMcpSchemaViews({
      mcpEnabled: true,
      mcpToolHasInputSchema: true,
      mcpToolInputSchemaJson: JSON.stringify(schema),
    });
    expect(rustMcp.validators).toHaveLength(1);
    const rustHasDefaults = rustMcp.validators[0].own.places.some(
      (place) => place.groups.some((group) => group.rules.some((r) => r.kind === 'defaults'))
    );
    expect(rustHasDefaults).toBe(false);

    // Bun own validator runtime check: default (useDefaults: true) accepts {} and fills port: 80,
    // whereas useDefaults: false rejects {}.
    const bunTplDir = path.resolve(import.meta.dir, '../template/fnode/bun');
    const env = createPartialEnv([bunTplDir]);
    const tpl = compilePartialFile(path.join(bunTplDir, 'src/default/validate_input.js.njk'), env);
    const compileModel = async (m) => {
      const sv = buildBunSchemaView({ schema, decision: { mode: 'own', reasons: [] }, model: m });
      const code = await renderTemplate(tpl, { schemaView: sv }, 'src/default/validate_input.js.njk');
      const js = code.replace(/^export const schema = /m, 'const schema = ').replace(/^export default function validate/m, 'return function validate');
      return new Function(js)();
    };

    const ownDefault = await compileModel(withDefaults);
    const d1 = {};
    expect(ownDefault(d1)).toBe(true);
    expect(d1.port).toBe(80);

    const ownNoDef = await compileModel(withoutDefaults);
    const d2 = {};
    expect(ownNoDef(d2)).toBe(false);
    expect(d2.port).toBeUndefined();
    expect(ownNoDef.errors[0].keyword).toBe('required');
  });
});
