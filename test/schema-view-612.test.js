import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import Ajv from 'ajv/dist/2020.js';
import { _ } from 'ajv/dist/compile/codegen/index.js';
import standaloneCode from 'ajv/dist/standalone/index.js';
import addFormats from 'ajv-formats';
import { decide } from '../src/builder/schema/decide.js';
import { buildBunSchemaView, rewriteAjvRuntimeRequires } from '../src/builder/runtimes/bun/schema-view.js';
import { buildRustSchemaView } from '../src/builder/runtimes/rust/schema-view.js';
import { resolveRustSchemaDecision } from '../src/builder/runtimes/rust/api/template-context.js';
import {
  createPartialEnv,
  renderFromOverlay,
  renderPartialFile,
  sealStrictViews,
} from '../src/builder/common/render-template.js';

const ROOT = path.resolve(import.meta.dir, '..');
const BUN_TPL_DIR = path.join(ROOT, 'template', 'fnode', 'bun');
const RUST_TPL_DIR = path.join(ROOT, 'template', 'fnode', 'rust');
const RUST_VALIDATE_DIR = path.join(RUST_TPL_DIR, 'src', 'bin', 'cli', 'core', 'validate');

function legacyBunValidateCode(schema) {
  const ajv = new Ajv({
    allErrors: true,
    useDefaults: true,
    formats: {},
    strict: false,
    code: {
      esm: true,
      lines: true,
      optimize: false,
      source: true,
      formats: _`__ajvFormats`,
    },
  });
  addFormats(ajv);
  const validate = ajv.compile(schema);
  const validateCode = rewriteAjvRuntimeRequires(standaloneCode(ajv, validate));
  const formatsImport = validateCode.includes('__ajvFormats')
    ? `import * as __ajvFormatsMod from 'ajv-formats/dist/formats.js';\nconst __ajvFormats = __ajvFormatsMod.fullFormats || __ajvFormatsMod.default?.fullFormats;\n`
    : '';
  return formatsImport + validateCode + '\nexport { schema31 as schema };';
}

function collectTemplateKeys(files, rootName, { exclude = [] } = {}) {
  const excluded = new Set(exclude);
  const keys = new Set();
  const re = new RegExp(`\\b${rootName}\\.([A-Za-z_][A-Za-z0-9_]*)`, 'g');
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8').replace(/\{#[\s\S]*?#\}/g, '');
    for (const m of src.matchAll(re)) {
      if (!excluded.has(m[1])) keys.add(m[1]);
    }
  }
  return keys;
}

function collectNestedTemplateKeys(files, prefix) {
  const keys = new Set();
  const re = new RegExp(`\\b${prefix}\\.([A-Za-z_][A-Za-z0-9_]*)`, 'g');
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8').replace(/\{#[\s\S]*?#\}/g, '');
    for (const m of src.matchAll(re)) keys.add(m[1]);
  }
  return keys;
}

describe('schemaView contract (#612 commit 1)', () => {
  test('decide({ schema, runtime }) routes covered Bun schemas to own and keeps Rust/uncovered/invalid on library', () => {
    expect(decide({ schema: { type: 'string', minLength: 1 }, runtime: 'bun' })).toEqual({ mode: 'own', reasons: [] });
    expect(decide({ schema: { type: 'object', properties: { a: { type: 'string' } } }, runtime: 'bun' })).toEqual({ mode: 'own', reasons: [] });
    expect(decide({ schema: true, runtime: 'bun' })).toEqual({ mode: 'own', reasons: [] });
    expect(decide({ schema: false, runtime: 'bun' })).toEqual({ mode: 'own', reasons: [] });

    const uncoveredBun = decide({ schema: { unevaluatedProperties: false }, runtime: 'bun' });
    expect(uncoveredBun.mode).toBe('library');
    expect(uncoveredBun.reasons.some((r) => r.includes('unevaluatedProperties'))).toBe(true);

    const refUncovered = decide({ schema: { components: { X: { unevaluatedProperties: false } }, $ref: '#/components/X' }, runtime: 'bun' });
    expect(refUncovered.mode).toBe('library');
    expect(refUncovered.reasons.some((r) => r.includes('unevaluatedProperties'))).toBe(true);

    expect(decide({ schema: { formatMinimum: '2020-01-01', format: 'date' }, runtime: 'bun' }).mode).toBe('library');
    expect(decide({ schema: { $async: true, type: 'string' }, runtime: 'bun' }).mode).toBe('library');
    expect(decide({ schema: { minLength: 2.5 }, runtime: 'bun' }).mode).toBe('library');
    expect(decide({ schema: { enum: [] }, runtime: 'bun' }).mode).toBe('library');
    expect(decide({ schema: { allOf: [] }, runtime: 'bun' }).mode).toBe('library');

    expect(decide({ schema: { type: 'object' }, runtime: 'rust' })).toEqual({
      mode: 'own',
      reasons: [],
    });
    expect(decide({ schema: true, runtime: 'rust' })).toEqual({
      mode: 'own',
      reasons: [],
    });
    expect(decide({ schema: false, runtime: 'rust' })).toEqual({
      mode: 'own',
      reasons: [],
    });
    const rustContains = decide({ schema: { unevaluatedProperties: false }, runtime: 'rust' });
    expect(rustContains.mode).toBe('library');
    expect(rustContains.notice).toContain('input: is checked with jsonschema');
  });

  test('resolveRustSchemaDecision reads only atom.doc.input and throws on invalid schema', () => {
    expect(resolveRustSchemaDecision({ doc: { features: { rust: { validateInput: false } } } })).toEqual({
      mode: 'none',
      reasons: [],
    });
    expect(resolveRustSchemaDecision({ doc: { input: { type: 'object' }, features: { rust: { validateInput: true } } } })).toEqual({
      mode: 'own',
      reasons: [],
    });
    expect(resolveRustSchemaDecision({ doc: { input: true, features: { rust: { validateInput: true } } } })).toEqual({
      mode: 'own',
      reasons: [],
    });
    expect(resolveRustSchemaDecision({ doc: { input: false, features: { rust: { validateInput: true } } } })).toEqual({
      mode: 'own',
      reasons: [],
    });

    for (const badInput of [undefined, null, [], 'not-a-schema', 42]) {
      const atom = {
        doc: {
          input: badInput,
          features: { rust: { validateInput: true, inputSchemaJson: '{"type":"object"}' } },
        },
      };
      expect(() => resolveRustSchemaDecision(atom)).toThrow(/atom\.doc\.input/);
    }
  });

  test('Bun schemaView has fixed keys, no undefined values, does not mutate schema, and seals strictly', () => {
    const libSchema = {
      type: 'object',
      unevaluatedProperties: false,
      properties: { name: { type: 'string', minLength: 1 } },
      required: ['name'],
    };
    const snapshot = JSON.stringify(libSchema);
    const view = buildBunSchemaView({ schema: libSchema, decision: decide({ schema: libSchema, runtime: 'bun' }) });

    expect(JSON.stringify(libSchema)).toBe(snapshot);
    expect(Object.keys(view).sort()).toEqual(['library', 'mode', 'own']);
    expect(view.mode).toBe('library');
    expect(view.own).toBe(null);
    expect(Object.keys(view.library).sort()).toEqual(['code', 'needsFormats']);
    for (const v of Object.values(view)) expect(v).not.toBeUndefined();
    for (const v of Object.values(view.library)) expect(v).not.toBeUndefined();

    const ownView = buildBunSchemaView({ schema: { type: 'string', minLength: 1 }, decision: { mode: 'own', reasons: [] } });
    expect(Object.keys(ownView).sort()).toEqual(['library', 'mode', 'own']);
    expect(ownView.mode).toBe('own');
    expect(ownView.library).toBe(null);
    expect(Object.keys(ownView.own).sort()).toEqual(['consts', 'helpers', 'places', 'regexes', 'rootFn', 'schemaExpr']);

    const sealed = sealStrictViews({ schemaView: view }, 'validate_input.js.njk');
    expect(() => sealed.schemaView.unknownKey).toThrow(/Unknown key "unknownKey"/);
    expect(() => sealed.schemaView.library.nope).toThrow(/Unknown key "nope"/);

    const bunFiles = [
      path.join(BUN_TPL_DIR, 'src/default/validate_input.js.njk'),
      path.join(BUN_TPL_DIR, 'src/default/validate/library.js.njk'),
      path.join(BUN_TPL_DIR, 'src/default/validate/own/index.js.njk'),
    ];
    expect(collectTemplateKeys(bunFiles, 'schemaView', { exclude: ['unhandledMode'] })).toEqual(new Set(Object.keys(view)));
    expect(collectNestedTemplateKeys(bunFiles, 'schemaView\\.library')).toEqual(new Set(Object.keys(view.library)));
    expect(collectNestedTemplateKeys(bunFiles, 'schemaView\\.own')).toEqual(new Set(Object.keys(ownView.own)));
    expect(fs.readFileSync(bunFiles[0], 'utf8')).toContain('schemaView.unhandledMode');
  });

  test('Rust schemaView has fixed keys, no undefined values, seals strictly, and matches validate templates bidirectionally', () => {
    const noneView = buildRustSchemaView({ inputSchemaJson: null, decision: { mode: 'none', reasons: [] }, mcpNeedsValidation: false });
    expect(noneView).toEqual({ mode: 'none', needsFormats: false, library: null, own: null });

    const mcpOnlyView = buildRustSchemaView({ inputSchemaJson: null, decision: { mode: 'none', reasons: [] }, mcpNeedsValidation: true });
    expect(mcpOnlyView).toEqual({ mode: 'none', needsFormats: true, library: null, own: null });

    const libView = buildRustSchemaView({ inputSchemaJson: '{"type":"object"}', decision: { mode: 'library', reasons: [] }, mcpNeedsValidation: false });
    expect(libView).toEqual({ mode: 'library', needsFormats: true, library: { inputSchemaJson: '{"type":"object"}' }, own: null });
    for (const v of Object.values(libView)) expect(v).not.toBeUndefined();
    for (const v of Object.values(libView.library)) expect(v).not.toBeUndefined();

    const ownView = buildRustSchemaView({ schema: { type: 'object', required: ['a'] }, decision: { mode: 'own', reasons: [] }, mcpNeedsValidation: false });
    expect(ownView.mode).toBe('own');
    expect(ownView.needsFormats).toBe(false);
    expect(ownView.library).toBe(null);
    expect(Object.keys(ownView)).toEqual(['mode', 'needsFormats', 'library', 'own']);

    const sealed = sealStrictViews({ schemaView: libView }, 'cli/core/validate/index.rs.njk');
    expect(() => sealed.schemaView.unknownKey).toThrow(/Unknown key "unknownKey"/);
    expect(() => sealed.schemaView.library.nope).toThrow(/Unknown key "nope"/);

    const rustFiles = [
      path.join(RUST_VALIDATE_DIR, 'index.rs.njk'),
      path.join(RUST_VALIDATE_DIR, 'formats.rs.njk'),
      path.join(RUST_VALIDATE_DIR, 'library/defaults.rs.njk'),
      path.join(RUST_VALIDATE_DIR, 'library/validator.rs.njk'),
      path.join(RUST_VALIDATE_DIR, 'own/index.rs.njk'),
    ];
    expect(collectTemplateKeys(rustFiles, 'schemaView', { exclude: ['unhandledMode'] })).toEqual(new Set(Object.keys(libView)));
    expect(collectNestedTemplateKeys(rustFiles, 'schemaView\\.library')).toEqual(new Set(Object.keys(libView.library)));
    expect(collectNestedTemplateKeys(rustFiles, 'schemaView\\.own')).toEqual(
      new Set(Object.keys(ownView.own).filter((k) => k !== 'needsRegex' && k !== 'needsRegress'))
    );
    expect(fs.readFileSync(rustFiles[0], 'utf8')).toContain('schemaView.unhandledMode');
  });

  test('unknown schemaView.mode fails closed on both Bun and Rust switches', async () => {
    for (const badMode of ['bogus', 'libary']) {
      await expect(
        renderFromOverlay({
          dirs: [BUN_TPL_DIR],
          file: 'src/default/validate_input.js.njk',
          context: { schemaView: { mode: badMode, library: null, own: null } },
          name: 'src/default/validate_input.js.njk',
        })
      ).rejects.toThrow(/Unknown key "unhandledMode"/);

      const rustEnv = createPartialEnv(RUST_TPL_DIR);
      await expect(
        renderPartialFile(
          path.join(RUST_VALIDATE_DIR, 'index.rs.njk'),
          rustEnv,
          { schemaView: { mode: badMode, needsFormats: false, library: null, own: null } },
          'src/bin/cli/core/validate/index.rs.njk'
        )
      ).rejects.toThrow(/Unknown key "unhandledMode"/);
    }
  });

  test('Bun rendered validate_input.js is byte-identical to legacy output across plain, format, and helper schemas', async () => {
    const schemas = [
      {
        name: 'plain',
        schema: { type: 'object', properties: { a: { type: 'string' }, n: { type: 'integer' } }, required: ['a'] },
      },
      {
        name: 'format',
        schema: { type: 'object', properties: { email: { type: 'string', format: 'email' } }, required: ['email'] },
      },
      {
        name: 'helpers',
        schema: {
          type: 'object',
          properties: {
            text: { type: 'string', minLength: 2, maxLength: 10 },
            items: { type: 'array', uniqueItems: true, items: { type: 'object' } },
          },
        },
      },
    ];

    for (const { name, schema } of schemas) {
      const schemaView = buildBunSchemaView({ schema, decision: { mode: 'library', reasons: [] } });
      const rendered = await renderFromOverlay({
        dirs: [BUN_TPL_DIR],
        file: 'src/default/validate_input.js.njk',
        context: { schemaView },
        name: 'src/default/validate_input.js.njk',
      });
      const expected = legacyBunValidateCode(schema);
      expect(rendered, `byte parity failed for ${name}`).toBe(expected);
    }
  });
});
