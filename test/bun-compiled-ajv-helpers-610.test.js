/**
 * Regression test for fnetai/cli#610: compiled Bun executables (`cli:compile`) must start and
 * validate input schemas that cause Ajv standaloneCode to emit `ajv/dist/runtime/*` helpers
 * (`minLength`, `maxLength` -> `ucs2length`; `uniqueItems` on objects, `const`/`enum` with
 * objects -> `equal`).
 */
import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const TMP_DIRS = [];

function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

function findCompiledBinary(wsDir, baseName) {
  const binDir = path.join(wsDir, '.bin');
  const expected = process.platform === 'win32' ? `${baseName}.exe` : baseName;
  const direct = path.join(binDir, expected);
  if (fs.existsSync(direct)) return direct;
  throw new Error(`Compiled binary not found for ${baseName} at ${direct}`);
}

afterAll(() => {
  while (TMP_DIRS.length > 0) {
    const dir = TMP_DIRS.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Compiled Bun executables with Ajv runtime helpers (#610)', () => {
  const cases = [
    {
      name: 'minLength',
      kind: 'node',
      schema: {
        type: 'object',
        properties: { name: { type: 'string', minLength: 3 } },
        required: ['name'],
      },
      validArgs: ['--json', JSON.stringify({ name: '👍👍👍' })],
      invalidArgs: ['--json', JSON.stringify({ name: '👍👍' })],
    },
    {
      name: 'maxLength',
      kind: 'node',
      schema: {
        type: 'object',
        properties: { name: { type: 'string', maxLength: 3 } },
        required: ['name'],
      },
      validArgs: ['--json', JSON.stringify({ name: '👍👍👍' })],
      invalidArgs: ['--json', JSON.stringify({ name: '👍👍👍👍' })],
    },
    {
      name: 'uniqueItems',
      kind: 'node',
      schema: {
        type: 'object',
        properties: { items: { type: 'array', items: { type: 'object' }, uniqueItems: true } },
        required: ['items'],
      },
      validArgs: ['--json', JSON.stringify({ items: [{ a: 1 }, { a: 2 }] })],
      invalidArgs: ['--json', JSON.stringify({ items: [{ a: 1 }, { a: 1 }] })],
    },
    {
      name: 'const',
      kind: 'node',
      schema: {
        type: 'object',
        properties: { cfg: { const: { a: 1, b: 2 } } },
        required: ['cfg'],
      },
      validArgs: ['--json', JSON.stringify({ cfg: { b: 2, a: 1 } })],
      invalidArgs: ['--json', JSON.stringify({ cfg: { a: 1, b: 3 } })],
    },
    {
      name: 'enum',
      kind: 'flow',
      schema: {
        type: 'object',
        properties: { choice: { enum: [{ a: 1 }, 'ok'] } },
        required: ['choice'],
      },
      validArgs: ['--json', JSON.stringify({ choice: { a: 1 } })],
      invalidArgs: ['--json', JSON.stringify({ choice: { a: 2 } })],
    },
  ];

  for (const c of cases) {
    test(`${c.name} (${c.kind}): compiled Bun binary starts, accepts valid input, and refuses invalid input`, () => {
      const slug = `ajv_610_${c.name.toLowerCase()}`;
      const dir = makeTempDir(`fnet-610-${c.name}-`);
      const cliEntry = c.kind === 'flow' ? FNET_CLI : FNODE_CLI;

      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
      if (c.kind === 'flow') {
        fs.writeFileSync(
          path.join(dir, 'fnet.yml'),
          JSON.stringify({
            name: slug,
            input: c.schema,
            features: { 's::runtime.type': 'bun', app: false, cli: { enabled: true }, print_steps: false },
          }),
          'utf8'
        );
        fs.writeFileSync(
          path.join(dir, 'fnet', 'flows.yaml'),
          JSON.stringify({ main: { steps: [{ done: { return: 'ok' } }] } }),
          'utf8'
        );
      } else {
        fs.writeFileSync(
          path.join(dir, 'fnode.yml'),
          JSON.stringify({
            name: slug,
            input: c.schema,
            features: { 's::runtime.type': 'bun', app: false, cli: { enabled: true } },
          }),
          'utf8'
        );
        fs.writeFileSync(
          path.join(dir, 'src', 'index.js'),
          'export default async function main(input) { return input; }\n',
          'utf8'
        );
      }

      const build = spawnSync(process.execPath, [cliEntry, 'build'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 120_000,
      });
      expect({ status: build.status, stdout: build.stdout, stderr: build.stderr }).toMatchObject({ status: 0 });

      const compile = spawnSync(process.execPath, [cliEntry, 'cli:compile'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 120_000,
      });
      expect({ status: compile.status, stdout: compile.stdout, stderr: compile.stderr }).toMatchObject({ status: 0 });

      const wsDir = path.join(dir, '.workspace', 'bun');
      const binPath = findCompiledBinary(wsDir, slug);
      // Run from an empty directory so Bun cannot mask missing bundled modules via cwd/node_modules.
      const runDir = makeTempDir(`fnet-610-run-${c.name}-`);
      const validRun = spawnSync(binPath, c.validArgs, { cwd: runDir, encoding: 'utf8', timeout: 30_000 });
      expect({ status: validRun.status, stderr: validRun.stderr }).toMatchObject({ status: 0 });

      const invalidRun = spawnSync(binPath, c.invalidArgs, { cwd: runDir, encoding: 'utf8', timeout: 30_000 });
      expect(invalidRun.status).toBe(1);
      expect(`${invalidRun.stdout}\n${invalidRun.stderr}`).toContain('Validation Errors:');

      const generatedValidator = fs.readFileSync(path.join(wsDir, 'src', 'default', 'validate_input.js'), 'utf8');
      expect(generatedValidator).not.toContain('require("ajv/dist/runtime/');
    }, 150_000);
  }

  test('description containing require() text is untouched and adds no runtime import', async () => {
    const dir = makeTempDir('fnet-610-desc-');
    const schema = {
      type: 'object',
      properties: {
        note: {
          type: 'string',
          description: "const a = require('ajv/dist/runtime/equal').default;",
        },
      },
      required: ['note'],
    };
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'fnode.yml'),
      JSON.stringify({
        name: 'ajv_610_desc',
        input: schema,
        features: { 's::runtime.type': 'bun', app: false, cli: { enabled: true } },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'index.js'),
      'export default async function main(input) { return input; }\n',
      'utf8'
    );
    const build = spawnSync(process.execPath, [FNODE_CLI, 'build'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 120_000,
    });
    expect({ status: build.status, stdout: build.stdout, stderr: build.stderr }).toMatchObject({ status: 0 });

    const validatorPath = path.join(dir, '.workspace', 'bun', 'src', 'default', 'validate_input.js');
    const generatedValidator = fs.readFileSync(validatorPath, 'utf8');
    expect(generatedValidator).not.toContain('__ajvRt_equal');
    const mod = await import(`${pathToFileURL(validatorPath).href}?t=${Date.now()}`);
    expect(mod.schema).toEqual(schema);
  }, 150_000);
});
