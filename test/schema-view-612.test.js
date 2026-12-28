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
  test('decide({ schema, runtime }) always returns library mode with empty reasons in commit 1', () => {
    expect(decide({ schema: { type: 'object' }, runtime: 'bun' })).toEqual({ mode: 'library', reasons: [] });
    expect(decide({ schema: { type: 'object' }, runtime: 'rust' })).toEqual({ mode: 'library', reasons: [] });
    expect(decide({ schema: true, runtime: 'bun' })).toEqual({ mode: 'library', reasons: [] });
    expect(decide({ schema: false, runtime: 'rust' })).toEqual({ mode: 'library', reasons: [] });
  });

  test('resolveRustSchemaDecision reads only atom.doc.input and throws on invalid schema', () => {
    expect(resolveRustSchemaDecision({ doc: { features: { rust: { validateInput: false } } } })).toEqual({
      mode: 'none',
      reasons: [],
    });
    expect(resolveRustSchemaDecision({ doc: { input: { type: 'object' }, features: { rust: { validateInput: true } } } })).toEqual({
      mode: 'library',
      reasons: [],
    });
    expect(resolveRustSchemaDecision({ doc: { input: true, features: { rust: { validateInput: true } } } })).toEqual({
      mode: 'library',
      reasons: [],
    });
    expect(resolveRustSchemaDecision({ doc: { input: false, features: { rust: { validateInput: true } } } })).toEqual({
      mode: 'library',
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
    const schema = {
      type: 'object',
      properties: { name: { type: 'string', minLength: 1 } },
      required: ['name'],
    };
    const snapshot = JSON.stringify(schema);
    const view = buildBunSchemaView({ schema, decision: decide({ schema, runtime: 'bun' }) });

    expect(JSON.stringify(schema)).toBe(snapshot);
    expect(Object.keys(view).sort()).toEqual(['library', 'mode']);
    expect(Object.keys(view.library).sort()).toEqual(['code', 'needsFormats']);
    for (const v of Object.values(view)) expect(v).not.toBeUndefined();
    for (const v of Object.values(view.library)) expect(v).not.toBeUndefined();

    expect(buildBunSchemaView({ schema, decision: { mode: 'own', reasons: [] } })).toEqual({
      mode: 'own',
      library: null,
    });

    const sealed = sealStrictViews({ schemaView: view }, 'validate_input.js.njk');
    expect(() => sealed.schemaView.unknownKey).toThrow(/Unknown key "unknownKey"/);
    expect(() => sealed.schemaView.library.nope).toThrow(/Unknown key "nope"/);

    const bunFiles = [
      path.join(BUN_TPL_DIR, 'src/default/validate_input.js.njk'),
      path.join(BUN_TPL_DIR, 'src/default/validate/library.js.njk'),
    ];
    expect(collectTemplateKeys(bunFiles, 'schemaView', { exclude: ['unhandledMode'] })).toEqual(new Set(Object.keys(view)));
    expect(collectNestedTemplateKeys(bunFiles, 'schemaView\\.library')).toEqual(new Set(Object.keys(view.library)));
    expect(fs.readFileSync(bunFiles[0], 'utf8')).toContain('schemaView.unhandledMode');
  });

  test('Rust schemaView has fixed keys, no undefined values, seals strictly, and matches validate templates bidirectionally', () => {
    const noneView = buildRustSchemaView({ inputSchemaJson: null, decision: { mode: 'none', reasons: [] }, mcpNeedsValidation: false });
    expect(noneView).toEqual({ mode: 'none', needsFormats: false, library: null });

    const mcpOnlyView = buildRustSchemaView({ inputSchemaJson: null, decision: { mode: 'none', reasons: [] }, mcpNeedsValidation: true });
    expect(mcpOnlyView).toEqual({ mode: 'none', needsFormats: true, library: null });

    const libView = buildRustSchemaView({ inputSchemaJson: '{"type":"object"}', decision: { mode: 'library', reasons: [] }, mcpNeedsValidation: false });
    expect(libView).toEqual({ mode: 'library', needsFormats: true, library: { inputSchemaJson: '{"type":"object"}' } });
    for (const v of Object.values(libView)) expect(v).not.toBeUndefined();
    for (const v of Object.values(libView.library)) expect(v).not.toBeUndefined();

    const sealed = sealStrictViews({ schemaView: libView }, 'cli/core/validate/index.rs.njk');
    expect(() => sealed.schemaView.unknownKey).toThrow(/Unknown key "unknownKey"/);
    expect(() => sealed.schemaView.library.nope).toThrow(/Unknown key "nope"/);

    const rustFiles = [
      path.join(RUST_VALIDATE_DIR, 'index.rs.njk'),
      path.join(RUST_VALIDATE_DIR, 'formats.rs.njk'),
      path.join(RUST_VALIDATE_DIR, 'library/defaults.rs.njk'),
      path.join(RUST_VALIDATE_DIR, 'library/validator.rs.njk'),
    ];
    expect(collectTemplateKeys(rustFiles, 'schemaView', { exclude: ['unhandledMode'] })).toEqual(new Set(Object.keys(libView)));
    expect(collectNestedTemplateKeys(rustFiles, 'schemaView\\.library')).toEqual(new Set(Object.keys(libView.library)));
    expect(fs.readFileSync(rustFiles[0], 'utf8')).toContain('schemaView.unhandledMode');
  });

  test('unknown schemaView.mode fails closed on both Bun and Rust switches', async () => {
    for (const badMode of ['own', 'libary']) {
      await expect(
        renderFromOverlay({
          dirs: [BUN_TPL_DIR],
          file: 'src/default/validate_input.js.njk',
          context: { schemaView: { mode: badMode, library: null } },
          name: 'src/default/validate_input.js.njk',
        })
      ).rejects.toThrow(/Unknown key "unhandledMode"/);

      const rustEnv = createPartialEnv(RUST_TPL_DIR);
      await expect(
        renderPartialFile(
          path.join(RUST_VALIDATE_DIR, 'index.rs.njk'),
          rustEnv,
          { schemaView: { mode: badMode, needsFormats: false, library: null } },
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
      const schemaView = buildBunSchemaView({ schema, decision: decide({ schema, runtime: 'bun' }) });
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
