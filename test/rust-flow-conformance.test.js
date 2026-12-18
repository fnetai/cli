import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';

const CLI_ENTRY = path.resolve(import.meta.dir, '../src/fnet-cli/index.js');
const FNET_REF_DIR = path.resolve(import.meta.dir, '../fnet-reference');
const SHARED_CARGO_TARGET = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-8b1-conf-target-'))
);
const TMP_DIRS = [SHARED_CARGO_TARGET];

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
function buildRustTwin(name, flowsYaml, extraFeatures = '') {
  const dir = makeTempDir(`fnet-conf-rs-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  runtime:\n    type: rust\n    profile: debug\n${extraFeatures}`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');

  const env = { ...process.env, CARGO_TARGET_DIR: SHARED_CARGO_TARGET };
  const gen = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: dir, encoding: 'utf8', env });
  if (gen.status !== 0) {
    throw new Error(`fnet build --mode file failed (${name}):\n${gen.stdout}\n${gen.stderr}`);
  }

  const cargo = spawnSync('cargo', ['build', '--message-format=json', '--bin', name], {
    cwd: path.join(dir, '.workspace'),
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
  return { dir, binPath: path.join(SHARED_CARGO_TARGET, 'debug', `${name}${ext}`) };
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
  return { dir, entry: path.join(dir, '.workspace', 'dist', 'cli', 'esm', 'index.js') };
}

function runTwin(rt, built, args = []) {
  const cmd = rt === 'rust' ? built.binPath : 'bun';
  const argv = rt === 'rust' ? args : [built.entry, ...args];
  const p = spawnSync(cmd, argv, { cwd: built.dir, encoding: 'utf8', timeout: 30_000 });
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
    expect({ case: `${name}/${r.name}`, status: c.status, signal: c.signal, json: stableJson(c.json) }).toEqual({
      case: `${name}/${r.name}`,
      status: a.status,
      signal: a.signal,
      json: stableJson(a.json),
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
        { name: 'bigint', args: ['--json', '{"val":12345678901234567}', '--stdout-format', 'json'] },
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
    expect(detRes.json).toBe('caught');
    expect(detRes.stderr).toContain('sibling-finished');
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

    // print_steps: true logs step indexKeys
    const psRust = buildRustTwin(
      'cf-r-psteps',
      `main:\n  steps:\n    - first:\n        assign:\n          - x: 1\n    - second:\n        return: v::x\n`,
      '  print_steps: true\n'
    );
    const psRes = runTwin('rust', psRust, ['--stdout-format', 'json']);
    expect(psRes.status).toBe(0);
    expect(psRes.json).toBe(1);
    expect(psRes.stderr).toContain('/main/first');
    expect(psRes.stderr).toContain('/main/second');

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
        cwd: path.join(refWork, '.workspace'),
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
    // N1: `undef` probes (Bun vs Rust twin) — missing v:: inside e:: is Value::Null (never a sentinel),
    // while YAML object/array/return semantics match Bun cleanly.
    assertTwinsMatch('undef', {
      bun: `main:
  steps:
    - s1:
        try:
          raise: plain
        except:
          assign:
            - err_code_null: e::error.code == null
    - s2:
        return:
          isnull: e::v::missing == null
          fmt: e::"[" + (v::missing ?? "d") + "]"
          arr: [v::missing, 1]
          nested: { k: v::missing, j: 1 }
          err_code_null: v::err_code_null
`,
      rust: `main:
  steps:
    - s1:
        try:
          raise: plain
        except:
          assign:
            - err_code_null: e::error["code"].is_null()
    - s2:
        return:
          isnull: e::v::missing.is_null()
          fmt: e::format!("[{}]", v::missing.as_str().unwrap_or("d"))
          arr: [v::missing, 1]
          nested: { k: v::missing, j: 1 }
          err_code_null: v::err_code_null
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

    // 1) default mode -> empty stdout, stderr prints "undefined" (never sentinel)
    const defRun = runTwin('rust', noRetRust, ['--stdout-format', 'json']);
    expect(defRun.status).toBe(0);
    expect(defRun.stdout).toBe('');
    expect(defRun.stderr.trim()).toBe('undefined');

    // 2) call/1 mode -> raw JSON `null` on stdout (never sentinel)
    const callRun = spawnSync(noRetRust.binPath, ['--cli-mode', 'call'], {
      cwd: noRetRust.dir,
      input: '{}\n',
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(callRun.status).toBe(0);
    expect(callRun.stdout).not.toContain('__fnet_undef');
    expect(JSON.parse(callRun.stdout.trim())).toBeNull();

    // 3) pipeline mode -> clean JSON line `null` (never sentinel)
    const pipeRun = spawnSync(noRetRust.binPath, ['--cli-mode', 'pipeline'], {
      cwd: noRetRust.dir,
      input: '{}\n',
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(pipeRun.status).toBe(0);
    expect(pipeRun.stdout).not.toContain('__fnet_undef');
    expect(JSON.parse(pipeRun.stdout.trim())).toBeNull();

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
});
