import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const CLI_ROOT = path.resolve(import.meta.dir, '..');
const FNODE_BIN = path.join(CLI_ROOT, 'src/fnode-cli/index.js');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-step3-bun-flags-'));

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function buildBunNode(name, input, features = {}) {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  const doc = {
    name,
    'npm::version': '1.2.3',
    description: 'Step 3 test node',
    ...(input !== undefined ? { input } : {}),
    features: {
      runtime: { type: 'bun', ...(features.runtime || {}) },
      cli: { enabled: true, ...(features.cli || {}) },
      ...Object.fromEntries(Object.entries(features).filter(([k]) => k !== 'runtime' && k !== 'cli')),
    },
  };
  fs.writeFileSync(path.join(dir, 'fnode.yml'), JSON.stringify(doc, null, 2));
  fs.writeFileSync(path.join(dir, 'src/index.js'), 'export default async (args) => JSON.stringify(args);\n');
  const build = spawnSync('bun', [FNODE_BIN, 'build'], { cwd: dir, encoding: 'utf8', timeout: 60_000 });
  if (build.status !== 0) {
    throw new Error(`build failed for ${name}:\n${build.stdout}\n${build.stderr}`);
  }
  const bundle = path.join(dir, '.workspace/bun/dist/cli/esm/index.js');
  const pkgPath = path.join(dir, '.workspace/bun/package.json');
  return { dir, bundle, pkg: JSON.parse(fs.readFileSync(pkgPath, 'utf8')) };
}

function run(bundle, argv) {
  return spawnSync('bun', [bundle, ...argv], { encoding: 'utf8', timeout: 15_000 });
}

describe('Bun CLI shared flag reader and unified --help (#619 Step 3)', () => {
  test('removes @fnet/args, yargs-parser, and ajv from generated Bun package and bundle', () => {
    const schema = {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'User name' },
        count: { type: 'integer', default: 3 },
      },
    };
    const { dir, bundle, pkg } = buildBunNode('no_args_dep', schema);
    expect(pkg.dependencies?.['@fnet/args']).toBeUndefined();
    expect(fs.existsSync(path.join(dir, '.workspace/bun/node_modules/@fnet/args'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.workspace/bun/node_modules/yargs-parser'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.workspace/bun/node_modules/ajv'))).toBe(false);
    const src = fs.readFileSync(bundle, 'utf8');
    expect(src).not.toContain('yargs-parser');
    expect(src).not.toContain('ajv/dist/2020');
  }, 60_000);

  test('declared flags, BigInt safe-int check, closed-schema single fault, and initial merge', () => {
    const schema = {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: { type: 'string' },
        count: { type: 'integer' },
        num: { type: 'number' },
        flag: { type: 'boolean' },
        li: { type: 'array', items: { type: 'integer' } },
        ba: { type: ['boolean', 'array'], items: { type: 'string' } },
        box: {
          type: 'object',
          additionalProperties: false,
          properties: {
            dryRun: { type: 'boolean' },
          },
        },
        o: { type: 'object', properties: { a: { type: 'integer' }, b: { type: 'integer' } } },
      },
    };
    const { bundle } = buildBunNode('declared_parity', schema);

    // Typed string keeps digits/booleans as text; typed integer parses 007 -> 7
    expect(JSON.parse(run(bundle, ['--name', '007', '--count', '007']).stdout)).toEqual({ name: '007', count: 7 });
    expect(JSON.parse(run(bundle, ['--name', 'true', '--num', '1e3']).stdout)).toEqual({ name: 'true', num: 1000 });

    // >2^53 rejected on Bun
    const big = run(bundle, ['--count', '9007199254740993']);
    expect(big.status).toBe(1);

    // Strict booleans & --no-b=false refusal (no echoed value in error text)
    expect(run(bundle, ['--flag=1']).status).toBe(1);
    const badBool = run(bundle, ['--flag=yes']);
    expect(badBool.status).toBe(1);
    expect(badBool.stderr).toContain('--flag takes only true or false');
    expect(badBool.stderr).not.toContain('yes');
    expect(run(bundle, ['--no-flag=false']).status).toBe(1);
    expect(JSON.parse(run(bundle, ['--flag', '--no-flag', '--flag']).stdout)).toEqual({ flag: true });

    // Value-based repeat merge & --li x item error path
    expect(JSON.parse(run(bundle, ['--ba', 'a', '--ba', 'b']).stdout)).toEqual({ ba: ['a', 'b'] });
    expect(JSON.parse(run(bundle, ['--li', '2', '--li', '[1]']).stdout)).toEqual({ li: [2, 1] });
    const rli = run(bundle, ['--li', 'x']);
    expect(rli.status).toBe(1);
    expect(rli.stderr).toContain('/li/0');
    expect(rli.stderr).toContain('must be integer');

    // Closed schema: only written spelling added (1 additionalProperty fault, not 2)
    const closedRoot = run(bundle, ['--bad-key', '1']);
    expect(closedRoot.status).toBe(1);
    expect(closedRoot.stderr).toContain('bad-key');
    expect(closedRoot.stderr).not.toContain('badKey');

    const closedBox = run(bundle, ['--box.bad-key', '1']);
    expect(closedBox.status).toBe(1);
    expect(closedBox.stderr).toContain('bad-key');
    expect(closedBox.stderr).not.toContain('badKey');

    // --json < flags deep merge
    expect(JSON.parse(run(bundle, ['--json', '{"o":{"a":1}}', '--o.b', '2']).stdout)).toEqual({ o: { a: 1, b: 2 } });
    expect(JSON.parse(run(bundle, ['--json', '{"count":10}', '--count', '5']).stdout)).toEqual({ count: 5 });
  }, 60_000);

  test('stray words warn only in default mode and never after --; --help/-h/--help=schema unified across modes', () => {
    const schema = {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Person name' },
      },
    };
    const { bundle } = buildBunNode('help_and_stray', schema, {
      cli: { enabled: true, http: { enabled: true } },
    });

    // Stray words before -- warn by 1-based argv position (never repeating the value); after -- never warn
    const stray = run(bundle, ['stray1', '--name', 'ada', 'stray2', '--', 'pos_after', '--ignored']);
    expect(stray.status).toBe(0);
    expect(JSON.parse(stray.stdout)).toEqual({ name: 'ada' });
    expect(stray.stderr.trim().split('\n')).toEqual([
      'Ignored argument 1: it belongs to no flag. A value with spaces needs quotes.',
      'Ignored argument 4: it belongs to no flag. A value with spaces needs quotes.',
    ]);
    expect(stray.stderr).not.toContain('stray1');
    expect(stray.stderr).not.toContain('stray2');

    // Unified --help in default mode AND server mode (-h, --help)
    const hDefault = run(bundle, ['--help']);
    const hShort = run(bundle, ['-h']);
    const hHttp = run(bundle, ['--cli-mode', 'http', '-h']);
    expect(hDefault.status).toBe(0);
    expect(hShort.status).toBe(0);
    expect(hHttp.status).toBe(0);
    expect(hDefault.stdout).toContain('Input:');
    expect(hDefault.stdout).toContain('--name <string>');
    expect(hDefault.stdout).toContain('Person name');
    expect(hDefault.stdout).toContain('--cli-port <port>');
    expect(hDefault.stdout).toContain('--help=schema');
    expect(hShort.stdout).toBe(hDefault.stdout);
    expect(hHttp.stdout).toBe(hDefault.stdout);

    // --help=schema prints JSON schema
    const hSchema = run(bundle, ['--help=schema']);
    expect(hSchema.status).toBe(0);
    expect(JSON.parse(hSchema.stdout)).toEqual(schema);

    // -V / --version prints version
    const v = run(bundle, ['-V']);
    expect(v.status).toBe(0);
    expect(v.stdout.trim()).toBe('1.2.3');
  }, 60_000);

  test('--help=schema works even when validate_input: false; reader errors obey --cli-error-format json', () => {
    const schema = {
      type: 'object',
      properties: {
        b: { type: 'boolean' },
      },
    };
    const { bundle } = buildBunNode('err_format_and_no_val', schema, {
      runtime: { validate_input: false },
    });

    const hSchema = run(bundle, ['--help=schema']);
    expect(hSchema.status).toBe(0);
    expect(JSON.parse(hSchema.stdout)).toEqual(schema);

    // Reader errors in text and json error format
    for (const argv of [['--b=1'], ['--=x'], ['--__proto__', 'x'], ['--json', '{bad']]) {
      const rTxt = run(bundle, argv);
      expect(rTxt.status, `text ${argv.join(' ')}`).toBe(1);
      expect(rTxt.stdout).toBe('');
      expect(rTxt.stderr).toContain('Error: ');

      const rJson = run(bundle, [...argv, '--cli-error-format', 'json']);
      expect(rJson.status, `json ${argv.join(' ')}`).toBe(1);
      expect(rJson.stdout).toBe('');
      const env = JSON.parse(rJson.stderr.trim());
      expect(env.error?.name).toBe('InputError');
      expect(typeof env.error?.message).toBe('string');
      expect(env.error.message.length).toBeGreaterThan(0);
    }

    // --b=1 --help: help wins over deferred reader error
    const hWin = run(bundle, ['--b=1', '--help']);
    expect(hWin.status).toBe(0);
    expect(hWin.stdout).toContain('Options:');

    // --cli-mode --help: help wins over missing --cli-mode value in parseCliEntry too
    const hMode = run(bundle, ['--cli-mode', '--help']);
    expect(hMode.status).toBe(0);
    expect(hMode.stdout).toContain('Options:');
  }, 60_000);

  test('user Core that declares and imports @fnet/args in its own dependencies still builds and runs', () => {
    const dir = path.join(tmpRoot, 'user_own_args');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'fnode.yml'), JSON.stringify({
      name: 'user_own_args',
      dependencies: [{ package: '@fnet/args', version: '^0.1.38' }],
      features: { runtime: { type: 'bun' }, cli: { enabled: true } },
    }, null, 2));
    fs.writeFileSync(
      path.join(dir, 'src/index.js'),
      "import { argsParser } from '@fnet/args';\nexport default async () => JSON.stringify(argsParser(['--own', '42']));\n"
    );
    const build = spawnSync('bun', [FNODE_BIN, 'build'], { cwd: dir, encoding: 'utf8', timeout: 60_000 });
    expect(build.status).toBe(0);
    const bundle = path.join(dir, '.workspace/bun/dist/cli/esm/index.js');
    const r = run(bundle, []);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ own: 42 });
  }, 60_000);
});
