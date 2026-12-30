import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const EXE_EXT = process.platform === 'win32' ? '.exe' : '';
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore', timeout: 10_000 }).status === 0;
const BUN_INSTALL_CACHE_DIR =
  process.env.BUN_INSTALL_CACHE_DIR || path.join(os.homedir(), '.bun', 'install', 'cache');

describe('Standalone async Rust fnode includes tokio `time` feature (#446)', () => {
  const CARGO_TARGET = resolveTestCargoTargetDir('fnet-rust-446-target-');
  const TMP_DIRS = CARGO_TARGET.owned ? [CARGO_TARGET.dir] : [];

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
      try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
    }
  });

  test.if(HAS_CARGO)('standalone async Rust Core uses tokio::time::sleep and timeout without extra dependencies (sync omits tokio)', () => {
    const env = {
      ...process.env,
      NO_COLOR: '1',
      BUN_INSTALL_CACHE_DIR,
      CARGO_TARGET_DIR: CARGO_TARGET.dir,
      RUSTFLAGS: '-D warnings',
    };

    const bunDir = makeTempDir('fnet-446-bun-', {
      'fnode.yml': 'name: time-demo\nfeatures:\n  s::runtime.type: bun\n',
      'src/index.js': `export default async function ({ ms = 10 }) {
  await new Promise((r) => setTimeout(r, ms));
  return { waited: ms, ok: true };
}
`,
    });

    const rustAsyncDir = makeTempDir('fnet-446-rust-async-', {
      'fnode.yml': 'name: time-demo\nfeatures:\n  s::runtime.type: rust\n',
      'src/index.rs': `use serde_json::{json, Value};
use std::time::Duration;

pub async fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    let ms = input.get("ms").and_then(Value::as_u64).unwrap_or(10);
    tokio::time::timeout(Duration::from_secs(5), tokio::time::sleep(Duration::from_millis(ms))).await?;
    Ok(json!({ "waited": ms, "ok": true }))
}
`,
    });

    const rustSyncDir = makeTempDir('fnet-446-rust-sync-', {
      'fnode.yml': 'name: sync-demo\nfeatures:\n  s::runtime.type: rust\n',
      'src/index.rs': 'use serde_json::Value;\npub fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> { Ok(input) }\n',
    });

    const bBun = spawnSync('bun', [FNODE_CLI, 'build'], { cwd: bunDir, env, encoding: 'utf8', timeout: 120_000 });
    expect({ status: bBun.status, stderr: bBun.stderr }).toMatchObject({ status: 0 });
    const bAsync = spawnSync('bun', [FNODE_CLI, 'build', '--dev'], { cwd: rustAsyncDir, env, encoding: 'utf8', timeout: 240_000 });
    expect({ status: bAsync.status, stderr: bAsync.stderr }).toMatchObject({ status: 0 });
    const bSync = spawnSync('bun', [FNODE_CLI, 'build', '--mode', 'file'], { cwd: rustSyncDir, env, encoding: 'utf8', timeout: 60_000 });
    expect({ status: bSync.status, stderr: bSync.stderr }).toMatchObject({ status: 0 });

    const asyncCargoToml = fs.readFileSync(path.join(rustAsyncDir, '.workspace', 'rust', 'Cargo.toml'), 'utf8');
    expect(asyncCargoToml).toContain('tokio = { version = "1", features = ["rt-multi-thread", "macros", "io-std", "io-util", "time", "fs"] }');
    expect(asyncCargoToml).not.toContain('"sync"');

    const rustNoPipeDir = makeTempDir('fnet-446-rust-nopipe-', {
      'fnode.yml': 'name: time-nopipe\nfeatures:\n  s::runtime.type: rust\n  cli:\n    pipeline: false\n',
      'src/index.rs': `use serde_json::{json, Value};
pub async fn default(_input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    Ok(json!({ "ok": true }))
}
`,
    });
    const bNoPipe = spawnSync('bun', [FNODE_CLI, 'build', '--mode', 'file'], { cwd: rustNoPipeDir, env, encoding: 'utf8', timeout: 60_000 });
    expect({ status: bNoPipe.status, stderr: bNoPipe.stderr }).toMatchObject({ status: 0 });
    const noPipeCargoToml = fs.readFileSync(path.join(rustNoPipeDir, '.workspace', 'rust', 'Cargo.toml'), 'utf8');
    expect(noPipeCargoToml).toContain('tokio = { version = "1", features = ["rt-multi-thread", "macros", "io-std", "io-util", "time"] }');
    expect(noPipeCargoToml).not.toContain('"fs"');

    const syncCargoToml = fs.readFileSync(path.join(rustSyncDir, '.workspace', 'rust', 'Cargo.toml'), 'utf8');
    expect(syncCargoToml).not.toContain('tokio');

    const bunEntry = path.join(bunDir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');
    const rustBin = path.join(rustAsyncDir, '.workspace', 'rust', '.bin', `time-demo${EXE_EXT}`);

    const rBun = spawnSync('bun', [bunEntry, '--ms', '15', '--stdout-format', 'json'], { cwd: bunDir, env, encoding: 'utf8', timeout: 15_000 });
    const rRust = spawnSync(rustBin, ['--ms', '15', '--stdout-format', 'json'], { cwd: rustAsyncDir, env, encoding: 'utf8', timeout: 15_000 });
    expect({ status: rBun.status, stderr: rBun.stderr }).toEqual({ status: 0, stderr: '' });
    expect({ status: rRust.status, stderr: rRust.stderr }).toEqual({ status: 0, stderr: '' });
    expect(rRust.stdout).toBe(rBun.stdout);
    expect(JSON.parse(rRust.stdout)).toEqual({ waited: 15, ok: true });
  }, 300_000);
});
