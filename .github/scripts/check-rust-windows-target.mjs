#!/usr/bin/env bun
/**
 * Builds sync and async Rust `fnode` call/1 fixtures and runs
 * `cargo check --target x86_64-pc-windows-gnu` with `RUSTFLAGS=-Dwarnings`.
 * Shared by `.github/workflows/regression.yml` (`unit-rust`) and `bun run preflight`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const fnodeCli = path.resolve(REPO_ROOT, 'src/fnode-cli/index.js');

const CASES = [
  ['sync', 'pub fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>>'],
  ['async', 'pub async fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>>'],
];

for (const [label, fnSig] of CASES) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `fnet-rust-wincheck-${label}-`));
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'fnode.yml'),
      `name: wincheck-${label}\nfeatures:\n  s::runtime.type: rust\n`
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'index.rs'),
      `use serde_json::{json, Value};\n${fnSig} { Ok(json!({"ok": true, "input": input})) }\n`
    );
    const b = spawnSync(process.execPath, [fnodeCli, 'build', '--mode', 'file'], {
      cwd: dir,
      stdio: 'inherit',
      timeout: 120_000,
    });
    if (b.error) throw b.error;
    if (b.status !== 0) process.exit(b.status ?? 1);

    const c = spawnSync('cargo', ['check', '--target', 'x86_64-pc-windows-gnu'], {
      cwd: path.join(dir, '.workspace', 'rust'),
      env: { ...process.env, RUSTFLAGS: '-Dwarnings' },
      stdio: 'inherit',
      timeout: 240_000,
    });
    if (c.error) throw c.error;
    if (c.status !== 0) process.exit(c.status ?? 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
