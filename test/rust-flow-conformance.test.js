import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const CLI_ENTRY = path.resolve(import.meta.dir, '../src/fnet-cli/index.js');
const FNET_REF_DIR = path.resolve(import.meta.dir, '../fnet-reference');
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-8b1-conf-target-');
const SHARED_CARGO_TARGET = CARGO_TARGET.dir;
const TMP_DIRS = CARGO_TARGET.owned ? [SHARED_CARGO_TARGET] : [];

function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

function stableJson(x) {
  return JSON.stringify(x, (_k, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v
  );
}

/**
 * Build a Rust flow project and enforce ZERO compiler warnings via `cargo build --message-format=json`.
 */
function buildRustTwin(name, flowsYaml, extraFeatures = '', { profile = 'debug', topLevel = '' } = {}) {
  const dir = makeTempDir(`fnet-conf-rs-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\n${topLevel}features:\n  runtime:\n    type: rust\n    profile: ${profile}\n${extraFeatures}`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');

  const env = { ...process.env, CARGO_TARGET_DIR: SHARED_CARGO_TARGET };
  const gen = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: dir, encoding: 'utf8', env });
  if (gen.status !== 0) {
    throw new Error(`fnet build --mode file failed (${name}):\n${gen.stdout}\n${gen.stderr}`);
  }

  const cargoArgs = ['build', '--message-format=json', '--bin', name];
  if (profile === 'release') cargoArgs.push('--release');
  const cargo = spawnSync('cargo', cargoArgs, {
    cwd: path.join(dir, '.workspace', 'rust'),
    encoding: 'utf8',
    env,
  });
  if (cargo.status !== 0) {
    throw new Error(`cargo build failed (${name}):\n${cargo.stdout}\n${cargo.stderr}`);
  }

  const warnings = [];
  for (const line of (cargo.stdout || '').split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.reason === 'compiler-message' && msg.message?.level === 'warning') {
        warnings.push(msg.message.rendered || msg.message.message);
      }
    } catch {}
  }
  expect(warnings).toEqual([]);

  const ext = process.platform === 'win32' ? '.exe' : '';
  return { dir, binPath: path.join(SHARED_CARGO_TARGET, profile === 'release' ? 'release' : 'debug', `${name}${ext}`) };
}

function buildBunTwin(name, flowsYaml, extraFeatures = '') {
  const dir = makeTempDir(`fnet-conf-bun-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  runtime:\n    type: bun\n${extraFeatures}`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');

  const build = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'build'], { cwd: dir, encoding: 'utf8' });
  if (build.status !== 0) {
    throw new Error(`bun fnet build failed (${name}):\n${build.stdout}\n${build.stderr}`);
  }
  return { dir, entry: path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js') };
}

function runTwin(rt, built, args = [], input = undefined) {
  const cmd = rt === 'rust' ? built.binPath : 'bun';
  const argv = rt === 'rust' ? args : [built.entry, ...args];
  const p = spawnSync(cmd, argv, {
    cwd: built.dir,
    encoding: 'utf8',
    timeout: 30_000,
    ...(input !== undefined ? { input } : {}),
  });
  let json;
  try {
    json = p.stdout.trim() ? JSON.parse(p.stdout) : undefined;
  } catch {
    json = { __raw: p.stdout };
  }
  return { status: p.status, signal: p.signal, json, stdout: p.stdout, stderr: p.stderr };
}

function assertTwinsMatch(name, { shared, bun, rust, runs = [{ name: 'default', args: ['--stdout-format', 'json'] }] }) {
  const bunYaml = bun ?? shared;
  const rustYaml = rust ?? shared;
  const bb = buildBunTwin(`cf-b-${name}`, bunYaml);
  const rb = buildRustTwin(`cf-r-${name}`, rustYaml);
  for (const r of runs) {
    const a = runTwin('bun', bb, r.args);
    const c = runTwin('rust', rb, r.args);
    if (r.expectedRustStdout !== undefined && r.expectedBunStdout !== undefined) {
      expect({ case: `${name}/${r.name}`, status: c.status, signal: c.signal, stdout: c.stdout }).toEqual({
        case: `${name}/${r.name}`,
        status: a.status,
        signal: a.signal,
        stdout: r.expectedRustStdout,
      });
      expect(a.stdout).toBe(r.expectedBunStdout);
      continue;
    }
    // Compare raw stdout bytes directly (exact 2-space pretty JSON, key order, and trailing newline).
    expect({ case: `${name}/${r.name}`, status: c.status, signal: c.signal, stdout: c.stdout }).toEqual({
      case: `${name}/${r.name}`,
      status: a.status,
      signal: a.signal,
      stdout: a.stdout,
    });
  }
}

afterAll(() => {
  for (const d of TMP_DIRS) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe('Phase 8b.1: Curated Bun-vs-Rust Differential Conformance Suite (#253, #349)', () => {
  test('basic (params, undefined-vs-null, dot-prop arrays/objects/primitives) & ret (13 return types + noreturn)', () => {
    assertTwinsMatch('basic', {
      shared: `main:
  params:
    - a: 1
    - b: "x"
    - c: [1, 2]
    - d: { k: 1 }
    - flag: true
    - nothing: null
    - req
  steps:
    - s1:
        assign:
          - obj: { x: { y: 1 } }
          - obj.x.z: 2
          - obj.new.deep: 3
          - arr: [10, 20, 30]
          - arr.1: 99
          - prim: 5
          - prim.sub: 6
          - lit: "v::a"
          - copy: v::d
          - nested: v::d.k
          - idx: v::c[1]
          - missing: v::nope
    - s2:
        return:
          a: v::a
          b: v::b
          c: v::c
          d: v::d
          flag: v::flag
          nothing: v::nothing
          req: v::req
          obj: v::obj
          arr: v::arr
          prim: v::prim
          lit: v::lit
          copy: v::copy
          nested: v::nested
          idx: v::idx
          missing: v::missing
          float: 1.5
          neg: -3
          big: 9007199254740991
          emptyarr: []
          emptyobj: {}
          nul: null
          t: true
`,
      runs: [
        { name: 'defaults', args: ['--stdout-format', 'json'] },
        { name: 'overrides', args: ['--json', '{"a":2.5,"b":"y","c":[3],"d":{"k":9},"flag":false,"req":"R"}', '--stdout-format', 'json'] },
        { name: 'nulls', args: ['--json', '{"a":null,"nothing":5,"req":null}', '--stdout-format', 'json'] },
        { name: 'extra-key', args: ['--json', '{"zzz":1,"req":0}', '--stdout-format', 'json'] },
      ],
    });

    assertTwinsMatch('ret', {
      shared: `main:
  params:
    - val: null
    - noret: false
  steps:
    - s:
        if::v::noret:
          assign:
            - x: 1
        else:
          return: v::val
`,
      runs: [
        { name: 'str', args: ['--json', '{"val":"s"}', '--stdout-format', 'json'] },
        { name: 'num', args: ['--json', '{"val":42}', '--stdout-format', 'json'] },
        { name: 'float', args: ['--json', '{"val":-2.5}', '--stdout-format', 'json'] },
        { name: 'bool-false', args: ['--json', '{"val":false}', '--stdout-format', 'json'] },
        { name: 'null', args: ['--json', '{"val":null}', '--stdout-format', 'json'] },
        { name: 'arr', args: ['--json', '{"val":[1,"a",null,[2]]}', '--stdout-format', 'json'] },
        { name: 'obj', args: ['--json', '{"val":{"a":{"b":[1]},"z":null}}', '--stdout-format', 'json'] },
        { name: 'empty-str', args: ['--json', '{"val":""}', '--stdout-format', 'json'] },
        { name: 'zero', args: ['--json', '{"val":0}', '--stdout-format', 'json'] },
        // #276: Rust preserves exact i64 (> 2^53) whereas JS IEEE-754 float64 rounds 12345678901234567 -> 12345678901234568
        { name: 'bigint', args: ['--json', '{"val":12345678901234567}', '--stdout-format', 'json'], expectedRustStdout: '12345678901234567\n', expectedBunStdout: '12345678901234568\n' },
        { name: 'unicode', args: ['--json', '{"val":"\\u011f\\u00fc\\u015f\\ud83d\\ude00"}', '--stdout-format', 'json'] },
        { name: 'noreturn', args: ['--json', '{"noret":true}', '--stdout-format', 'json'] },
      ],
    });
  }, 120_000);

  test('H1/H2/M3: container exits (endgrp, endtry, nextc, nextc2) & H5 output->input', () => {
    assertTwinsMatch('endgrp', {
      bun: `main:
  steps:
    - init:
        assign:
          - n: 0
    - grp:
        steps:
          - inc:
              assign:
                - n: e::v::n + 1
          - guard:
              if::e::v::n >= 2:
                return:
                  reran: v::n
          - fin:
              next: end
    - after:
        return: after
`,
      rust: `main:
  steps:
    - init:
        assign:
          - n: 0
    - grp:
        steps:
          - inc:
              assign:
                - n: e::v::n.as_i64().unwrap() + 1
          - guard:
              if::e::v::n.as_i64().unwrap() >= 2:
                return:
                  reran: v::n
          - fin:
              next: end
    - after:
        return: after
`,
    });

    assertTwinsMatch('endtry', {
      bun: `main:
  steps:
    - init:
        assign:
          - n: 0
    - t:
        try:
          steps:
            - inc:
                assign:
                  - n: e::v::n + 1
            - stop:
                next: end
        except:
          assign:
            - err: 1
    - after:
        return:
          n: v::n
          reached: after
`,
      rust: `main:
  steps:
    - init:
        assign:
          - n: 0
    - t:
        try:
          steps:
            - inc:
                assign:
                  - n: e::v::n.as_i64().unwrap() + 1
            - stop:
                next: end
        except:
          assign:
            - err: 1
    - after:
        return:
          n: v::n
          reached: after
`,
    });

    assertTwinsMatch('nextc2', {
      bun: `main:
  params:
    - mode: normal
  steps:
    - a:
        assign:
          - log: [a]
          - n: 0
        next: grp
    - skipped:
        assign:
          - log: e::[...v::log, "skipped"]
    - grp:
        steps:
          - g1:
              assign:
                - log: e::[...v::log, "g1"]
                - n: e::v::n + 1
          - g2:
              if::e::v::n < 3:
                next: g1
          - g3:
              assign:
                - log: e::[...v::log, "g3"]
              next: after
          - g4:
              assign:
                - log: e::[...v::log, "g4"]
        assign:
          - log: e::[...v::log, "grp-end"]
    - mid:
        assign:
          - log: e::[...v::log, "mid"]
    - after:
        assign:
          - log: e::[...v::log, "after"]
    - endcheck:
        if::e::v::mode === "end":
          next: end
    - final:
        return: v::log
`,
      rust: `main:
  params:
    - mode: normal
  steps:
    - a:
        assign:
          - log: [a]
          - n: 0
        next: grp
    - skipped:
        assign:
          - log: 'e::{ let mut a = v::log.as_array().cloned().unwrap_or_default(); a.push(serde_json::json!("skipped")); a }'
    - grp:
        steps:
          - g1:
              assign:
                - log: 'e::{ let mut a = v::log.as_array().cloned().unwrap_or_default(); a.push(serde_json::json!("g1")); a }'
                - n: e::v::n.as_i64().unwrap() + 1
          - g2:
              if::e::v::n.as_i64().unwrap() < 3:
                next: g1
          - g3:
              assign:
                - log: 'e::{ let mut a = v::log.as_array().cloned().unwrap_or_default(); a.push(serde_json::json!("g3")); a }'
              next: after
          - g4:
              assign:
                - log: 'e::{ let mut a = v::log.as_array().cloned().unwrap_or_default(); a.push(serde_json::json!("g4")); a }'
        assign:
          - log: 'e::{ let mut a = v::log.as_array().cloned().unwrap_or_default(); a.push(serde_json::json!("grp-end")); a }'
    - mid:
        assign:
          - log: 'e::{ let mut a = v::log.as_array().cloned().unwrap_or_default(); a.push(serde_json::json!("mid")); a }'
    - after:
        assign:
          - log: 'e::{ let mut a = v::log.as_array().cloned().unwrap_or_default(); a.push(serde_json::json!("after")); a }'
    - endcheck:
        if::e::v::mode == "end":
          next: end
    - final:
        return: v::log
`,
      runs: [
        { name: 'default', args: ['--stdout-format', 'json'] },
        { name: 'mode-end', args: ['--json', '{"mode":"end"}', '--stdout-format', 'json'] },
      ],
    });

    assertTwinsMatch('outp', {
      bun: `main:\n  steps:\n    - s1:\n        output:\n          n: 5\n    - s2:\n        return: e::input\n`,
      rust: `main:\n  steps:\n    - s1:\n        output:\n          n: 5\n    - s2:\n        return: e::input.clone()\n`,
    });
  }, 120_000);

  test('H3/H4/H6/H7/M2/M4/M5/M7: subf, modules (use:m::, caller-chain, multi-step), try/raise, forl, misc, panic & detach', () => {
    assertTwinsMatch('mod14', {
      bun: `main:
  params:
    - currency: EUR
  steps:
    - define:
        modules:
          double:
            export: true
            return: e::input * 2
          add:
            export: plus
            return: e::args[0] + args[1]
          price-line:
            export: priceLine
            steps:
              - format:
                  assign:
                    - last-line: e::\`\${input.name} \${input.price} \${v::currency}\`
              - give:
                  return: e::v['last-line']
    - first:
        call: use:m::double
        args: [21]
        result: first
    - around:
        modules:
          double:
            return: e::input * 2
        try:
          steps:
            - inside:
                modules:
                  increase:
                    return: e::input + 1
                for:
                  in: [1]
                  as: n
                  assign:
                    - nested: e::await m::double(await m::increase(for::n))
        except:
          assign:
            - nested: -1
    - use:
        assign:
          - sum: e::await m::plus(2, 3)
          - line: "e::await m::priceLine({ name: 'pen', price: 3 })"
    - finish:
        return:
          first: v::first
          sum: v::sum
          line: v::line
          nested: v::nested
`,
      rust: `main:
  params:
    - currency: EUR
  steps:
    - define:
        modules:
          double:
            export: true
            return: e::input.as_i64().unwrap() * 2
          add:
            export: plus
            return: e::args[0].as_i64().unwrap() + args[1].as_i64().unwrap()
          price-line:
            export: priceLine
            steps:
              - format:
                  assign:
                    - last-line: e::format!("{} {} {}", input["name"].as_str().unwrap(), input["price"], v::currency.as_str().unwrap())
              - give:
                  return: e::flow.get_var("last-line")
    - first:
        call: use:m::double
        args: [21]
        result: first
    - around:
        modules:
          double:
            return: e::input.as_i64().unwrap() * 2
        try:
          steps:
            - inside:
                modules:
                  increase:
                    return: e::input.as_i64().unwrap() + 1
                for:
                  in: [1]
                  as: n
                  assign:
                    - nested: e::m::double(m::increase(for::n))
        except:
          assign:
            - nested: -1
    - use:
        assign:
          - sum: e::m::plus(2, 3)
          - line: 'e::m::priceLine(serde_json::json!({"name": "pen", "price": 3}))'
    - finish:
        return:
          first: v::first
          sum: v::sum
          line: v::line
          nested: v::nested
`,
    });

    assertTwinsMatch('tryc', {
      bun: `main:
  params:
    - case: str
  steps:
    - pick:
        switch:
          - condition: e::v::case === "str"
            next: c-str
          - condition: e::v::case === "numcode"
            next: c-numcode
          - condition: e::v::case === "reraise"
            next: c-reraise
          - condition: e::v::case === "nullraise"
            next: c-nullraise
          - condition: e::v::case === "deepmiss"
            next: c-deepmiss
    - c-str:
        try:
          raise: boom
        except:
          return:
            message: e::error.message
            name: e::error.name
            code: e::error.code
            status: e::error.status
    - c-numcode:
        try:
          raise:
            code: 42
            status: 700000
            message: numeric
        except:
          return:
            message: e::error.message
            name: e::error.name
            code: e::error.code
            status: e::error.status
    - c-reraise:
        try:
          try:
            raise:
              name: inner.name
              code: IC
              status: 409
              message: inner msg
          except:
            raise: e::error
        except:
          return:
            message: e::error.message
            name: e::error.name
            code: e::error.code
            status: e::error.status
    - c-nullraise:
        try:
          raise: null
        except:
          return:
            message: e::error.message
            name: e::error.name
    - c-deepmiss:
        try:
          assign:
            - x: v::nope.missing
        except:
          return:
            name: e::error.name
`,
      rust: `main:
  params:
    - case: str
  steps:
    - pick:
        switch:
          - condition: e::v::case == "str"
            next: c-str
          - condition: e::v::case == "numcode"
            next: c-numcode
          - condition: e::v::case == "reraise"
            next: c-reraise
          - condition: e::v::case == "nullraise"
            next: c-nullraise
          - condition: e::v::case == "deepmiss"
            next: c-deepmiss
    - c-str:
        try:
          raise: boom
        except:
          return:
            message: e::error["message"].clone()
            name: e::error["name"].clone()
            code: e::error.get("code").cloned()
            status: e::error.get("status").cloned()
    - c-numcode:
        try:
          raise:
            code: 42
            status: 700000
            message: numeric
        except:
          return:
            message: e::error["message"].clone()
            name: e::error["name"].clone()
            code: e::error["code"].clone()
            status: e::error["status"].clone()
    - c-reraise:
        try:
          try:
            raise:
              name: inner.name
              code: IC
              status: 409
              message: inner msg
          except:
            raise: e::error
        except:
          return:
            message: e::error["message"].clone()
            name: e::error["name"].clone()
            code: e::error["code"].clone()
            status: e::error["status"].clone()
    - c-nullraise:
        try:
          raise: null
        except:
          return:
            message: e::error["message"].clone()
            name: e::error["name"].clone()
    - c-deepmiss:
        try:
          assign:
            - x: v::nope.missing
        except:
          return:
            name: e::error["name"].clone()
`,
      runs: [
        { name: 'str', args: ['--json', '{"case":"str"}', '--stdout-format', 'json'] },
        { name: 'numcode', args: ['--json', '{"case":"numcode"}', '--stdout-format', 'json'] },
        { name: 'reraise', args: ['--json', '{"case":"reraise"}', '--stdout-format', 'json'] },
        { name: 'nullraise', args: ['--json', '{"case":"nullraise"}', '--stdout-format', 'json'] },
        { name: 'deepmiss', args: ['--json', '{"case":"deepmiss"}', '--stdout-format', 'json'] },
      ],
    });

    assertTwinsMatch('misc', {
      bun: `main:
  params:
    - k: dyn
  steps:
    - a:
        assign:
          - items: [1, 2, 3]
          - items[0]: 9
          - obj: { list: [ { n: 1 } ] }
          - obj.list.0.n: 5
          - e::v::k + "Key": 7
    - nan:
        if::e::0/0:
          assign:
            - nan: truthy
        else:
          assign:
            - nan: falsy
    - loop:
        for:
          in: ['{"a":1}', 'not json', '[]']
          as: text
          steps:
            - read:
                try:
                  call: use:e::JSON.parse
                  args: [for::text]
                  assign:
                    - log: e::[...(v::log || []), 'parsed']
                except:
                  assign:
                    - log: e::[...(v::log || []), 'failed']
                assign:
                  - log: e::[...v::log, 'closed']
    - camel:
        try:
          parallel:
            - a:
                return: good
            - b:
                raise: boom
          strategy: allSettled
        except:
          assign:
            - camel_err: e::error.message
    - for_bad:
        try:
          for:
            in: { a: 1 }
            as: x
            assign:
              - bad: 1
        except:
          assign:
            - for_err: e::error.name
    - fin:
        return:
          items: v::items
          obj: v::obj
          dynKey: v::dynKey
          nan: v::nan
          log: v::log
          camel_err: v::camel_err
          for_err: v::for_err
`,
      rust: `main:
  params:
    - k: dyn
  steps:
    - a:
        assign:
          - items: [1, 2, 3]
          - items[0]: 9
          - obj: { list: [ { n: 1 } ] }
          - obj.list.0.n: 5
          - e::format!("{}Key", v::k.as_str().unwrap()): 7
    - nan:
        if::e::f64::NAN:
          assign:
            - nan: truthy
        else:
          assign:
            - nan: falsy
    - loop:
        for:
          in: ['{"a":1}', 'not json', '[]']
          as: text
          steps:
            - read:
                try:
                  call: 'use:e::(|s: serde_json::Value| serde_json::from_str::<serde_json::Value>(s.as_str().unwrap()).map_err(|e| crate::FlowError::new(e.to_string())))'
                  args: [for::text]
                  assign:
                    - log: 'e::{ let mut a = v::log.as_array().cloned().unwrap_or_default(); a.push(serde_json::json!("parsed")); a }'
                except:
                  assign:
                    - log: 'e::{ let mut a = v::log.as_array().cloned().unwrap_or_default(); a.push(serde_json::json!("failed")); a }'
                assign:
                  - log: 'e::{ let mut a = v::log.as_array().cloned().unwrap_or_default(); a.push(serde_json::json!("closed")); a }'
    - camel:
        try:
          parallel:
            - a:
                return: good
            - b:
                raise: boom
          strategy: allSettled
        except:
          assign:
            - camel_err: e::error["message"].clone()
    - for_bad:
        try:
          for:
            in: { a: 1 }
            as: x
            assign:
              - bad: 1
        except:
          assign:
            - for_err: e::error["name"].clone()
    - fin:
        return:
          items: v::items
          obj: v::obj
          dynKey: v::dynKey
          nan: v::nan
          log: v::log
          camel_err: v::camel_err
          for_err: v::for_err
`,
    });

    // H6: Panic in a parallel branch MUST fail the step (never silent null slot)
    assertTwinsMatch('panic', {
      bun: `main:
  steps:
    - p:
        parallel:
          - a:
              assign:
                - x: e::v::nope.deep.value
          - b:
              sleep: 20
              return: ok
        result: r
        return:
          r: v::r
`,
      rust: `main:
  steps:
    - p:
        parallel:
          - a:
              assign:
                - x: e::v::nope.as_i64().unwrap()
          - b:
              sleep: 20
              return: ok
        result: r
        return:
          r: v::r
`,
    });

    // M5: Detached parallel sibling finishes and prints before process exits
    const detachRust = buildRustTwin(
      'cf-r-detach',
      `main:
  steps:
    - t:
        try:
          parallel:
            - a:
                sleep: 20
                raise: fast-err
            - c:
                sleep: 120
                print: sibling-finished
                assign:
                  - x: 1
        except:
          return: caught
`
    );
    const detRes = runTwin('rust', detachRust, ['--stdout-format', 'json']);
    expect(detRes.status).toBe(0);
    expect(detRes.stdout).toBe('"caught"\nsibling-finished\n');
    expect(detRes.stderr).toBe('');
  }, 120_000);

  test('M6 deep recursion (20,000 subflow depth, no SIGABRT), CLI --json/print_steps, and fnet-reference rust-01..03', () => {
    const recurRust = buildRustTwin(
      'cf-r-recur',
      `main:
  params:
    - n: 10
  steps:
    - r:
        call: fact
        args:
          n: v::n
        result: f
    - out:
        return:
          depth: v::f.value
fact:
  params:
    - n
  steps:
    - base:
        if::e::v::n.as_i64().unwrap() <= 0:
          return: 0
    - rec:
        call: fact
        args:
          n: e::v::n.as_i64().unwrap() - 1
        result: sub
        return: e::v::sub.value.as_i64().unwrap() + 1
`
    );
    const d20k = runTwin('rust', recurRust, ['--json', '{"n":20000}', '--stdout-format', 'json']);
    expect(d20k.status).toBe(0);
    expect(d20k.signal).toBeNull();
    expect(d20k.json).toEqual({ depth: 20000 });

    // Exceeding MAX_CALL_DEPTH returns clean FlowError (exit 1, no SIGABRT)
    const d60k = runTwin('rust', recurRust, ['--json', '{"n":60000}', '--stdout-format', 'json']);
    expect(d60k.status).toBe(1);
    expect(d60k.signal).toBeNull();
    expect(d60k.stderr).toContain('Maximum call stack size exceeded');

    // Non-object --json is refused
    const badJson = runTwin('rust', recurRust, ['--json', '[1,2,3]', '--stdout-format', 'json']);
    expect(badJson.status).toBe(1);
    expect(badJson.stderr).toContain('expected a JSON object');

    // print_steps: true logs step indexKeys to stdout in default mode (matching Bun)
    // and diverts them to stderr in protocol modes like --cli-mode call (#437)
    const psFlow = `main:\n  steps:\n    - first:\n        assign:\n          - x: 1\n    - second:\n        return: v::x\n`;
    const psBun = buildBunTwin('cf-b-psteps', psFlow, '  print_steps: true\n');
    const psRust = buildRustTwin('cf-r-psteps', psFlow, '  print_steps: true\n');
    const psBunRes = runTwin('bun', psBun, ['--stdout-format', 'json']);
    const psRes = runTwin('rust', psRust, ['--stdout-format', 'json']);
    expect(psBunRes.status).toBe(0);
    expect(psRes.status).toBe(0);
    expect(psBunRes.stderr).toBe('');
    expect(psRes.stderr).toBe('');
    expect(psRes.stdout).toBe('/main/first\n/main/second\n1\n');
    expect(psBunRes.stdout).toBe(psRes.stdout);

    // In --cli-mode call, stdout stays clean JSON while print_steps diverts to stderr on both runtimes
    const psBunCall = runTwin('bun', psBun, ['--cli-mode', 'call'], '{}\n');
    const psRustCall = runTwin('rust', psRust, ['--cli-mode', 'call'], '{}\n');
    expect(psBunCall.status).toBe(0);
    expect(psRustCall.status).toBe(0);
    expect(psBunCall.stdout).toBe('1\n');
    expect(psRustCall.stdout).toBe('1\n');
    expect(psRustCall.stderr).toBe('/main/first\n/main/second\n');
    expect(psBunCall.stderr).toBe(psRustCall.stderr);

    // print_steps: { timestamp: true } emits ISO-8601 UTC ms matching Date.parse() wall clock on both runtimes (#452)
    const psTsBun = buildBunTwin('cf-b-psteps-ts', psFlow, '  print_steps:\n    timestamp: true\n');
    const psTsRust = buildRustTwin('cf-r-psteps-ts', psFlow, '  print_steps:\n    timestamp: true\n');
    const isoRe = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z) (\/main\/(?:first|second))$/;
    for (const [rt, target] of [['bun', psTsBun], ['rust', psTsRust]]) {
      const nowBefore = Date.now();
      const res = runTwin(rt, target, ['--stdout-format', 'json']);
      const nowAfter = Date.now();
      expect({ rt, status: res.status, stderr: res.stderr }).toEqual({ rt, status: 0, stderr: '' });
      const lines = res.stdout.trimEnd().split('\n');
      expect({ rt, len: lines.length, last: lines[2] }).toEqual({ rt, len: 3, last: '1' });
      const m0 = lines[0].match(isoRe);
      const m1 = lines[1].match(isoRe);
      expect({ rt, m0: m0?.[2], m1: m1?.[2] }).toEqual({ rt, m0: '/main/first', m1: '/main/second' });
      const t0 = Date.parse(m0[1]);
      const t1 = Date.parse(m1[1]);
      expect(t0).toBeGreaterThanOrEqual(nowBefore - 5_000);
      expect(t1).toBeLessThanOrEqual(nowAfter + 5_000);
      expect(t1).toBeGreaterThanOrEqual(t0);
    }

    // Verify all 3 fnet-reference Rust twin tags (`rust-01`, `rust-02`, `rust-03`) build with 0 warnings and run cleanly
    const refWork = makeTempDir('fnet-ref-rust-twins-');
    fs.cpSync(FNET_REF_DIR, refWork, {
      recursive: true,
      filter: (s) => !s.includes('.workspace') && !s.includes('node_modules'),
    });
    const env = { ...process.env, CARGO_TARGET_DIR: SHARED_CARGO_TARGET };
    const ext = process.platform === 'win32' ? '.exe' : '';
    const expected = {
      'rust-01': { sum: 100, greeting: 'hello!', list: [10, 99, 30] },
      'rust-02': { grade: 'B', doubled: 42, caught_code: 42, caught_status: 422 },
      'rust-03': {
        log: ['fast', 'slow'],
        all_res: [
          { type: 'return', value: 'from-slow' },
          { type: 'return', value: 'from-fast' },
        ],
        settled_res: [{ type: 'return', value: 'ok' }, null],
      },
    };
    for (const [tag, exp] of Object.entries(expected)) {
      const gen = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file', '--ftag', tag], {
        cwd: refWork,
        encoding: 'utf8',
        env,
      });
      expect(gen.status).toBe(0);
      const cargo = spawnSync('cargo', ['build', '--message-format=json', '--bin', 'fnet-reference'], {
        cwd: path.join(refWork, '.workspace', 'rust'),
        encoding: 'utf8',
        env,
      });
      expect(cargo.status).toBe(0);
      const warns = (cargo.stdout || '')
        .split('\n')
        .filter((l) => l.trim().startsWith('{'))
        .map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter((m) => m?.reason === 'compiler-message' && m.message?.level === 'warning');
      expect(warns).toEqual([]);
      const bin = path.join(SHARED_CARGO_TARGET, 'debug', `fnet-reference${ext}`);
      const run = spawnSync(bin, ['--stdout-format', 'json'], { cwd: refWork, encoding: 'utf8', env });
      expect(run.status).toBe(0);
      expect(JSON.parse(run.stdout)).toEqual(exp);
    }
  }, 180_000);

  test('N1/N2/N3: sentinel-free undefined across pipeline/HTTP/MCP, closure markers without `?`, and depth-independent panic catching (n=10 & n=300)', async () => {
    // N1 + Low 2: `undef` probes (Bun vs Rust twin) — missing v:: inside e:: is Value::Null (never a sentinel),
    // while YAML object/array/return and explicit `args: { a: v::missing }` (no default) vs omitted `args: {}` (default applies) match Bun.
    assertTwinsMatch('undef', {
      bun: `main:
  steps:
    - s1:
        try:
          raise: plain
        except:
          assign:
            - err_code_null: e::error.code == null
    - c_explicit:
        call: sub
        args:
          a: v::missing
        result: sub_explicit
    - c_omitted:
        call: sub
        args: {}
        result: sub_omitted
    - s2:
        return:
          isnull: e::v::missing == null
          fmt: e::"[" + (v::missing ?? "d") + "]"
          arr: [v::missing, 1]
          nested: { k: v::missing, j: 1 }
          err_code_null: v::err_code_null
          sub_explicit: v::sub_explicit.value
          sub_omitted: v::sub_omitted.value
sub:
  params:
    - a: 5
  steps:
    - r:
        return: v::a
`,
      rust: `main:
  steps:
    - s1:
        try:
          raise: plain
        except:
          assign:
            - err_code_null: e::error["code"].is_null()
    - c_explicit:
        call: sub
        args:
          a: v::missing
        result: sub_explicit
    - c_omitted:
        call: sub
        args: {}
        result: sub_omitted
    - s2:
        return:
          isnull: e::v::missing.is_null()
          fmt: e::format!("[{}]", v::missing.as_str().unwrap_or("d"))
          arr: [v::missing, 1]
          nested: { k: v::missing, j: 1 }
          err_code_null: v::err_code_null
          sub_explicit: v::sub_explicit.value
          sub_omitted: v::sub_omitted.value
sub:
  params:
    - a: 5
  steps:
    - r:
        return: v::a
`,
    });

    // N1: No-return flow across default, call/1, pipeline, HTTP, and MCP stdio — NEVER leaks any sentinel
    const noRetYaml = `main:
  steps:
    - work:
        print: v::missing
        assign:
          - x: 1
`;
    const noRetFeatures = [
      '  cli:',
      '    pipeline:',
      '      enabled: true',
      '    http:',
      '      enabled: true',
      '    mcp:',
      '      enabled: true',
      '      tool:',
      '        name: noret',
      '        description: No-return flow probe',
      '',
    ].join('\n');
    const noRetRust = buildRustTwin('cf-r-noret-modes', noRetYaml, noRetFeatures);

    // 1) default mode -> print: writes "undefined" to stdout (never sentinel), empty stderr
    const defRun = runTwin('rust', noRetRust, ['--stdout-format', 'json']);
    expect(defRun.status).toBe(0);
    expect(defRun.stdout).toBe('undefined\n');
    expect(defRun.stderr).toBe('');

    // 2) call/1 mode -> raw JSON `null` on stdout (never sentinel), print: diverted to stderr
    const callRun = spawnSync(noRetRust.binPath, ['--cli-mode', 'call'], {
      cwd: noRetRust.dir,
      input: '{}\n',
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(callRun.status).toBe(0);
    expect(callRun.stdout).not.toContain('__fnet_undef');
    expect(JSON.parse(callRun.stdout.trim())).toBeNull();
    expect(callRun.stderr.trim()).toBe('undefined');

    // 3) pipeline mode -> clean JSON line `null` (never sentinel), print: diverted to stderr
    const pipeRun = spawnSync(noRetRust.binPath, ['--cli-mode', 'pipeline'], {
      cwd: noRetRust.dir,
      input: '{}\n',
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(pipeRun.status).toBe(0);
    expect(pipeRun.stdout).not.toContain('__fnet_undef');
    expect(JSON.parse(pipeRun.stdout.trim())).toBeNull();
    expect(pipeRun.stderr.trim()).toBe('undefined');

    // 4) MCP stdio mode -> tools/call returns clean JSON-RPC response (never sentinel)
    const mcpIn = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'noret', arguments: {} } }),
    ].join('\n') + '\n';
    const mcpRun = spawnSync(noRetRust.binPath, ['--cli-mode', 'mcp', '--mcp-transport', 'stdio'], {
      cwd: noRetRust.dir,
      input: mcpIn,
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(mcpRun.status).toBe(0);
    expect(mcpRun.stdout).not.toContain('__fnet_undef');
    const mcpResponses = mcpRun.stdout
      .split('\n')
      .filter((l) => l.trim().startsWith('{'))
      .map((l) => JSON.parse(l));
    const toolCallResp = mcpResponses.find((m) => m.id === 2);
    expect(toolCallResp).toBeDefined();
    expect(toolCallResp.error).toBeUndefined();
    expect(JSON.stringify(toolCallResp.result)).not.toContain('__fnet_undef');

    // 5) HTTP mode -> POST / returns clean JSON `null` (never sentinel)
    const port = await new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        srv.close(() => resolve(addr.port));
      });
      srv.on('error', reject);
    });
    const httpProc = spawn(noRetRust.binPath, ['--cli-mode', 'http', '--cli-host', '127.0.0.1', '--cli-port', String(port)], {
      cwd: noRetRust.dir,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      let resp = null;
      for (let i = 0; i < 40; i++) {
        try {
          resp = await fetch(`http://127.0.0.1:${port}/cf-r-noret-modes`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          });
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      expect(resp).not.toBeNull();
      expect(resp.status).toBe(200);
      const bodyText = await resp.text();
      expect(bodyText).not.toContain('__fnet_undef');
      expect(JSON.parse(bodyText)).toBeNull();
    } finally {
      httpProc.kill('SIGTERM');
    }

    // N2: Dotted/indexed v:: & for:: markers inside Rust closures compile without `?`
    const closureRust = buildRustTwin(
      'cf-r-closure',
      `main:
  steps:
    - setup:
        assign:
          - cfg: { offset: 10 }
          - rows: [{ base: 1 }, { base: 2 }]
    - run:
        for:
          in: v::rows
          as: row
          assign:
            - mapped: 'e::vec![1, 2, 3].into_iter().map(|x| x + v::cfg.offset.as_i64().unwrap_or(0) + for::row.base.as_i64().unwrap_or(0)).collect::<Vec<_>>()'
    - out:
        return:
          mapped: v::mapped
          missing_in_closure: 'e::[0].into_iter().map(|_| v::cfg.absent.as_i64().unwrap_or(99)).next().unwrap()'
`
    );
    const closureRun = runTwin('rust', closureRust, ['--stdout-format', 'json']);
    expect(closureRun.status).toBe(0);
    expect(closureRun.json).toEqual({
      mapped: [13, 14, 15],
      missing_in_closure: 99,
    });

    // N3: CatchUnwindFuture catches panics inside try/except at ANY depth (both n=10 and n=300) AND inside modules
    const panicDepthRust = buildRustTwin(
      'cf-r-panic-depth',
      `main:
  params:
    - n: 10
    - mode: recur
  steps:
    - mdef:
        modules:
          boom_mod:
            export: true
            assign:
              - x: 'e::v::nope.as_i64().expect("mod boom")'
    - guard:
        try:
          if::e::v::mode == "mod":
            assign:
              - y: e::m::boom_mod()
          else:
            call: dive
            args:
              n: v::n
        except:
          return:
            name: e::error["name"].clone()
            message: e::error["message"].clone()
dive:
  params:
    - n
  steps:
    - check:
        if::e::v::n.as_i64().unwrap() <= 0:
          assign:
            - p: 'e::v::nope.as_i64().expect("boom at bottom")'
    - next_level:
        call: dive
        args:
          n: e::v::n.as_i64().unwrap() - 1
`
    );
    const p10 = runTwin('rust', panicDepthRust, ['--json', '{"n":10}', '--stdout-format', 'json']);
    expect(p10.status).toBe(0);
    expect(p10.json).toEqual({ name: 'Panic', message: 'boom at bottom' });

    const p300 = runTwin('rust', panicDepthRust, ['--json', '{"n":300}', '--stdout-format', 'json']);
    expect(p300.status).toBe(0);
    expect(p300.json).toEqual({ name: 'Panic', message: 'boom at bottom' });

    const pMod = runTwin('rust', panicDepthRust, ['--json', '{"mode":"mod"}', '--stdout-format', 'json']);
    expect(pMod.status).toBe(0);
    expect(pMod.json).toEqual({ name: 'Panic', message: 'mod boom' });
  }, 180_000);

  test('R1 (security): Rust flow redacts secrets in error paths across ALL 8 CLI modes (default, call, pipeline, http, webhook, ws, mcp stdio/http)', async () => {
    const SECRET_VAL = 'sup3rs3cr3t';
    const secretYaml = `main:
  steps:
    - boom:
        raise: 'e::format!("bad key {}", ctx.secret("api_key")?)'
`;
    const secretFeatures = [
      '  cli:',
      '    pipeline:',
      '      enabled: true',
      '    http:',
      '      enabled: true',
      '    webhook:',
      '      enabled: true',
      '    websocket:',
      '      enabled: true',
      '    mcp:',
      '      enabled: true',
      '      tool:',
      '        name: leakprobe',
      '        description: Secret redaction probe',
      '',
    ].join('\n');
    const secretTop = 'secrets:\n  api_key:\n    description: Test API key\n';
    const built = buildRustTwin('cf-r-secret-redact', secretYaml, secretFeatures, { topLevel: secretTop });
    const env = { ...process.env, API_KEY: SECRET_VAL };

    const getFreePort = () =>
      new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.listen(0, '127.0.0.1', () => {
          const addr = srv.address();
          srv.close(() => resolve(addr.port));
        });
        srv.on('error', reject);
      });

    // 1) default mode
    const rDef = spawnSync(built.binPath, ['--stdout-format', 'json'], { cwd: built.dir, env, encoding: 'utf8', timeout: 15_000 });
    expect(rDef.status).toBe(1);
    expect(rDef.stdout).not.toContain(SECRET_VAL);
    expect(rDef.stderr).not.toContain(SECRET_VAL);
    expect(rDef.stderr).toContain('[secret api_key]');

    // 2) call/1 mode (error envelope is written to stdout)
    const rCall = spawnSync(built.binPath, ['--cli-mode', 'call'], { cwd: built.dir, env, input: '{}\n', encoding: 'utf8', timeout: 15_000 });
    expect(rCall.status).toBe(1);
    expect(rCall.stdout).not.toContain(SECRET_VAL);
    expect(rCall.stderr).not.toContain(SECRET_VAL);
    expect(`${rCall.stdout}\n${rCall.stderr}`).toContain('[secret api_key]');

    // 3) pipeline mode
    const rPipe = spawnSync(built.binPath, ['--cli-mode', 'pipeline'], { cwd: built.dir, env, input: '{}\n', encoding: 'utf8', timeout: 15_000 });
    expect(rPipe.stdout).not.toContain(SECRET_VAL);
    expect(rPipe.stderr).not.toContain(SECRET_VAL);
    expect(`${rPipe.stdout}\n${rPipe.stderr}`).toContain('[secret api_key]');

    // 4) MCP stdio mode
    const mcpIn = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'leakprobe', arguments: {} } }),
    ].join('\n') + '\n';
    const rMcpStdio = spawnSync(built.binPath, ['--cli-mode', 'mcp', '--mcp-transport', 'stdio'], { cwd: built.dir, env, input: mcpIn, encoding: 'utf8', timeout: 15_000 });
    expect(rMcpStdio.stdout).not.toContain(SECRET_VAL);
    expect(rMcpStdio.stderr).not.toContain(SECRET_VAL);
    expect(rMcpStdio.stdout).toContain('[secret api_key]');

    // 5) HTTP mode
    const httpPort = await getFreePort();
    const httpProc = spawn(built.binPath, ['--cli-mode', 'http', '--cli-host', '127.0.0.1', '--cli-port', String(httpPort)], { cwd: built.dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let httpLogs = '';
    httpProc.stdout.on('data', (d) => { httpLogs += d.toString(); });
    httpProc.stderr.on('data', (d) => { httpLogs += d.toString(); });
    try {
      let resp = null;
      for (let i = 0; i < 40; i++) {
        try {
          resp = await fetch(`http://127.0.0.1:${httpPort}/cf-r-secret-redact`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      expect(resp).not.toBeNull();
      expect(resp.status).toBe(500);
      const body = await resp.text();
      expect(body).not.toContain(SECRET_VAL);
      expect(body).toContain('[secret api_key]');
      expect(httpLogs).not.toContain(SECRET_VAL);
    } finally {
      httpProc.kill('SIGTERM');
    }

    // 6) Webhook mode
    const whPort = await getFreePort();
    const whProc = spawn(built.binPath, ['--cli-mode', 'webhook', '--cli-host', '127.0.0.1', '--cli-port', String(whPort)], { cwd: built.dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let whLogs = '';
    whProc.stdout.on('data', (d) => { whLogs += d.toString(); });
    whProc.stderr.on('data', (d) => { whLogs += d.toString(); });
    try {
      let resp = null;
      for (let i = 0; i < 40; i++) {
        try {
          resp = await fetch(`http://127.0.0.1:${whPort}/webhook`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      expect(resp).not.toBeNull();
      expect(resp.status).toBe(500);
      const body = await resp.text();
      expect(body).not.toContain(SECRET_VAL);
      expect(body).toContain('[secret api_key]');
      expect(whLogs).not.toContain(SECRET_VAL);
    } finally {
      whProc.kill('SIGTERM');
    }

    // 7) WebSocket mode
    const wsPort = await getFreePort();
    const wsProc = spawn(built.binPath, ['--cli-mode', 'websocket', '--cli-host', '127.0.0.1', '--cli-port', String(wsPort)], { cwd: built.dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let wsLogs = '';
    wsProc.stdout.on('data', (d) => { wsLogs += d.toString(); });
    wsProc.stderr.on('data', (d) => { wsLogs += d.toString(); });
    try {
      let wsMsg = null;
      for (let i = 0; i < 40; i++) {
        try {
          wsMsg = await new Promise((resolve, reject) => {
            const ws = new WebSocket(`ws://127.0.0.1:${wsPort}/`);
            const timer = setTimeout(() => { ws.close(); reject(new Error('ws timeout')); }, 3000);
            ws.onopen = () => ws.send('{}');
            ws.onmessage = (ev) => { clearTimeout(timer); ws.close(); resolve(String(ev.data)); };
            ws.onerror = (err) => { clearTimeout(timer); reject(err); };
          });
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      expect(wsMsg).not.toBeNull();
      expect(wsMsg).not.toContain(SECRET_VAL);
      expect(wsMsg).toContain('[secret api_key]');
      expect(wsLogs).not.toContain(SECRET_VAL);
    } finally {
      wsProc.kill('SIGTERM');
    }

    // 8) MCP HTTP mode
    const mcpPort = await getFreePort();
    const mcpProc = spawn(built.binPath, ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '127.0.0.1', '--cli-port', String(mcpPort)], { cwd: built.dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let mcpLogs = '';
    mcpProc.stdout.on('data', (d) => { mcpLogs += d.toString(); });
    mcpProc.stderr.on('data', (d) => { mcpLogs += d.toString(); });
    try {
      let initResp = null;
      for (let i = 0; i < 40; i++) {
        try {
          initResp = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } }),
          });
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      expect(initResp).not.toBeNull();
      expect(initResp.status).toBe(200);
      const sessionId = initResp.headers.get('mcp-session-id');
      const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
      if (sessionId) headers['mcp-session-id'] = sessionId;
      await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      });
      const callResp = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'leakprobe', arguments: {} } }),
      });
      const callBody = await callResp.text();
      expect(callBody).not.toContain(SECRET_VAL);
      expect(callBody).toContain('[secret api_key]');
      expect(mcpLogs).not.toContain(SECRET_VAL);
    } finally {
      mcpProc.kill('SIGTERM');
    }
  }, 180_000);

  test('R2 & Low 1: 100 nested try+steps containers and recursive m::fact (n=10000 & n=60000) with 0 unused_braces warnings in BOTH debug and release', () => {
    const buildNestedTrySteps = (depth) => {
      const lines = ['main:', '  steps:'];
      const exceptStack = [];
      let indent = 4;
      for (let i = 0; i < depth; i++) {
        lines.push(`${' '.repeat(indent)}- s${i}:`);
        lines.push(`${' '.repeat(indent + 4)}try:`);
        lines.push(`${' '.repeat(indent + 6)}steps:`);
        exceptStack.push(`${' '.repeat(indent + 4)}except:\n${' '.repeat(indent + 6)}return: -1`);
        indent += 8;
      }
      lines.push(`${' '.repeat(indent)}- leaf:`);
      lines.push(`${' '.repeat(indent + 4)}return: 42`);
      while (exceptStack.length > 0) {
        lines.push(exceptStack.pop());
      }
      return lines.join('\n') + '\n';
    };
    const nestedYaml = buildNestedTrySteps(100);

    // Recursive m::fact exercising BOTH mixed-expression forms (Low 1: zero unused_braces warnings!)
    const modRecurYaml = `main:
  params:
    - n: 10
    - form: plus
  steps:
    - defs:
        modules:
          fact:
            export: true
            steps:
              - check:
                  if::e::args.as_i64().unwrap() <= 0:
                    return: 0
              - rec:
                  return: e::m::fact(args.as_i64().unwrap() - 1).as_i64().unwrap() + 1
          fact_if:
            export: true
            return: 'e::if input.as_i64().unwrap() <= 0 { serde_json::json!(0) } else { serde_json::json!(m::fact_if(input.as_i64().unwrap() - 1).as_i64().unwrap() + 1) }'
    - run:
        if::e::v::form == "if":
          return: e::m::fact_if(v::n)
        else:
          return: e::m::fact(v::n)
`;

    for (const profile of ['debug', 'release']) {
      const nestedBin = buildRustTwin(`cf-r-nest100-${profile}`, nestedYaml, '', { profile });
      const nRun = runTwin('rust', nestedBin, ['--stdout-format', 'json']);
      expect(nRun.status).toBe(0);
      expect(nRun.signal).toBeNull();
      expect(nRun.json).toBe(42);

      const modBin = buildRustTwin(`cf-r-modrecur-${profile}`, modRecurYaml, '', { profile });
      const m10k = runTwin('rust', modBin, ['--json', '{"n":10000,"form":"plus"}', '--stdout-format', 'json']);
      expect(m10k.status).toBe(0);
      expect(m10k.signal).toBeNull();
      expect(m10k.json).toBe(10000);

      const mIf = runTwin('rust', modBin, ['--json', '{"n":500,"form":"if"}', '--stdout-format', 'json']);
      expect(mIf.status).toBe(0);
      expect(mIf.signal).toBeNull();
      expect(mIf.json).toBe(500);

      const m60k = runTwin('rust', modBin, ['--json', '{"n":60000,"form":"plus"}', '--stdout-format', 'json']);
      expect(m60k.status).toBe(1);
      expect(m60k.signal).toBeNull();
      expect(m60k.stderr).toContain('Maximum call stack size exceeded');
    }
  }, 240_000);
});
