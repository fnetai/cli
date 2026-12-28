import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const EXE_EXT = process.platform === 'win32' ? '.exe' : '';
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;

const CARGO_TARGET = resolveTestCargoTargetDir('fnet-rust-step2-619-target-');
const TMP_DIRS = CARGO_TARGET.owned ? [CARGO_TARGET.dir] : [];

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

function buildRustNode(name, input, extraFeatures = {}) {
  const dir = makeTempDir(`fnet-s2-${name}-`, {
    'fnode.yml': JSON.stringify({
      name: `s2-${name}`,
      ...(input !== undefined ? { input } : {}),
      features: { runtime: { type: 'rust' }, cli: { enabled: true }, ...extraFeatures },
    }),
    'src/index.rs': 'use serde_json::Value;\npub fn default(a: Value) -> Result<Value, Box<dyn std::error::Error>> { Ok(Value::String(a.to_string())) }\n',
  });
  const res = spawnSync(process.execPath, [FNODE_CLI, 'build', '--dev'], {
    cwd: dir,
    env: { ...process.env, CARGO_TARGET_DIR: CARGO_TARGET.dir },
    encoding: 'utf8',
    timeout: 180_000,
  });
  expect(res.status, `${name}: ${res.stdout}\n${res.stderr}`).toBe(0);
  return { dir, bin: path.join(dir, '.workspace', 'rust', '.bin', `s2-${name}${EXE_EXT}`) };
}

function run(bin, args) {
  return spawnSync(bin, args, { encoding: 'utf8' });
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Rust CLI flags step 2 (#619)', () => {
  test.if(HAS_CARGO)('help=schema prints JSON even with validate_input: false, -h/-V/--help/--version win, -- stops parsing, --stdout-format requires value, and longest-match find_schema_node works', () => {
    const schema = {
      type: 'object',
      properties: {
        name: { type: 'string' },
        help: { type: 'string' },
        version: { type: 'string' },
        h: { type: 'string' },
        V: { type: 'string' },
        'a.b': { type: 'object', properties: { c: { type: 'string' } } },
      },
      required: ['name'],
    };
    const { dir, bin } = buildRustNode('help-meta', schema, { runtime: { type: 'rust', validate_input: false } });

    // --help=schema prints exact JSON schema even with validate_input: false
    const hs = run(bin, ['--help=schema']);
    expect(hs.status, hs.stderr).toBe(0);
    expect(JSON.parse(hs.stdout)).toEqual(schema);

    // -h, --help, -V, --version win over declared properties of the same name
    expect(run(bin, ['-h']).status).toBe(0);
    expect(run(bin, ['--help']).stdout).toContain('--help=schema');
    expect(run(bin, ['-V']).stdout).toContain('s2-help-meta');
    expect(run(bin, ['--version']).stdout).toContain('s2-help-meta');

    // -- stops parsing silently
    const dd = run(bin, ['--name', 'Ada', '--', '--name', 'Ignored', 'pos']);
    expect(dd.status, dd.stderr).toBe(0);
    expect(JSON.parse(dd.stdout)).toEqual({ name: 'Ada' });
    expect(dd.stderr).toBe('');

    // --stdout-format missing value fails cleanly (including before another --flag)
    const sf1 = run(bin, ['--name', 'Ada', '--stdout-format']);
    expect(sf1.status).toBe(1);
    expect(sf1.stderr.trim()).toBe('--stdout-format: needs a value');
    const sf2 = run(bin, ['--stdout-format', '--name', 'Ada']);
    expect(sf2.status).toBe(1);
    expect(sf2.stderr.trim()).toBe('--stdout-format: needs a value');

    // Generated find_schema_node uses longest match first for a.b -> c
    const cliRs = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'src', 'bin', 'cli.rs'), 'utf8');
    expect(cliRs).toContain("rfind('.')");

    // Project without input: prints {} for --help=schema
    const empty = buildRustNode('help-empty', undefined);
    const emptyHs = run(empty.bin, ['--help=schema']);
    expect(emptyHs.status).toBe(0);
    expect(JSON.parse(emptyHs.stdout)).toEqual({});
  }, 240_000);

  test.if(HAS_CARGO)('missing values, strict booleans, --no-=val refusal, repeated scalar bool last-wins, and --lb list', () => {
    const schema = {
      type: 'object',
      properties: {
        s: { type: 'string' },
        b: { type: 'boolean' },
        lb: { type: 'array', items: { type: 'boolean' } },
      },
    };
    const { bin } = buildRustNode('bools', schema);

    // Missing value & empty string & negative text
    const sm = run(bin, ['--s']);
    expect(sm.status).toBe(1);
    expect(sm.stderr.trim()).toBe('--s: needs a value');
    const sm2 = run(bin, ['--s', '--b']);
    expect(sm2.status).toBe(1);
    expect(sm2.stderr.trim()).toBe('--s: needs a value');
    expect(JSON.parse(run(bin, ['--s=']).stdout)).toEqual({ s: '' });
    expect(JSON.parse(run(bin, ['--s', '']).stdout)).toEqual({ s: '' });
    expect(JSON.parse(run(bin, ['--s', '-5']).stdout)).toEqual({ s: '-5' });

    // Strict booleans: only true/false as next word, -flag starts next flag, anything else refused
    for (const bad of ['yes', 'no', '1', 'x', 's3cr3t']) {
      const r = run(bin, ['--b', bad]);
      expect(r.status, `--b ${bad}`).toBe(1);
      expect(r.stderr.trim()).toBe('--b: must be true or false');
      expect(r.stderr).not.toContain(`not "${bad}"`);
      expect(r.stderr).not.toContain('s3cr3t');
    }
    expect(run(bin, ['--b', '-h']).status).toBe(0);
    expect(run(bin, ['--b', '-h']).stdout).toContain('Usage:');
    expect(run(bin, ['--b', '-V']).stdout).toContain('s2-bools');

    // --no-b=false refused
    const nob = run(bin, ['--no-b=false']);
    expect(nob.status).toBe(1);
    expect(nob.stderr.trim()).toBe('--no-b: takes no value');

    // Repeated scalar boolean: last wins
    expect(JSON.parse(run(bin, ['--b', '--b']).stdout)).toEqual({ b: true });
    expect(JSON.parse(run(bin, ['--b', '--no-b']).stdout)).toEqual({ b: false });
    expect(JSON.parse(run(bin, ['--no-b', '--b']).stdout)).toEqual({ b: true });

    // List of booleans: bare --lb => [true], repeated appends, --no-lb appends false, JSON array works
    expect(JSON.parse(run(bin, ['--lb']).stdout)).toEqual({ lb: [true] });
    expect(JSON.parse(run(bin, ['--lb', '--lb']).stdout)).toEqual({ lb: [true, true] });
    expect(JSON.parse(run(bin, ['--lb', '--no-lb']).stdout)).toEqual({ lb: [true, false] });
    expect(JSON.parse(run(bin, ['--lb', '[true,false]']).stdout)).toEqual({ lb: [true, false] });
    const lby = run(bin, ['--lb', 'yes']);
    expect(lby.status).toBe(1);
    expect(lby.stderr.trim()).toBe('--lb: must be true or false');
    expect(lby.stderr).not.toContain('yes');

    // Repeated scalar string stays refused (promoted to array) with unified wording
    const sRep = run(bin, ['--s', 'a', '--s', 'b']);
    expect(sRep.status).toBe(1);
    expect(sRep.stderr.trim()).toBe('--s: takes one value, but was given several');

    // Empty / single-entry JSON lists and root lists keep plain type wording
    const sEmpty = run(bin, ['--json', '{"s":[]}']);
    expect(sEmpty.status).toBe(1);
    expect(sEmpty.stderr.trim()).toBe('--s: must be a string');

    const sOne = run(bin, ['--json', '{"s":["a"]}']);
    expect(sOne.status).toBe(1);
    expect(sOne.stderr.trim()).toBe('--s: must be a string');

    const rootOne = run(bin, ['--json', '[1]']);
    expect(rootOne.status).toBe(1);
    expect(rootOne.stderr.trim()).toBe('input: must be an object');

    const rootTwo = run(bin, ['--json', '[1,2]']);
    expect(rootTwo.status).toBe(1);
    expect(rootTwo.stderr.trim()).toBe('input: must be an object');
  }, 240_000);

  test.if(HAS_CARGO)('typed numbers (1e3, 3.0, 0x10, 007, +5, exact >2^53), multi-type & nullable, and object merge in both orders', () => {
    const schema = {
      type: 'object',
      properties: {
        i: { type: 'integer' },
        n: { type: 'number' },
        sn: { type: ['string', 'null'] },
        inn: { type: ['integer', 'null'] },
        multi: { type: ['string', 'integer'] },
        o: { type: 'object', properties: { s: { type: 'string' }, i: { type: 'integer' } } },
      },
    };
    const { bin } = buildRustNode('nums', schema);

    expect(JSON.parse(run(bin, ['--i', '1e3']).stdout)).toEqual({ i: 1000 });
    expect(JSON.parse(run(bin, ['--i', '3.0']).stdout)).toEqual({ i: 3 });
    expect(JSON.parse(run(bin, ['--i', '0x10']).stdout)).toEqual({ i: 16 });
    expect(JSON.parse(run(bin, ['--i', '007']).stdout)).toEqual({ i: 7 });
    expect(JSON.parse(run(bin, ['--n', '+5']).stdout)).toEqual({ n: 5 });
    // Keep >2^53 integer exact in raw stdout string (before JSON.parse rounds it in JS)
    expect(run(bin, ['--i', '9007199254740993']).stdout.trim()).toBe('{"i":9007199254740993}');
    expect(run(bin, ['--i', '3.5']).status).toBe(1);
    expect(run(bin, ['--i', 'abc']).status).toBe(1);
    expect(run(bin, ['--n', '1e400']).status).toBe(1);
    expect(run(bin, ['--n', 'Infinity']).status).toBe(1);

    // Multi-type & nullable (Point 3)
    expect(JSON.parse(run(bin, ['--sn', 'null']).stdout)).toEqual({ sn: 'null' });
    expect(JSON.parse(run(bin, ['--inn', 'null']).stdout)).toEqual({ inn: null });
    expect(JSON.parse(run(bin, ['--inn', '5']).stdout)).toEqual({ inn: 5 });
    expect(JSON.parse(run(bin, ['--multi', '5']).stdout)).toEqual({ multi: 5 });
    expect(JSON.parse(run(bin, ['--multi', 'a']).stdout)).toEqual({ multi: 'a' });

    // Untyped values follow the shared yargs-parser number table (Bun parity)
    expect(JSON.parse(run(bin, ['--lead', '01']).stdout)).toEqual({ lead: '01' });
    expect(JSON.parse(run(bin, ['--phone', '+4912345678']).stdout)).toEqual({ phone: '+4912345678' });
    expect(JSON.parse(run(bin, ['--hex', '0x10']).stdout)).toEqual({ hex: 16 });
    expect(JSON.parse(run(bin, ['--big', '1e20']).stdout)).toEqual({ big: '1e20' });
    expect(JSON.parse(run(bin, ['--upper', '1E5']).stdout)).toEqual({ upper: '1E5' });
    expect(JSON.parse(run(bin, ['--dot', '.5']).stdout)).toEqual({ dot: 0.5 });
    expect(JSON.parse(run(bin, ['--trail', '1.']).stdout)).toEqual({ trail: 1 });
    expect(run(bin, ['--negz', '-0']).stdout.trim()).toBe('{"negz":0}');

    // Object deep-merge in both orders (Point 4)
    expect(JSON.parse(run(bin, ['--o', '{"s":"a"}', '--o.i', '3']).stdout)).toEqual({ o: { s: 'a', i: 3 } });
    expect(JSON.parse(run(bin, ['--o.i', '3', '--o', '{"s":"a"}']).stdout)).toEqual({ o: { s: 'a', i: 3 } });
    expect(JSON.parse(run(bin, ['--o.i', '3', '--o', '{"s":"a","i":9}']).stdout)).toEqual({ o: { s: 'a', i: 9 } });
    expect(JSON.parse(run(bin, ['--o', '{"s":"a","i":9}', '--o.i', '3']).stdout)).toEqual({ o: { s: 'a', i: 3 } });
  }, 240_000);

  test.if(HAS_CARGO)('kebab/camel spelling, exact match wins, nested spelling, dot.ted key, short flags, and refused names', () => {
    const schema = {
      type: 'object',
      additionalProperties: false,
      properties: {
        s: { type: 'string' },
        b: { type: 'boolean' },
        dryRun: { type: 'boolean' },
        'kebab-case': { type: 'integer' },
        bothOne: { type: 'string' },
        'both-one': { type: 'string' },
        'dot.ted': { type: 'string' },
        server: {
          type: 'object',
          properties: { maxRetries: { type: 'integer' } },
        },
        'a.b': {
          type: 'object',
          properties: { c: { type: 'string' } },
        },
      },
    };
    const { bin } = buildRustNode('names', schema);

    // Kebab <-> camel resolves to declared spelling (including --no- and nested segments)
    expect(JSON.parse(run(bin, ['--dry-run']).stdout)).toEqual({ dryRun: true });
    expect(JSON.parse(run(bin, ['--no-dry-run']).stdout)).toEqual({ dryRun: false });
    expect(JSON.parse(run(bin, ['--kebabCase', '5']).stdout)).toEqual({ 'kebab-case': 5 });
    expect(JSON.parse(run(bin, ['--server.max-retries', '3']).stdout)).toEqual({ server: { maxRetries: 3 } });

    // When both spellings are declared, exact match wins
    expect(JSON.parse(run(bin, ['--bothOne', 'a', '--both-one', 'b']).stdout)).toEqual({ bothOne: 'a', 'both-one': 'b' });

    // Literal dotted keys stay intact
    expect(JSON.parse(run(bin, ['--dot.ted', 'x']).stdout)).toEqual({ 'dot.ted': 'x' });
    expect(JSON.parse(run(bin, ['--a.b.c', '5']).stdout)).toEqual({ 'a.b': { c: '5' } });

    // Declared single-letter short flags work, including after bare boolean (--b -s a); --S must NOT fold to s
    expect(JSON.parse(run(bin, ['-s', 'ada']).stdout)).toEqual({ s: 'ada' });
    expect(JSON.parse(run(bin, ['--b', '-s', 'ada']).stdout)).toEqual({ b: true, s: 'ada' });
    expect(run(bin, ['--S', 'ada']).status).toBe(1);
    expect(run(bin, ['-x', '1']).status).toBe(1);

    // Refused names (empty name and prototype-pollution keys)
    expect(run(bin, ['--=x']).status).toBe(1);
    expect(run(bin, ['--=x']).stderr.trim()).toBe('"": is not allowed as a name');
    expect(run(bin, ['--no-']).status).toBe(1);
    expect(run(bin, ['--no-']).stderr.trim()).toBe('"": is not allowed as a name');
    for (const bad of ['--__proto__.x', '--constructor.x', '--prototype.x', '--no-__proto__']) {
      const r = run(bin, [bad, '1']);
      expect(r.status, bad).toBe(1);
      expect(r.stderr.trim()).toBe(`${bad}: is not allowed as a name`);
    }
  }, 240_000);

  test.if(HAS_CARGO)('--no-x precedence, partial respelling, union bool bare/-, list item nodes, strict --b=', () => {
    const schema = {
      type: 'object',
      properties: {
        s: { type: 'string' },
        b: { type: 'boolean' },
        bn: { type: ['boolean', 'null'] },
        bs: { type: ['boolean', 'string'] },
        sb: { type: ['string', 'boolean'] },
        lm: { type: 'array', items: { type: ['string', 'integer'] } },
        lin: { type: 'array', items: { type: ['integer', 'null'] } },
        camelObj: { type: 'object' },
        camelBox: { type: 'object', properties: { innerName: { type: 'string' } } },
        cache: { type: 'boolean' },
        noCache: { type: 'boolean' },
      },
    };
    const { bin } = buildRustNode('respelled_opts', schema);

    // 2: --no-cache prefers exact `cache` over alternate `noCache`
    expect(JSON.parse(run(bin, ['--no-cache']).stdout)).toEqual({ cache: false });

    // 3: respell as far as schema goes, keep undeclared suffix verbatim
    expect(JSON.parse(run(bin, ['--camel-obj.foo', '1']).stdout)).toEqual({ camelObj: { foo: 1 } });
    expect(JSON.parse(run(bin, ['--camel-box.zz', '5']).stdout)).toEqual({ camelBox: { zz: 5 } });
    expect(JSON.parse(run(bin, ['--camel-box.inner-name', '5']).stdout)).toEqual({ camelBox: { innerName: '5' } });

    // 4: union boolean bare flag and `-` starting next flag
    expect(JSON.parse(run(bin, ['--bn', '-s', 'a']).stdout)).toEqual({ bn: true, s: 'a' });
    expect(JSON.parse(run(bin, ['--bs']).stdout)).toEqual({ bs: true });
    expect(JSON.parse(run(bin, ['--sb']).stdout)).toEqual({ sb: true });
    expect(JSON.parse(run(bin, ['--bn', 'null']).stdout)).toEqual({ bn: null });

    // 5: list items parsed by node graph (full multi-type + nullable rules)
    expect(JSON.parse(run(bin, ['--lm', '5']).stdout)).toEqual({ lm: [5] });
    expect(JSON.parse(run(bin, ['--lm', 'a']).stdout)).toEqual({ lm: ['a'] });
    expect(JSON.parse(run(bin, ['--lin', 'null']).stdout)).toEqual({ lin: [null] });
    expect(JSON.parse(run(bin, ['--lin', '5']).stdout)).toEqual({ lin: [5] });

    // 6: --b=1 and --b=yes match space-separated error text
    for (const bad of ['1', 'yes', '0', 'no', 's3cr3t']) {
      const r = run(bin, [`--b=${bad}`]);
      expect(r.status, `--b=${bad}`).toBe(1);
      expect(r.stderr.trim()).toBe('--b: must be true or false');
      expect(r.stderr).not.toContain(`not "${bad}"`);
      expect(r.stderr).not.toContain('s3cr3t');
    }
    expect(JSON.parse(run(bin, ['--b=true']).stdout)).toEqual({ b: true });
    expect(JSON.parse(run(bin, ['--b=false']).stdout)).toEqual({ b: false });
  }, 240_000);

  test.if(HAS_CARGO)('security: declared webhookSecret or webhook-secret never disables webhook HMAC verification', async () => {
    for (const [label, propName] of [
      ['camel', 'webhookSecret'],
      ['kebab', 'webhook-secret'],
    ]) {
      const { bin } = buildRustNode(
        `hook-${label}`,
        { type: 'object', properties: { [propName]: { type: 'string' }, cliPort: { type: 'integer' } } },
        { cli: { enabled: true, webhook: { enabled: true } } }
      );
      const child = spawn(bin, ['--cli-mode', 'webhook', '--cli-port', '0', '--cli-host', '127.0.0.1', '--webhook-secret', 'topsecret'], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      try {
        const port = await new Promise((resolve, reject) => {
          let buf = '';
          const timer = setTimeout(() => reject(new Error(`timeout waiting for webhook port (${buf})`)), 10_000);
          const onData = (d) => {
            buf += d.toString('utf8');
            const m = buf.match(/port (\d+)/i);
            if (m) {
              clearTimeout(timer);
              resolve(Number(m[1]));
            }
          };
          child.stdout.on('data', onData);
          child.stderr.on('data', onData);
          child.once('exit', (code) => {
            clearTimeout(timer);
            reject(new Error(`webhook exited early (${code}): ${buf}`));
          });
        });
        const resp = await fetch(`http://127.0.0.1:${port}/webhook`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        expect(resp.status, `${label}: unsigned POST must be 401`).toBe(401);
      } finally {
        child.kill('SIGTERM');
        await new Promise((r) => child.once('exit', r));
      }
    }
  }, 240_000);

  test.if(HAS_CARGO)('(value, is_item) rule, no hang on mutual list-of-lists, order-independent array unions', () => {
    const schema = {
      type: 'object',
      properties: {
        as: { type: ['array', 'string'], items: { type: 'string' } },
        sa: { type: ['string', 'array'], items: { type: 'string' } },
        ai: { type: ['array', 'integer'], items: { type: 'integer' } },
        ia: { type: ['integer', 'array'], items: { type: 'integer' } },
        an: { type: ['array', 'null'], items: { type: 'string' } },
        na: { type: ['null', 'array'], items: { type: 'string' } },
        so: { type: ['string', 'object'] },
        os: { type: ['object', 'string'] },
        x: { $ref: '#/$defs/A' },
        ll: { type: 'array', items: { type: 'array', items: { type: 'integer' } } },
        lb: { type: 'array', items: { type: 'boolean' } },
      },
      $defs: {
        A: { type: 'array', items: { $ref: '#/$defs/B' } },
        B: { type: 'array', items: { $ref: '#/$defs/A' } },
      },
    };
    const { bin } = buildRustNode('array_union', schema);

    // (a) Mutual list-of-lists cycle and plain list-of-lists terminate immediately (5s timeout)
    const rx = spawnSync(bin, ['--x', '5'], { encoding: 'utf8', timeout: 5_000 });
    expect(rx.error, 'mutual list-of-lists must not hang').toBeUndefined();
    expect(rx.status).toBe(1);
    expect(rx.stderr.trim()).toBe('--x: must be a list');

    const rll = spawnSync(bin, ['--ll', '5'], { encoding: 'utf8', timeout: 5_000 });
    expect(rll.error).toBeUndefined();
    expect(rll.status).toBe(1);
    expect(rll.stderr.trim()).toBe('--ll: must be a list');
    expect(JSON.parse(run(bin, ['--ll', '[[5]]']).stdout)).toEqual({ ll: [[5]] });
    expect(JSON.parse(run(bin, ['--x', '[]']).stdout)).toEqual({ x: [] });

    // (b) With string among types, ["a","b"] and {"a":1} stay text regardless of order
    expect(JSON.parse(run(bin, ['--as', '["a","b"]']).stdout)).toEqual({ as: '["a","b"]' });
    expect(JSON.parse(run(bin, ['--sa', '["a","b"]']).stdout)).toEqual({ sa: '["a","b"]' });
    expect(JSON.parse(run(bin, ['--so', '{"a":1}']).stdout)).toEqual({ so: '{"a":1}' });
    expect(JSON.parse(run(bin, ['--os', '{"a":1}']).stdout)).toEqual({ os: '{"a":1}' });

    // (c) [array, null] and [null, array] parse null as null, single item wrapped as array
    expect(JSON.parse(run(bin, ['--an', 'null']).stdout)).toEqual({ an: null });
    expect(JSON.parse(run(bin, ['--na', 'null']).stdout)).toEqual({ na: null });
    expect(JSON.parse(run(bin, ['--an', 'a']).stdout)).toEqual({ an: ['a'] });
    expect(JSON.parse(run(bin, ['--na', 'a']).stdout)).toEqual({ na: ['a'] });
    expect(JSON.parse(run(bin, ['--an', '["a"]']).stdout)).toEqual({ an: ['a'] });

    // (d) Order-independent scalar unions: single fits as scalar, second promotes to array
    expect(JSON.parse(run(bin, ['--as', 'a']).stdout)).toEqual({ as: 'a' });
    expect(JSON.parse(run(bin, ['--sa', 'a']).stdout)).toEqual({ sa: 'a' });
    expect(JSON.parse(run(bin, ['--as', 'a', '--as', 'b']).stdout)).toEqual({ as: ['a', 'b'] });
    expect(JSON.parse(run(bin, ['--sa', 'a', '--sa', 'b']).stdout)).toEqual({ sa: ['a', 'b'] });
    expect(JSON.parse(run(bin, ['--ai', '5']).stdout)).toEqual({ ai: 5 });
    expect(JSON.parse(run(bin, ['--ia', '5']).stdout)).toEqual({ ia: 5 });
    expect(JSON.parse(run(bin, ['--ai', '5', '--ai', '6']).stdout)).toEqual({ ai: [5, 6] });
    expect(JSON.parse(run(bin, ['--ia', '5', '--ia', '6']).stdout)).toEqual({ ia: [5, 6] });

    // Bare --lb and --no-lb remain list items
    expect(JSON.parse(run(bin, ['--lb', '--no-lb']).stdout)).toEqual({ lb: [true, false] });
  }, 240_000);

  test.if(HAS_CARGO)('value-based repeat merge without silent loss and --li x item error path', () => {
    const schema = {
      type: 'object',
      properties: {
        ba: { type: ['boolean', 'array'], items: { type: 'string' } },
        bs: { type: ['boolean', 'string'] },
        b: { type: 'boolean' },
        lb: { type: 'array', items: { type: 'boolean' } },
        li: { type: 'array', items: { type: 'integer' } },
        o: { type: 'object', properties: { ba: { type: ['array', 'boolean'], items: { type: 'string' } } } },
      },
    };
    const { bin } = buildRustNode('repeat_merge', schema);

    // (a) [boolean, array<string>] repeated strings combine into list (root & nested)
    expect(JSON.parse(run(bin, ['--ba', 'a', '--ba', 'b']).stdout)).toEqual({ ba: ['a', 'b'] });
    expect(JSON.parse(run(bin, ['--o.ba', 'a', '--o.ba', 'b']).stdout)).toEqual({ o: { ba: ['a', 'b'] } });

    // (b) [boolean, string] repeated values do NOT silently drop the first value
    expect(run(bin, ['--bs', 'a', '--bs', 'b']).status).toBe(1);
    expect(run(bin, ['--bs', 'a', '--bs']).status).toBe(1);

    // (c) [boolean, array<string>] string followed by --no-ba does NOT silently drop `a`
    expect(run(bin, ['--ba', 'a', '--no-ba']).status).toBe(1);

    // Both booleans: last wins
    expect(JSON.parse(run(bin, ['--ba', '--no-ba']).stdout)).toEqual({ ba: false });
    expect(JSON.parse(run(bin, ['--b', '--no-b', '--b']).stdout)).toEqual({ b: true });

    // (d) array item followed by JSON array appends instead of dropping 2
    expect(JSON.parse(run(bin, ['--li', '2', '--li', '[1]']).stdout)).toEqual({ li: [2, 1] });
    expect(JSON.parse(run(bin, ['--li', '[1]', '--li', '2']).stdout)).toEqual({ li: [1, 2] });
    expect(JSON.parse(run(bin, ['--lb', '[true]', '--lb', 'false']).stdout)).toEqual({ lb: [true, false] });

    // (e) --li x reports item error in unified lines format
    const rli = run(bin, ['--li', 'x']);
    expect(rli.status).toBe(1);
    expect(rli.stderr.trim()).toBe('--li: item 1 must be an integer');

    // Object followed by scalar on the same path must NOT silently drop the object
    expect(run(bin, ['--o', '{"ba":["a"]}', '--o', '5']).status).toBe(1);
    // Object followed by nested flag for a different path still overrides the leaf (wrapping list items)
    expect(JSON.parse(run(bin, ['--o', '{"ba":"a"}', '--o.ba', 'b']).stdout)).toEqual({ o: { ba: ['b'] } });
  }, 240_000);
});
