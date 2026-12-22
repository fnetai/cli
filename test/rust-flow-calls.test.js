import { describe, test, expect, afterAll } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const IS_WIN = process.platform === 'win32';
const HAS_PYTHON3 = !IS_WIN && spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;

function isPidAlive(pid) {
  if (!pid || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function waitForPidDead(pid, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return !isPidAlive(pid);
}

const FNET_CLI = path.resolve(import.meta.dir, '../src/fnet-cli/index.js');
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-rust-8b2-target-');
const SHARED_TARGET_DIR = CARGO_TARGET.dir;
const TMP_DIRS = CARGO_TARGET.owned ? [SHARED_TARGET_DIR] : [];

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

function buildRustFlow(name, flowsYaml, { files = {}, fnetExtra = '' } = {}) {
  const dir = makeTempDir(`fnet-rs8b2-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  app: false\n  print_steps: false\n  s::runtime.type: rust\n${fnetExtra}`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }

  const gen = spawnSync('bun', [FNET_CLI, 'build', '--mode', 'file'], { cwd: dir, encoding: 'utf8' });
  if (gen.status !== 0) {
    throw new Error(`fnet build --mode file failed (${gen.status}):\n${gen.stdout}\n${gen.stderr}`);
  }

  const wsDir = path.join(dir, '.workspace');
  const cargo = spawnSync('cargo', ['build', '--message-format=json', '--bin', name], {
    cwd: wsDir,
    encoding: 'utf8',
    env: { ...process.env, CARGO_TARGET_DIR: SHARED_TARGET_DIR },
  });
  if (cargo.status !== 0) {
    throw new Error(`cargo build failed (${cargo.status}):\n${cargo.stdout}\n${cargo.stderr}`);
  }
  const crateWarnings = [];
  for (const line of (cargo.stdout || '').split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.reason === 'compiler-message' && msg.message?.level === 'warning') {
        crateWarnings.push(msg.message.rendered || msg.message.message);
      }
    } catch {}
  }
  expect(crateWarnings).toEqual([]);

  const ext = process.platform === 'win32' ? '.exe' : '';
  const binPath = path.join(SHARED_TARGET_DIR, 'debug', `${name}${ext}`);
  return { dir, binPath };
}

function runRustBin(binPath, cliArgs = [], { env = process.env, input } = {}) {
  const r = spawnSync(binPath, ['--stdout-format', 'json', ...cliArgs], {
    encoding: 'utf8',
    env,
    input,
  });
  return {
    status: r.status,
    stdout: r.stdout,
    stderr: r.stderr,
    json: r.status === 0 && r.stdout.trim() ? JSON.parse(r.stdout.trim()) : null,
  };
}

function buildBunFlow(name, flowsYaml, { files = {} } = {}) {
  const dir = makeTempDir(`fnet-bun8b2-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  app: false\n  print_steps: false\n  s::runtime.type: bun\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  const build = spawnSync('bun', [FNET_CLI, 'build'], { cwd: dir, encoding: 'utf8' });
  if (build.status !== 0) {
    throw new Error(`bun fnet build failed (${build.status}):\n${build.stdout}\n${build.stderr}`);
  }
  return { dir, entry: path.join(dir, '.workspace', 'dist', 'cli', 'esm', 'index.js') };
}

function runBunFlow(entry, cliArgs = [], { env = process.env, input } = {}) {
  const r = spawnSync('bun', [entry, '--stdout-format', 'json', ...cliArgs], {
    encoding: 'utf8',
    env,
    input,
  });
  return {
    status: r.status,
    stdout: r.stdout,
    stderr: r.stderr,
    json: r.status === 0 && r.stdout.trim() ? JSON.parse(r.stdout.trim()) : null,
  };
}

function makeExecutableScript(dir, name, jsBody) {
  const full = path.join(dir, name);
  fs.writeFileSync(full, `#!/usr/bin/env bun\n${jsBody}\n`, 'utf8');
  fs.chmodSync(full, 0o755);
  return full;
}

afterAll(() => {
  for (const d of TMP_DIRS) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe('Phase 8b.2: Rust flows — call: src:/crate:, call: bin:, pipeline:, and native shell:', () => {
  test('call: src: (sync, async, typed params, nested module, FlowError propagation) & call: crate: (local path crate)', () => {
    // Create a local path Cargo crate to verify `call: crate:<name>::<fn>`
    const crateDir = makeTempDir('fnet-rs-path-crate-');
    fs.mkdirSync(path.join(crateDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(crateDir, 'Cargo.toml'),
      `[package]\nname = "my-helper"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nserde_json = "1"\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(crateDir, 'src', 'lib.rs'),
      `use serde_json::{json, Value};
pub fn triple(input: Value) -> Value {
    let n = input.get("n").and_then(|v| v.as_i64()).unwrap_or(0);
    json!({ "tripled": n * 3 })
}
pub fn greet(name: String) -> String {
    format!("hi, {name}!")
}
`,
      'utf8'
    );

    const { binPath } = buildRustFlow(
      'rs-src-crate',
      `main:
  steps:
    - def_call:
        call: src:math
        args:
          x: 7
        result: from_default
    - async_call:
        import: src:math
        call: async_double
        args:
          x: 11
        result: from_async
    - typed_call:
        import: src:math
        call: add
        args: [15, 27]
        result: from_typed
    - spread_one_lit:
        import: src:math
        call: one
        args: [21]
        result: from_one_lit
    - prep_list:
        assign:
          - list_arg: [21]
    - spread_one_dyn:
        import: src:math
        call: one
        args: v::list_arg
        result: from_one_dyn
    - unit_call:
        import: src:math
        call: do_nothing
        result: from_unit
    - nested_call:
        import: src:utils/fmt
        call: shout
        args: "rust"
        result: from_nested
    - err_call:
        try:
          import: src:math
          call: fail_structured
          args: {}
        except:
          assign:
            - caught_name: e::error["name"].clone()
            - caught_code: e::error["code"].clone()
            - caught_status: e::error["status"].clone()
    - panic_call:
        try:
          import: src:math
          call: boom_panic
          args: {}
        except:
          assign:
            - panic_name: e::error["name"].clone()
            - panic_msg: e::error["message"].clone()
    - crate_direct:
        call: crate:my-helper::triple
        args:
          n: 9
        result: from_crate
    - crate_import:
        import: crate:my-helper
        call: greet
        args: ["Ada"]
        result: from_crate_greet
    - finish:
        return:
          from_default: v::from_default
          from_async: v::from_async
          from_typed: v::from_typed
          from_one_lit: v::from_one_lit
          from_one_dyn: v::from_one_dyn
          from_unit: v::from_unit
          from_nested: v::from_nested
          caught_name: v::caught_name
          caught_code: v::caught_code
          caught_status: v::caught_status
          panic_name: v::panic_name
          panic_msg: v::panic_msg
          from_crate: v::from_crate
          from_crate_greet: v::from_crate_greet
`,
      {
        fnetExtra: `dependencies:\n  my-helper:\n    path: ${JSON.stringify(crateDir)}\n`,
        files: {
          'src/math.rs': `use serde_json::{json, Value};

pub fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    let x = input.get("x").and_then(|v| v.as_i64()).unwrap_or(0);
    Ok(json!({ "squared": x * x }))
}

pub async fn async_double(input: Value) -> Result<Value, crate::FlowError> {
    let x = input.get("x").and_then(|v| v.as_i64()).unwrap_or(0);
    Ok(json!({ "doubled": x * 2 }))
}

pub fn add(a: i64, b: i64) -> i64 {
    a + b
}

pub fn one(x: i64) -> i64 {
    x * 10
}

pub fn do_nothing() {}

pub fn fail_structured(_input: Value) -> Result<Value, crate::FlowError> {
    Err(crate::FlowError::new("bad math").with_name("MathError").with_code("E_MATH").with_status(400))
}

pub fn boom_panic(_input: Value) -> Value {
    let opt: Option<i64> = None;
    json!(opt.expect("src module panic"))
}
`,
          'src/utils/fmt.rs': `pub fn shout(s: String) -> String {
    format!("{}!", s.to_uppercase())
}
`,
          // Unreferenced broken .rs file must NOT be compiled or fail the build (#532 Low).
          'src/unrelated_broken.rs': `pub fn broken( {{{{ syntax error\n`,
        },
      }
    );

    const res = runRustBin(binPath);
    expect(res.status).toBe(0);
    // `do_nothing()` returns `()` -> absent (omitted from return object, NOT null!)
    expect(Object.prototype.hasOwnProperty.call(res.json, 'from_unit')).toBe(false);
    expect(res.json).toEqual({
      from_default: { squared: 49 },
      from_async: { doubled: 22 },
      from_typed: 42,
      from_one_lit: 210,
      from_one_dyn: 210,
      from_nested: 'RUST!',
      caught_name: 'MathError',
      caught_code: 'E_MATH',
      caught_status: 400,
      panic_name: 'Panic',
      panic_msg: 'src module panic',
      from_crate: { tripled: 27 },
      from_crate_greet: 'hi, Ada!',
    });

    // R1: call: src: receiving `&crate::Context` with `secrets:` redacts secret on error in default mode
    const { binPath: secBin } = buildRustFlow(
      'rs-src-secret',
      `main:
  steps:
    - s:
        call: src:sec
        args: {}
`,
      {
        fnetExtra: '',
        files: {
          'fnet.yml': `name: rs-src-secret\nsecrets:\n  api_key:\n    description: Test secret\nfeatures:\n  app: false\n  print_steps: false\n  s::runtime.type: rust\n`,
          'src/sec.rs': `use serde_json::Value;
pub fn default(_input: Value, ctx: &crate::Context) -> Result<Value, crate::FlowError> {
    let k = ctx.secret("api_key")?;
    Err(crate::FlowError::new(format!("src leaked {k}")))
}
`,
        },
      }
    );
    const secRun = runRustBin(secBin, [], { env: { ...process.env, API_KEY: 's3cr3t_src_val' } });
    expect(secRun.status).toBe(1);
    expect(secRun.stdout).not.toContain('s3cr3t_src_val');
    expect(secRun.stderr).not.toContain('s3cr3t_src_val');
    expect(secRun.stderr).toContain('[secret api_key]');

    // Registry crate without local source: Cargo error keeps rustc's diagnostic prefixed with a one-line hint naming the step (#532 Low)
    const regDir = makeTempDir('fnet-rs8b2-reg-hint-');
    fs.mkdirSync(path.join(regDir, 'fnet'), { recursive: true });
    fs.writeFileSync(
      path.join(regDir, 'fnet.yml'),
      `name: rs-reg-hint\nfeatures:\n  app: false\n  print_steps: false\n  s::runtime.type: rust\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(regDir, 'fnet', 'flows.yaml'),
      `main:\n  steps:\n    - bad_crate:\n        call: crate:serde_json::not_a_real_fn\n        args: {}\n`,
      'utf8'
    );
    const regBuild = spawnSync('bun', [FNET_CLI, 'build', '--dev'], {
      cwd: regDir,
      encoding: 'utf8',
      env: { ...process.env, CARGO_TARGET_DIR: SHARED_TARGET_DIR },
    });
    expect(regBuild.status).not.toBe(0);
    const regOut = `${regBuild.stderr}\n${regBuild.stdout}`;
    expect(regOut).toContain("step /main/bad_crate ('crate:serde_json::not_a_real_fn')");
    expect(regOut).toContain('not_a_real_fn');
  }, 120_000);

  test('call: bin:<name> shared Bun-vs-Rust conformance suite (exact #317 contract)', () => {
    const fakeHome = makeTempDir('fnet-callbin-home-');
    const binsDir = path.join(fakeHome, '.fnet', 'bin');
    const metaDir = path.join(fakeHome, '.fnet', 'metadata');
    const workCwd = makeTempDir('fnet-callbin-cwd-');
    fs.mkdirSync(binsDir, { recursive: true });
    fs.mkdirSync(metaDir, { recursive: true });

    // Mock call/1 binary covering success, omitted args -> {}, env/cwd, stderr prefix, exit 1 FlowError,
    // exit 1 invalid envelope, exit 2 crash, slow timeout, and oversized output.
    const helperBin = makeExecutableScript(
      binsDir,
      'mock-call1',
      `
const args = process.argv.slice(2);
if (args[0] !== '--cli-mode' || args[1] !== 'call') {
  console.error('unexpected argv: ' + JSON.stringify(args));
  process.exit(9);
}
const raw = await new Response(Bun.stdin.stream()).text();
const input = JSON.parse(raw);
if (input.mode === 'ok') {
  console.error('trace line 1');
  process.stdout.write(JSON.stringify({ sum: (input.a || 0) + (input.b || 0), envVal: process.env.TEST_BIN_ENV || null, cwd: process.cwd() }) + '\\n');
  process.exit(0);
}
if (input.mode === 'flow_error') {
  process.stdout.write(JSON.stringify({ error: { message: 'domain nope', name: 'DomainError', code: 'E_DOM', status: 422 } }) + '\\n');
  process.exit(1);
}
if (input.mode === 'num_code_error') {
  process.stdout.write(JSON.stringify({ error: { message: 'numeric code', name: 'NumErr', code: 42 } }) + '\\n');
  process.exit(1);
}
if (input.mode === 'crash5') {
  console.error('crashed5');
  process.exit(5);
}
if (input.mode === 'bad_exit1') {
  console.error('crash hint');
  process.stdout.write('not-json');
  process.exit(1);
}
if (input.mode === 'sleep') {
  await Bun.sleep(5000);
  process.stdout.write('{}\\n');
  process.exit(0);
}
if (input.mode === 'big') {
  process.stdout.write(JSON.stringify({ pad: 'x'.repeat(2048) }) + '\\n');
  process.exit(0);
}
if (input.mode === 'grandchild_stderr') {
  const { spawn } = await import('node:child_process');
  const fs = await import('node:fs');
  const holdSec = Number(input.holdSec) || 30;
  const gc = spawn('sh', ['-c', 'exec sleep ' + holdSec], { stdio: ['ignore', 'ignore', 'inherit'], detached: true });
  if (input.pidFile) {
    fs.writeFileSync(input.pidFile, String(gc.pid), 'utf8');
  }
  gc.unref();
  console.error('gc-parent-line');
  process.stdout.write(JSON.stringify({ gcDone: true }) + '\\n');
  process.exit(0);
}
// Default (including omitted args -> {})
process.stdout.write(JSON.stringify({ empty: Object.keys(input).length === 0, keys: Object.keys(input) }) + '\\n');
`
    );

    const helperSha = sha256File(helperBin);
    const symlinkTarget = path.join(binsDir, 'mock-symlink');
    fs.symlinkSync(helperBin, symlinkTarget);

    // Build a real Rust target binary to verify Rust flow -> Rust binary over call/1 too!
    const { binPath: realRustTarget } = buildRustFlow(
      'rs-callee',
      `main:
  params:
    - x: 5
  steps:
    - done:
        return:
          tripled: e::v::x.as_i64().unwrap_or(0) * 3
`
    );

    fs.writeFileSync(
      path.join(metaDir, 'binaries.json'),
      JSON.stringify(
        {
          binaries: {
            'mock-ok': { path: helperBin, protocols: ['call/1'], sha256: helperSha },
            'mock-sym': { path: symlinkTarget, protocols: ['call/1'], isSymlink: true },
            'mock-bad-sha': { path: helperBin, protocols: ['call/1'], sha256: '0'.repeat(64) },
            'mock-legacy': { path: helperBin, protocols: [] },
            'mock-bad-sym': { path: helperBin, protocols: ['call/1'], isSymlink: 'true' },
            'mock-no-sha': { path: helperBin, protocols: ['call/1'] },
            'mock-missing-file': { path: path.join(binsDir, 'does-not-exist'), protocols: ['call/1'], sha256: helperSha },
            'rust-callee': { path: realRustTarget, protocols: ['call/1'], sha256: sha256File(realRustTarget) },
          },
        },
        null,
        2
      ),
      'utf8'
    );

    // One identical flow YAML executed on BOTH Bun and Rust — shared conformance table!
    const conformanceYaml = (runtime) => {
      const e = (rs, js) => JSON.stringify(runtime === 'rust' ? rs : js);
      return `main:
  params:
    - only_gc: false
    - gc_pid_file: ""
  steps:
    - gc_only_branch:
        if::v::only_gc:
          steps:
            - grandchild_check:
                call: bin:mock-ok
                args:
                  mode: grandchild_stderr
                  pidFile: v::gc_pid_file
                  holdSec: 30
                result: gc_res
            - finish_gc:
                return:
                  gc_res: v::gc_res
    - ok_step:
        call: bin:mock-ok
        args:
          mode: ok
          a: 10
          b: 32
        env:
          TEST_BIN_ENV: hello-env
        cwd: ${JSON.stringify(workCwd)}
        result: ok_res
    - omitted_args:
        call: bin:mock-ok
        result: omitted_res
    - symlink_ok:
        call: bin:mock-sym
        result: sym_res
    - rust_to_rust:
        call: bin:rust-callee
        args:
          x: 14
        result: rust_res
    - flow_err:
        try:
          call: bin:mock-ok
          args:
            mode: flow_error
        except:
          assign:
            - flow_err_out: ${e('e::serde_json::json!({ "name": error["name"], "code": error["code"], "status": error["status"], "message": error["message"] })', 'e::({ name: error.name, code: error.code, status: error.status, message: error.message })')}
    - num_code_err:
        try:
          call: bin:mock-ok
          args:
            mode: num_code_error
        except:
          assign:
            - num_code_out: ${e('e::serde_json::json!({ "name": error["name"], "code": error["code"], "isNum": error["code"].is_number() })', 'e::({ name: error.name, code: error.code, isNum: typeof error.code === "number" })')}
    - crash5_err:
        try:
          call: bin:mock-ok
          args:
            mode: crash5
        except:
          assign:
            - crash5_out: ${e('e::serde_json::json!({ "name": error["name"], "code": error["code"], "isNum": error["code"].is_number() })', 'e::({ name: error.name, code: error.code, isNum: typeof error.code === "number" })')}
    - bad_exit1:
        try:
          call: bin:mock-ok
          args:
            mode: bad_exit1
        except:
          assign:
            - bad_exit1_out: ${e('e::serde_json::json!({ "name": error["name"], "hasMsg": error["message"].as_str().unwrap_or("").contains("without a valid error envelope"), "hasTail": error["message"].as_str().unwrap_or("").contains("crash hint") })', 'e::({ name: error.name, hasMsg: error.message.includes("without a valid error envelope"), hasTail: error.message.includes("crash hint") })')}
    - timeout_case:
        try:
          call: bin:mock-ok
          args:
            mode: sleep
          timeout: 150ms
        except:
          assign:
            - timeout_out: ${e('e::serde_json::json!({ "name": error["name"], "code": error["code"] })', 'e::({ name: error.name, code: error.code })')}
    - maxbytes_case:
        try:
          call: bin:mock-ok
          args:
            mode: big
          maxBytes: 128
        except:
          assign:
            - maxbytes_out: ${e('e::serde_json::json!({ "name": error["name"], "code": error["code"] })', 'e::({ name: error.name, code: error.code })')}
    - not_installed:
        try:
          call: bin:never-installed
        except:
          assign:
            - not_installed_out: ${e('e::serde_json::json!({ "name": error["name"], "hasMsg": error["message"].as_str().unwrap_or("").contains("not installed with fbin") })', 'e::({ name: error.name, hasMsg: error.message.includes("not installed with fbin") })')}
    - legacy_bin:
        try:
          call: bin:mock-legacy
        except:
          assign:
            - legacy_out: ${e('e::serde_json::json!({ "name": error["name"], "hasMsg": error["message"].as_str().unwrap_or("").contains("call/1 protocol") })', 'e::({ name: error.name, hasMsg: error.message.includes("call/1 protocol") })')}
    - bad_sha:
        try:
          call: bin:mock-bad-sha
        except:
          assign:
            - bad_sha_out: ${e('e::serde_json::json!({ "name": error["name"], "hasMsg": error["message"].as_str().unwrap_or("").contains("sha256 mismatch") })', 'e::({ name: error.name, hasMsg: error.message.includes("sha256 mismatch") })')}
    - bad_sym:
        try:
          call: bin:mock-bad-sym
        except:
          assign:
            - bad_sym_out: ${e('e::serde_json::json!({ "name": error["name"], "hasMsg": error["message"].as_str().unwrap_or("").contains("invalid isSymlink") })', 'e::({ name: error.name, hasMsg: error.message.includes("invalid isSymlink") })')}
    - no_sha:
        try:
          call: bin:mock-no-sha
        except:
          assign:
            - no_sha_out: ${e('e::serde_json::json!({ "name": error["name"], "hasMsg": error["message"].as_str().unwrap_or("").contains("missing sha256") })', 'e::({ name: error.name, hasMsg: error.message.includes("missing sha256") })')}
    - missing_file:
        try:
          call: bin:mock-missing-file
        except:
          assign:
            - missing_file_out: ${e('e::serde_json::json!({ "name": error["name"], "hasMsg": error["message"].as_str().unwrap_or("").contains("is missing at") })', 'e::({ name: error.name, hasMsg: error.message.includes("is missing at") })')}
    - computed_non_obj:
        assign:
          - bad_args: 123
          - null_args: null
    - computed_non_obj_call:
        try:
          call: bin:mock-ok
          args: v::bad_args
        except:
          assign:
            - non_obj_out: ${e('e::serde_json::json!({ "name": error["name"], "hasMsg": error["message"].as_str().unwrap_or("").contains("requires an object for args (got number)") })', 'e::({ name: error.name, hasMsg: error.message.includes("requires an object for args (got number)") })')}
    - computed_undef_call:
        try:
          call: bin:mock-ok
          args: v::missing_args
        except:
          assign:
            - undef_out: ${e('e::serde_json::json!({ "name": error["name"], "hasMsg": error["message"].as_str().unwrap_or("").contains("requires an object for args (got undefined)") })', 'e::({ name: error.name, hasMsg: error.message.includes("requires an object for args (got undefined)") })')}
    - computed_null_call:
        try:
          call: bin:mock-ok
          args: v::null_args
        except:
          assign:
            - null_out: ${e('e::serde_json::json!({ "name": error["name"], "hasMsg": error["message"].as_str().unwrap_or("").contains("requires an object for args (got null)") })', 'e::({ name: error.name, hasMsg: error.message.includes("requires an object for args (got null)") })')}
    - try_prefix_check:
        try:
          call: bin:mock-ok
          args:
            mode: ok
          result: try_ok_res
        except:
          assign:
            - try_ok_res: null
    - finish:
        return:
          ok_res: v::ok_res
          omitted_res: v::omitted_res
          sym_res: v::sym_res
          rust_res: v::rust_res
          flow_err_out: v::flow_err_out
          num_code_out: v::num_code_out
          crash5_out: v::crash5_out
          bad_exit1_out: v::bad_exit1_out
          timeout_out: v::timeout_out
          maxbytes_out: v::maxbytes_out
          not_installed_out: v::not_installed_out
          legacy_out: v::legacy_out
          bad_sha_out: v::bad_sha_out
          bad_sym_out: v::bad_sym_out
          no_sha_out: v::no_sha_out
          missing_file_out: v::missing_file_out
          non_obj_out: v::non_obj_out
          undef_out: v::undef_out
          null_out: v::null_out
`;
    };

    const { binPath: rustFlowBin } = buildRustFlow('rs-callbin-conf', conformanceYaml('rust'));
    const { entry: bunFlowEntry } = buildBunFlow('bun-callbin-conf', conformanceYaml('bun'));

    const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome };
    const rustRes = runRustBin(rustFlowBin, [], { env });
    const bunRes = runBunFlow(bunFlowEntry, [], { env });

    if (bunRes.status !== 0) throw new Error(`bunRes failed (${bunRes.status}): ${bunRes.stderr}`);
    if (rustRes.status !== 0) throw new Error(`rustRes failed (${rustRes.status}): ${rustRes.stderr}`);
    // Exact Bun-vs-Rust JSON parity across all 17 non-grandchild conformance cases!
    expect(rustRes.json).toEqual(bunRes.json);
    expect(rustRes.json.undef_out).toEqual({ name: 'InputError', hasMsg: true });
    expect(rustRes.json.null_out).toEqual({ name: 'InputError', hasMsg: true });
    expect(rustRes.json.ok_res).toEqual({ sum: 42, envVal: 'hello-env', cwd: workCwd });
    expect(rustRes.json.omitted_res).toEqual({ empty: true, keys: [] });
    expect(rustRes.json.sym_res).toEqual({ empty: true, keys: [] });
    expect(rustRes.json.rust_res).toEqual({ tripled: 42 });
    expect(rustRes.json.flow_err_out).toEqual({
      name: 'DomainError',
      code: 'E_DOM',
      status: 422,
      message: 'domain nope',
    });
    // F3: numeric codes stay JSON numbers (#317 decision 5)
    expect(rustRes.json.num_code_out).toEqual({ name: 'NumErr', code: 42, isNum: true });
    expect(rustRes.json.crash5_out).toEqual({ name: 'BinaryCallError', code: 5, isNum: true });
    expect(rustRes.json.timeout_out).toEqual({ name: 'BinaryCallError', code: 'TIMEOUT' });
    expect(rustRes.json.maxbytes_out).toEqual({ name: 'BinaryCallError', code: 'OUTPUT_TOO_LARGE' });
    // Stderr forwarding prefix `[ok_step] trace line 1` and `[try_prefix_check] trace line 1` (#317 L1) match Bun identically!
    expect(rustRes.stderr).toContain('[ok_step] trace line 1');
    expect(bunRes.stderr).toContain('[ok_step] trace line 1');
    expect(rustRes.stderr).toContain('[try_prefix_check] trace line 1');
    expect(bunRes.stderr).toContain('[try_prefix_check] trace line 1');

    // M1/N1 (#502): time ONLY the grandchild_check step against a 30s grandchild hold,
    // staying strictly below the 5s post-exit grace period so regressions are still caught.
    const rustGcPidFile = path.join(workCwd, 'rust-gc.pid');
    const bunGcPidFile = path.join(workCwd, 'bun-gc.pid');
    try {
      const gcT0 = Date.now();
      const gcRustRes = runRustBin(rustFlowBin, ['--only_gc', 'true', '--gc_pid_file', rustGcPidFile], { env });
      const gcRustElapsed = Date.now() - gcT0;
      const gcBunRes = runBunFlow(bunFlowEntry, ['--only_gc', 'true', '--gc_pid_file', bunGcPidFile], { env });

      if (gcBunRes.status !== 0) throw new Error(`gcBunRes failed (${gcBunRes.status}): ${gcBunRes.stderr}`);
      if (gcRustRes.status !== 0) throw new Error(`gcRustRes failed (${gcRustRes.status}): ${gcRustRes.stderr}`);
      expect(gcRustRes.json).toEqual({ gc_res: { gcDone: true } });
      expect(gcRustRes.json).toEqual(gcBunRes.json);
      expect(gcRustRes.stderr).toContain('[grandchild_check] gc-parent-line');
      expect(gcBunRes.stderr).toContain('[grandchild_check] gc-parent-line');
      expect(gcRustElapsed).toBeLessThan(3500);
    } finally {
      for (const pidFile of [rustGcPidFile, bunGcPidFile]) {
        if (!fs.existsSync(pidFile)) continue;
        const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
        if (Number.isInteger(pid) && pid > 0) {
          try { process.kill(pid, 'SIGKILL'); } catch {}
        }
        try { fs.unlinkSync(pidFile); } catch {}
      }
    }
  }, 120_000);

  test('pipeline: exact #335/#339 contract (ZERO extra flags, json/text, stderr forward, exact errors, timeout, Bun-vs-Rust parity)', () => {
    const scriptsDir = makeTempDir('fnet-pipe-scripts-');
    const pipeBin = makeExecutableScript(
      scriptsDir,
      'pipe-tool',
      `
const argv = process.argv.slice(2);
const mode = argv[0] || 'echo';
if (mode === 'argv') {
  const raw = await new Response(Bun.stdin.stream()).text();
  console.error('silent-on-success');
  process.stdout.write(JSON.stringify({ argv, stdin: raw.trim(), envFoo: process.env.PIPE_FOO || null, cwd: process.cwd() }) + '\\n');
  process.exit(0);
}
if (mode === 'text') {
  console.error('fwd-line');
  process.stdout.write('  hello text world  \\n');
  process.exit(0);
}
if (mode === 'fail') {
  process.stderr.write('boom-stderr');
  process.exit(7);
}
if (mode === 'badjson') {
  process.stdout.write('not-valid-json');
  process.exit(0);
}
if (mode === 'sleep') {
  await Bun.sleep(5000);
  process.stdout.write('{}');
}
if (mode === 'sigkill_self') {
  process.kill(process.pid, 'SIGKILL');
}
`
    );

    const pipeYaml = (runtime) => `main:
  steps:
    - p_json:
        pipeline: ${JSON.stringify(pipeBin)}
        args: ["argv", "--exact", "42"]
        input:
          k: v
        env:
          PIPE_FOO: bar
          PIPE_NULL: null
        cwd: ""
        result: json_out
    - p_text:
        pipeline: ${JSON.stringify(pipeBin)}
        args: ["text"]
        format: text
        stderr: forward
        result: text_out
    - p_fail:
        try:
          pipeline: ${JSON.stringify(pipeBin)}
          args: ["fail"]
        except:
          assign:
            - fail_msg: ${runtime === 'rust' ? 'e::error["message"].clone()' : 'e::error.message'}
            - fail_name: ${runtime === 'rust' ? 'e::error["name"].clone()' : 'e::error.name'}
            - fail_code: ${runtime === 'rust' ? 'e::error["code"].clone()' : 'e::error.code'}
            - fail_code_is_num: ${runtime === 'rust' ? 'e::error["code"].is_number()' : 'e::typeof error.code === "number"'}
    - p_enoent:
        try:
          pipeline: "/no/such/fnet-pipe-binary-xyz"
        except:
          assign:
            - enoent_name: ${runtime === 'rust' ? 'e::error["name"].clone()' : 'e::error.name'}
            - enoent_code: ${runtime === 'rust' ? 'e::error["code"].clone()' : 'e::error.code'}
            - enoent_msg: ${runtime === 'rust' ? 'e::error["message"].clone()' : 'e::error.message'}
    - p_sigkill:
        try:
          pipeline: ${JSON.stringify(pipeBin)}
          args: ["sigkill_self"]
        except:
          assign:
            - sigkill_code: ${runtime === 'rust' ? 'e::error["code"].clone()' : 'e::error.code'}
            - sigkill_signal: ${runtime === 'rust' ? 'e::error["signal"].clone()' : 'e::error.signal'}
    - p_js_args:
        pipeline: ${JSON.stringify(pipeBin)}
        args: ["argv", [1, 2, 3], { a: 1 }, true, null]
        result: js_args_out
    - p_badjson:
        try:
          pipeline: ${JSON.stringify(pipeBin)}
          args: ["badjson"]
        except:
          assign:
            - badjson_ok: ${runtime === 'rust' ? 'e::error["message"].as_str().unwrap_or("").starts_with("Failed to parse pipeline output as JSON:")' : 'e::error.message.startsWith("Failed to parse pipeline output as JSON:")'}
    - p_timeout:
        try:
          pipeline: ${JSON.stringify(pipeBin)}
          args: ["sleep"]
          timeout: 150ms
          isolate: true
        except:
          assign:
            - timeout_code: ${runtime === 'rust' ? 'e::error["code"].clone()' : 'e::error.code'}
    - p_utf8_and_nulls:
        pipeline: ${JSON.stringify(pipeBin)}
        args: ["argv", "merhaba-🚀-dünya"]
        input:
          msg: "üç-🎉-四"
        cwd: "~"
        result: utf8_out
    - p_bad_env:
        try:
          pipeline: ${JSON.stringify(pipeBin)}
          args: ["argv"]
          env:
            NESTED: { bad: 1 }
        except:
          assign:
            - bad_env_name: ${runtime === 'rust' ? 'e::error["name"].clone()' : 'e::error.name'}
            - bad_env_msg: ${runtime === 'rust' ? 'e::error["message"].clone()' : 'e::error.message'}
    - finish:
        return:
          json_out: v::json_out
          text_out: v::text_out
          fail_msg: v::fail_msg
          fail_name: v::fail_name
          fail_code: v::fail_code
          fail_code_is_num: v::fail_code_is_num
          enoent_name: v::enoent_name
          enoent_code: v::enoent_code
          enoent_msg: v::enoent_msg
          sigkill_code: v::sigkill_code
          sigkill_signal: v::sigkill_signal
          js_args_out: v::js_args_out
          badjson_ok: v::badjson_ok
          timeout_code: v::timeout_code
          utf8_out: v::utf8_out
          bad_env_name: v::bad_env_name
          bad_env_msg: v::bad_env_msg
`;

    const { binPath: rustPipeBin } = buildRustFlow('rs-pipe-conf', pipeYaml('rust'));
    const { entry: bunPipeEntry } = buildBunFlow('bun-pipe-conf', pipeYaml('bun'));

    const rustRes = runRustBin(rustPipeBin);
    const bunRes = runBunFlow(bunPipeEntry);

    if (bunRes.status !== 0) throw new Error(`bunRes failed (${bunRes.status}): ${bunRes.stderr}`);
    if (rustRes.status !== 0) throw new Error(`rustRes failed (${rustRes.status}): ${rustRes.stderr}`);
    expect(rustRes.json).toEqual(bunRes.json);
    // Exact argv — ZERO extra flags injected!
    expect(rustRes.json.json_out.argv).toEqual(['argv', '--exact', '42']);
    expect(rustRes.json.json_out.envFoo).toBe('bar');
    expect(rustRes.json.text_out).toBe('hello text world');
    expect(rustRes.json.fail_name).toBe('PipelineError');
    expect(rustRes.json.fail_msg).toBe(`Pipeline '${pipeBin}' exited with code 7: boom-stderr`);
    // F3: pipeline exit code is a JSON number
    expect(rustRes.json.fail_code).toBe(7);
    expect(rustRes.json.fail_code_is_num).toBe(true);
    // F4: spawn ENOENT, signal death error.signal, JS String() args, exact Bun InputError env wording
    expect(rustRes.json.enoent_name).toBe('PipelineError');
    expect(rustRes.json.enoent_code).toBe('ENOENT');
    expect(rustRes.json.enoent_msg).toBe("Failed to execute pipeline '/no/such/fnet-pipe-binary-xyz': ENOENT: no such file or directory, posix_spawn '/no/such/fnet-pipe-binary-xyz'");
    if (!IS_WIN) {
      expect(rustRes.json.sigkill_code).toBe('SIGKILL');
      expect(rustRes.json.sigkill_signal).toBe('SIGKILL');
    }
    expect(rustRes.json.js_args_out.argv).toEqual(['argv', '1,2,3', '[object Object]', 'true', 'null']);
    expect(rustRes.json.bad_env_name).toBe('InputError');
    expect(rustRes.json.bad_env_msg).toBe(`pipeline '${pipeBin}' env.NESTED must be a string, finite number, or boolean`);
    expect(rustRes.json.badjson_ok).toBe(true);
    expect(rustRes.json.timeout_code).toBe('TIMEOUT');
    // Default stderr discarded on success; opt-in `stderr: forward` emits `[p_text] fwd-line`
    expect(rustRes.stderr).not.toContain('silent-on-success');
    expect(rustRes.stderr).toContain('[p_text] fwd-line');
    expect(bunRes.stderr).toContain('[p_text] fwd-line');
  }, 120_000);

  test('native Rust shell: Bun-vs-Rust twins (cases/shell & cases/shell2: result/$ shape, onError stop exit code & omitted capture, numeric throw code, forwarded stdout/stderr, parent SIGTERM)', async () => {
    const workDir = makeTempDir('fnet-rs-shell-cwd-');
    const realWorkDir = fs.realpathSync(workDir);

    // Twin 1 (cases/shell): capture:: + "$" mirror, wdir, env, onError: continue (omits failed capture),
    // and onError: throw (numeric error.code).
    const shellTwin1Yaml = (runtime) => `main:
  steps:
    - s1:
        shell: "capture::hi::printf hello-shell"
        result: r1
    - s2:
        shell:
          wdir: ${JSON.stringify(realWorkDir)}
          env:
            SH_TOKEN: xyz
          commands:
            - "capture::env_out::printf %s $SH_TOKEN"
            - "capture::pwd_out::pwd"
        result: r2
    - s_cont:
        shell:
          onError: continue
          commands:
            - "capture::first::printf ok1"
            - "capture::bad::sh -c 'exit 5'"
            - "capture::after::printf ok2"
        result: r_cont
    - s_throw:
        try:
          shell:
            onError: throw
            commands:
              - "exit 7"
        except:
          assign:
            - threw_name: ${runtime === 'rust' ? 'e::error["name"].clone()' : 'e::error.name'}
            - threw_msg: ${runtime === 'rust' ? 'e::error["message"].clone()' : 'e::error.message'}
            - threw_code: ${runtime === 'rust' ? 'e::error["code"].clone()' : 'e::error.code'}
    - finish:
        return:
          r1: v::r1
          r2: v::r2
          r_cont: v::r_cont
          threw_name: v::threw_name
          threw_msg: v::threw_msg
          threw_code: v::threw_code
`;

    const { binPath: rsShell1 } = buildRustFlow('rs-shell-twin1', shellTwin1Yaml('rust'));
    const { entry: bunShell1 } = buildBunFlow('bun-shell-twin1', shellTwin1Yaml('bun'));
    const rs1 = runRustBin(rsShell1);
    const bn1 = runBunFlow(bunShell1);
    if (bn1.status !== 0) throw new Error(`bun shell twin1 failed (${bn1.status}): ${bn1.stderr}`);
    if (rs1.status !== 0) throw new Error(`rust shell twin1 failed (${rs1.status}): ${rs1.stderr}`);
    expect(rs1.json).toEqual(bn1.json);
    // Explicitly assert "$" mirror, omitted failed capture, and numeric error.code
    expect(rs1.json.r1.$).toEqual({ hi: { items: [{ stdout: 'hello-shell', stderr: '', code: 0 }] } });
    expect(rs1.json.r1.hi).toEqual(rs1.json.r1.$.hi);
    expect(rs1.json.r_cont.bad).toBeUndefined();
    expect(rs1.json.r_cont.$.bad).toBeUndefined();
    expect(rs1.json.r_cont.first.items[0].stdout).toBe('ok1');
    expect(rs1.json.r_cont.after.items[0].stdout).toBe('ok2');
    expect(rs1.json.r_cont.exitCode).toBe(0);
    expect(rs1.json.threw_name).toBe('ShellError');
    expect(typeof rs1.json.threw_code).toBe('number');
    expect(rs1.json.threw_code).toBe(7);

    // Twin 2 (cases/shell2): onError: stop exits the flow with the failing command's code (3 -> 3),
    // omits the failed capture, stops before subsequent commands, and preserves prior captures + "$".
    const shellTwin2Yaml = `main:
  steps:
    - s_stop:
        shell:
          onError: stop
          commands:
            - "capture::before::printf ok-before"
            - "capture::failed::sh -c 'exit 3'"
            - "capture::never::printf nope"
        result: r_stop
    - finish:
        return: v::r_stop
`;
    const { binPath: rsShell2 } = buildRustFlow('rs-shell-twin2', shellTwin2Yaml);
    const { entry: bunShell2 } = buildBunFlow('bun-shell-twin2', shellTwin2Yaml);
    const rs2Raw = spawnSync(rsShell2, ['--stdout-format', 'json'], { encoding: 'utf8' });
    const bn2Raw = spawnSync('bun', [bunShell2, '--stdout-format', 'json'], { encoding: 'utf8' });
    expect(rs2Raw.status).toBe(3);
    expect(bn2Raw.status).toBe(3);
    const rs2Json = JSON.parse(rs2Raw.stdout.trim());
    const bn2Json = JSON.parse(bn2Raw.stdout.trim());
    expect(rs2Json).toEqual(bn2Json);
    expect(rs2Json.exitCode).toBe(3);
    expect(rs2Json.failed).toBeUndefined();
    expect(rs2Json.$.failed).toBeUndefined();
    expect(rs2Json.never).toBeUndefined();
    expect(rs2Json.before.items[0].stdout).toBe('ok-before');

    // Twin 3: non-captured commands forward stdout -> stdout and stderr -> stderr identically to Bun.
    const shellFwdYaml = `main:
  steps:
    - s_fwd:
        shell:
          commands:
            - "printf 'fwd-out-line\\n'"
            - "printf 'fwd-err-line\\n' >&2"
        return: { ok: true }
`;
    const { binPath: rsFwd } = buildRustFlow('rs-shell-fwd', shellFwdYaml);
    const { entry: bunFwd } = buildBunFlow('bun-shell-fwd', shellFwdYaml);
    const rsFwdRes = spawnSync(rsFwd, ['--stdout-format', 'json'], { encoding: 'utf8' });
    const bnFwdRes = spawnSync('bun', [bunFwd, '--stdout-format', 'json'], { encoding: 'utf8' });
    expect(rsFwdRes.status).toBe(0);
    expect(bnFwdRes.status).toBe(0);
    expect(rsFwdRes.stdout).toContain('fwd-out-line\n');
    expect(bnFwdRes.stdout).toContain('fwd-out-line\n');
    expect(rsFwdRes.stderr).toContain('fwd-err-line\n');
    expect(bnFwdRes.stderr).toContain('fwd-err-line\n');

    // Twin 4 (Unix): parent SIGTERM on a running shell: kills its background grandchild,
    // suppresses except:, and exits 143/SIGTERM.
    if (!IS_WIN) {
      const shMarkerDir = makeTempDir('fnet-rs-shell-sigterm-');
      const shGcPidFile = path.join(shMarkerDir, 'gc.pid');
      const shExceptFlag = path.join(shMarkerDir, 'except.flag');
      const { binPath: rsShSig } = buildRustFlow(
        'rs-shell-sigterm',
        `main:
  steps:
    - run_sh:
        try:
          shell: "sh -c 'sleep 30 & echo $! > ${shGcPidFile}; wait'"
        except:
          shell: "touch ${shExceptFlag}"
`
      );
      const child = spawn(rsShSig, [], { stdio: ['ignore', 'pipe', 'pipe'] });
      let gcPid = 0;
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        if (fs.existsSync(shGcPidFile)) {
          const txt = fs.readFileSync(shGcPidFile, 'utf8').trim();
          if (/^\d+$/.test(txt)) {
            gcPid = Number(txt);
            break;
          }
        }
        await Bun.sleep(50);
      }
      expect(gcPid).toBeGreaterThan(0);
      await Bun.sleep(200);
      process.kill(child.pid, 'SIGTERM');
      const exitInfo = await new Promise((resolve) => {
        child.on('exit', (code, signal) => resolve({ code, signal }));
      });
      expect(exitInfo.signal === 'SIGTERM' || exitInfo.code === 143).toBe(true);
      let gcDead = false;
      const killDeadline = Date.now() + 6500;
      while (Date.now() < killDeadline) {
        try {
          process.kill(gcPid, 0);
          await Bun.sleep(50);
        } catch {
          gcDead = true;
          break;
        }
      }
      expect(gcDead).toBe(true);
      expect(fs.existsSync(shExceptFlag)).toBe(false);
    }
  }, 120_000);

  test.skipIf(IS_WIN)('#338/#339/#342 Rust process-control unit + PTY /dev/tty + descendant cleanup + parent SIGTERM (143, no except:) + D×δ killpg + same-second survivors + 30x closed-stdio SIGINT', async () => {
    const markerDir = makeTempDir('fnet-rs-procctrl-');
    const timeoutGcPidFile = path.join(markerDir, 'timeout-gc.pid');
    const isolateGcPidFile = path.join(markerDir, 'isolate-gc.pid');
    const sigtermGcPidFile = path.join(markerDir, 'sigterm-gc.pid');
    const exceptRanMarker = path.join(markerDir, 'except-ran.flag');

    // 1. Build a Rust flow covering every process-control mode + attach Rust unit tests for
    //    parse_proc_stat, parse_ps_output, and reconcile_tracked_tree (#338/#339).
    const { dir: pcDir, binPath: pcBin } = buildRustFlow(
      'rs-procctrl',
      `main:
  params:
    - mode: tty
    - delay: "0.2"
    - pidfile: ""
    - earlier_pidfile: ""
    - stdio: held
  steps:
    - m_tty:
        if::e::v::mode == "tty":
          pipeline: sh
          args:
            - -c
            - 'read line < /dev/tty; printf "{\\"tty\\":\\"%s\\"}\\n" "$line"'
          result: out
          return: v::out
    - m_timeout:
        if::e::v::mode == "timeout":
          try:
            pipeline: sh
            args:
              - -c
              - 'sleep 30 & echo $! > ${timeoutGcPidFile}; wait'
            timeout: 300ms
            return: v::result
          except:
            return:
              caught: true
              name: e::error["name"].clone()
              code: e::error["code"].clone()
    - m_iso_timeout:
        if::e::v::mode == "isolate-timeout":
          try:
            pipeline: sh
            args:
              - -c
              - 'sleep 30 & echo $! > ${isolateGcPidFile}; wait'
            isolate: true
            timeout: 300ms
            return: v::result
          except:
            return:
              caught: true
              name: e::error["name"].clone()
              code: e::error["code"].clone()
    - m_sigterm_parent:
        if::e::v::mode == "sigterm-parent":
          try:
            pipeline: sh
            args:
              - -c
              - 'sleep 30 & echo $! > ${sigtermGcPidFile}; echo "READY" >&2; wait'
            stderr: forward
            return: v::result
          except:
            assign:
              - wrote: 'e::{ let _ = std::fs::write(${JSON.stringify(exceptRanMarker)}, "1"); true }'
            return:
              caught: true
    - m_killpg_delay:
        if::e::v::mode == "killpg-delay":
          pipeline: sh
          args:
            - -c
            - 'trap "" HUP; sleep "$1"; if [ "$3" = "closed" ]; then (trap "" HUP; sleep 60 </dev/null >/dev/null 2>&1) & else (trap "" HUP; sleep 60) & fi; p=$!; printf "%s" "$p" > "$2.tmp"; mv "$2.tmp" "$2"; sleep 60'
            - _
            - v::delay
            - v::pidfile
            - v::stdio
          result: out
          return: v::out
    - m_earlier_survives:
        if::e::v::mode == "earlier-step-survives":
          steps:
            - first_bg:
                pipeline: sh
                args:
                  - -c
                  - 'trap "" HUP; (trap "" HUP; sleep 60 </dev/null >/dev/null 2>&1) & p=$!; printf "%s" "$p" > "$1.tmp"; mv "$1.tmp" "$1"; echo "{}"'
                  - _
                  - v::earlier_pidfile
                result: r1
            - second_bg:
                pipeline: sh
                args:
                  - -c
                  - 'trap "" HUP; (trap "" HUP; sleep 60 </dev/null >/dev/null 2>&1) & p=$!; printf "%s" "$p" > "$1.tmp"; mv "$1.tmp" "$1"; sleep 60'
                  - _
                  - v::pidfile
                result: r2
                return: v::r2
    - m_pipe_sib:
        if::e::v::mode == "pipe-sibling":
          pipeline: sh
          args:
            - -c
            - 'while [ ! -s "$1" ]; do sleep 0.01; done; trap "" HUP; (trap "" HUP; sleep 60 </dev/null >/dev/null 2>&1) & p=$!; printf "%s" "$p" > "$2.tmp"; mv "$2.tmp" "$2"; sleep 60'
            - _
            - v::earlier_pidfile
            - v::pidfile
          result: out
          return: v::out
    - m_ctrlc:
        if::e::v::mode == "ctrlc":
          pipeline: sh
          args:
            - -c
            - 'trap "" HUP; (trap "" HUP; sleep 60 </dev/null >/dev/null 2>&1) & p=$!; printf "%s" "$p" > "$1.tmp"; mv "$1.tmp" "$1"; sleep 60'
            - _
            - v::pidfile
          result: out
          return: v::out
    - m_third_party_term:
        if::e::v::mode == "third-party-term":
          try:
            pipeline: sh
            args:
              - -c
              - 'printf "%s" "$$" > "$1.tmp"; mv "$1.tmp" "$1"; sleep 60'
              - _
              - v::pidfile
            result: out
            return:
              caught: false
              out: v::out
          except:
            return:
              caught: true
              name: e::error["name"].clone()
              code: e::error["code"].clone()
              message: e::error["message"].clone()
`
    );

    // 1a. Pure Rust unit test of parse_proc_stat, parse_ps_output, and reconcile_tracked_tree (PID reuse,
    //     reparented grandchild + post-snapshot fork, and parent-signal pgid init-orphan baseline exclusion).
    const testDir = path.join(pcDir, '.workspace', 'tests');
    fs.mkdirSync(testDir, { recursive: true });
    fs.writeFileSync(
      path.join(testDir, 'proc_tree_unit.rs'),
      `use std::collections::HashMap;
use rs_procctrl::core::call_bin::{parse_proc_stat, parse_ps_lstart_sec, parse_ps_output, reconcile_tracked_tree, ReconcileOpts};

#[test]
fn pid_identity_reuse_reparent_and_baseline() {
    let stat_line = "4242 (my (weird) proc) S 1000 555 1000 0 -1 4194304 10 0 0 0 1 2 0 0 20 0 1 0 98765432 1024 10 18446744073709551615 0 0";
    let p = parse_proc_stat(stat_line).expect("parse_proc_stat");
    assert_eq!(p.pid, 4242);
    assert_eq!(p.ppid, 1000);
    assert_eq!(p.pgid, 555);
    assert!(!p.zombie);
    assert_eq!(p.start_id, "proc:98765432");
    assert_eq!(p.start_tick, Some(98765432));

    let z = parse_proc_stat("4243 (defunct) Z 1000 555 1000 0 -1 4194304 10 0 0 0 1 2 0 0 20 0 1 0 98765499 0 0").unwrap();
    assert!(z.zombie);

    let snap1 = parse_ps_output(
        "  1000     1  555 S    Thu Dec 17 23:00:01 2026\\n\
           2000  1000  555 S    Thu Dec 17 23:00:02 2026\\n\
           3000  2000  555 S    Thu Dec 17 23:00:03 2026\\n"
    ).unwrap();
    let mut tracked = HashMap::new();
    let r1 = reconcile_tracked_tree(&mut tracked, &snap1, ReconcileOpts {
        root_pid: 1000, root_exited: false, root_start_id: None,
        adopt_init_orphans_in_pgid: false, pre_spawn_pgid_baseline: None,
        step_spawn_epoch_sec: None, step_spawn_start_tick: None,
        self_pid: 99999, self_pgid_override: None,
    });
    assert_eq!(r1.verified_pids, vec![3000, 2000, 1000]);

    // PID 1000 & 2000 reused (newer lstart, unrelated child 2999), 3000 reparented to init & forked 4000
    let snap2 = parse_ps_output(
        "  1000     1  999 S    Thu Dec 17 23:00:05 2026\\n\
           2000     1  999 S    Thu Dec 17 23:00:05 2026\\n\
           2999  2000  999 S    Thu Dec 17 23:00:05 2026\\n\
           3000     1  555 S    Thu Dec 17 23:00:03 2026\\n\
           4000  3000  555 S    Thu Dec 17 23:00:04 2026\\n"
    ).unwrap();
    let r2 = reconcile_tracked_tree(&mut tracked, &snap2, ReconcileOpts {
        root_pid: 1000, root_exited: true, root_start_id: r1.root_start_id,
        adopt_init_orphans_in_pgid: false, pre_spawn_pgid_baseline: None,
        step_spawn_epoch_sec: None, step_spawn_start_tick: None,
        self_pid: 99999, self_pgid_override: None,
    });
    assert_eq!(r2.verified_pids, vec![4000, 3000]);
    assert_eq!(r2.newly_added, vec![4000]);
    assert!(!tracked.contains_key(&1000));
    assert!(!tracked.contains_key(&2000));
    assert!(!tracked.contains_key(&2999));

    // Parent-signal pgid init-orphan adoption with pre-spawn baseline excluding same-second PID 507
    let step_sec = parse_ps_lstart_sec("Thu Dec 17 23:00:10 2026").unwrap();
    let snap_pgid = parse_ps_output(
        "   500     1  555 S    Thu Dec 17 23:00:05 2026\\n\
            501     1  555 S    Thu Dec 17 23:00:08 2026\\n\
            502     1  777 S    Thu Dec 17 23:00:12 2026\\n\
            503   888  555 S    Thu Dec 17 23:00:12 2026\\n\
            504     1  555 S    Thu Dec 17 23:00:10 2026\\n\
            505   504  555 S    Thu Dec 17 23:00:11 2026\\n\
            506     1  555 Z    Thu Dec 17 23:00:12 2026\\n\
            507     1  555 S    Thu Dec 17 23:00:10 2026\\n"
    ).unwrap();
    let mut baseline = HashMap::new();
    baseline.insert(500, "ps:Thu Dec 17 23:00:05 2026".to_string());
    baseline.insert(501, "ps:Thu Dec 17 23:00:08 2026".to_string());
    baseline.insert(507, "ps:Thu Dec 17 23:00:10 2026".to_string());

    let mut t_timeout = HashMap::new();
    let r_to = reconcile_tracked_tree(&mut t_timeout, &snap_pgid, ReconcileOpts {
        root_pid: 600, root_exited: true, root_start_id: None,
        adopt_init_orphans_in_pgid: false, pre_spawn_pgid_baseline: Some(&baseline),
        step_spawn_epoch_sec: Some(step_sec), step_spawn_start_tick: None,
        self_pid: 500, self_pgid_override: Some(555),
    });
    assert!(r_to.verified_pids.is_empty());

    let mut t_sig = HashMap::new();
    let r_sig = reconcile_tracked_tree(&mut t_sig, &snap_pgid, ReconcileOpts {
        root_pid: 600, root_exited: true, root_start_id: None,
        adopt_init_orphans_in_pgid: true, pre_spawn_pgid_baseline: Some(&baseline),
        step_spawn_epoch_sec: Some(step_sec), step_spawn_start_tick: None,
        self_pid: 500, self_pgid_override: Some(555),
    });
    assert_eq!(r_sig.verified_pids, vec![505, 504]);
    assert!(!t_sig.contains_key(&507));
}
`,
      'utf8'
    );
    const cargoUnit = spawnSync('cargo', ['test', '--test', 'proc_tree_unit'], {
      cwd: path.join(pcDir, '.workspace'),
      encoding: 'utf8',
      env: { ...process.env, CARGO_TARGET_DIR: SHARED_TARGET_DIR },
    });
    expect({ status: cargoUnit.status, out: cargoUnit.stdout, err: cargoUnit.stderr }).toMatchObject({ status: 0 });

    // 2. Non-isolated & isolated timeout kill grandchildren cleanly
    const rTo = runRustBin(pcBin, ['--json', '{"mode":"timeout"}']);
    expect(rTo.status).toBe(0);
    expect(rTo.json).toEqual({ caught: true, name: 'PipelineError', code: 'TIMEOUT' });
    const timeoutGcPid = Number(fs.readFileSync(timeoutGcPidFile, 'utf8').trim());
    expect(await waitForPidDead(timeoutGcPid, 6000)).toBe(true);

    const rIsoTo = runRustBin(pcBin, ['--json', '{"mode":"isolate-timeout"}']);
    expect(rIsoTo.status).toBe(0);
    expect(rIsoTo.json).toEqual({ caught: true, name: 'PipelineError', code: 'TIMEOUT' });
    const isoGcPid = Number(fs.readFileSync(isolateGcPidFile, 'utf8').trim());
    expect(await waitForPidDead(isoGcPid, 6000)).toBe(true);

    // 3. Parent SIGTERM kills non-isolated child + grandchild, exits 143/SIGTERM, and skips except:
    const parent = spawn(pcBin, ['--json', '{"mode":"sigterm-parent"}', '--stdout-format', 'json'], {
      cwd: pcDir,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for READY stderr')), 10_000);
      let errBuf = '';
      parent.stderr.on('data', (chunk) => {
        errBuf += chunk.toString('utf8');
        if (errBuf.includes('READY') && fs.existsSync(sigtermGcPidFile)) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    const sigtermGcPid = Number(fs.readFileSync(sigtermGcPidFile, 'utf8').trim());
    expect(isPidAlive(sigtermGcPid)).toBe(true);
    parent.kill('SIGTERM');
    const parentExit = await new Promise((resolve) => {
      parent.once('exit', (code, sig) => resolve({ code, sig }));
    });
    expect(parentExit.sig === 'SIGTERM' || parentExit.code === 143).toBe(true);
    expect(await waitForPidDead(sigtermGcPid, 6000)).toBe(true);
    expect(fs.existsSync(exceptRanMarker)).toBe(false);

    // 4. Third-party SIGTERM directly to child (parent NOT signaled) still rejects normally after 50ms defer
    const termPidFile = path.join(markerDir, 'third-party-term.pid');
    const tpProc = spawn(
      pcBin,
      ['--json', JSON.stringify({ mode: 'third-party-term', pidfile: termPidFile }), '--stdout-format', 'json'],
      { cwd: pcDir, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let tpOut = '';
    tpProc.stdout.on('data', (c) => { tpOut += c.toString('utf8'); });
    const tpDeadline = Date.now() + 8000;
    while (!fs.existsSync(termPidFile) && Date.now() < tpDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const targetChildPid = Number(fs.readFileSync(termPidFile, 'utf8').trim());
    process.kill(targetChildPid, 'SIGTERM');
    const tpExit = await new Promise((resolve) => tpProc.once('close', (code) => resolve(code)));
    expect(tpExit).toBe(0);
    const tpJson = JSON.parse(tpOut.trim());
    expect(tpJson.caught).toBe(true);
    expect(tpJson.name).toBe('PipelineError');
    expect(tpJson.code).toBe('SIGTERM');
    expect(tpJson.message).toContain('terminated by signal SIGTERM');

    // 5. Real PTY tests: /dev/tty preserved, D×δ killpg matrix, same-second survivors, 30x closed-stdio SIGINT
    if (HAS_PYTHON3) {
      // 5a. /dev/tty preserved by default
      const pyPtyTty = `
import os, pty, select, sys, time
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])
time.sleep(0.2)
os.write(fd, b'from-rust-tty\\n')
chunks = []
deadline = time.time() + 10
while time.time() < deadline:
    r, _, _ = select.select([fd], [], [], 0.2)
    if r:
        try:
            data = os.read(fd, 4096)
            if not data: break
            chunks.append(data)
        except OSError:
            break
    else:
        wpid, status = os.waitpid(pid, os.WNOHANG)
        if wpid != 0: break
else:
    os.kill(pid, 9); sys.exit(124)
try: _, status = os.waitpid(pid, 0)
except ChildProcessError: pass
sys.stdout.buffer.write(b''.join(chunks))
sys.exit(os.waitstatus_to_exitcode(status))
`;
      const rTty = spawnSync('python3', ['-c', pyPtyTty, pcBin, '--json', '{"mode":"tty"}', '--stdout-format', 'json'], {
        cwd: pcDir, encoding: 'utf8', timeout: 15_000,
      });
      expect(rTty.status).toBe(0);
      expect(rTty.stdout).toContain('"tty": "from-rust-tty"');

      const pyPtyKillpg = `
import os, pty, select, signal, sys, time
wait_file = sys.argv[1]
delta_s = float(sys.argv[2]) / 1000.0
argv = sys.argv[3:]
pid, fd = pty.fork()
if pid == 0:
    os.execv(argv[0], argv)
deadline = time.time() + 12.0
sent = False
status = None
while time.time() < deadline:
    r, _, _ = select.select([fd], [], [], 0.01)
    if r:
        try:
            data = os.read(fd, 4096)
            if not data: break
        except OSError:
            break
    if not sent and os.path.exists(wait_file) and os.path.getsize(wait_file) > 0:
        time.sleep(delta_s)
        os.killpg(pid, signal.SIGINT)
        sent = True
    wpid, st = os.waitpid(pid, os.WNOHANG)
    if wpid != 0:
        status = st
        break
else:
    try: os.killpg(pid, signal.SIGKILL)
    except OSError: pass
    sys.exit(124)
if status is None:
    _, status = os.waitpid(pid, 0)
if os.WIFSIGNALED(status):
    sys.exit(128 + os.WTERMSIG(status))
sys.exit(os.WEXITSTATUS(status))
`;

      // 5b. D×δ killpg(SIGINT) matrix
      for (const [label, delay, stdio] of [
        ['d02-held', '0.2', 'held'],
        ['d15-held', '1.5', 'held'],
        ['d15-closed', '1.5', 'closed'],
      ]) {
        const kPidFile = path.join(markerDir, `rs-killpg-${label}.pid`);
        const r = spawnSync(
          'python3',
          ['-c', pyPtyKillpg, kPidFile, '50', pcBin, '--json', JSON.stringify({ mode: 'killpg-delay', delay, pidfile: kPidFile, stdio }), '--stdout-format', 'json'],
          { cwd: pcDir, encoding: 'utf8', timeout: 20_000 }
        );
        expect({ label, status: r.status, err: r.stderr }).toMatchObject({ label, status: 130 });
        const bgPid = Number(fs.readFileSync(kPidFile, 'utf8').trim());
        expect(await waitForPidDead(bgPid, 6000)).toBe(true);
      }

      // 5c. Same-second survivor 1: earlier step's background job survives killpg(SIGINT)
      const earlierPidFile = path.join(markerDir, 'rs-earlier.pid');
      const nextPidFile = path.join(markerDir, 'rs-next.pid');
      let earlierBgPid = 0;
      try {
        const r = spawnSync(
          'python3',
          ['-c', pyPtyKillpg, nextPidFile, '50', pcBin, '--json', JSON.stringify({ mode: 'earlier-step-survives', earlier_pidfile: earlierPidFile, pidfile: nextPidFile }), '--stdout-format', 'json'],
          { cwd: pcDir, encoding: 'utf8', timeout: 20_000 }
        );
        expect({ status: r.status, err: r.stderr }).toMatchObject({ status: 130 });
        earlierBgPid = Number(fs.readFileSync(earlierPidFile, 'utf8').trim());
        const nextBgPid = Number(fs.readFileSync(nextPidFile, 'utf8').trim());
        expect(await waitForPidDead(nextBgPid, 6000)).toBe(true);
        expect(isPidAlive(earlierBgPid)).toBe(true);
      } finally {
        if (earlierBgPid > 1) {
          try { process.kill(earlierBgPid, 'SIGKILL'); } catch {}
        }
      }

      // 5d. Same-second survivor 2: shell-pipeline sibling survives killpg(SIGINT)
      const sibPidFile = path.join(markerDir, 'rs-sib.pid');
      const afterSibPidFile = path.join(markerDir, 'rs-after-sib.pid');
      let sibBgPid = 0;
      try {
        const shellCmd = `(trap "" HUP; sleep 60 >/dev/null 2>&1 & p=$!; printf '%s' "$p" > "${sibPidFile}.tmp"; mv "${sibPidFile}.tmp" "${sibPidFile}"; sleep 60) | "${pcBin}" --json '${JSON.stringify({ mode: 'pipe-sibling', earlier_pidfile: sibPidFile, pidfile: afterSibPidFile })}' --stdout-format json`;
        const r = spawnSync('python3', ['-c', pyPtyKillpg, afterSibPidFile, '50', '/bin/sh', '-c', shellCmd], {
          cwd: pcDir, encoding: 'utf8', timeout: 20_000,
        });
        expect(r.status).not.toBe(124);
        sibBgPid = Number(fs.readFileSync(sibPidFile, 'utf8').trim());
        const flowBgPid = Number(fs.readFileSync(afterSibPidFile, 'utf8').trim());
        expect(await waitForPidDead(flowBgPid, 6000)).toBe(true);
        expect(isPidAlive(sibBgPid)).toBe(true);
      } finally {
        if (sibBgPid > 1) {
          try { process.kill(sibBgPid, 'SIGKILL'); } catch {}
        }
      }

      // 5e. 30x closed-stdio killpg(SIGINT) settle-defer race stress test (#339 / #342)
      for (let i = 0; i < 30; i++) {
        const pidFile = path.join(markerDir, `rs-race-${i}.pid`);
        const r = spawnSync(
          'python3',
          ['-c', pyPtyKillpg, pidFile, '15', pcBin, '--json', JSON.stringify({ mode: 'ctrlc', pidfile: pidFile }), '--stdout-format', 'json'],
          { cwd: pcDir, encoding: 'utf8', timeout: 20_000 }
        );
        expect({ iter: i, status: r.status, err: r.stderr }).toMatchObject({ iter: i, status: 130 });
        const bgPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
        expect(await waitForPidDead(bgPid, 6000)).toBe(true);
      }
    }
  }, 240_000);

  test.skipIf(IS_WIN)('F1 & F2 Bun-vs-Rust twins: MCP notifications/cancelled kills call:bin & pipeline process trees, and timeout drains pipes without SIGPIPE before TERM handler finishes', async () => {
    const workDir = makeTempDir('fnet-f1-f2-');
    const fakeHome = makeTempDir('fnet-f1-home-');
    const binsDir = path.join(fakeHome, '.fnet', 'bin');
    const metaDir = path.join(fakeHome, '.fnet', 'metadata');
    fs.mkdirSync(binsDir, { recursive: true });
    fs.mkdirSync(metaDir, { recursive: true });

    // --- F2: Pipe drain through termination grace (got-TERM -> done-TERM, NO SIGPIPE!) ---
    // Use a single-process Python script (no `sh` + `sleep 30 &; wait` Ubuntu dash race where
    // deepest-descendant-first SIGTERM kills `sleep` and lets `dash` exit before receiving SIGTERM).
    // For Rust ("strict"), explicitly restore SIGPIPE=SIG_DFL and write >64KB to stdout & stderr
    // inside the SIGTERM handler so both early-close (SIGPIPE) and stopped-drain (pipe buffer full)
    // fail deterministically. Bun's call-bin destroys stdio on failAbort, so the Bun twin uses
    // "tolerant" mode to still verify matching TIMEOUT + SIGTERM delivery without touching Bun.
    const f2Script = path.join(workDir, 'term-handler.py');
    fs.writeFileSync(
      f2Script,
      `#!/usr/bin/env python3
import os, signal, sys, time

log_path = sys.argv[1]
ready_path = sys.argv[2]
mode = sys.argv[3]

if mode == "strict":
    signal.signal(signal.SIGPIPE, signal.SIG_DFL)
burst = ("x" * 1023 + "\\n") * 128  # 128KB (> Linux 64KB pipe buffer)

def append_log(line):
    with open(log_path, "a", encoding="utf-8") as f:
        f.write(line + "\\n")
        f.flush()
        os.fsync(f.fileno())

def write_stream(stream, text):
    if mode == "strict":
        stream.write(text)
        stream.flush()
    else:
        try:
            stream.write(text)
            stream.flush()
        except BrokenPipeError:
            pass

def on_term(_signum, _frame):
    write_stream(sys.stdout, "got-TERM-stdout\\n" + (burst if mode == "strict" else ""))
    write_stream(sys.stderr, "got-TERM-stderr\\n" + (burst if mode == "strict" else ""))
    append_log("got-TERM")
    time.sleep(0.15)
    write_stream(sys.stdout, "done-TERM-stdout\\n")
    write_stream(sys.stderr, "done-TERM-stderr\\n")
    append_log("done-TERM")
    os._exit(0)

signal.signal(signal.SIGTERM, on_term)
tmp_ready = ready_path + ".tmp"
with open(tmp_ready, "w", encoding="utf-8") as f:
    f.write(str(os.getpid()))
    f.flush()
os.replace(tmp_ready, ready_path)

while True:
    time.sleep(1.0)
`,
      'utf8'
    );
    fs.chmodSync(f2Script, 0o755);

    const f2RustLog = path.join(workDir, 'f2-rust.log');
    const f2RustReady = path.join(workDir, 'f2-rust.ready');
    const f2BunLog = path.join(workDir, 'f2-bun.log');
    const f2BunReady = path.join(workDir, 'f2-bun.ready');
    const f2Yaml = (logPath, readyPath, mode) => `main:
  steps:
    - p:
        try:
          pipeline: ${JSON.stringify(f2Script)}
          args: [${JSON.stringify(logPath)}, ${JSON.stringify(readyPath)}, ${JSON.stringify(mode)}]
          timeout: 600ms
        except:
          return:
            code: ${logPath === f2RustLog ? 'e::error["code"].clone()' : 'e::error.code'}
`;
    const { binPath: f2RustBin } = buildRustFlow('rs-f2-drain', f2Yaml(f2RustLog, f2RustReady, 'strict'));
    const { entry: f2BunEntry } = buildBunFlow('bun-f2-drain', f2Yaml(f2BunLog, f2BunReady, 'tolerant'));
    const f2Rs = runRustBin(f2RustBin);
    const f2Bn = runBunFlow(f2BunEntry);
    expect(f2Rs.status).toBe(0);
    expect(f2Bn.status).toBe(0);
    expect(f2Rs.json).toEqual({ code: 'TIMEOUT' });
    expect(f2Bn.json).toEqual({ code: 'TIMEOUT' });
    expect(fs.existsSync(f2RustReady)).toBe(true);
    expect(fs.existsSync(f2BunReady)).toBe(true);
    // Wait briefly for the 150ms TERM handler in both runs to finish logging done-TERM
    const waitLog = async (p) => {
      const dl = Date.now() + 3000;
      while (Date.now() < dl) {
        if (fs.existsSync(p) && fs.readFileSync(p, 'utf8').includes('done-TERM')) return fs.readFileSync(p, 'utf8');
        await Bun.sleep(40);
      }
      return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
    };
    const rsLogTxt = await waitLog(f2RustLog);
    const bnLogTxt = await waitLog(f2BunLog);
    expect(rsLogTxt).toContain('got-TERM');
    expect(rsLogTxt).toContain('done-TERM');
    expect(bnLogTxt).toContain('got-TERM');
    expect(bnLogTxt).toContain('done-TERM');

    // --- F1: MCP notifications/cancelled kills call: bin: callee + grandchild on BOTH Bun & Rust ---
    const slowCallee = makeExecutableScript(
      binsDir,
      'slow-mcp-bin',
      `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const raw = await new Response(Bun.stdin.stream()).text();
const input = JSON.parse(raw || '{}');
const gc = spawn('/bin/sh', ['-c', 'sleep 60'], { stdio: 'ignore' });
fs.writeFileSync(input.pidFile, JSON.stringify({ callee: process.pid, gc: gc.pid }));
await Bun.sleep(60000);
process.stdout.write('{"done":true}\\n');
`
    );
    fs.writeFileSync(
      path.join(metaDir, 'binaries.json'),
      JSON.stringify({
        binaries: {
          'slow-mcp-bin': {
            name: 'slow-mcp-bin',
            path: slowCallee,
            protocols: ['call/1'],
            sha256: sha256File(slowCallee),
            isSymlink: false,
          },
        },
      }),
      'utf8'
    );

    const mcpFlowsYaml = `main:
  params:
    - pidFile
  steps:
    - call_slow:
        call: bin:slow-mcp-bin
        args:
          pidFile: v::pidFile
        result: out
    - finish:
        return: v::out
`;
    // Build Rust MCP flow + Bun MCP flow
    const { binPath: rsMcpBin } = buildRustFlow('rs-mcp-cancel', mcpFlowsYaml, {
      fnetExtra: `  cli:\n    mcp:\n      enabled: true\n`,
    });
    const bunMcpDir = makeTempDir('fnet-bun-mcp-cancel-');
    fs.mkdirSync(path.join(bunMcpDir, 'fnet'), { recursive: true });
    fs.writeFileSync(
      path.join(bunMcpDir, 'fnet.yml'),
      `name: bun-mcp-cancel\nfeatures:\n  app: false\n  print_steps: false\n  s::runtime.type: bun\n  cli:\n    mcp:\n      enabled: true\n`,
      'utf8'
    );
    fs.writeFileSync(path.join(bunMcpDir, 'fnet', 'flows.yaml'), mcpFlowsYaml, 'utf8');
    const bunBuild = spawnSync('bun', [FNET_CLI, 'build'], { cwd: bunMcpDir, encoding: 'utf8' });
    if (bunBuild.status !== 0) {
      throw new Error(`bun mcp build failed: ${bunBuild.stdout}\n${bunBuild.stderr}`);
    }
    const bunMcpEntry = path.join(bunMcpDir, '.workspace', 'dist', 'cli', 'esm', 'index.js');

    const runMcpCancelCheck = async (cmd, cmdArgs, toolName, pidFile) => {
      const server = spawn(cmd, cmdArgs, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, HOME: fakeHome },
      });
      const send = (obj) => server.stdin.write(JSON.stringify(obj) + '\n');
      let stdoutBuf = '';
      const lines = [];
      server.stdout.on('data', (d) => {
        stdoutBuf += d.toString();
        let idx;
        while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
          const line = stdoutBuf.slice(0, idx).trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (line) lines.push(line);
        }
      });

      try {
        send({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'test', version: '0.1.0' },
          },
        });
        const initDl = Date.now() + 8000;
        while (lines.length === 0 && Date.now() < initDl) await Bun.sleep(25);
        expect(lines.length).toBeGreaterThan(0);

        send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        send({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: toolName, arguments: { pidFile } },
        });

        let pids = null;
        const spawnDl = Date.now() + 8000;
        while (Date.now() < spawnDl) {
          if (fs.existsSync(pidFile)) {
            try {
              pids = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
              if (pids?.callee > 0 && pids?.gc > 0) break;
            } catch {}
          }
          await Bun.sleep(40);
        }
        expect(pids?.callee).toBeGreaterThan(0);
        expect(pids?.gc).toBeGreaterThan(0);

        send({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId: 2, reason: 'user cancelled' },
        });

        const isAlive = (p) => {
          try { process.kill(p, 0); return true; } catch { return false; }
        };
        const waitDead = async (p, ms) => {
          const dl = Date.now() + ms;
          while (Date.now() < dl) {
            if (!isAlive(p)) return true;
            await Bun.sleep(50);
          }
          return !isAlive(p);
        };
        expect(await waitDead(pids.callee, 3000)).toBe(true);
        expect(await waitDead(pids.gc, 3000)).toBe(true);
      } finally {
        try { server.stdin.end(); } catch {}
        try { server.kill('SIGTERM'); } catch {}
      }
    };

    await runMcpCancelCheck(rsMcpBin, ['--cli-mode', 'mcp'], 'rs-mcp-cancel', path.join(workDir, 'rs-mcp.pids.json'));
    await runMcpCancelCheck('bun', [bunMcpEntry, '--cli-mode', 'mcp'], 'bun-mcp-cancel', path.join(workDir, 'bun-mcp.pids.json'));
  }, 180_000);

  test('#374/#377: step keys containing {, ", \', \\, backtick, ${}, and newlines build & run identically on Bun and Rust', () => {
    const twinYaml = `main:
  steps:
    - 'a{b}"c':
        import: src:calc
        call: double
        args: [21]
        result: doubled
    - 'x{y}"z':
        import: src:calc
        call: add
        args: [10, 32]
        result: summed
    - "a\\nfn evil() {}":
        import: src:calc
        call: double
        args: [7]
        result: after_nl
    - "it's\\\\":
        import: src:calc
        call: double
        args: [9]
        result: after_quote
    - 'x\`y\${1+1}z':
        import: src:calc
        call: add
        args: [3, 4]
        result: after_tmpl
    - done:
        return:
          doubled: v::doubled
          summed: v::summed
          after_nl: v::after_nl
          after_quote: v::after_quote
          after_tmpl: v::after_tmpl
`;
    const { dir: rsDir, binPath: rsBin } = buildRustFlow('rs-step-key-374', twinYaml, {
      files: {
        'src/calc.rs': `pub fn double(x: i64) -> i64 { x * 2 }\npub fn add(a: i64, b: i64) -> i64 { a + b }\n`,
      },
    });
    const { dir: bunDir, entry: bunEntry } = buildBunFlow('bun-step-key-374', twinYaml, {
      files: {
        'src/calc.js': `export function double(x) { return x * 2; }\nexport function add(a, b) { return a + b; }\n`,
      },
    });

    const rsRes = runRustBin(rsBin);
    const bunRes = runBunFlow(bunEntry);
    expect(rsRes.status).toBe(0);
    expect(bunRes.status).toBe(0);
    expect(rsRes.stdout).toBe(bunRes.stdout);
    expect(rsRes.json).toEqual({
      doubled: 42,
      summed: 42,
      after_nl: 14,
      after_quote: 18,
      after_tmpl: 7,
    });

    // Verify neither Rust nor Bun generated comments allow newline breakout into live code
    const generatedTwinFlowRs = fs.readFileSync(
      path.join(rsDir, '.workspace', 'src', 'flows', 'b_0_workflow.rs'),
      'utf8'
    );
    expect(generatedTwinFlowRs).toContain('// STEP: /main/a\\nfn evil() {}');
    expect(generatedTwinFlowRs).not.toMatch(/^fn evil\(/m);

    const bunBlocksDir = path.join(bunDir, '.workspace', 'src', 'default', 'blocks');
    const bunBlockSources = fs
      .readdirSync(bunBlocksDir)
      .filter((f) => f.endsWith('.js'))
      .map((f) => fs.readFileSync(path.join(bunBlocksDir, f), 'utf8'));
    expect(bunBlockSources.some((src) => src.includes('// BLOCK: /main/a\\nfn evil() {}'))).toBe(true);
    for (const src of bunBlockSources) {
      expect(src).not.toMatch(/^fn evil\(/m);
    }

    // Prove newline inside a step key cannot break out of `// STEP:` comments into live Rust code,
    // and that the formatted Rust InputError message preserves the literal step key with { and ".
    const { dir: rsErrDir, binPath: rsErrBin } = buildRustFlow(
      'rs-step-key-err-374',
      `main:
  steps:
    - "a\\nfn evil() {}":
        import: src:calc
        call: double
        args: [7]
        result: after_nl
    - guard:
        try:
          steps:
            - 'a{b}"c':
                import: src:calc
                call: double
                args: ["not-a-number"]
        except:
          return:
            after_nl: v::after_nl
            name: e::error["name"].clone()
            message: e::error["message"].clone()
`,
      {
        files: {
          'src/calc.rs': `pub fn double(x: i64) -> i64 { x * 2 }\n`,
        },
      }
    );
    const generatedFlowRs = fs.readFileSync(path.join(rsErrDir, '.workspace', 'src', 'flows', 'b_0_workflow.rs'), 'utf8');
    expect(generatedFlowRs).toContain('// STEP: /main/a\\nfn evil() {}');
    expect(generatedFlowRs).not.toMatch(/^fn evil\(/m);

    const errRes = runRustBin(rsErrBin);
    expect(errRes.status).toBe(0);
    expect(errRes.json?.after_nl).toBe(14);
    expect(errRes.json?.name).toBe('InputError');
    expect(errRes.json?.message).toContain('Invalid argument for step /main/guard/try/a{b}"c:');
  }, 120_000);

  test('#383: Bun and Rust twins match raw bytes for dot-prop params and assign paths (a\\b -> ab, u\\\\v -> u\\v, x\\.y -> flat x.y, a\\[0\\] -> a[0], nested.x\\y)', () => {
    // 1. Assign paths with dot-prop v10 backslash escapes (\., \\, \b, trailing \, \[0\])
    const assignPathsYaml = `main:
  steps:
    - s1:
        assign:
          - "o1.x\\\\.y": 1
          - "o2.u\\\\\\\\v": 2
          - "o3.a\\\\b": 3
          - "o4.a\\\\": 4
          - "o5.a\\\\[0\\\\]": 5
          - "nested.x\\\\y": 6
    - done:
        return:
          o1: v::o1
          o2: v::o2
          o3: v::o3
          o4: v::o4
          o5: v::o5
          nested: v::nested
`;
    const { binPath: rsAssignBin } = buildRustFlow('rs-383-assign-paths', assignPathsYaml);
    const { entry: bunAssignEntry } = buildBunFlow('bun-383-assign-paths', assignPathsYaml);
    const rsAssign = runRustBin(rsAssignBin);
    const bunAssign = runBunFlow(bunAssignEntry);
    expect(rsAssign.status).toBe(0);
    expect(bunAssign.status).toBe(0);
    expect(rsAssign.stdout).toBe(bunAssign.stdout);
    expect(rsAssign.json).toEqual({
      o1: { 'x.y': 1 },
      o2: { 'u\\v': 2 },
      o3: { ab: 3 },
      o4: { 'a\\': 4 },
      o5: { 'a[0]': 5 },
      nested: { xy: 6 },
    });

    // 2. Non-default AND with-default dot-prop params: a\b -> ab, u\\v -> u\v, x\.y -> flat x.y, a\[0\] -> a[0], nested.x\y -> nested.xy
    const paramsBunYaml = `main:
  params:
    - "a\\\\b"
    - "u\\\\\\\\v"
    - "x\\\\.y"
    - "a\\\\[0\\\\]": def_arr
    - "nested.x\\\\y"
  steps:
    - done:
        return: 'e::({ ab: v["ab"] ?? null, uv: v["u\\\\v"] ?? null, xy: v["x.y"] ?? null, arr: v["a[0]"] ?? null, nested: v.nested ?? null })'
`;
    const paramsRustYaml = `main:
  params:
    - "a\\\\b"
    - "u\\\\\\\\v"
    - "x\\\\.y"
    - "a\\\\[0\\\\]": def_arr
    - "nested.x\\\\y"
  steps:
    - done:
        return: 'e::serde_json::json!({ "ab": flow.get_var("ab"), "uv": flow.get_var("u\\\\v"), "xy": flow.get_var("x.y"), "arr": flow.get_var("a[0]"), "nested": flow.get_var("nested") })'
`;
    const { binPath: rsParamBin } = buildRustFlow('rs-383-params', paramsRustYaml);
    const { entry: bunParamEntry } = buildBunFlow('bun-383-params', paramsBunYaml);
    const payload = ['--json', JSON.stringify({ ab: 11, 'u\\v': 22, 'x.y': 33, nested: { xy: 55 } })];
    const rsP = runRustBin(rsParamBin, payload);
    const bunP = runBunFlow(bunParamEntry, payload);
    expect(rsP.status).toBe(0);
    expect(bunP.status).toBe(0);
    expect(rsP.stdout).toBe(bunP.stdout);
    expect(rsP.json).toEqual({
      ab: 11,
      uv: 22,
      xy: 33,
      arr: 'def_arr',
      nested: { xy: 55 },
    });

    // 3. Default-bearing param with a\[0\] also accepts explicit literal key or falls back to default, and a\b with default writes v.ab
    const defParamsBunYaml = `main:
  params:
    - "a\\\\b": def_ab
    - "u\\\\\\\\v": def_uv
    - "x\\\\.y": def_xy
    - "a\\\\[0\\\\]": def_arr
    - "nested.x\\\\y": def_n
  steps:
    - done:
        return: 'e::({ ab: v["ab"], uv: v["u\\\\v"], xy: v["x.y"], arr: v["a[0]"], nested: v.nested })'
`;
    const defParamsRustYaml = `main:
  params:
    - "a\\\\b": def_ab
    - "u\\\\\\\\v": def_uv
    - "x\\\\.y": def_xy
    - "a\\\\[0\\\\]": def_arr
    - "nested.x\\\\y": def_n
  steps:
    - done:
        return: 'e::serde_json::json!({ "ab": flow.get_var("ab"), "uv": flow.get_var("u\\\\v"), "xy": flow.get_var("x.y"), "arr": flow.get_var("a[0]"), "nested": flow.get_var("nested") })'
`;
    const { binPath: rsDefBin } = buildRustFlow('rs-383-def-params', defParamsRustYaml);
    const { entry: bunDefEntry } = buildBunFlow('bun-383-def-params', defParamsBunYaml);
    const rsDef = runRustBin(rsDefBin, ['--json', '{}']);
    const bunDef = runBunFlow(bunDefEntry, ['--json', '{}']);
    expect(rsDef.status).toBe(0);
    expect(bunDef.status).toBe(0);
    expect(rsDef.stdout).toBe(bunDef.stdout);
    expect(rsDef.json).toEqual({
      ab: 'def_ab',
      uv: 'def_uv',
      xy: 'def_xy',
      arr: 'def_arr',
      nested: { xy: 'def_n' },
    });
  }, 120_000);

  test('#391: Bun and Rust twins match dot-prop v10 across empty segments, [], leading-zero/signed keys, array creation, invalid index errors, get_value_path (.length/disallowed), and empty-input dotted params', () => {
    // 1. Valid dot-prop edge cases on assign: empty segments, literal [], non-index numbers, array creation, existing object, disallowed keys
    const validBunYaml = `main:
  steps:
    - s1:
        assign:
          - "e1.a..b": 1
          - "e2.a.": 2
          - ".lead": 3
          - "b1[]": 4
          - "b2.k[]": 5
          - "n1[01]": 6
          - "n2.01": 7
          - "n3.+1": 8
          - "n4[1000001]": 9
          - "arr1.0": 10
          - "arr2[0]": 11
          - "arr3.1.x": 12
          - "arr4.0.0": 13
          - "obj.k": 14
          - "obj.0": 15
          - "blocked.constructor": 99
          - "blocked.__proto__": 99
          - "blocked.prototype": 99
    - done:
        return: 'e::({ e1: v.e1, e2: v.e2, empty: v[""], b1: v["b1[]"], b2: v.b2, n1: v.n1, n2: v.n2, n3: v.n3, n4: v.n4, arr1: v.arr1, arr2: v.arr2, arr3: v.arr3, arr4: v.arr4, obj: v.obj, blocked: v.blocked ?? null })'
`;
    const validRustYaml = `main:
  steps:
    - s1:
        assign:
          - "e1.a..b": 1
          - "e2.a.": 2
          - ".lead": 3
          - "b1[]": 4
          - "b2.k[]": 5
          - "n1[01]": 6
          - "n2.01": 7
          - "n3.+1": 8
          - "n4[1000001]": 9
          - "arr1.0": 10
          - "arr2[0]": 11
          - "arr3.1.x": 12
          - "arr4.0.0": 13
          - "obj.k": 14
          - "obj.0": 15
          - "blocked.constructor": 99
          - "blocked.__proto__": 99
          - "blocked.prototype": 99
    - done:
        return: 'e::serde_json::json!({ "e1": flow.get_var("e1"), "e2": flow.get_var("e2"), "empty": flow.get_var(""), "b1": flow.get_var("b1[]"), "b2": flow.get_var("b2"), "n1": flow.get_var("n1"), "n2": flow.get_var("n2"), "n3": flow.get_var("n3"), "n4": flow.get_var("n4"), "arr1": flow.get_var("arr1"), "arr2": flow.get_var("arr2"), "arr3": flow.get_var("arr3"), "arr4": flow.get_var("arr4"), "obj": flow.get_var("obj"), "blocked": flow.get_var("blocked") })'
`;
    const { binPath: rsValidBin } = buildRustFlow('rs-391-valid', validRustYaml);
    const { entry: bunValidEntry } = buildBunFlow('bun-391-valid', validBunYaml);
    const rsValid = runRustBin(rsValidBin);
    const bunValid = runBunFlow(bunValidEntry);
    expect(rsValid.status).toBe(0);
    expect(bunValid.status).toBe(0);
    expect(rsValid.json).toEqual(bunValid.json);
    expect(rsValid.json).toEqual({
      e1: { a: { '': { b: 1 } } },
      e2: { a: { '': 2 } },
      empty: { lead: 3 },
      b1: 4,
      b2: { 'k[]': 5 },
      n1: { '01': 6 },
      n2: { '01': 7 },
      n3: { '+1': 8 },
      n4: { '1000001': 9 },
      arr1: [10],
      arr2: [11],
      arr3: [null, { x: 12 }],
      arr4: [[13]],
      obj: { k: 14, '0': 15 },
      blocked: null,
    });

    // 2. Invalid dot-prop paths throw exact dot-prop v10 error messages at runtime (catchable in try:/except:)
    const invalidBunYaml = `main:
  params:
    - key
  steps:
    - guard:
        try:
          steps:
            - set_bad:
                assign:
                  - v::key: 1
            - ok:
                return:
                  ok: true
        except:
          return:
            err: e::error.message
`;
    const invalidRustYaml = `main:
  params:
    - key
  steps:
    - guard:
        try:
          steps:
            - set_bad:
                assign:
                  - v::key: 1
            - ok:
                return:
                  ok: true
        except:
          return:
            err: e::error["message"].clone()
`;
    const { binPath: rsInvalidBin } = buildRustFlow('rs-391-invalid', invalidRustYaml);
    const { entry: bunInvalidEntry } = buildBunFlow('bun-391-invalid', invalidBunYaml);
    const invalidKeys = [
      ['a[x]', "Invalid character 'x' in an index at position 3"],
      ['a[\'k\']', "Invalid character ''' in an index at position 3"],
      ['a["k"]', 'Invalid character \'"\' in an index at position 3'],
      ['a[0]x', "Invalid character 'x' after an index at position 5"],
      ['a[0\\]', "Invalid character '\\' in an index at position 4"],
      ['a[0]\\x', "Invalid character '\\' after an index at position 5"],
      ['a[0', 'Index was not closed'],
      ['a[', 'Index was not closed'],
      ['a[+1]', "Invalid character '+' in an index at position 3"],
      ['a[-1]', "Invalid character '-' in an index at position 3"],
      ['a[ 0 ]', "Invalid character ' ' in an index at position 3"],
      ['😀[x]', "Invalid character 'x' in an index at position 3"],
    ];
    for (const [key, expectedMsg] of invalidKeys) {
      const payload = ['--json', JSON.stringify({ key })];
      const rsErr = runRustBin(rsInvalidBin, payload);
      const bunErr = runBunFlow(bunInvalidEntry, payload);
      expect(rsErr.status).toBe(0);
      expect(bunErr.status).toBe(0);
      expect(rsErr.stdout).toBe(bunErr.stdout);
      expect(rsErr.json?.err).toBe(expectedMsg);
    }

    // 3. get_value_path (.length on string/array, string index, disallowed keys) + non-default dotted params with & without input
    const paramsBunYaml = `main:
  params:
    - "s.length"
    - "s2.0"
    - "a.length"
    - "d.constructor"
    - "d.__proto__"
    - "nested.x"
    - "idx.0"
  steps:
    - done:
        return: 'e::({ s: v.s ?? null, s2: v.s2 ?? null, a: v.a ?? null, d: v.d ?? null, nested: v.nested ?? null, idx: v.idx ?? null })'
`;
    const paramsRustYaml = `main:
  params:
    - "s.length"
    - "s2.0"
    - "a.length"
    - "d.constructor"
    - "d.__proto__"
    - "nested.x"
    - "idx.0"
  steps:
    - done:
        return: 'e::serde_json::json!({ "s": flow.get_var("s"), "s2": flow.get_var("s2"), "a": flow.get_var("a"), "d": flow.get_var("d"), "nested": flow.get_var("nested"), "idx": flow.get_var("idx") })'
`;
    const { binPath: rsParamBin } = buildRustFlow('rs-391-params', paramsRustYaml);
    const { entry: bunParamEntry } = buildBunFlow('bun-391-params', paramsBunYaml);

    const populatedPayload = [
      '--json',
      JSON.stringify({ s: 'abc', s2: 'xyz', a: [10, 20], d: { constructor: 7 } }),
    ];
    const rsPop = runRustBin(rsParamBin, populatedPayload);
    const bunPop = runBunFlow(bunParamEntry, populatedPayload);
    expect(rsPop.status).toBe(0);
    expect(bunPop.status).toBe(0);
    expect(rsPop.stdout).toBe(bunPop.stdout);
    expect(rsPop.json).toEqual({
      s: { length: 3 },
      s2: ['x'],
      a: { length: 2 },
      d: null,
      nested: {},
      idx: [null],
    });

    const emptyPayload = ['--json', '{}'];
    const rsEmpty = runRustBin(rsParamBin, emptyPayload);
    const bunEmpty = runBunFlow(bunParamEntry, emptyPayload);
    expect(rsEmpty.status).toBe(0);
    expect(bunEmpty.status).toBe(0);
    expect(rsEmpty.stdout).toBe(bunEmpty.stdout);
    expect(rsEmpty.json).toEqual({
      s: {},
      s2: [null],
      a: {},
      d: null,
      nested: {},
      idx: [null],
    });

    const emojiPayload = ['--json', JSON.stringify({ s: '😀' })];
    const rsEmoji = runRustBin(rsParamBin, emojiPayload);
    const bunEmoji = runBunFlow(bunParamEntry, emojiPayload);
    expect(rsEmoji.status).toBe(0);
    expect(bunEmoji.status).toBe(0);
    expect(rsEmoji.stdout).toBe(bunEmoji.stdout);
    expect(rsEmoji.json?.s).toEqual({ length: 2 });
  }, 120_000);
});
