import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runCall1Conformance } from './fixtures/call-1-conformance.js';
import { bunNoInstallArgs, linkRepoNodeModules, unlinkRepoNodeModules } from './helpers/bun-workspace.js';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const FBIN_CLI = path.join(ROOT, 'src', 'fbin-cli', 'index.js');
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;

const CARGO_TARGET = resolveTestCargoTargetDir('fnet-rust-call1-target-');
const SHARED_TARGET_DIR = CARGO_TARGET.dir;
const TMP_DIRS = CARGO_TARGET.owned ? [SHARED_TARGET_DIR] : [];

function makeTempDir(prefix, files = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

afterAll(() => {
  for (const d of TMP_DIRS) {
    try { unlinkRepoNodeModules(d); } catch {}
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

const RUST_CORE_BODY = `use crate::{Context, FlowError};
use serde_json::{json, Value};

fn handle(input: Value, ctx: &Context) -> Result<Value, Box<dyn std::error::Error>> {
    let mode = input.get("mode").and_then(Value::as_str).unwrap_or("echo");
    let name = input.get("name").and_then(Value::as_str).unwrap_or("world");
    let count = input.get("count").and_then(Value::as_i64).unwrap_or(0);

    match mode {
        "echo" => Ok(json!({ "ok": true, "name": name, "count": count })),
        "null_result" => Ok(Value::Null),
        "non_finite" => Ok(json!({ "n": Value::Null, "inf": Value::Null, "ninf": Value::Null, "arr": [Value::Null] })),
        "noisy" => {
            println!("CORE_STDOUT_NOISE");
            Ok(json!({ "ok": true, "name": name }))
        }
        "deep_output" => {
            let mut cur = Value::String(String::from("leaf"));
            for _ in 0..150 {
                let mut m = serde_json::Map::new();
                m.insert(String::from("d"), cur);
                cur = Value::Object(m);
            }
            Ok(cur)
        }
        "secret_ok" => {
            let val = ctx.secret("api_key")?;
            let tail = &val[val.len().saturating_sub(4)..];
            Ok(json!({ "ok": true, "tail": tail }))
        }
        "plain_err" => Err(Box::new(std::io::Error::other("plain boom"))),
        "flow_err" => Err(Box::new(
            FlowError::new("no matcha")
                .with_name("item.unknown")
                .with_code("NOT_ON_MENU")
                .with_status(404),
        )),
        "secret_err" => {
            let val = ctx.secret("api_key")?;
            Err(Box::new(
                FlowError::new(format!("leaked {val}"))
                    .with_name(format!("bad.{val}"))
                    .with_code(format!("CODE_{val}"))
                    .with_status(403),
            ))
        }
        "deep_recurse" => {
            fn r_deep(n: usize) -> usize {
                if n == 0 {
                    0
                } else {
                    1 + std::hint::black_box(r_deep(n - 1))
                }
            }
            Ok(json!({ "depth": r_deep(count.max(0) as usize) }))
        }
        "fault" => {
            let val = ctx.secret("api_key")?;
            panic!("rust panic {val}");
        }
        _ => Ok(json!({ "ok": true, "name": name, "count": count })),
    }
}
`;

describe.skipIf(!HAS_CARGO)('call/1 protocol conformance: Rust sync & async (#317)', () => {
  test('sync Rust node compiles under -Dwarnings without libc, installs with protocols: ["call/1"], passes conformance, and answers Bun flow call: bin:', async () => {
    const dir = makeTempDir('fnet-call1-rust-sync-', {
      'fnode.yml': `name: call1-rust-sync
input:
  type: object
  properties:
    mode: { type: string }
    name: { type: string }
    count: { type: integer }
secrets:
  api_key:
    description: API key for conformance tests
features:
  s::runtime.type: rust
  runtime:
    validate_input: true
`,
      'src/index.rs': `${RUST_CORE_BODY}
pub fn default(input: Value, ctx: &Context) -> Result<Value, Box<dyn std::error::Error>> {
    handle(input, ctx)
}
`,
    });

    const fakeHome = makeTempDir('fnet-call1-rust-home-');
    const env = {
      ...process.env,
      NO_COLOR: '1',
      CARGO_TARGET_DIR: SHARED_TARGET_DIR,
      RUSTFLAGS: '-Dwarnings',
      HOME: fakeHome,
      RUSTUP_HOME: process.env.RUSTUP_HOME || path.join(os.homedir(), '.rustup'),
      CARGO_HOME: process.env.CARGO_HOME || path.join(os.homedir(), '.cargo'),
    };

    const rBuild = spawnSync('bun', [FNODE_CLI, 'build', '--dev'], { cwd: dir, env, encoding: 'utf8', timeout: 240_000 });
    if (rBuild.status !== 0) {
      throw new Error(`Rust sync build failed:\n${rBuild.stdout}\n${rBuild.stderr}`);
    }

    // Plain Rust node (no MCP) must NOT add libc crate for call/1
    const cargoToml = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'Cargo.toml'), 'utf8');
    expect(cargoToml).not.toContain('libc');

    const binPath = path.join(dir, '.workspace', 'rust', '.bin', `call1-rust-sync${process.platform === 'win32' ? '.exe' : ''}`);
    const sidecar = JSON.parse(fs.readFileSync(`${binPath}.fbin.json`, 'utf8'));
    expect(sidecar.protocols).toEqual(['call/1']);
    expect(sidecar.runtime).toBe('rust');

    runCall1Conformance({
      runtime: 'rust',
      bin: binPath,
      cwd: dir,
      baseEnv: { HOME: fakeHome },
    });

    // Cross-runtime Phase 7.2 E2E: install Rust binary into fakeHome via fbin CLI (subprocess so HOME is isolated) and call it from a Bun flow via call: bin:
    const flowEnv = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome };
    const rInstall = spawnSync(
      process.execPath,
      [FBIN_CLI, 'install', binPath, '--name', 'call1-rust-sync', '--replace'],
      { env: flowEnv, encoding: 'utf8' }
    );
    expect({ status: rInstall.status, out: rInstall.stdout, err: rInstall.stderr }).toMatchObject({ status: 0 });
    const reg = JSON.parse(fs.readFileSync(path.join(fakeHome, '.fnet', 'metadata', 'binaries.json'), 'utf8'));
    const rec = reg.binaries['call1-rust-sync'] || reg.binaries['call1-rust-sync.exe'];
    expect(rec?.protocols).toEqual(['call/1']);
    expect(rec?.runtime).toBe('rust');

    const flowDir = makeTempDir('fnet-callbin-rust-flow-', {
      'fnet.yml': `name: callbin-rust-flow
version: "1.0.0"
features:
  runtime:
    type: bun
flows: g::file://./flows.yml
`,
      'flows.yml': `main:
  params:
    - mode: echo
  steps:
    - try_rust:
        try:
          call: bin:call1-rust-sync
          args: { mode: v::mode, name: "Ada", count: 7 }
          timeout: 30s
          result: out
          return:
            ok: true
            out: v::out
        except:
          return:
            ok: false
            name: e::error.name
            code: e::error.code
            status: e::error.status
            message: e::error.message
`,
    });
    const rFlowBuild = spawnSync(process.execPath, [FNET_CLI, 'build', '--mode', 'file'], {
      cwd: flowDir,
      env: flowEnv,
      encoding: 'utf8',
    });
    expect(rFlowBuild.status).toBe(0);

    linkRepoNodeModules(flowDir);
    const enginePath = path.join(flowDir, '.workspace', 'bun', 'src', 'default', 'index.js');
    const rFlowRun = spawnSync(
      process.execPath,
      bunNoInstallArgs([
        '-e',
        `import Engine from ${JSON.stringify(enginePath)};
         const eng = new Engine();
         const okRes = await eng.run({ mode: 'noisy' });
         const errRes = await eng.run({ mode: 'flow_err' });
         console.log(JSON.stringify({ okRes, errRes }));`,
      ]),
      { env: flowEnv, encoding: 'utf8' }
    );
    expect(rFlowRun.status).toBe(0);
    const parsedFlow = JSON.parse(rFlowRun.stdout);
    expect(parsedFlow.okRes).toEqual({ ok: true, out: { ok: true, name: 'Ada' } });
    expect(parsedFlow.errRes).toEqual({
      ok: false,
      name: 'item.unknown',
      code: 'NOT_ON_MENU',
      status: 404,
      message: 'no matcha',
    });
    expect(rFlowRun.stderr).toContain('[try_rust] CORE_STDOUT_NOISE');
  }, 240_000);

  test('async Rust node compiles under -Dwarnings and passes full conformance suite (including async panic containment)', () => {
    const dir = makeTempDir('fnet-call1-rust-async-', {
      'fnode.yml': `name: call1-rust-async
input:
  type: object
  properties:
    mode: { type: string }
    name: { type: string }
    count: { type: integer }
secrets:
  api_key:
    description: API key for conformance tests
features:
  s::runtime.type: rust
  runtime:
    validate_input: true
`,
      'src/index.rs': `${RUST_CORE_BODY}
pub async fn default(input: Value, ctx: &Context) -> Result<Value, Box<dyn std::error::Error>> {
    handle(input, ctx)
}
`,
    });

    const fakeHome = makeTempDir('fnet-call1-rust-async-home-');
    const env = {
      ...process.env,
      NO_COLOR: '1',
      CARGO_TARGET_DIR: SHARED_TARGET_DIR,
      RUSTFLAGS: '-Dwarnings',
      HOME: fakeHome,
      RUSTUP_HOME: process.env.RUSTUP_HOME || path.join(os.homedir(), '.rustup'),
      CARGO_HOME: process.env.CARGO_HOME || path.join(os.homedir(), '.cargo'),
    };

    const rBuild = spawnSync('bun', [FNODE_CLI, 'build', '--dev'], { cwd: dir, env, encoding: 'utf8', timeout: 240_000 });
    if (rBuild.status !== 0) {
      throw new Error(`Rust async build failed:\n${rBuild.stdout}\n${rBuild.stderr}`);
    }

    const binPath = path.join(dir, '.workspace', 'rust', '.bin', `call1-rust-async${process.platform === 'win32' ? '.exe' : ''}`);
    runCall1Conformance({
      runtime: 'rust',
      bin: binPath,
      cwd: dir,
      baseEnv: { HOME: fakeHome },
    });

    // M4: async call mode runs on the main thread (same stack size as default mode) so deep recursion succeeds
    const rDeep = spawnSync(binPath, ['--cli-mode', 'call'], {
      cwd: dir,
      env: { ...env, HOME: fakeHome },
      input: '{"mode":"deep_recurse","count":5000}\n',
      encoding: 'utf8',
    });
    expect(rDeep.status).toBe(0);
    expect(JSON.parse(rDeep.stdout.trim())).toEqual({ depth: 5000 });
  }, 240_000);
});
