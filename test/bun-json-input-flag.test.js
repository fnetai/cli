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

function runFnode(cwd, args) {
  return spawnSync(process.execPath, [FNODE_CLI, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 120_000,
  });
}

function runFnet(cwd, args) {
  return spawnSync(process.execPath, [FNET_CLI, ...args], {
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

describe('Bun --json CLI input flag (fnetai/cli#253 Phase 2.5)', () => {
  test('deprecated node runtime input.args.js stays unchanged (no --json injection)', () => {
    const dir = makeTempDir('fnet-node-nojson-', {
      'fnode.yml': 'name: node-legacy\nfeatures:\n  s::runtime.type: node\n  app: false\ninput:\n  type: object\n  properties:\n    name: { type: string }\n',
      'src/index.js': 'export default async (args) => args;\n',
    });

    expect(runFnode(dir, ['build', '--mode', 'file']).status).toBe(0);
    const argsJs = fs.readFileSync(path.join(dir, '.workspace', 'src', 'default', 'input.args.js'), 'utf8');
    expect(argsJs).not.toContain('parseJsonInput');
  }, 60_000);

  test('skips --json at build time when a Bun node has no input: schema (undeclared args.json keeps working)', () => {
    const dir = makeTempDir('fnet-bun-noschema-', {
      'fnode.yml': 'name: bun-noschema\nfeatures:\n  s::runtime.type: bun\n  app: false\n',
      'src/index.js': 'export default async (args) => args;\n',
    });

    expect(runFnode(dir, ['build', '--dev']).status).toBe(0);
    const argsJs = fs.readFileSync(path.join(dir, '.workspace', 'src', 'default', 'input.args.js'), 'utf8');
    expect(argsJs).not.toContain('parseJsonInput');

    const cliEntry = path.join(dir, '.workspace', 'dist', 'cli', 'esm', 'index.js');
    const r = spawnSync(process.execPath, [cliEntry, '--json', '--stdout-format', 'json'], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).json).toBe(true);
  }, 120_000);

  test('Bun CLI parses --json / --json=, deep-merges fargs < --json < flags, lets --help/--version win, and prefixes errors with Error:', () => {
    const dir = makeTempDir('fnet-bun-json-', {
      'fnode.yml': `name: bun-json-demo
features:
  s::runtime.type: bun
  app: false
  cli:
    fargs:
      enabled: true
input:
  type: object
  required: [name]
  properties:
    name: { type: string }
    count: { type: integer, minimum: 1, default: 1 }
    flag: { type: boolean }
    opts:
      type: object
      properties:
        a: { type: integer }
        b: { type: integer }
        c: { type: integer }
`,
      '.fnet/base.fnet': 'name: FromFargs\nopts:\n  a: 1\n  b: 2\n  c: 3\n',
      'src/index.js': 'export default async ({ name, count, flag = false, opts }) => ({ name, count, flag, opts });\n',
    });

    expect(runFnode(dir, ['build', '--dev']).status).toBe(0);
    const cliEntry = path.join(dir, '.workspace', 'dist', 'cli', 'esm', 'index.js');
    const runCli = (args) => spawnSync(process.execPath, [cliEntry, ...args], { cwd: dir, encoding: 'utf8' });

    // 1. --json '<object>'
    const r1 = runCli(['--json', '{"name":"Grace","count":2,"flag":true}', '--stdout-format', 'json']);
    expect(r1.status).toBe(0);
    expect(JSON.parse(r1.stdout)).toEqual({ name: 'Grace', count: 2, flag: true });

    // 2. Deep merge precedence: fargs < --json < CLI flags at every depth
    const rDeep = runCli([
      '--fargs', 'base',
      '--json={"opts":{"b":20}}',
      '--opts.c', '300',
      '--stdout-format', 'json',
    ]);
    expect(rDeep.status).toBe(0);
    expect(JSON.parse(rDeep.stdout)).toEqual({
      name: 'FromFargs',
      count: 1,
      flag: false,
      opts: { a: 1, b: 20, c: 300 },
    });

    // 3. --help and --version always win even with broken or bare --json
    const rHelp = runCli(['--help', '--json', '{bad']);
    expect(rHelp.status).toBe(0);
    expect(rHelp.stdout).toContain('Usage:');

    const rVer = runCli(['--version', '--json']);
    expect(rVer.status).toBe(0);
    expect(rVer.stdout.trim()).toMatch(/\d+\.\d+\.\d+/);

    // 4. Ajv validates merged --json payload (minimum: 1 violation fails)
    const rBadMin = runCli(['--json', '{"name":"Ada","count":0}']);
    expect(rBadMin.status).toBe(1);
    expect(rBadMin.stderr).toContain('Validation Errors:');

    // 5. Invalid JSON, non-object JSON, and missing value exit 1 with `Error: ` prefix
    const rBadJson = runCli(['--json', '{not-json']);
    expect(rBadJson.status).toBe(1);
    expect(rBadJson.stderr).toContain('Error: Invalid JSON for --json:');

    const rArrJson = runCli(['--json', '[1,2,3]']);
    expect(rArrJson.status).toBe(1);
    expect(rArrJson.stderr).toContain('Error: Invalid JSON for --json: expected a JSON object');

    const rMissing = runCli(['--json']);
    expect(rMissing.status).toBe(1);
    expect(rMissing.stderr).toContain('Error: Missing value for --json');

    // 6. Flag-like value (--name=--json and --name --json) is not hijacked as --json input
    const rValEq = runCli(['--name=--json', '--stdout-format', 'json']);
    expect(rValEq.status).toBe(0);
    expect(JSON.parse(rValEq.stdout)).toEqual({ name: '--json', count: 1, flag: false });
    const rValSp = runCli(['--name', '--json', '--stdout-format', 'json']);
    expect(rValSp.status).toBe(0);
    expect(rValSp.stderr).not.toContain('Missing value for --json');
  }, 120_000);

  test('does not hijack --json when input: schema explicitly declares a json property', () => {
    const dir = makeTempDir('fnet-bun-schema-json-', {
      'fnode.yml': `name: bun-own-json
features:
  s::runtime.type: bun
  app: false
input:
  type: object
  properties:
    json: { type: boolean }
    name: { type: string, default: world }
`,
      'src/index.js': 'export default async ({ json = false, name }) => ({ json, name });\n',
    });

    expect(runFnode(dir, ['build', '--dev']).status).toBe(0);
    const argsJs = fs.readFileSync(path.join(dir, '.workspace', 'src', 'default', 'input.args.js'), 'utf8');
    expect(argsJs).not.toContain('parseJsonInput');

    const cliEntry = path.join(dir, '.workspace', 'dist', 'cli', 'esm', 'index.js');
    const r = spawnSync(process.execPath, [cliEntry, '--json', '--stdout-format', 'json'], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ json: true, name: 'world' });
  }, 120_000);

  test('flow with main param named json (like params/02.yml) skips --json at build time so param works unchanged', () => {
    const dir = makeTempDir('fnet-flow-json-param-', {
      'fnet.yaml': `name: flow-json-param\nfeatures:\n  s::runtime.type: bun\n  app: false\n`,
      'fnet/flows.yaml': `main:
  params:
    - json: '{"a": 1}'
  steps:
    - done:
        return:
          raw: v::json
          parsed: "e::typeof v.json === 'string' ? JSON.parse(v.json).a : v.json"
`,
    });

    expect(runFnet(dir, ['build']).status).toBe(0);
    const argsJs = fs.readFileSync(path.join(dir, '.workspace', 'src', 'default', 'input.args.js'), 'utf8');
    expect(argsJs).not.toContain('parseJsonInput');

    const cliEntry = path.join(dir, '.workspace', 'dist', 'cli', 'esm', 'index.js');
    const r1 = spawnSync(process.execPath, [cliEntry, '--json', '{"a":2}', '--stdout-format', 'json'], { encoding: 'utf8' });
    expect(r1.status).toBe(0);
    expect(JSON.parse(r1.stdout).parsed).toBe(2);

    const r2 = spawnSync(process.execPath, [cliEntry, '--json', '--stdout-format', 'json'], { encoding: 'utf8' });
    expect(r2.status).toBe(0);
    expect(JSON.parse(r2.stdout).raw).toBe(true);
  }, 120_000);

  test('flow with params: (like program/01.yml, no json param) accepts --json object input', () => {
    const dir = makeTempDir('fnet-flow-program-json-', {
      'fnet.yaml': `name: flow-prog-json\nfeatures:\n  s::runtime.type: bun\n  app: false\n`,
      'fnet/flows.yaml': `main:
  params:
    - name: world
  steps:
    - greet:
        return:
          hello: v::name
`,
    });

    expect(runFnet(dir, ['build']).status).toBe(0);
    const cliEntry = path.join(dir, '.workspace', 'dist', 'cli', 'esm', 'index.js');
    const r = spawnSync(process.execPath, [cliEntry, '--json', '{"name":"Grace"}', '--stdout-format', 'json'], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ hello: 'Grace' });
  }, 120_000);
});
