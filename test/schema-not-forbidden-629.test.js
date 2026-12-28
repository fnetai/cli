import { describe, test, expect } from 'bun:test';
import path from 'node:path';
import { decide } from '../src/builder/schema/decide.js';
import { buildSchemaModel } from '../src/builder/schema/model.js';
import { buildBunSchemaView, buildBunMcpSchemaView } from '../src/builder/runtimes/bun/schema-view.js';
import { lowerRustSchemaModel } from '../src/builder/runtimes/rust/schema-view.js';
import { createPartialEnv, compilePartialFile, renderTemplate } from '../src/builder/common/render-template.js';
import { formatFaultLines } from '../template/common/lines.js';
import { stripForbiddenForAjv } from './helpers/schema-ajv-parity.js';

const ROOT = path.resolve(import.meta.dir, '..');
const BUN_TPL_DIR = path.join(ROOT, 'template', 'fnode', 'bun');
const env = createPartialEnv([BUN_TPL_DIR]);
const validateTpl = compilePartialFile(path.join(BUN_TPL_DIR, 'src/default/validate_input.js.njk'), env);
const mcpTpl = compilePartialFile(path.join(BUN_TPL_DIR, 'src/cli/mcp_validators.js.njk'), env);

async function compileBunInput(schema) {
  const decision = decide({ schema, runtime: 'bun' });
  const schemaView = buildBunSchemaView({ schema, decision });
  const code = await renderTemplate(validateTpl, { schemaView }, 'src/default/validate_input.js.njk');
  const js = code
    .replace(/^export const schema = /m, 'const schema = ')
    .replace(/^export default function validate/m, 'return function validate');
  return { code, fn: new Function(js)() };
}

function collectRules(lowered, kind) {
  const out = [];
  for (const place of lowered.places) {
    for (const group of place.groups) {
      for (const rule of group.rules) {
        if (rule.kind === kind) out.push(rule);
      }
    }
  }
  return out;
}

describe('not forbidden values on Bun, MCP, and Rust (#629)', () => {
  test('Bun input validator attaches forbidden beside Ajv params/message and formats readable lines', async () => {
    const schema = {
      type: 'object',
      properties: {
        role: { not: { enum: ['admin', 'root'] } },
        user: { not: { const: 'root' } },
        other: { not: { enum: ['a'], minLength: 1 } },
      },
    };
    const { fn } = await compileBunInput(schema);
    expect(fn({ role: 'admin', user: 'root', other: 'a' })).toBe(false);
    expect(fn.errors).toHaveLength(3);

    expect(fn.errors[0].params).toEqual({});
    expect(fn.errors[0].message).toBe('must NOT be valid');
    expect(fn.errors[0].forbidden).toEqual(['admin', 'root']);

    expect(fn.errors[1].params).toEqual({});
    expect(fn.errors[1].message).toBe('must NOT be valid');
    expect(fn.errors[1].forbidden).toEqual(['root']);

    expect(Object.hasOwn(fn.errors[2], 'forbidden')).toBe(false);

    expect(formatFaultLines(fn.errors, { mode: 'flags' })).toEqual([
      '--role: must not be one of: "admin", "root"',
      '--user: must not be "root"',
      '--other: must not match the forbidden form',
    ]);
    expect(stripForbiddenForAjv(fn.errors).every((f) => !Object.hasOwn(f, 'forbidden'))).toBe(true);
  });

  test('Bun MCP validator emits zero forbidden bytes and no forbidden property on faults', async () => {
    const rawInput = {
      type: 'object',
      properties: {
        role: { not: { enum: ['admin', 'root'] } },
        user: { not: { const: 'root' } },
      },
    };
    const mcpSchemaView = buildBunMcpSchemaView({ atom: { doc: { input: rawInput } }, mcpView: {}, kind: 'node' });
    const code = await renderTemplate(mcpTpl, { mcpSchemaView }, 'src/cli/mcp_validators.js.njk');
    expect(code.includes('forbidden')).toBe(false);

    const mod = new Function(`${code.replace(/^export\s+/gm, '')}\nreturn { mcpToolSchemas };`)();
    const res = mod.mcpToolSchemas.project_in['~standard'].validate({ role: 'admin', user: 'root' });
    expect(res.issues.length).toBeGreaterThan(0);
    expect(res.issues.every((e) => !Object.hasOwn(e, 'forbidden'))).toBe(true);
    expect(res.issues[0].message).toContain('role must NOT be valid');
    expect(res.issues[0].message).toContain('user must NOT be valid');
    expect(res.issues[0].message).not.toContain('forbidden');
  });

  test('Rust schema-view pre-renders forbidden phrases for input and leaves MCP empty', () => {
    const schema = {
      type: 'object',
      properties: {
        role: { not: { enum: ['admin', 'root'] } },
        user: { not: { const: 'root' } },
        other: { not: { enum: ['a'], minLength: 1 } },
      },
    };
    const model = buildSchemaModel(schema);
    const inputRules = collectRules(lowerRustSchemaModel(model, { emitInputFn: true }), 'not');
    expect(inputRules.map((r) => JSON.parse(r.phraseLit))).toEqual([
      'must not be one of: "admin", "root"',
      'must not be "root"',
      'must not match the forbidden form',
    ]);

    const mcpRules = collectRules(lowerRustSchemaModel(model, { emitInputFn: false }), 'not');
    expect(mcpRules.map((r) => JSON.parse(r.phraseLit))).toEqual(['', '', '']);
    expect(mcpRules.every((r) => JSON.parse(r.messageLit) === 'must NOT be valid')).toBe(true);
  });
});
