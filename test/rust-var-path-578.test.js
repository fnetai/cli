import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const FNET_CLI = path.resolve(import.meta.dir, '../src/fnet-cli/index.js');
const TMP_DIRS = [];

function makeDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

function makeEnv(extra = {}) {
  return { ...process.env, NO_COLOR: '1', ...extra };
}

function writeFlow(dir, name, runtime, flowsObj, extraFeatures = '') {
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nversion: 0.1.0\nfeatures:\n  runtime:\n    type: ${runtime}\n  app: false\n  print_steps: false\n  cli:\n    enabled: true\n${extraFeatures}`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet/flows.yaml'), JSON.stringify(flowsObj, null, 2), 'utf8');
}

function buildFlow(dir, args = ['build', '--mode', 'file'], envExtra = {}) {
  return spawnSync(process.execPath, [FNET_CLI, ...args], {
    cwd: dir,
    env: makeEnv(envExtra),
    encoding: 'utf8',
    timeout: 180_000,
  });
}

function runBuilt(dir, runtime, name, input = {}, cliArgs = ['--cli-mode', 'call']) {
  const parseOut = (stdout) => JSON.parse(stdout.slice(stdout.indexOf('{')));
  if (runtime === 'rust') {
    const binName = process.platform === 'win32' ? `${name}.exe` : name;
    const targetDir = process.env.CARGO_TARGET_DIR || path.join(dir, '.workspace', 'rust', 'target');
    const bin = path.join(targetDir, 'release', binName);
    const res = spawnSync(bin, cliArgs, {
      cwd: dir,
      env: makeEnv(),
      input: cliArgs.includes('call') ? JSON.stringify(input) + '\n' : undefined,
      encoding: 'utf8',
      timeout: 30_000,
    });
    if (res.status !== 0) {
      throw new Error(`Rust run failed (${res.status}):\n${res.stdout}\n${res.stderr}`);
    }
    return parseOut(res.stdout);
  }
  const entry = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');
  const res = spawnSync(process.execPath, [entry, ...cliArgs], {
    cwd: dir,
    env: makeEnv(),
    input: cliArgs.includes('call') ? JSON.stringify(input) + '\n' : undefined,
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (res.status !== 0) {
    throw new Error(`Bun run failed (${res.status}):\n${res.stdout}\n${res.stderr}`);
  }
  return parseOut(res.stdout);
}

function buildEvalFlows(initAssigns, cases) {
  const steps = [{ init: { assign: initAssigns } }];
  cases.forEach((expr, i) => {
    steps.push({
      [`t${i}`]: {
        try: { assign: [{ [`r${i}`]: { v: `v::${expr}` } }] },
        except: { assign: [{ [`r${i}`]: 'THROWS' }] },
      },
    });
  });
  steps.push({
    end: {
      return: Object.fromEntries(cases.map((_, i) => [`r${i}`, `v::r${i}`])),
    },
  });
  return { main: { steps } };
}

function normVal(val) {
  if (val === 'THROWS') return 'THROWS';
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    return Object.prototype.hasOwnProperty.call(val, 'v') ? val.v : '__UNDEF__';
  }
  return val;
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('fnetai/cli#578: Rust v::/for:: path grammar, ?. short-circuiting, dashes, warnings, and refusals', () => {
  test('issue 59-case table + ?. short-circuit matrix match Bun on all valid paths and refuse invalid forms at build time', () => {
    const initAssigns = [
      { s: 'str' },
      { n: 2 },
      { b: true },
      { i: 1 },
      { nul: null },
      { _u: 'under' },
      { $v: 'dollar' },
      { ç: 'uni' },
      {
        o: {
          b: { c: 'deep' },
          nul: null,
          arr: ['zero', null],
          'my-key': 'dash',
          'x.y': 'dot',
          'x]y': 'br',
          $d: 'dol',
          ç: 'cu',
          '1x': 'num',
          '': 'empty',
          '0': 'k0',
          '-1': 'neg',
        },
      },
      { a: ['zero', { n: 'one' }, null] },
    ];

    const sharedValid = [
      's',
      'o.b',
      'o?.b',
      'o.b?.c',
      'o.nope',
      'o.nope?.x',
      'o.nope.x',
      'miss',
      'miss.x',
      'miss?.x',
      "o['b']",
      'o["b"]',
      'o[`b`]',
      'o.b.c',
      'a[0]',
      'a[1].n',
      'a?.[0]',
      'a[-1]',
      'a[ 0 ]',
      'a[9]',
      'a[0][0]',
      'a.length',
      's.length',
      's[0]',
      "o['my-key']",
      "o['x.y']",
      "o['x]y']",
      'o.$d',
      '$v',
      '_u',
      'ç',
      'o.ç',
      'o .b',
      'o. b',
      's ',
      ' s',
      // Optional chaining short-circuit matrix
      'miss?.x.y',
      'miss?.x[0]',
      'miss?.[0].y',
      'o.nope?.x.y',
      'o?.nope.x',
      'o?.nope?.x',
      'o?.b.nope.x',
      'o?.b?.nope.x',
      'o?.b?.nope?.x',
      'o.nul?.x',
      'o.nul?.x.y',
      'o.nul?.[0].y',
      'nul?.x.y',
      'a?.[9].x',
      'a?.[9]?.x',
      'a?.[2].x',
      'a?.[2]?.x',
      'a[2]?.x.y',
      's?.[0]',
      's?.[9].x',
      's?.[9]?.x',
      'n?.x',
      'n?.x.y',
      'b?.x',
      'o.arr?.[1].x',
      'o.arr?.[1]?.x.y',
      "o?.['b'].c",
      "o?.['nope'].x",
      "o?.['nope']?.x.y",
      // Extra bracket/key forms
      'o[""]',
      'a["0"]',
      's["0"]',
      'a["length"]',
      's["length"]',
      'o[-1]',
      'o["-1"]',
      'a[0][9]',
      'a[0][9]?.x',
      'a[0][9].x',
      's[0].length',
    ];

    const rustOnlyValid = [
      ['a.0', 'zero'],
      ['o.1x', 'num'],
      ['o.my-key', 'dash'],
    ];

    const bunDir = makeDir('fnet-578-tbl-bun-');
    writeFlow(bunDir, 'v578bun', 'bun', buildEvalFlows(initAssigns, sharedValid));
    const bBun = buildFlow(bunDir, ['build', '--mode', 'build']);
    expect(bBun.status, bBun.stderr + bBun.stdout).toBe(0);
    const bunRes = runBuilt(bunDir, 'bun', 'v578bun');

    const rustCases = [...sharedValid, ...rustOnlyValid.map(([expr]) => expr)];
    const rustDir = makeDir('fnet-578-tbl-rust-');
    writeFlow(rustDir, 'v578rust', 'rust', buildEvalFlows(initAssigns, rustCases));
    const bRust = buildFlow(rustDir, ['build', '--mode', 'build']);
    expect(bRust.status, bRust.stderr + bRust.stdout).toBe(0);
    const rustRes = runBuilt(rustDir, 'rust', 'v578rust');

    for (let i = 0; i < sharedValid.length; i++) {
      expect(normVal(rustRes[`r${i}`]), `v::${sharedValid[i]}`).toEqual(normVal(bunRes[`r${i}`]));
    }
    expect(normVal(rustRes['r35'])).toBe('v:: s');
    for (let j = 0; j < rustOnlyValid.length; j++) {
      const [expr, expected] = rustOnlyValid[j];
      expect(normVal(rustRes[`r${sharedValid.length + j}`]), `v::${expr}`).toBe(expected);
    }

    // All invalid forms refused at build time with exact message wording
    const refused = [
      'a[i]',
      'a[v.i]',
      'a[v::i]',
      's;',
      '(s)',
      '!s',
      '-n',
      'n+1',
      'n + 1',
      'n == 2',
      "s ? 'y' : 'n'",
      's, n',
      's // c',
      'a.map(x => x)',
      'a.at(-1)',
      'o.b!',
      's.toUpperCase()',
      'a[0',
      "o['b",
      'o.@type',
      'o.a b',
      'o.a\\ b',
      'o[`${x}`]',
    ];
    for (const expr of refused) {
      const d = makeDir('fnet-578-ref-');
      writeFlow(d, 'v578ref', 'rust', {
        main: { steps: [{ bad: { assign: [{ out: `v::${expr}` }] } }] },
      });
      const r = buildFlow(d, ['build', '--mode', 'file']);
      const combined = `${r.stdout}\n${r.stderr}`;
      expect(r.status, `expected refusal for v::${expr}`).not.toBe(0);
      expect(combined, `wording for v::${expr}`).toContain(
        `Step /main/bad: 'v::${expr}' is not a path. After v:: a Rust flow reads a name, then .key, [0] or ['any key'], each also with ?. before it. Anything else is an e:: expression, which is Rust code here.`
      );
    }
  }, 240_000);

  test('dash names work on Rust without warning; dash-digit names warn and still read key; all value sites refuse invalid v::/for::; e:: v::s[0] works', () => {
    // 1. Dash names without digits: no warning
    const dashDir = makeDir('fnet-578-dash-');
    writeFlow(dashDir, 'v578dash', 'rust', {
      main: {
        params: [{ 'first-name': 'Anon' }],
        steps: [
          { set: { assign: [{ 'my-key': 'set' }] } },
          { done: { return: { fn: 'v::first-name', mk: 'v::my-key', empty_ok: 'v::nope' } } },
        ],
      },
    });
    const bDash = buildFlow(dashDir, ['build', '--mode', 'build'], { RUSTFLAGS: '-Dwarnings' });
    expect(bDash.status, bDash.stderr + bDash.stdout).toBe(0);
    expect(bDash.stderr).not.toContain('to subtract');
    const dashRes = runBuilt(dashDir, 'rust', 'v578dash', {}, ['--first-name', 'Ada', '--stdout-format', 'json']);
    expect(dashRes.fn).toBe('Ada');
    expect(dashRes.mk).toBe('set');

    // 2. e:: v::s[0] returns first letter + RUSTFLAGS=-Dwarnings on both bare-var and path flows
    const exprDir = makeDir('fnet-578-es0-');
    writeFlow(exprDir, 'v578es0', 'rust', {
      main: {
        params: [{ s: 'str' }],
        steps: [
          { done: { return: { ch: 'e::v::s[0].clone()', s: 'v::s' } } },
        ],
      },
    });
    const bExpr = buildFlow(exprDir, ['build', '--mode', 'build'], { RUSTFLAGS: '-Dwarnings' });
    expect(bExpr.status, bExpr.stderr + bExpr.stdout).toBe(0);
    expect(runBuilt(exprDir, 'rust', 'v578es0', { s: 'str' })).toEqual({ ch: 's', s: 'str' });

    // 3. Dash-digit names warn at build time and read the variable/key if present
    const warnDir = makeDir('fnet-578-ddig-');
    writeFlow(warnDir, 'v578ddig', 'rust', {
      main: {
        steps: [
          { set: { assign: [{ 'n-1': 42 }, { o: { 'n-1': 7 } }] } },
          { done: { return: { a: 'v::n-1', b: 'v::o.n-1' } } },
        ],
      },
    });
    const bWarn = buildFlow(warnDir, ['build', '--mode', 'build']);
    expect(bWarn.status, bWarn.stderr + bWarn.stdout).toBe(0);
    expect(bWarn.stderr).toContain("'v::n-1' reads the variable or key named 'n-1'");
    expect(bWarn.stderr).toContain("'v::o.n-1' reads the variable or key named 'n-1'");
    expect(bWarn.stderr).toContain("e::");
    expect(runBuilt(warnDir, 'rust', 'v578ddig')).toEqual({ a: 42, b: 7 });

    // 4. All value positions refuse invalid v:: / for::
    const sites = [
      ['assign-val', { main: { steps: [{ x: { assign: [{ a: "v::k == 'a'" }] } }] } }, 'Step /main/x'],
      ['assign-key', { main: { steps: [{ x: { assign: [{ 'v::k + 1': 1 }] } }] } }, 'Step /main/x'],
      ['return', { main: { steps: [{ x: { return: 'v::n + 1' } }] } }, 'Step /main/x'],
      ['switch-cond', { main: { steps: [{ x: { switch: [{ condition: "v::k == 'a'", steps: [{ r: { return: 1 } }] }] } }] } }, "v::k == 'a'"],
      ['if-shorthand', { main: { steps: [{ x: { "if::v::k == 'a'": { return: 1 } } }] } }, "v::k == 'a'"],
      ['call-args', { main: { steps: [{ x: { call: 'sub', args: { a: 'v::n + 1' } } }] }, sub: { steps: [{ r: { return: 1 } }] } }, 'Step /main/x'],
      ['for-in', { main: { steps: [{ x: { for: { as: 'item', in: 'for::a[i]', steps: [{ r: { return: 1 } }] } } }] } }, 'for::a[i]'],
      ['raise', { main: { steps: [{ x: { raise: 'v::s.toUpperCase()' } }] } }, 'Step /main/x'],
      ['shell-env', { main: { steps: [{ x: { shell: { env: { X: 'v::n + 1' }, commands: ['echo hi'] } } }] } }, 'Step /main/x'],
      ['print', { main: { steps: [{ x: { return: 1, print: 'v::n + 1' } }] } }, 'Step /main/x'],
      ['assert', { main: { steps: [{ x: { return: 1, assert: 'v::n == 2' } }] } }, 'Step /main/x'],
      ['sleep', { main: { steps: [{ x: { return: 1, sleep: 'v::n + 1' } }] } }, 'Step /main/x'],
      ['output', { main: { steps: [{ x: { steps: [{ r: { assign: [{ a: 1 }] } }], output: 'v::n + 1' } }] } }, 'Step /main/x'],
      ['http-url', { main: { steps: [{ x: { http: { url: 'v::s + 1' } } }] } }, 'Step /main/x'],
      ['for-return', { main: { steps: [{ x: { for: { as: 'item', in: [1], steps: [{ r: { return: 'for::item + 1' } }] } } }] } }, 'for::item + 1'],
    ];
    for (const [label, flowsObj, expectedLoc] of sites) {
      const d = makeDir(`fnet-578-site-${label}-`);
      writeFlow(d, 'v578site', 'rust', flowsObj);
      const r = buildFlow(d, ['build', '--mode', 'file']);
      const combined = `${r.stdout}\n${r.stderr}`;
      expect(r.status, `site ${label} should fail`).not.toBe(0);
      expect(combined, `site ${label} location`).toContain(expectedLoc);
      expect(combined, `site ${label} hint`).toContain('is not a path.');
    }

    // params: defaults are literal values (not v:: expressions) so 'v::n + 1' builds cleanly there
    const paramLitDir = makeDir('fnet-578-param-lit-');
    writeFlow(paramLitDir, 'v578plit', 'rust', {
      main: { params: [{ p: 'v::n + 1' }], steps: [{ x: { return: 'v::p' } }] },
    });
    const bParamLit = buildFlow(paramLitDir, ['build', '--mode', 'file']);
    expect(bParamLit.status, bParamLit.stderr + bParamLit.stdout).toBe(0);
  }, 240_000);

  test('250 seeded random valid paths over a rich nested value match Bun identically by value and by error', () => {
    let seed = 0x5780578;
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const pick = (arr) => arr[Math.floor(next() * arr.length)];

    const roots = ['obj', 'arr', 'str', 'num', 'nul', 'miss', 'boolv'];
    const keys = ['a', 'b', 'c', 'nope', 'nul', 'length', '0', '1', '-1', 'x.y', 'x]y', 'my-key'];
    const idxs = [0, 1, 2, 5, -1];
    const paths = [];
    for (let k = 0; k < 250; k++) {
      let expr = pick(roots);
      const depth = 1 + Math.floor(next() * 4);
      for (let d = 0; d < depth; d++) {
        const opt = next() < 0.45 ? '?.' : '';
        const form = Math.floor(next() * 4);
        if (form === 0) {
          const id = pick(['a', 'b', 'c', 'nope', 'nul', 'length']);
          expr += `${opt || '.'}${id}`;
        } else if (form === 1) {
          const idx = pick(idxs);
          expr += `${opt}[${idx}]`;
        } else if (form === 2) {
          const key = pick(keys);
          expr += `${opt}['${key}']`;
        } else {
          const key = pick(keys);
          expr += `${opt}[\`${key}\`]`;
        }
      }
      paths.push(expr);
    }

    const initAssigns = [
      {
        obj: {
          a: { b: ['hi', { c: 9 }, null], length: 77 },
          b: { c: 'ok', nul: null, '0': 'k0', '-1': 'neg', 'x.y': 'dot', 'x]y': 'br', 'my-key': 'dash' },
          c: 'plain',
          nul: null,
        },
      },
      { arr: ['zero', { a: [10, 20], b: null }, null, 'last'] },
      { str: 'hello' },
      { num: 42 },
      { nul: null },
      { boolv: true },
    ];

    const bunDir = makeDir('fnet-578-fuzz-bun-');
    writeFlow(bunDir, 'v578fuzzbun', 'bun', buildEvalFlows(initAssigns, paths));
    const bBun = buildFlow(bunDir, ['build', '--mode', 'build']);
    expect(bBun.status, bBun.stderr + bBun.stdout).toBe(0);
    const bunRes = runBuilt(bunDir, 'bun', 'v578fuzzbun');

    const rustDir = makeDir('fnet-578-fuzz-rust-');
    writeFlow(rustDir, 'v578fuzzrust', 'rust', buildEvalFlows(initAssigns, paths));
    const bRust = buildFlow(rustDir, ['build', '--mode', 'build']);
    expect(bRust.status, bRust.stderr + bRust.stdout).toBe(0);
    const rustRes = runBuilt(rustDir, 'rust', 'v578fuzzrust');

    for (let i = 0; i < paths.length; i++) {
      expect(normVal(rustRes[`r${i}`]), `#${i}: v::${paths[i]}`).toEqual(normVal(bunRes[`r${i}`]));
    }
  }, 240_000);
});
