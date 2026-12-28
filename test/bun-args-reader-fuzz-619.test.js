import { describe, test, expect } from 'bun:test';
import yargsParser from 'yargs-parser';
import { readCliArgs, deepMerge, InputError } from '../template/common/args-reader.js';
import { extractFlags } from '../src/builder/schema/flags.js';
import { flagNodesForBun } from '../src/builder/common/input-schema.js';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

function normalizeYargs(parsed) {
  const { _, ...rest } = parsed;
  return { _: _, input: rest };
}

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) {
      out[k] = sortKeys(v[k]);
    }
    return out;
  }
  return v;
}

const UNDECLARED_FLAGS = [
  'zz', 'foo-bar', 'fooBar', 'FOO-BAR', 'foo_bar', 'a-b.c-d', 'a.b', 'a.b-c',
  'foo-1', 'foo-1a', 'a--b', 'no-zz', 'no-foo-bar', 'x', 'n', 'p.q.r',
  'a..b', 'a.', '.a', '-x',
];
const UNDECLARED_VALUES = [
  '0', '-0', '1', '-5', '0x10', '0x0', '0x20000000000000',
  '1e3', '1e-5', '1e+5', '1e15', '1e16', '1e20', '1e30', '1e309',
  '00', '007', '08', '0e5', '3.0', '.5', '-.5', '5.', '-5.', '+5',
  '9007199254740991', '-9007199254740991', '9007199254740992', '-9007199254740992', '9007199254740993',
  'true', 'false', 'null', 'NaN', 'Infinity', '1_000',
  '', ' 5', '5 ', 'hello', '"quoted"', "'single'", 'b=c', '-', '-x', 'pos',
];
const SHORT_TOKENS = [
  '-a', '-x', '-abc', '-x5', '-ab5', '-n=5', '-ab=3', '-a=b=c',
  '-a.b=1', '-a.b', '-a-b', '-a/usr', '-ab', '-n',
];

describe('Bun args-reader 100k seeded parity vs yargs-parser (#619)', () => {
  test('yardstick yargs-parser is pinned to exact 22.0.1', () => {
    const pkgUrl = import.meta.resolve('yargs-parser/package.json');
    const pkg = JSON.parse(require('node:fs').readFileSync(new URL(pkgUrl), 'utf8'));
    expect(pkg.version).toBe('22.0.1');
  });

  test('Set A: 50,000 random no-schema command lines match yargs-parser 22.0.1 exactly', () => {
    const rng = mulberry32(0x619a0001);
    const diffs = [];

    for (let i = 0; i < 50_000; i++) {
      const len = 1 + Math.floor(rng() * 5);
      const argv = [];
      let sawSep = false;
      for (let j = 0; j < len; j++) {
        const kind = rng();
        if (!sawSep && kind < 0.08) {
          argv.push('--');
          sawSep = true;
        } else if (kind < 0.42) {
          const f = pick(rng, UNDECLARED_FLAGS);
          argv.push(`--${f}`);
          if (rng() < 0.65) argv.push(pick(rng, UNDECLARED_VALUES));
        } else if (kind < 0.68) {
          const f = pick(rng, UNDECLARED_FLAGS);
          argv.push(`--${f}=${pick(rng, UNDECLARED_VALUES)}`);
        } else if (kind < 0.85) {
          argv.push(pick(rng, SHORT_TOKENS));
          if (rng() < 0.45) argv.push(pick(rng, UNDECLARED_VALUES));
        } else {
          argv.push(pick(rng, ['pos', 'word', '-', '-5', '123', 'foo']));
        }
      }

      const got = readCliArgs(argv, { graph: { root: 0, nodes: [] }, strictInput: true });
      const exp = normalizeYargs(yargsParser(argv));
      const gotNorm = sortKeys({ _: got.positionals, input: got.input });
      const expNorm = sortKeys(exp);

      if (JSON.stringify(gotNorm) !== JSON.stringify(expNorm)) {
        diffs.push({ argv, got: gotNorm, exp: expNorm });
        if (diffs.length >= 20) break;
      }
    }

    if (diffs.length > 0) {
      throw new Error(`Set A mismatches (${diffs.length} shown):\n` + diffs.map((d) =>
        `  argv=${JSON.stringify(d.argv)}\n    got=${JSON.stringify(d.got)}\n    exp=${JSON.stringify(d.exp)}`
      ).join('\n'));
    }

    // Explicit 22.0.1 cases from review
    const exactCases = [
      ['--x', '5', '--x', '1'],
      ['--zz', '1', '--zz', '2', '--zz', '1'],
      ['--zz', 'a', '--zz', '1'],
      ['--a.b', 'x', '-a=1'],
      ['-ab', '--', '--x'],
      ['-n', '--', '-h'],
      ['-a.b=1'],
      ['-a.b', '1'],
      ['-a-b'],
      ['-a/usr'],
      ['--no-zz', '--zz', '1'],
      ['--a..b=1'],
      ['--a.=1'],
      ['--.a=1'],
      ['---x'],
      ['--apiURL-v2', 'x'],
      ['-a5b'],
      ['-a_b'],
      ['-a.'],
      ['---'],
    ];
    for (const argv of exactCases) {
      const got = readCliArgs(argv, { graph: { root: 0, nodes: [] }, strictInput: true });
      expect(got.help, argv.join(' ')).toBeNull();
      const { _: gotUnder, ...gotFlags } = got.input;
      const gotPos = gotUnder !== undefined ? [...got.positionals, ...(Array.isArray(gotUnder) ? gotUnder : [gotUnder])] : got.positionals;
      expect(sortKeys({ _: gotPos, input: gotFlags }), argv.join(' '))
        .toEqual(sortKeys(normalizeYargs(yargsParser(argv))));
    }
  }, 60_000);

  test('Set A chars: 50,000 character-built command lines match yargs-parser 22.0.1 exactly', () => {
    const rng = mulberry32(0x619c0003);
    const alphabet = [...'aabBC150..--=_/:"\' ', 'é'];
    const prefixes = ['-', '--', '--', '-', '', 'no-', '--no-'];
    const makeWord = () => {
      const n = Math.floor(rng() * 6);
      let s = pick(rng, prefixes);
      for (let i = 0; i < n; i++) s += pick(rng, alphabet);
      return s;
    };
    const diffs = [];
    for (let i = 0; i < 50_000; i++) {
      const len = 1 + Math.floor(rng() * 3);
      const argv = Array.from({ length: len }, makeWord);
      if (argv.some((w) => w === '-h' || w === '-V' || w === '--help' || w === '--version' || w === '--help=schema')) {
        continue;
      }
      let got;
      try {
        const res = readCliArgs(argv, { graph: { root: 0, nodes: [] }, strictInput: true });
        if (res.help || res.version) continue;
        got = sortKeys({ _: res.positionals, input: res.input });
      } catch (err) {
        if (err instanceof InputError) continue;
        throw err;
      }
      const exp = sortKeys(normalizeYargs(yargsParser(argv)));
      if (JSON.stringify(got) !== JSON.stringify(exp)) {
        // Ignore only a flag literally named `_` (clashes with yargs' positionals array)
        if (Object.hasOwn(got.input, '_')) continue;
        diffs.push({ argv, got, exp });
        if (diffs.length >= 20) break;
      }
    }
    if (diffs.length > 0) {
      throw new Error(`Set A chars mismatches (${diffs.length} shown):\n` + diffs.map((d) =>
        `  argv=${JSON.stringify(d.argv)}\n    got=${JSON.stringify(d.got)}\n    exp=${JSON.stringify(d.exp)}`
      ).join('\n'));
    }
  }, 60_000);

  test('Set A intentional changes allowlist: prototype keys, empty names, -h/-V/--help/--version', () => {
    for (const bad of ['--__proto__', '--__proto__.x', '--constructor.x', '--prototype.x', '--no-__proto__']) {
      expect(() => readCliArgs([bad, '1']), bad).toThrow(InputError);
    }
    for (const empty of ['--=x', '--no-']) {
      expect(() => readCliArgs([empty]), empty).toThrow(InputError);
    }
    expect(readCliArgs(['-h']).help).toBe('text');
    expect(readCliArgs(['--help']).help).toBe('text');
    expect(readCliArgs(['--help=schema']).help).toBe('schema');
    expect(readCliArgs(['-V']).version).toBe(true);
    expect(readCliArgs(['--version']).version).toBe(true);
    // -- stops meta flags
    const afterSep = readCliArgs(['--', '--help', '-V', '--__proto__']);
    expect(afterSep.help).toBeNull();
    expect(afterSep.version).toBe(false);
    expect(afterSep.ignored).toEqual([]);
    expect(afterSep.positionals).toEqual(['--help', '-V', '--__proto__']);
  });

  test('Set B: 50,000 random mixed declared/undeclared/closed/initial command lines match contract', () => {
    const schema = {
      type: 'object',
      properties: {
        name: { type: 'string' },
        count: { type: 'integer' },
        ratio: { type: 'number' },
        flag: { type: 'boolean' },
        opt: { type: ['boolean', 'string'] },
        tags: { type: 'array', items: { type: 'string' } },
        box: {
          type: 'object',
          additionalProperties: false,
          properties: {
            dryRun: { type: 'boolean' },
            limit: { type: 'integer' },
          },
        },
        open: {
          type: 'object',
          properties: {
            x: { type: 'string' },
          },
        },
      },
    };
    const graph = flagNodesForBun(extractFlags(schema));
    const rng = mulberry32(0x619b0002);
    const diffs = [];
    const undeclaredOnly = ['zz', 'foo-bar', 'extra-opt'];
    const declaredKeys = ['name', 'count', 'ratio', 'flag', 'opt', 'tags', 'box.dry-run', 'box.limit', 'open.x'];
    const initialChoices = [
      undefined,
      { zz: [1], o: { a: 1 } },
      { name: 'init', box: { dryRun: true, limit: 10 }, open: { a: 1 } },
    ];

    for (let i = 0; i < 50_000; i++) {
      const initial = pick(rng, initialChoices);
      const argv = [];
      const pureUndeclaredArgv = [];
      const len = 1 + Math.floor(rng() * 4);
      for (let j = 0; j < len; j++) {
        const r = rng();
        if (r < 0.30) {
          // Pure undeclared top-level flag
          const k = pick(rng, undeclaredOnly);
          const v = pick(rng, ['0x10', '007', '1e3', '-5', '9007199254740993', 'hi', 'true']);
          if (rng() < 0.5) {
            argv.push(`--${k}`, v);
            pureUndeclaredArgv.push(`--${k}`, v);
          } else {
            argv.push(`--${k}=${v}`);
            pureUndeclaredArgv.push(`--${k}=${v}`);
          }
        } else if (r < 0.45) {
          // Undeclared flag under CLOSED `box` — written spelling only!
          argv.push('--box.bad-key', '1');
        } else if (r < 0.85) {
          // Declared flag
          const k = pick(rng, declaredKeys);
          if (k === 'name') argv.push('--name', pick(rng, ['-5', '007', 'true', 'ada']));
          else if (k === 'count') argv.push('--count', pick(rng, ['0', '007', '0x10', '-5', '1e3']));
          else if (k === 'ratio') argv.push('--ratio', pick(rng, ['3.5', '1e-2', '7']));
          else if (k === 'flag') argv.push(pick(rng, ['--flag', '--no-flag', '--flag=true', '--flag=false']));
          else if (k === 'opt') argv.push(pick(rng, ['--opt', '--no-opt', '--opt', '--opt=hi']));
          else if (k === 'tags') argv.push('--tags', pick(rng, ['a', 'b', '["x","y"]']));
          else if (k === 'box.dry-run') argv.push(pick(rng, ['--box.dry-run', '--no-box.dry-run', '--box.dry-run=true']));
          else if (k === 'box.limit') argv.push('--box.limit', pick(rng, ['1', '007']));
          else if (k === 'open.x') argv.push('--open.x', 'val');
        } else {
          const w = pick(rng, ['stray', '-5']);
          const prev = argv[argv.length - 1];
          // Avoid generating strict-bool followed by stray word (tested separately as InputError)
          if (prev === '--flag' || prev === '--box.dry-run') continue;
          argv.push(w);
          pureUndeclaredArgv.push(w);
        }
      }

      let res;
      try {
        res = readCliArgs(argv, { graph, initial, strictInput: true });
      } catch (err) {
        diffs.push({ argv, initial, err: err.message });
        if (diffs.length >= 20) break;
        continue;
      }

      // Undeclared top-level keys match yargs-parser (merged over initial)
      const yRes = yargsParser(pureUndeclaredArgv);
      const { _, ...yFlags } = yRes;
      const yMerged = deepMerge(initial || {}, yFlags);
      for (const k of ['zz', 'foo-bar', 'fooBar', 'extra-opt', 'extraOpt']) {
        if (Object.hasOwn(yFlags, k)) {
          if (JSON.stringify(res.input[k]) !== JSON.stringify(yMerged[k])) {
            diffs.push({ argv, initial, key: k, got: res.input[k], exp: yMerged[k] });
          }
        }
      }
      // Closed `box` undeclared flag writes ONLY written spelling (`bad-key`, never `badKey`)
      if (argv.includes('--box.bad-key')) {
        if (!res.input.box || !Object.hasOwn(res.input.box, 'bad-key') || Object.hasOwn(res.input.box, 'badKey')) {
          diffs.push({ argv, box: res.input.box, reason: 'closed box must keep only bad-key' });
        }
      }
      // Declared `name` always stays string (or array of strings when repeated)
      if (argv.includes('--name')) {
        const nv = res.input.name;
        const ok = typeof nv === 'string' || (Array.isArray(nv) && nv.every((x) => typeof x === 'string'));
        if (!ok) diffs.push({ argv, name: nv, reason: 'name must stay string' });
      }
      // Initial non-overridden object keys stay intact
      if (initial?.o?.a === 1 && res.input.o?.a !== 1) {
        diffs.push({ argv, initial, o: res.input.o, reason: 'initial.o.a dropped' });
      }
      if (diffs.length >= 20) break;
    }

    if (diffs.length > 0) {
      throw new Error(`Set B mismatches (${diffs.length} shown):\n` + diffs.map((d) => '  ' + JSON.stringify(d)).join('\n'));
    }

    // Explicit initial + flag checks
    expect(readCliArgs(['--zz', '2'], { graph, initial: { zz: [1] } }).input).toEqual({ zz: 2 });
    expect(readCliArgs(['--json', '{"zz":[1]}', '--zz', '2'], { graph, enableJsonFlag: true }).input).toEqual({ zz: 2 });
    expect(readCliArgs(['--json', '{"zz":[1]}', '--zz', '2', '--zz', '3'], { graph, enableJsonFlag: true }).input).toEqual({ zz: [2, 3] });
    expect(readCliArgs(['--json', '{"o":{"a":1}}', '--o.b', '2'], { graph, enableJsonFlag: true }).input).toEqual({ o: { a: 1, b: 2 } });
  }, 60_000);
});
