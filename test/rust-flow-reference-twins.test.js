import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const CLI_ENTRY = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const REF_FNET_DIR = path.join(ROOT, 'fnet-reference', 'fnet');
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-8d-ref-twins-target-');
const SHARED_CARGO_TARGET = CARGO_TARGET.dir;
const TMP_DIRS = CARGO_TARGET.owned ? [SHARED_CARGO_TARGET] : [];

function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

function readRefYaml(relPath) {
  return fs.readFileSync(path.join(REF_FNET_DIR, relPath), 'utf8');
}

function buildRustTwin(name, flowsYaml, { srcFiles = {}, emitBpmn = false } = {}) {
  const dir = makeTempDir(`fnet-8d-rs-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  print_steps: false\n  runtime:\n    type: rust\n    profile: debug\n  app: false\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  for (const [rel, content] of Object.entries(srcFiles)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }

  const env = { ...process.env, CARGO_TARGET_DIR: SHARED_CARGO_TARGET };
  const buildArgs = [CLI_ENTRY, 'build', '--mode', emitBpmn ? 'file' : 'file'];
  if (emitBpmn) buildArgs.push('--bpmn');
  const gen = spawnSync(process.execPath, buildArgs, { cwd: dir, encoding: 'utf8', env });
  if (gen.status !== 0) {
    throw new Error(`Rust fnet build --mode file failed (${name}):\n${gen.stdout}\n${gen.stderr}`);
  }

  const cargo = spawnSync('cargo', ['build', '--message-format=json', '--bin', name], {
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
  const bpmnPath = path.join(dir, 'fnet', 'flows.bpmn');
  return {
    dir,
    binPath: path.join(SHARED_CARGO_TARGET, 'debug', `${name}${ext}`),
    bpmn: emitBpmn && fs.existsSync(bpmnPath) ? fs.readFileSync(bpmnPath, 'utf8') : null,
  };
}

function buildBunTwin(name, flowsYaml, { srcFiles = {}, emitBpmn = false } = {}) {
  const dir = makeTempDir(`fnet-8d-bn-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  print_steps: false\n  runtime:\n    type: bun\n  app: false\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  for (const [rel, content] of Object.entries(srcFiles)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }

  const buildArgs = [CLI_ENTRY, 'build', '--mode', 'build'];
  if (emitBpmn) buildArgs.push('--bpmn');
  const build = spawnSync(process.execPath, buildArgs, { cwd: dir, encoding: 'utf8' });
  if (build.status !== 0) {
    throw new Error(`Bun fnet build failed (${name}):\n${build.stdout}\n${build.stderr}`);
  }
  const bpmnPath = path.join(dir, 'fnet', 'flows.bpmn');
  return {
    dir,
    entry: path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js'),
    bpmn: emitBpmn && fs.existsSync(bpmnPath) ? fs.readFileSync(bpmnPath, 'utf8') : null,
  };
}

function runTwin(rt, built, args = []) {
  const cmd = rt === 'rust' ? built.binPath : process.execPath;
  const argv = rt === 'rust' ? args : [built.entry, ...args];
  const res = spawnSync(cmd, argv, { cwd: built.dir, encoding: 'utf8', timeout: 30_000 });
  return { status: res.status, signal: res.signal, stdout: res.stdout, stderr: res.stderr };
}

function assertRawBytesTwin(name, {
  shared,
  bun,
  rust,
  bunSrc = {},
  rustSrc = {},
  emitBpmn = false,
  runs = [{ name: 'json', args: ['--stdout-format', 'json'] }],
}) {
  const bn = buildBunTwin(`t-bn-${name}`, bun ?? shared, { srcFiles: bunSrc, emitBpmn });
  const rs = buildRustTwin(`t-rs-${name}`, rust ?? shared, { srcFiles: rustSrc, emitBpmn });
  if (emitBpmn) {
    expect(rs.bpmn).toBe(bn.bpmn);
  }
  for (const r of runs) {
    const a = runTwin('bun', bn, r.args);
    const c = runTwin('rust', rs, r.args);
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

describe('Phase 8d: Raw-byte Bun-vs-Rust fnet-reference Twin Conformance Suite (#253)', () => {
  test('verbatim pure fnet-reference/fnet/ flows match Bun stdout raw bytes (assign, enabled, if, next, program, return, try)', () => {
    const pureFiles = [
      {
        id: 'assign-01',
        rel: 'assign/01.yml',
        runs: [
          { name: 'json', args: ['--stdout-format', 'json'] },
          { name: 'plain-string', args: [] },
        ],
      },
      { id: 'assign-02', rel: 'assign/02.yml' },
      { id: 'assign-03', rel: 'assign/03.yml' },
      { id: 'assign-04', rel: 'assign/04.yml' },
      { id: 'assign-06', rel: 'assign/06.yml' },
      { id: 'enabled-01', rel: 'enabled/01.yml' },
      { id: 'if-01', rel: 'if/01.yml' },
      { id: 'next-01', rel: 'next/01.yml' },
      {
        id: 'program-04',
        rel: 'program/04.yml',
        runs: [
          { name: 'default-json', args: ['--stdout-format', 'json'] },
          { name: 'override-json', args: ['--json', '{"event":"order.paid","order":42}', '--stdout-format', 'json'] },
        ],
      },
      {
        id: 'return-01',
        rel: 'return/01.yml',
        runs: [
          { name: 'json', args: ['--stdout-format', 'json'] },
          { name: 'plain-string', args: [] },
        ],
      },
      { id: 'return-02', rel: 'return/02.yml' },
      { id: 'return-03', rel: 'return/03.yml' },
      { id: 'return-04', rel: 'return/04.yml' },
      { id: 'return-05', rel: 'return/05.yml' },
      { id: 'return-06', rel: 'return/06.yml' },
      { id: 'return-07', rel: 'return/07.yml' },
      {
        id: 'return-17',
        rel: 'return/17.yml',
        runs: [
          { name: 'json', args: ['--stdout-format', 'json'] },
          { name: 'empty-plain', args: [] },
        ],
      },
      { id: 'try-01', rel: 'try/01.yml' },
      { id: 'try-02', rel: 'try/02.yml' },
    ];

    for (const item of pureFiles) {
      assertRawBytesTwin(item.id, {
        shared: readRefYaml(item.rel),
        emitBpmn: item.id === 'assign-06' || item.id === 'try-01',
        runs: item.runs,
      });
    }
  }, 180_000);

  test('paired call/02 (src:), enabled/02, expression/01 & 04, flow/01, and modules/01 twins match raw bytes', () => {
    // call/02.yml verbatim YAML with src/make-greeting.js (Bun) vs src/make-greeting.rs (Rust)
    assertRawBytesTwin('call-02', {
      shared: readRefYaml('call/02.yml'),
      bunSrc: {
        'src/make-greeting.js': `export default async ({ name }) => ({ greeting: \`Hello, \${name}!\` });\n`,
      },
      rustSrc: {
        'src/make-greeting.rs': [
          'use serde_json::{json, Value};',
          'pub fn default(args: Value) -> Value {',
          '    let name = args.get("name").and_then(|v| v.as_str()).unwrap_or("");',
          '    json!({ "greeting": format!("Hello, {name}!") })',
          '}',
          '',
        ].join('\n'),
      },
    });

    // enabled/02.yml twin (disabled step inside for + disabled branch inside parallel)
    assertRawBytesTwin('enabled-02', {
      bun: readRefYaml('enabled/02.yml'),
      rust: `main:
  steps:
    - setup:
        assign:
          - log: []
    - each-number:
        for:
          in: [1, 2]
          as: number
          steps:
            - debug:
                enabled: false
                assign:
                  - log: 'e::crate::core::flow_engine::push_json(&v::log, serde_json::json!(format!("debug {}", for::number)))'
            - keep:
                assign:
                  - log: 'e::{ let mut a = v::log.as_array().cloned().unwrap_or_default(); a.push(serde_json::json!(format!("number {}", for::number))); serde_json::Value::Array(a) }'
    - load-all:
        parallel:
          - slow-report:
              enabled: false
              return: report
          - users:
              return: users
        result: loaded
    - finish:
        return:
          log: v::log
          branches: 'e::serde_json::json!(v::loaded.as_array().map(|a| a.len()).unwrap_or(0))'
`,
    });

    // expression/01.yml & expression/04.yml twins
    assertRawBytesTwin('expression-01', {
      bun: readRefYaml('expression/01.yml'),
      rust: `main:
  params:
    - total: 42
    - currency: EUR
  steps:
    - finish:
        return: 'e::serde_json::json!({ "total": v::total, "currency": v::currency })'
`,
    });

    assertRawBytesTwin('expression-04', {
      bun: readRefYaml('expression/04.yml'),
      rust: `main:
  params:
    - name: Ada
    - items:
        - book
        - pen
  steps:
    - finish:
        return: |
          e::{
            let name_v = v::name;
            let name = name_v.as_str().unwrap_or("");
            let items_v = v::items;
            let items: Vec<&str> = items_v.as_array().map(|a| a.iter().filter_map(|x| x.as_str()).collect()).unwrap_or_default();
            serde_json::json!(format!("Hello, {name}.\\nYou ordered {} items:\\n{}", items.len(), items.join(", ")))
          }
`,
    });

    // flow/01.yml twin (multi-flow + for + subflow call + if/else)
    assertRawBytesTwin('flow-01', {
      bun: readRefYaml('flow/01.yml'),
      rust: `main:
  params:
    - items:
        - name: book
          price: 12
          qty: 2
        - name: pen
          price: 2
          qty: 5
    - currency: EUR
  steps:
    - start:
        assign:
          - total: 0
    - add-lines:
        for:
          in: v::items
          as: item
          steps:
            - add-line:
                assign:
                  - total: 'e::serde_json::json!(v::total.as_i64().unwrap_or(0) + for::item["price"].as_i64().unwrap_or(0) * for::item["qty"].as_i64().unwrap_or(0))'
    - apply-discount:
        call: discount
        args:
          total: v::total
        result: discounted
    - finish:
        return:
          total: 'e::v::discounted["value"]["total"].clone()'
          note: 'e::v::discounted["value"]["note"].clone()'
          currency: v::currency

discount:
  params:
    - total
  steps:
    - check:
        if::e::v::total.as_f64().unwrap_or(0.0) > 30.0:
          return:
            total: 'e::serde_json::json!(v::total.as_f64().unwrap_or(0.0) * 0.9)'
            note: 10% off
        else:
          return:
            total: v::total
            note: no discount
`,
      runs: [
        { name: 'discounted-json', args: ['--stdout-format', 'json'] },
        { name: 'no-discount-json', args: ['--json', '{"items":[{"name":"pin","price":5,"qty":2}],"currency":"USD"}', '--stdout-format', 'json'] },
      ],
    });

    // modules/01.yml twin
    assertRawBytesTwin('modules-01', {
      bun: readRefYaml('modules/01.yml'),
      rust: `main:
  steps:
    - define:
        modules:
          double:
            export: true
            return: 'e::serde_json::json!(input.as_i64().unwrap_or(0) * 2)'
    - first:
        call: use:m::double
        args:
          - 21
        result: first
    - second:
        call: use:m::double
        args:
          - v::first
        result: second
    - finish:
        return:
          first: v::first
          second: v::second
`,
    });
  }, 180_000);

  test('paired for/01 & 03, if/elif/else, next, output/01, steps/01, and switch/01 & 02 twins match raw bytes', () => {
    // for/01.yml twin (for + output -> input)
    assertRawBytesTwin('for-01', {
      bun: readRefYaml('for/01.yml'),
      rust: `main:
  steps:
    - setup:
        assign:
          - messages: []
    - for-loop:
        for:
          in: [1, 2, 3]
          as: number
          steps:
            - make-message:
                assign:
                  - message: 'e::serde_json::json!(format!("Number:{}", for::number))'
                output:
                  message: v::message
            - keep-message:
                assign:
                  - messages: 'e::{ let mut a = v::messages.as_array().cloned().unwrap_or_default(); a.push(input["message"].clone()); serde_json::Value::Array(a) }'
    - final-step:
        return: v::messages
`,
    });

    // for/03.yml twin (single-step inline for body)
    assertRawBytesTwin('for-03', {
      bun: readRefYaml('for/03.yml'),
      rust: `main:
  steps:
    - setup:
        assign:
          - names: []
    - collect-names:
        for:
          in: ['Ada', 'Grace', 'Linus']
          as: name
          assign:
            - names: 'e::{ let mut a = v::names.as_array().cloned().unwrap_or_default(); a.push(serde_json::json!(for::name.as_str().unwrap_or("").to_uppercase())); serde_json::Value::Array(a) }'
    - finish:
        return: v::names
`,
    });

    // output/01.yml twin (multi-step output -> input chain)
    assertRawBytesTwin('output-01', {
      bun: readRefYaml('output/01.yml'),
      rust: `main:
  steps:
    - some-step-1:
        assign:
          - number: 42
          - message: Hello World
        output:
          number: 'e::serde_json::json!(v::number.as_i64().unwrap_or(0) * 2)'
          message: 'e::serde_json::json!(format!("{}!", v::message.as_str().unwrap_or("")))'
    - some-step-2:
        output:
          number: 'e::serde_json::json!(input["number"].as_i64().unwrap_or(0) * 2)'
          message: 'e::serde_json::json!(format!("{}!", input["message"].as_str().unwrap_or("")))'
    - finish:
        return:
          original:
            number: v::number
            message: v::message
          modified: 'e::input.clone()'
`,
    });

    // steps/01.yml twin (nested steps group + continuation)
    assertRawBytesTwin('steps-01', {
      bun: readRefYaml('steps/01.yml'),
      rust: `main:
  steps:
    - prepare:
        steps:
          - set-first-name:
              assign:
                - firstName: John
          - set-last-name:
              assign:
                - lastName: Doe
    - finish:
        return: 'e::serde_json::json!(format!("{} {}", v::firstName.as_str().unwrap_or(""), v::lastName.as_str().unwrap_or("")))'
`,
    });

    // switch/01.yml & switch/02.yml twins (tested across all 3 grade branches!)
    assertRawBytesTwin('switch-01', {
      bun: `main:
  params:
    - score: 75
  steps:
    - check-grade:
        switch:
          - condition: e::v::score >= 90
            next: grade-a
          - condition: e::v::score >= 70
            next: grade-b
          - default:
              next: grade-c
    - grade-a:
        return: Grade A - Excellent!
    - grade-b:
        return: Grade B - Good!
    - grade-c:
        return: Grade C - Pass!
`,
      rust: `main:
  params:
    - score: 75
  steps:
    - check-grade:
        switch:
          - condition: 'e::v::score.as_i64().unwrap_or(0) >= 90'
            next: grade-a
          - condition: 'e::v::score.as_i64().unwrap_or(0) >= 70'
            next: grade-b
          - default:
              next: grade-c
    - grade-a:
        return: Grade A - Excellent!
    - grade-b:
        return: Grade B - Good!
    - grade-c:
        return: Grade C - Pass!
`,
      runs: [
        { name: 'A', args: ['--json', '{"score":95}', '--stdout-format', 'json'] },
        { name: 'B', args: ['--stdout-format', 'json'] },
        { name: 'C', args: ['--json', '{"score":50}', '--stdout-format', 'json'] },
      ],
    });

    assertRawBytesTwin('switch-02', {
      bun: readRefYaml('switch/02.yml'),
      rust: `main:
  steps:
    - check-condition:
        assign:
          - score: 75
    - set-grade:
        switch:
          - condition: 'e::v::score.as_i64().unwrap_or(0) >= 90'
            assign:
              - grade: A
          - condition: 'e::v::score.as_i64().unwrap_or(0) >= 70'
            assign:
              - grade: B
          - default:
              assign:
                - grade: C
    - show-grade:
        return:
          score: v::score
          grade: v::grade
`,
    });
  }, 180_000);

  test('paired parallel/01 & 02, retry/01 & 02, and structured try/raise/except twins match raw bytes', () => {
    // parallel/01.yml twin
    assertRawBytesTwin('parallel-01', {
      bun: readRefYaml('parallel/01.yml'),
      rust: `main:
  steps:
    - load-all:
        parallel:
          - load-users:
              assign:
                - users: ['Alice', 'Bob']
          - load-products:
              assign:
                - products: ['Laptop', 'Phone', 'Tablet']
    - finish:
        return:
          users: 'e::serde_json::json!(v::users.as_array().map(|a| a.len()).unwrap_or(0))'
          products: 'e::serde_json::json!(v::products.as_array().map(|a| a.len()).unwrap_or(0))'
`,
    });

    // parallel/02.yml twin (concurrent sleep ordering)
    assertRawBytesTwin('parallel-02', {
      bun: `main:
  steps:
    - setup:
        assign:
          - finished: e::[]
    - race-tasks:
        parallel:
          - slow-task:
              steps:
                - work:
                    sleep: 220
                    assign:
                      - finished: e::[...v::finished, 'slow']
          - fast-task:
              steps:
                - work:
                    sleep: 40
                    assign:
                      - finished: e::[...v::finished, 'fast']
    - finish:
        return:
          finished: v::finished
`,
      rust: `main:
  steps:
    - setup:
        assign:
          - finished: []
    - race-tasks:
        parallel:
          - slow-task:
              steps:
                - work:
                    sleep: 220
                    assign:
                      - finished: 'e::{ let mut a = v::finished.as_array().cloned().unwrap_or_default(); a.push(serde_json::json!("slow")); serde_json::Value::Array(a) }'
          - fast-task:
              steps:
                - work:
                    sleep: 40
                    assign:
                      - finished: 'e::{ let mut a = v::finished.as_array().cloned().unwrap_or_default(); a.push(serde_json::json!("fast")); serde_json::Value::Array(a) }'
    - finish:
        return:
          finished: v::finished
`,
    });

    // parallel/03.yml twin (cancel: true stops losing branch before its write step runs)
    assertRawBytesTwin('parallel-03', {
      bun: readRefYaml('parallel/03.yml'),
      rust: readRefYaml('parallel/03.yml'),
    });

    // retry/01.yml & retry/02.yml twins
    assertRawBytesTwin('retry-01', {
      bun: readRefYaml('retry/01.yml'),
      rust: `main:
  steps:
    - setup:
        assign:
          - attempts: 0
    - flaky:
        retry: 3
        steps:
          - count:
              assign:
                - attempts: 'e::serde_json::json!(v::attempts.as_i64().unwrap_or(0) + 1)'
          - fail-twice:
              if::e::v::attempts.as_i64().unwrap_or(0) < 3:
                raise: Not yet!
    - finish:
        return:
          attempts: v::attempts
`,
    });

    assertRawBytesTwin('retry-02', {
      bun: `main:
  steps:
    - setup:
        assign:
          - attempts: 0
    - flaky:
        retry:
          attempts: 3
          delay: 30
          backoff: exponential
          maxDelay: 200
        steps:
          - count:
              assign:
                - attempts: e::v::attempts + 1
          - fail-twice:
              if::e::v::attempts < 3:
                raise: Not yet!
    - finish:
        return:
          attempts: v::attempts
`,
      rust: `main:
  steps:
    - setup:
        assign:
          - attempts: 0
    - flaky:
        retry:
          attempts: 3
          delay: 30
          backoff: exponential
          maxDelay: 200
        steps:
          - count:
              assign:
                - attempts: 'e::serde_json::json!(v::attempts.as_i64().unwrap_or(0) + 1)'
          - fail-twice:
              if::e::v::attempts.as_i64().unwrap_or(0) < 3:
                raise: Not yet!
    - finish:
        return:
          attempts: v::attempts
`,
    });

    // Structured raise + except error.name / error.code / error.status / error.message
    assertRawBytesTwin('try-structured', {
      bun: `main:
  steps:
    - risky:
        try:
          raise:
            message: item not found
            name: NotFoundError
            code: ENOITEM
            status: 404
        except:
          return:
            name: e::error.name
            code: e::error.code
            status: e::error.status
            message: e::error.message
`,
      rust: `main:
  steps:
    - risky:
        try:
          raise:
            message: item not found
            name: NotFoundError
            code: ENOITEM
            status: 404
        except:
          return:
            name: 'e::error["name"].clone()'
            code: 'e::error["code"].clone()'
            status: 'e::error["status"].clone()'
            message: 'e::error["message"].clone()'
`,
    });
  }, 180_000);
});
