import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');

const TMP_DIRS = [];
function makeTempDir(prefix, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_DIRS.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

function runCli(script, cwd, args) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 120_000,
  });
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Ajv standalone code.formats fix (date/uri/time/byte/int32/int64)', () => {
  test('schemas without function-based formats emit no ajv-formats import and add no dependency', () => {
    const dir = makeTempDir('fnet-ajv-nofmt-', {
      'fnode.yml': `name: no-fn-fmt
features:
  s::runtime.type: bun
  app: false
input:
  type: object
  properties:
    email: { type: string, format: email }
    id: { type: string, format: uuid }
`,
      'src/index.js': 'export default async (args) => args;\n',
    });

    expect(runCli(FNODE_CLI, dir, ['build', '--mode', 'file']).status).toBe(0);
    const validateJs = fs.readFileSync(path.join(dir, '.workspace', 'bun', 'src', 'default', 'validate_input.js'), 'utf8');
    const pkgJson = JSON.parse(fs.readFileSync(path.join(dir, '.workspace', 'bun', 'package.json'), 'utf8'));
    expect(validateJs).not.toContain('__ajvFormats');
    expect(validateJs).not.toContain('ajv-formats');
    expect(pkgJson.dependencies?.['ajv-formats']).toBeUndefined();
  }, 60_000);

  test('Bun node validates date, uri, time, date-time, byte, int32, int64 cleanly without crashing', () => {
    const dir = makeTempDir('fnet-ajv-fmts-', {
      'fnode.yml': `name: bun-fn-fmts
features:
  s::runtime.type: bun
  app: false
input:
  type: object
  properties:
    d: { type: string, format: date }
    u: { type: string, format: uri }
    t: { type: string, format: time }
    dt: { type: string, format: date-time }
    b: { type: string, format: byte }
    i32: { type: number, format: int32 }
    i64: { type: number, format: int64 }
`,
      'src/index.js': 'export default async (args) => args;\n',
    });

    expect(runCli(FNODE_CLI, dir, ['build', '--dev']).status).toBe(0);
    const validateJs = fs.readFileSync(path.join(dir, '.workspace', 'bun', 'src', 'default', 'validate_input.js'), 'utf8');
    expect(validateJs).not.toContain('ajv-formats/dist/formats.js');
    expect(validateJs).not.toContain('"_items"');

    const cliEntry = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');
    const run = (args) => spawnSync(process.execPath, [cliEntry, ...args], { encoding: 'utf8' });

    const ok = run([
      '--d', '2025-05-01',
      '--u', 'https://example.com/a',
      '--t', '12:34:56Z',
      '--dt', '2025-05-01T12:34:56Z',
      '--b', 'SGVsbG8=',
      '--i32', '42',
      '--i64', '2147483648',
      '--stdout-format', 'json',
    ]);
    expect(ok.status).toBe(0);
    expect(JSON.parse(ok.stdout)).toMatchObject({ d: '2025-05-01', u: 'https://example.com/a', i32: 42 });

    const badDate = run(['--d', '2025-02-30']);
    expect(badDate.status).toBe(1);
    expect(badDate.stderr).toContain('Validation Errors:');
    expect(badDate.stderr).not.toMatch(/TypeError|is not a function|is not an object/i);

    const badUri = run(['--u', 'not a uri']);
    expect(badUri.status).toBe(1);
    expect(badUri.stderr).toContain('Validation Errors:');
    expect(badUri.stderr).not.toMatch(/TypeError|is not a function|is not an object/i);

    const badByte = run(['--b', 'not base64!']);
    expect(badByte.status).toBe(1);
    expect(badByte.stderr).toContain('Validation Errors:');

    const badInt32 = run(['--i32', '2147483648']);
    expect(badInt32.status).toBe(1);
    expect(badInt32.stderr).toContain('Validation Errors:');
  }, 120_000);

  test('Bun flow with input: format date/uri validates cleanly', () => {
    const dir = makeTempDir('fnet-flow-ajv-fmts-', {
      'fnet.yml': `name: flow-fn-fmts
features:
  s::runtime.type: bun
  app: false
input:
  type: object
  properties:
    when: { type: string, format: date }
    link: { type: string, format: uri }
`,
      'fnet/flows.yaml': `main:
  params:
    - when
    - link
  steps:
    - done:
        return:
          when: v::when
          link: v::link
`,
    });

    expect(runCli(FNET_CLI, dir, ['build']).status).toBe(0);
    const cliEntry = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');
    const ok = spawnSync(process.execPath, [cliEntry, '--when', '2025-05-01', '--link', 'https://example.com', '--stdout-format', 'json'], { encoding: 'utf8' });
    expect(ok.status).toBe(0);
    expect(JSON.parse(ok.stdout)).toEqual({ when: '2025-05-01', link: 'https://example.com' });

    const bad = spawnSync(process.execPath, [cliEntry, '--when', 'nope'], { encoding: 'utf8' });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('Validation Errors:');
  }, 120_000);

  test('Ajv fallback path (uncovered keyword) still imports ajv-formats/dist/formats.js cleanly', () => {
    const dir = makeTempDir('fnet-ajv-fallback-fmts-', {
      'fnode.yml': `name: bun-fallback-fmts
features:
  s::runtime.type: bun
  app: false
input:
  type: object
  properties:
    d: { type: string, format: date }
    tags: { type: array, contains: { type: string } }
`,
      'src/index.js': 'export default async (args) => args;\n',
    });

    expect(runCli(FNODE_CLI, dir, ['build', '--mode', 'file']).status).toBe(0);
    const validateJs = fs.readFileSync(path.join(dir, '.workspace', 'bun', 'src', 'default', 'validate_input.js'), 'utf8');
    expect(validateJs).toContain('ajv-formats/dist/formats.js');
  }, 60_000);
});
