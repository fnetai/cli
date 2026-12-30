import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const FNODE_BIN = path.resolve(import.meta.dir, '..', 'dist', 'fnode', 'index.js');

function mkTemp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCli(bin, args, cwd, { timeout = 240_000, env = {} } = {}) {
  const r = spawnSync(process.execPath, [bin, ...args], {
    cwd,
    encoding: 'utf8',
    timeout,
    env: { ...process.env, NO_COLOR: '1', ...env },
  });
  return { status: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || '' };
}

describe('#650 PR 1 (Rust): --aot no-op (X8)', () => {
  test('X8: features.cli.aot: true is an accepted no-op on Rust node', () => {
    const proj = mkTemp('fnet-650-aot-rust-');
    try {
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'fnode.yml'), `name: b650-aot-rust
version: 1.0.0
features:
  runtime:
    type: rust
  cli:
    enabled: true
    aot: true
`);
      fs.writeFileSync(path.join(proj, 'src', 'index.rs'), `use serde_json::{json, Value};
pub fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    Ok(json!({ "ok": true, "in": input }))
}
`);
      const build = runCli(FNODE_BIN, ['build', '--mode', 'file', '--ftag', 'rust'], proj);
      expect(build.status, build.stdout + build.stderr).toBe(0);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  }, 60_000);
});
