import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const CLI_ENTRY = path.resolve(import.meta.dir, '../src/fnet-cli/index.js');
const TMP_DIRS = [];

// Reuse one shared Cargo target directory across tests so dependencies
// (serde, serde_json, tokio) compile ONCE instead of per test!
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-8b1-cargo-target-');
const SHARED_CARGO_TARGET = CARGO_TARGET.dir;
if (CARGO_TARGET.owned) TMP_DIRS.push(SHARED_CARGO_TARGET);

function buildAndRunRust(name, flowsYaml, cliArgs = ['--stdout-format', 'json'], extraEnv = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `fnet-8b1-rs-${name}-`)));
  TMP_DIRS.push(dir);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  runtime:\n    type: rust\n    profile: debug\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');

  const env = { ...process.env, CARGO_TARGET_DIR: SHARED_CARGO_TARGET, ...extraEnv };
  const gen = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], {
    cwd: dir,
    encoding: 'utf8',
    env,
  });
  if (gen.status !== 0) {
    throw new Error(`Rust flow generate failed (${name}):\nSTDOUT:\n${gen.stdout}\nSTDERR:\n${gen.stderr}`);
  }

  // Real warning check via `cargo build --message-format=json` (#349 M8): fail on ANY compiler warning.
  const cargo = spawnSync('cargo', ['build', '--message-format=json', '--bin', name], {
    cwd: path.join(dir, '.workspace', 'rust'),
    encoding: 'utf8',
    env,
  });
  if (cargo.status !== 0) {
    throw new Error(`Rust flow cargo build failed (${name}):\nSTDOUT:\n${cargo.stdout}\nSTDERR:\n${cargo.stderr}`);
  }
  const compilerWarnings = [];
  for (const line of (cargo.stdout || '').split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.reason === 'compiler-message' && msg.message?.level === 'warning') {
        compilerWarnings.push(msg.message.rendered || msg.message.message);
      }
    } catch {}
  }
  expect(compilerWarnings).toEqual([]);

  const ext = process.platform === 'win32' ? '.exe' : '';
  const binPath = path.join(SHARED_CARGO_TARGET, 'debug', `${name}${ext}`);
  const run = spawnSync(binPath, cliArgs, { cwd: dir, encoding: 'utf8', env });
  return {
    status: run.status,
    stdout: run.stdout,
    stderr: run.stderr,
    json: run.stdout.trim() ? JSON.parse(run.stdout) : undefined,
    dir,
  };
}

function buildAndRunBun(name, flowsYaml, cliArgs = ['--stdout-format', 'json']) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `fnet-8b1-bun-${name}-`)));
  TMP_DIRS.push(dir);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  runtime:\n    type: bun\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');

  const build = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'build'], {
    cwd: dir,
    encoding: 'utf8',
  });
  if (build.status !== 0) {
    throw new Error(`Bun flow build failed (${name}):\nSTDOUT:\n${build.stdout}\nSTDERR:\n${build.stderr}`);
  }
  const run = spawnSync(
    'bun',
    [path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js'), ...cliArgs],
    { cwd: dir, encoding: 'utf8' }
  );
  return {
    status: run.status,
    stdout: run.stdout,
    stderr: run.stderr,
    json: run.stdout.trim() ? JSON.parse(run.stdout) : undefined,
    dir,
  };
}

afterAll(() => {
  for (const d of TMP_DIRS) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe('Phase 8b.1: Rust flow engine & e:: marker compilation (cargo build + run)', () => {
  test('e:: path markers, borrow model, comments/raw-strings/char-literals/lifetimes all compile and run cleanly', () => {
    const res = buildAndRunRust(
      'rs-markers',
      `main:
  params:
    - count: 10
  steps:
    - setup:
        assign:
          - user: { id: 7, profile: { name: "Ada" } }
          - items: [100, 200, 300]
          - total: 3
          - bare: e::v::count.as_i64().unwrap() + 1
          - dotted: e::v::user.id.as_i64().unwrap() + v::items[1].as_i64().unwrap()
          - nested: e::v::user.profile.name.as_str().unwrap().to_uppercase()
          - dash_sub: e::{ let count = 10_i64; count-v::total.as_i64().unwrap() }
          - protected: |
              e::{
                let q = '"'; // v::count inside comment
                let _ = /* /* v::total */ v::count */ q;
                let raw = r#"v::count"#;
                fn keep<'a>(s: &'a str) -> &'a str { s }
                format!("{}:{}:{}", keep(raw), q, v::total.as_i64().unwrap())
              }
    - loop_check:
        for:
          in: 'e::serde_json::json!([{"n": 2}, {"n": 5}])'
          as: row
          steps:
            - acc:
                assign:
                  - sum: e::v::sum.as_i64().unwrap_or(0) + for::row.n.as_i64().unwrap()
    - finish:
        return:
          bare: v::bare
          dotted: v::dotted
          nested: v::nested
          dash_sub: v::dash_sub
          protected: v::protected
          sum: v::sum
`
    );

    expect(res.status).toBe(0);
    expect(res.json).toEqual({
      bare: 11,
      dotted: 207,
      nested: 'ADA',
      dash_sub: 7,
      protected: 'v::count:":3',
      sum: 7,
    });
  }, 120_000);

  test('control flow: if/switch, steps, static & dynamic next, try/except, onerror/onerror-next, raise map, retry, modules, subworkflow call & use:e::', () => {
    const res = buildAndRunRust(
      'rs-control-flow',
      `main:
  params:
    - score: 85
  steps:
    - helpers:
        modules:
          triple:
            export: true
            return: e::input.as_i64().unwrap_or(0) * 3
    - classify:
        if::e::v::score.as_i64().unwrap() >= 90:
          assign:
            - grade: A
        elseif::e::v::score.as_i64().unwrap() >= 80:
          assign:
            - grade: B
        else:
          assign:
            - grade: C
    - jump_test:
        if::e::v::grade.as_str() == Some("B"):
          next: after_skip
    - skipped:
        assign:
          - should_not_run: true
    - after_skip:
        try:
          raise:
            message: Structured boom
            name: DomainError
            code: E_DOM
            status: 422
        except:
          assign:
            - err_msg: e::error["message"].clone()
            - err_code: e::error["code"].clone()
            - err_status: e::error["status"].clone()
    - onerror_test:
        call: fail_sub
        onerror:
          assign:
            - recovered: true
    - retry_setup:
        assign:
          - tries: 0
    - retry_step:
        retry:
          attempts: 3
          delay: 10
          backoff: fixed
        steps:
          - bump:
              assign:
                - tries: e::v::tries.as_i64().unwrap() + 1
          - check:
              if::e::v::tries.as_i64().unwrap() < 3:
                raise: not-yet
    - fn_call:
        call: 'use:e::|x: serde_json::Value| x.as_i64().unwrap() + 100'
        args: 23
        result: fn_out
    - sub_call:
        call: add_one
        args:
          n: m::triple(7)
        result: sub_out
    - finish:
        assert: e::v::recovered.as_bool() == Some(true)
        return:
          grade: v::grade
          skipped: v::should_not_run
          err_msg: v::err_msg
          err_code: v::err_code
          err_status: v::err_status
          recovered: v::recovered
          tries: v::tries
          fn_out: v::fn_out
          sub_out: v::sub_out.value
fail_sub:
  steps:
    - boom:
        raise: sub-failed
add_one:
  params:
    - n
  steps:
    - inc:
        return: e::v::n.as_i64().unwrap() + 1
`
    );

    expect(res.status).toBe(0);
    expect(res.json).toEqual({
      grade: 'B',
      err_msg: 'Structured boom',
      err_code: 'E_DOM',
      err_status: 422,
      recovered: true,
      tries: 3,
      fn_out: 123,
      sub_out: 22,
    });
  }, 120_000);

  test('parallel: matches empirical Bun behaviour sheet (P1–P8) identically on Bun and Rust', () => {
    // P1: same-variable concurrent writes (completion order wins)
    const p1Yaml = `main:
  steps:
    - p:
        parallel:
          - slow:
              sleep: 120
              assign:
                - x: slow
          - fast:
              sleep: 20
              assign:
                - x: fast
    - done:
        return:
          x: v::x
`;
    const p1Bun = buildAndRunBun('p1-bun', p1Yaml);
    const p1Rust = buildAndRunRust('p1-rust', p1Yaml);
    expect(p1Rust.status).toBe(p1Bun.status);
    expect(p1Rust.json).toEqual(p1Bun.json);
    expect(p1Rust.json).toEqual({ x: 'slow' });

    // P2: cross-branch live read (parallel/02.yml semantics)
    const p2Bun = buildAndRunBun(
      'p2-bun',
      `main:
  steps:
    - init:
        assign:
          - log: []
    - p:
        parallel:
          - slow:
              sleep: 120
              assign:
                - log: e::[...v::log, "slow"]
          - fast:
              sleep: 20
              assign:
                - log: e::[...v::log, "fast"]
    - done:
        return:
          log: v::log
`
    );
    const p2Rust = buildAndRunRust(
      'p2-rust',
      `main:
  steps:
    - init:
        assign:
          - log: []
    - p:
        parallel:
          - slow:
              sleep: 120
              assign:
                - log: e::{ let mut a = v::log.as_array().cloned().unwrap_or_default(); a.push(serde_json::json!("slow")); a }
          - fast:
              sleep: 20
              assign:
                - log: e::{ let mut a = v::log.as_array().cloned().unwrap_or_default(); a.push(serde_json::json!("fast")); a }
    - done:
        return:
          log: v::log
`
    );
    expect(p2Rust.json).toEqual(p2Bun.json);
    expect(p2Rust.json).toEqual({ log: ['fast', 'slow'] });

    // P3a: error in one branch (strategy: all) - first error wins, siblings detached & keep running
    const p3aBun = buildAndRunBun(
      'p3a-bun',
      `main:
  steps:
    - init:
        assign:
          - siblingRan: false
    - g:
        try:
          parallel:
            - fast_fail:
                sleep: 20
                raise: fast-err
            - slow_side:
                sleep: 120
                assign:
                  - siblingRan: true
            - slow_fail:
                sleep: 80
                raise: slow-err
        except:
          steps:
            - imm:
                assign:
                  - immediateSibling: v::siblingRan
                  - msg: e::error.message
            - later:
                sleep: 180
                assign:
                  - laterSibling: v::siblingRan
    - done:
        return:
          msg: v::msg
          immediateSibling: v::immediateSibling
          laterSibling: v::laterSibling
`
    );
    const p3aRust = buildAndRunRust(
      'p3a-rust',
      `main:
  steps:
    - init:
        assign:
          - siblingRan: false
    - g:
        try:
          parallel:
            - fast_fail:
                sleep: 20
                raise: fast-err
            - slow_side:
                sleep: 120
                assign:
                  - siblingRan: true
            - slow_fail:
                sleep: 80
                raise: slow-err
        except:
          steps:
            - imm:
                assign:
                  - immediateSibling: v::siblingRan
                  - msg: e::error["message"].clone()
            - later:
                sleep: 180
                assign:
                  - laterSibling: v::siblingRan
    - done:
        return:
          msg: v::msg
          immediateSibling: v::immediateSibling
          laterSibling: v::laterSibling
`
    );
    expect(p3aRust.json).toEqual(p3aBun.json);
    expect(p3aRust.json).toEqual({
      msg: 'fast-err',
      immediateSibling: false,
      laterSibling: true,
    });

    // P4, P6 (race/any/allsettled), P7 (empty), P8 (next in branch) — pure YAML identical for Bun & Rust!
    const pMultiYaml = `main:
  steps:
    - p4:
        parallel:
          - a:
              return: from-a
          - b:
              assign:
                - bRan: true
        result: p4Res
    - p6_race:
        strategy: race
        parallel:
          - slow:
              sleep: 120
              return: slow-val
          - fast:
              sleep: 20
              return: fast-val
        result: raceRes
    - p6_any:
        strategy: any
        parallel:
          - bad:
              sleep: 10
              raise: nope
          - ok:
              sleep: 50
              return: ok-val
        result: anyRes
    - p6_settled:
        strategy: allsettled
        parallel:
          - ok:
              return: good
          - bad:
              raise: boom
        result: settledRes
    - p7_empty:
        parallel:
          - off:
              enabled: false
              return: never
        result: emptyRes
    - p8_next:
        parallel:
          - jumper:
              next: done
          - normal:
              assign:
                - normalRan: true
        result: nextRes
    - middle:
        assign:
          - middleRan: true
    - done:
        return:
          bRan: v::bRan
          p4Res: v::p4Res
          raceRes: v::raceRes
          anyRes: v::anyRes
          settledRes: v::settledRes
          emptyRes: v::emptyRes
          middleRan: v::middleRan
          normalRan: v::normalRan
          nextType: v::nextRes[0].type
`;
    const pMultiBun = buildAndRunBun('pmulti-bun', pMultiYaml);
    const pMultiRust = buildAndRunRust('pmulti-rust', pMultiYaml);
    expect(pMultiRust.status).toBe(0);
    expect(pMultiBun.status).toBe(0);
    expect(pMultiRust.json).toEqual(pMultiBun.json);
    expect(pMultiRust.json).toEqual({
      bRan: true,
      p4Res: [{ type: 'return', value: 'from-a' }, null],
      raceRes: [{ type: 'return', value: 'fast-val' }],
      anyRes: [{ type: 'return', value: 'ok-val' }],
      settledRes: [{ type: 'return', value: 'good' }, null],
      emptyRes: [],
      middleRan: true,
      normalRan: true,
      nextType: 'block',
    });

    // P3b: strategy: any when ALL branches fail -> AggregateError on both Bun and Rust
    const p3bBun = buildAndRunBun(
      'p3b-bun',
      `main:
  steps:
    - g:
        try:
          strategy: any
          parallel:
            - a: { raise: err-a }
            - b: { raise: err-b }
        except:
          assign:
            - name: e::error.name
    - done:
        return:
          name: v::name
`
    );
    const p3bRust = buildAndRunRust(
      'p3b-rust',
      `main:
  steps:
    - g:
        try:
          strategy: any
          parallel:
            - a: { raise: err-a }
            - b: { raise: err-b }
        except:
          assign:
            - name: e::error["name"].clone()
    - done:
        return:
          name: v::name
`
    );
    expect(p3bRust.json).toEqual(p3bBun.json);
    expect(p3bRust.json).toEqual({ name: 'AggregateError' });
  }, 180_000);
});
