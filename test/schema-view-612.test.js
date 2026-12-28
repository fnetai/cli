import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { decide } from '../src/builder/schema/decide.js';
import { checkToolSchemas } from '../src/builder/common/tool-schemas.js';
import { buildBunSchemaView, buildBunMcpSchemaView } from '../src/builder/runtimes/bun/schema-view.js';
import { buildRustSchemaView, buildRustMcpSchemaViews } from '../src/builder/runtimes/rust/schema-view.js';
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
  test('decide({ schema, runtime }) routes covered schemas to own and uncovered/invalid to error', () => {
    expect(decide({ schema: { type: 'string', minLength: 1 }, runtime: 'bun' })).toEqual({ mode: 'own', reasons: [] });
    expect(decide({ schema: { type: 'object', properties: { a: { type: 'string' } } }, runtime: 'bun' })).toEqual({ mode: 'own', reasons: [] });
    expect(decide({ schema: true, runtime: 'bun' })).toEqual({ mode: 'own', reasons: [] });
    expect(decide({ schema: false, runtime: 'bun' })).toEqual({ mode: 'own', reasons: [] });

    const uncoveredBun = decide({ schema: { unevaluatedProperties: false }, runtime: 'bun' });
    expect(uncoveredBun.mode).toBe('error');
    expect(uncoveredBun.errorMessage).toContain('unevaluatedProperties');
    expect(uncoveredBun.errorMessage).toContain('/unevaluatedProperties');
    expect(uncoveredBun.errorMessage).toContain('features.runtime.validate_input: false');

    const refUncovered = decide({ schema: { components: { X: { unevaluatedProperties: false } }, $ref: '#/components/X' }, runtime: 'bun' });
    expect(refUncovered.mode).toBe('error');
    expect(refUncovered.reasons.some((r) => r.includes('unevaluatedProperties'))).toBe(true);

    expect(decide({ schema: { formatMinimum: '2020-01-01', format: 'date' }, runtime: 'bun' }).mode).toBe('error');
    expect(decide({ schema: { $async: true, type: 'string' }, runtime: 'bun' }).mode).toBe('error');
    expect(decide({ schema: { minLength: 2.5 }, runtime: 'bun' }).mode).toBe('error');
    expect(decide({ schema: { enum: [] }, runtime: 'bun' }).mode).toBe('error');
    expect(decide({ schema: { allOf: [] }, runtime: 'bun' }).mode).toBe('error');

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
    const rustUncovered = decide({ schema: { unevaluatedProperties: false }, runtime: 'rust' });
    expect(rustUncovered.mode).toBe('error');
    expect(rustUncovered.errorMessage).toContain('unevaluatedProperties');
    expect(rustUncovered.errorMessage).toContain('features.runtime.validate_input: false');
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
    const schema = {
      type: 'object',
      properties: { name: { type: 'string', minLength: 1 } },
      required: ['name'],
    };
    const snapshot = JSON.stringify(schema);
    const ownView = buildBunSchemaView({ schema, decision: decide({ schema, runtime: 'bun' }) });

    expect(JSON.stringify(schema)).toBe(snapshot);
    expect(Object.keys(ownView).sort()).toEqual(['mode', 'own', 'schemaExpr']);
    expect(ownView.mode).toBe('own');
    expect(ownView.schemaExpr).toBe(null);
    expect(Object.keys(ownView.own).sort()).toEqual(['consts', 'helpers', 'places', 'regexes', 'rootFn', 'schemaExpr']);
    for (const v of Object.values(ownView)) expect(v).not.toBeUndefined();
    for (const v of Object.values(ownView.own)) expect(v).not.toBeUndefined();

    const noneView = buildBunSchemaView({ schema, decision: { mode: 'none', reasons: [] } });
    expect(Object.keys(noneView).sort()).toEqual(['mode', 'own', 'schemaExpr']);
    expect(noneView.mode).toBe('none');
    expect(noneView.own).toBe(null);
    expect(typeof noneView.schemaExpr).toBe('string');

    const sealed = sealStrictViews({ schemaView: ownView }, 'validate_input.js.njk');
    expect(() => sealed.schemaView.unknownKey).toThrow(/Unknown key "unknownKey"/);
    expect(() => sealed.schemaView.own.nope).toThrow(/Unknown key "nope"/);

    const bunFiles = [
      path.join(BUN_TPL_DIR, 'src/default/validate_input.js.njk'),
      path.join(BUN_TPL_DIR, 'src/default/validate/own/index.js.njk'),
    ];
    expect(collectTemplateKeys(bunFiles, 'schemaView', { exclude: ['unhandledMode'] })).toEqual(new Set(Object.keys(ownView)));
    expect(collectNestedTemplateKeys(bunFiles, 'schemaView\\.own')).toEqual(new Set(['helpers', 'schemaExpr']));
    expect(fs.readFileSync(bunFiles[0], 'utf8')).toContain('schemaView.unhandledMode');
  });

  test('Rust schemaView has fixed keys, no undefined values, seals strictly, and matches validate templates bidirectionally', () => {
    const noneView = buildRustSchemaView({ decision: { mode: 'none', reasons: [] } });
    expect(noneView).toEqual({ mode: 'none', own: null });

    const ownView = buildRustSchemaView({ schema: { type: 'object', required: ['a'] }, decision: { mode: 'own', reasons: [] } });
    expect(ownView.mode).toBe('own');
    expect(Object.keys(ownView)).toEqual(['mode', 'own']);
    for (const v of Object.values(ownView)) expect(v).not.toBeUndefined();

    const sealed = sealStrictViews({ schemaView: ownView }, 'cli/core/validate/index.rs.njk');
    expect(() => sealed.schemaView.unknownKey).toThrow(/Unknown key "unknownKey"/);

    const rustFiles = [
      path.join(RUST_VALIDATE_DIR, 'index.rs.njk'),
      path.join(RUST_VALIDATE_DIR, 'own/index.rs.njk'),
    ];
    expect(collectTemplateKeys(rustFiles, 'schemaView', { exclude: ['unhandledMode'] })).toEqual(new Set(Object.keys(ownView)));
    expect(collectNestedTemplateKeys(rustFiles, 'schemaView\\.own')).toEqual(new Set());
    expect(fs.readFileSync(rustFiles[0], 'utf8')).toContain('schemaView.unhandledMode');
  });

  test('unknown schemaView.mode fails closed on both Bun and Rust switches', async () => {
    for (const badMode of ['bogus', 'library']) {
      await expect(
        renderFromOverlay({
          dirs: [BUN_TPL_DIR],
          file: 'src/default/validate_input.js.njk',
          context: { schemaView: { mode: badMode, own: null, schemaExpr: null } },
          name: 'src/default/validate_input.js.njk',
        })
      ).rejects.toThrow(/Unknown key "unhandledMode"/);

      const rustEnv = createPartialEnv(RUST_TPL_DIR);
      await expect(
        renderPartialFile(
          path.join(RUST_VALIDATE_DIR, 'index.rs.njk'),
          rustEnv,
          { schemaView: { mode: badMode, own: null } },
          'src/bin/cli/core/validate/index.rs.njk'
        )
      ).rejects.toThrow(/Unknown key "unhandledMode"/);
    }
  });

  test('buildBunMcpSchemaView renders mixed memo + anyOf tools, enforces useDefaults: false, exact Ajv errorsText, and flat elicitation validator', async () => {
    const toolA = {
      type: 'object',
      $defs: {
        node: {
          type: 'object',
          properties: {
            v: { type: 'integer' },
            child: { $ref: '#/$defs/node' },
          },
        },
      },
      properties: {
        port: { type: 'integer', default: 80 },
      },
      anyOf: [
        { properties: { a: { $ref: '#/$defs/node' } } },
        { properties: { b: { $ref: '#/$defs/node' } } },
      ],
      allOf: [
        { properties: { a: { $ref: '#/$defs/node' } } },
      ],
      required: ['port'],
    };
    const toolB = {
      type: 'object',
      anyOf: [
        { properties: { kind: { const: 'a' } }, required: ['kind'] },
        { properties: { kind: { const: 'b' } }, required: ['kind'] },
      ],
    };
    const outSchema = {
      type: 'object',
      properties: { score: { type: 'integer', minimum: 1 } },
      required: ['score'],
    };
    const promptArgs = {
      type: 'object',
      properties: { topic: { type: 'string', minLength: 2 } },
      required: ['topic'],
    };

    const mcpSchemaView = buildBunMcpSchemaView({
      atom: {},
      kind: 'flow',
      mcpView: {
        hasFlowTools: true,
        tools: [
          { definition: { name: 'rec_tool', inputSchema: toolA, outputSchema: outSchema } },
          { definition: { name: 'anyof_tool', inputSchema: toolB } },
        ],
        hasPrompts: true,
        prompts: [{ name: 'p0', arguments: promptArgs }],
      },
    });

    expect(mcpSchemaView.helpers.memo).toBe(true);
    expect(mcpSchemaView.helpers.anyOf).toBe(true);
    expect(mcpSchemaView.validators).toHaveLength(4);

    const sealed = sealStrictViews({ mcpSchemaView }, 'src/cli/mcp_validators.js.njk');
    expect(() => sealed.mcpSchemaView.bogus).toThrow(/Unknown key "bogus"/);

    const code = await renderFromOverlay({
      dirs: [BUN_TPL_DIR],
      file: 'src/cli/mcp_validators.js.njk',
      context: { mcpSchemaView },
      name: 'src/cli/mcp_validators.js.njk',
    });

    // Execute generated ES module via data: URL to verify real exports and zero ReferenceErrors.
    const mod = await import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`);

    // tool_0_in: useDefaults: false rejects {} even though port has default: 80
    const r0 = mod.mcpToolSchemas.tool_0_in['~standard'].validate({});
    expect(r0.issues).toBeDefined();
    expect(r0.issues[0].message).toBe("data must have required property 'port'");

    // tool_0_in: raw schema preserved verbatim
    expect(mod.mcpToolSchemas.tool_0_in['~standard'].jsonSchema.input()).toEqual(toolA);

    // tool_0_out: Ajv errorsText format ("data<instancePath> <message>")
    const rOutBad = mod.mcpToolSchemas.tool_0_out['~standard'].validate({ score: 0 });
    expect(rOutBad.issues[0].message).toBe('data/score must be >= 1');
    const rOutOk = mod.mcpToolSchemas.tool_0_out['~standard'].validate({ score: 5 });
    expect(rOutOk.value).toEqual({ score: 5 });

    // tool_1_in: non-recursive anyOf works alongside recursive memo tool in same module
    expect(mod.mcpToolSchemas.tool_1_in['~standard'].validate({ kind: 'a' }).value).toEqual({ kind: 'a' });
    expect(mod.mcpToolSchemas.tool_1_in['~standard'].validate({ kind: 'c' }).issues[0].message).toContain('must match a schema in anyOf');

    // prompt_0_args: validates prompt arguments
    expect(mod.mcpToolSchemas.prompt_0_args['~standard'].validate({ topic: 'x' }).issues[0].message).toBe('data/topic must NOT have fewer than 2 characters');
    expect(mod.mcpToolSchemas.prompt_0_args['~standard'].validate({ topic: 'hi' }).value).toEqual({ topic: 'hi' });

    // Flat elicitation validator (mcpValidateFlatSchema + mcpFlatValidator)
    const flat = {
      type: 'object',
      properties: {
        email: { type: 'string', format: 'email' },
        age: { type: 'integer', minimum: 18 },
        tags: { type: 'array', items: { type: 'string', enum: ['x', 'y'] } },
      },
      required: ['email'],
      additionalProperties: false,
    };
    expect(mod.mcpValidateFlatSchema(flat, { email: 'a@b.com', age: 20, tags: ['x'] })).toBe(null);
    expect(mod.mcpValidateFlatSchema(flat, { email: 'nope', age: 10, tags: ['z'] })).toBe(
      'data/email must match format "email", data/age must be >= 18, data/tags/0 must be equal to one of the allowed values'
    );
    expect(mod.mcpValidateFlatSchema({ type: 'object', properties: { a: { type: 'array', minItems: 1 } } }, { a: [] })).toBe(
      'Unsupported elicitation schema keyword "minItems"'
    );
    expect(mod.mcpFlatValidator.getValidator(flat)({})).toEqual({
      valid: false,
      errorMessage: "data must have required property 'email'",
    });
    expect(mod.mcpFlatValidator.getValidator(flat)({ email: 'a@b.com' })).toEqual({
      valid: true,
      data: { email: 'a@b.com' },
    });
  });

  test('uncovered keyword with MCP enabled explains validate_input: false does not disable MCP checks on Bun and Rust', () => {
    const uncovered = { type: 'object', unevaluatedProperties: false };

    // Non-MCP still advises validate_input: false
    for (const runtime of ['bun', 'rust']) {
      const d = decide({ schema: uncovered, runtime });
      expect(d.mode).toBe('error');
      expect(d.errorMessage).toContain('To skip input schema validation, set features.runtime.validate_input: false.');
      expect(d.errorMessage).not.toContain('An MCP server always checks its arguments');

      const dMcp = decide({ schema: uncovered, runtime, mcpChecksInput: true });
      expect(dMcp.mode).toBe('error');
      expect(dMcp.errorMessage).not.toContain('To skip input schema validation');
      expect(dMcp.errorMessage).toContain('An MCP server always checks its arguments');
      expect(dMcp.errorMessage).toContain('Write the schema without this keyword.');

      // Flow tool uncovered keyword ends with "Write the schema without this keyword."
      expect(() => checkToolSchemas({
        runtime,
        features: {
          cli: { mcp: { enabled: true, sdk: 2 } },
          mcp_tools: [{ name: 't1', flow: 'f1', input: uncovered }],
        },
      })).toThrow(/Write the schema without this keyword\.$/);
    }

    // Direct MCP schema views explain why validate_input: false does not help
    expect(() => buildBunMcpSchemaView({
      atom: { doc: { input: uncovered } },
      kind: 'node',
      mcpView: { hasFlowTools: false, projectTool: { hasOutput: false }, hasPrompts: false },
    })).toThrow(/An MCP server always checks its arguments.*Write the schema without this keyword\.$/);

    expect(() => buildRustMcpSchemaViews({
      mcpEnabled: true,
      mcpToolHasInputSchema: true,
      mcpToolInputSchemaJson: JSON.stringify(uncovered),
    })).toThrow(/An MCP server always checks its arguments.*Write the schema without this keyword\.$/);

    // Real fnode build --mode file on both runtimes with MCP on (validate_input ON and OFF)
    const fnodeBin = path.join(ROOT, 'bin', 'fnode');
    for (const runtime of ['bun', 'rust']) {
      for (const validateOff of [false, true]) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), `fnet-mcp-uncov-${runtime}-`));
        try {
          fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
          const entry = runtime === 'rust' ? 'src/index.rs' : 'src/index.js';
          fs.writeFileSync(
            path.join(dir, entry),
            runtime === 'rust'
              ? 'pub fn default(input: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> { Ok(input) }\n'
              : 'export default async function (input) { return input; }\n',
            'utf8'
          );
          fs.writeFileSync(
            path.join(dir, 'fnode.yml'),
            [
              'name: mcp-uncov',
              'input:',
              '  type: object',
              '  unevaluatedProperties: false',
              'features:',
              `  s::runtime.type: ${runtime}`,
              ...(validateOff ? ['  s::runtime.validate_input: false'] : []),
              '  cli:',
              '    enabled: true',
              '    mcp:',
              '      enabled: true',
              '',
            ].join('\n'),
            'utf8'
          );
          const res = spawnSync(fnodeBin, ['build', '--mode', 'file'], { cwd: dir, encoding: 'utf8', timeout: 60_000 });
          expect(res.status, `${runtime} validateOff=${validateOff}`).not.toBe(0);
          const out = `${res.stdout}\n${res.stderr}`;
          expect(out, `${runtime} validateOff=${validateOff}`).not.toContain('To skip input schema validation');
          expect(out, `${runtime} validateOff=${validateOff}`).toContain('An MCP server always checks its arguments');
          expect(out, `${runtime} validateOff=${validateOff}`).toContain('Write the schema without this keyword.');
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }
    }
  }, 60_000);
});
