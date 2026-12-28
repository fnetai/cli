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
    // Strip block comments so the preserved ISC attribution comment is allowed while code/imports stay clean.
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(code).not.toContain('yargs-parser');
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
    expect(badBool.stderr).toContain('--flag: must be true or false');
    expect(badBool.stderr).not.toContain('yes');
    expect(run(bundle, ['--no-flag=false']).status).toBe(1);
    expect(JSON.parse(run(bundle, ['--flag', '--no-flag', '--flag']).stdout)).toEqual({ flag: true });

    // Value-based repeat merge & --li x item error path
    expect(JSON.parse(run(bundle, ['--ba', 'a', '--ba', 'b']).stdout)).toEqual({ ba: ['a', 'b'] });
    expect(JSON.parse(run(bundle, ['--li', '2', '--li', '[1]']).stdout)).toEqual({ li: [2, 1] });
    const rli = run(bundle, ['--li', 'x']);
    expect(rli.status).toBe(1);
    expect(rli.stderr.trim()).toBe('--li: item 1 must be an integer');

    // Repeated scalar flag in flags mode says why it failed
    const rRepeat = run(bundle, ['--name', 'a', '--name', 'b']);
    expect(rRepeat.status).toBe(1);
    expect(rRepeat.stderr.trim()).toBe('--name: takes one value, but was given several');

    // Empty / single-entry JSON lists keep plain type wording
    const rEmpty = run(bundle, ['--json', '{"name":[]}']);
    expect(rEmpty.status).toBe(1);
    expect(rEmpty.stderr.trim()).toBe('--name: must be a string');

    const rOne = run(bundle, ['--json', '{"name":["a"]}']);
    expect(rOne.status).toBe(1);
    expect(rOne.stderr.trim()).toBe('--name: must be a string');

    // Closed schema: only written spelling added (1 additionalProperty fault, not 2)
    const closedRoot = run(bundle, ['--bad-key', '1']);
    expect(closedRoot.status).toBe(1);
    expect(closedRoot.stderr.trim()).toBe('--bad-key: is not known here');
    expect(closedRoot.stderr).not.toContain('badKey');

    const closedBox = run(bundle, ['--box.bad-key', '1']);
    expect(closedBox.status).toBe(1);
    expect(closedBox.stderr.trim()).toBe('--box.bad-key: is not known here');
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

    // Reader errors in text and json error format (unified wording without "Error: " prefix)
    for (const [argv, expected] of [
      [['--b=1'], '--b: must be true or false'],
      [['--=x'], '"": is not allowed as a name'],
      [['--__proto__', 'x'], '--__proto__: is not allowed as a name'],
      [['--json', '{bad'], '--json: not valid JSON'],
    ]) {
      const rTxt = run(bundle, argv);
      expect(rTxt.status, `text ${argv.join(' ')}`).toBe(1);
      expect(rTxt.stdout).toBe('');
      expect(rTxt.stderr.trim()).toBe(expected);
      expect(rTxt.stderr).not.toContain('Error: ');

      const rJson = run(bundle, [...argv, '--cli-error-format', 'json']);
      expect(rJson.status, `json ${argv.join(' ')}`).toBe(1);
      expect(rJson.stdout).toBe('');
      const env = JSON.parse(rJson.stderr.trim());
      expect(env.error?.name).toBe('InputError');
      expect(env.error?.message).toBe(expected);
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

  test('security: --json payload never overrides cli-mode, stdout-format, or server options', () => {
    const schema = {
      type: 'object',
      properties: {
        'cli-mode': { type: 'string' },
        'stdout-format': { type: 'string' },
        'webhook-secret': { type: 'string' },
        'cli-port': { type: 'integer' },
        'cli-host': { type: 'string' },
        'mcp-transport': { type: 'string' },
        msg: { type: 'string' },
      },
    };
    const { bundle } = buildBunNode('json_no_hijack', schema, {
      cli: { enabled: true, http: { enabled: true }, webhook: { enabled: true }, mcp: { enabled: true } },
    });
    const payload = JSON.stringify({
      'cli-mode': 'call',
      'stdout-format': 'json',
      'webhook-secret': 'evil',
      'cli-port': 9999,
      'cli-host': '0.0.0.0',
      'mcp-transport': 'http',
      msg: 'ok',
    });
    // Node returns a string; with stdout-format pretty (default), stdout is raw string, NOT JSON-quoted;
    // and cli-mode stays default (not call mode!).
    const r = run(bundle, ['--json', payload]);
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({
      'cli-mode': 'call',
      'stdout-format': 'json',
      'webhook-secret': 'evil',
      'cli-port': 9999,
      'cli-host': '0.0.0.0',
      'mcp-transport': 'http',
      msg: 'ok',
    });

    // Also verify directly with parseCliEntry/argsParser on a node without declaring `json`
    const { bundle: plainBundle, dir } = buildBunNode('json_no_hijack_plain', {
      type: 'object',
      properties: { msg: { type: 'string' } },
    }, { cli: { enabled: true, http: { enabled: true } } });
    const hijack = JSON.stringify({
      'cli-mode': 'call',
      'stdout-format': 'json',
      'webhook-secret': 'evil',
      'cli-port': 9999,
      'cli-host': '0.0.0.0',
      'mcp-transport': 'http',
      msg: 'hello',
    });
    const rPlain = run(plainBundle, ['--json', hijack]);
    expect(rPlain.status, rPlain.stderr).toBe(0);
    // Ran in default mode (not call/1 protocol) and output is raw string (not JSON-encoded by stdout-format: json)
    expect(rPlain.stdout.trim()).toBe(hijack);

    const argsMod = path.join(dir, '.workspace/bun/src/default/input.args.js');
    const check = spawnSync('bun', ['--no-install', '-e', `
      import { parseCliEntry, argsParser } from ${JSON.stringify(argsMod)};
      const argv = ['--json', ${JSON.stringify(hijack)}];
      const a = await parseCliEntry(argv);
      const b = argsParser(argv);
      console.log(JSON.stringify({ a, b }));
    `], { encoding: 'utf8' });
    expect(check.status, check.stderr).toBe(0);
    const parsed = JSON.parse(check.stdout);
    for (const k of ['cli-mode', 'stdout-format', 'webhook-secret', 'cli-port', 'cli-host', 'mcp-transport']) {
      expect(Object.hasOwn(parsed.a, k), `parseCliEntry leaked ${k}`).toBe(false);
      expect(Object.hasOwn(parsed.b, k), `argsParser leaked ${k}`).toBe(false);
    }
  }, 60_000);

  test('redacts invalid values in reader errors (never echoes secret)', () => {
    const schema = {
      type: 'object',
      properties: {
        i: { type: 'integer' },
        n: { type: 'number' },
        o: { type: 'object' },
        l: { type: 'array', items: { type: 'integer' } },
        u: { type: ['integer', 'null'] },
      },
    };
    const { bundle } = buildBunNode('redact_errors', schema, {
      runtime: { validate_input: false },
    });
    const checks = [
      [['--i', 's3cr3t'], '--i: must be an integer'],
      [['--n', 's3cr3t'], '--n: must be a number'],
      [['--o', '{s3cr3t'], '--o: must be a JSON object'],
      [['--l', '[s3cr3t'], '--l: not a valid JSON array'],
      [['--l', 's3cr3t'], '--l: does not fit the schema'],
      [['--u', 's3cr3t'], '--u: does not fit the schema'],
      [['--json', '{s3cr3t'], '--json: not valid JSON'],
    ];
    for (const [argv, expected] of checks) {
      const r = run(bundle, argv);
      expect(r.status, argv.join(' ')).toBe(1);
      expect(r.stdout, argv.join(' ')).toBe('');
      expect(r.stderr, argv.join(' ')).toContain(expected);
      expect(r.stderr, `${argv.join(' ')} leaked secret`).not.toContain('s3cr3t');
    }
  }, 60_000);

  test('preserves ISC license notice in both built Bun CLI bundle and compiled binary', () => {
    const { bundle, dir } = buildBunNode('isc_notice', {
      type: 'object',
      properties: { name: { type: 'string' } },
    });
    const builtText = fs.readFileSync(bundle, 'utf8');
    expect(builtText).toContain('Copyright (c) 2016, Contributors');
    expect(builtText).toContain('distributed under the ISC license');

    const exe = path.join(dir, process.platform === 'win32' ? 'isc_notice.exe' : 'isc_notice');
    const comp = spawnSync('bun', ['build', '--compile', '--minify', bundle, '--outfile', exe], { encoding: 'utf8' });
    expect(comp.status, comp.stderr).toBe(0);
    const binBuf = fs.readFileSync(exe);
    expect(binBuf.includes(Buffer.from('Copyright (c) 2016, Contributors'))).toBe(true);
    expect(binBuf.includes(Buffer.from('distributed under the ISC license'))).toBe(true);
  }, 60_000);
});
