import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FNODE_ENTRY = path.join(REPO_ROOT, 'src', 'fnode-cli', 'index.js');

function mkTemp(prefix, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, 'utf8');
  }
  return dir;
}

async function runCmd(cmd, args, { cwd, env } = {}) {
  const proc = Bun.spawn([cmd, ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [status, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { status, stdout, stderr };
}

describe('Group 5: cleanup & parity fixes (fnetai/cli#531)', () => {
  test('B22: Rust node returning Box<dyn Error + Send + Sync> compiles under -D warnings and preserves FlowError downcast', async () => {
    const ct = resolveTestCargoTargetDir('fnet-b22-target-');
    const tmp = mkTemp('fnet-b22-', {
      'fnode.yml': 'name: b22-send-sync\nfeatures:\n  s::runtime.type: rust\n  s::runtime.profile: debug\n  s::runtime.validate_input: false\n  cli:\n    enabled: false\n',
      'src/index.rs': [
        'use serde_json::{json, Value};',
        'pub fn default(input: Value) -> Result<Value, Box<dyn std::error::Error + Send + Sync>> {',
        '    if input.get("fail").and_then(|v| v.as_bool()) == Some(true) {',
        '        return Err(Box::new(crate::FlowError::new("boom").with_code("E_B22")));',
        '    }',
        '    Ok(json!({ "ok": true }))',
        '}',
        '',
      ].join('\n'),
    });
    try {
      const cargoEnv = { RUSTFLAGS: '-D warnings', CARGO_TARGET_DIR: ct.dir };
      const b = await runCmd(process.execPath, [FNODE_ENTRY, 'build'], {
        cwd: tmp,
        env: cargoEnv,
      });
      expect(b.status, b.stderr).toBe(0);

      // Verify downcast inside generated crate via a quick cargo check test or unit assertion
      const wsDir = path.join(tmp, '.workspace', 'rust');
      fs.writeFileSync(
        path.join(wsDir, 'tests_b22.rs'),
        'use b22_send_sync::{call_checked, CallError, FlowError};\n#[test]\nfn check_downcast() {\n  let err = call_checked(serde_json::json!({ "fail": true })).unwrap_err();\n  match err { CallError::Core(e) => { let fe = e.downcast_ref::<FlowError>().expect("FlowError preserved"); assert_eq!(fe.code.as_deref(), Some("E_B22")); }, _ => panic!("expected Core") }\n}\n',
        'utf8'
      );
      const cargoToml = fs.readFileSync(path.join(wsDir, 'Cargo.toml'), 'utf8') + '\n[[test]]\nname = "tests_b22"\npath = "tests_b22.rs"\n';
      fs.writeFileSync(path.join(wsDir, 'Cargo.toml'), cargoToml, 'utf8');
      const t = await runCmd('cargo', ['test', '--test', 'tests_b22'], { cwd: wsDir, env: cargoEnv });
      expect(t.status, t.stderr).toBe(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      ct.cleanup();
    }
  }, 120_000);
});
