import { describe, test, expect, afterAll } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(REPO_ROOT, 'src', 'fnode-cli', 'index.js');

const hasCargo = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;
const CLEANUP_TIMEOUT_MS = 180_000;
const target = resolveTestCargoTargetDir('fnet-rust-check-469-');
const tmpDirs = [];

function runCli(args, cwd, timeout = 300_000) {
  return spawnSync(process.execPath, [FNODE_CLI, ...args], {
    cwd,
    encoding: 'utf8',
    timeout,
    env: {
      ...process.env,
      CARGO_TARGET_DIR: target.dir,
      NO_COLOR: '1',
    },
  });
}

afterAll(() => {
  target.cleanup();
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}, CLEANUP_TIMEOUT_MS);

describe.skipIf(!hasCargo)('Type checking with cargo check (#469, Rust)', () => {
  test('features.check: true builds cleanly and fnode check runs cargo check', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnode-rust-check-'));
    tmpDirs.push(dir);
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'fnode.yml'),
      `name: rust-check-469\nfeatures:\n  s::runtime.type: rust\n  app: false\n  check: true\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'index.rs'),
      `use serde::{Deserialize, Serialize};\n#[derive(Deserialize)]\npub struct Input { #[serde(default)] pub n: i32 }\n#[derive(Serialize)]\npub struct Output { pub n: i32 }\npub fn default(input: Input) -> Result<Output, Box<dyn std::error::Error>> { Ok(Output { n: input.n }) }\n`,
      'utf8'
    );

    const build = runCli(['build'], dir);
    expect(build.status).toBe(0);

    const ok = runCli(['check'], dir);
    expect(ok.status).toBe(0);

    fs.writeFileSync(
      path.join(dir, 'src', 'index.rs'),
      `use serde::{Deserialize, Serialize};\n#[derive(Deserialize)]\npub struct Input { #[serde(default)] pub n: i32 }\n#[derive(Serialize)]\npub struct Output { pub n: i32 }\npub fn default(_input: Input) -> Result<Output, Box<dyn std::error::Error>> { Ok(Output { n: "bad" }) }\n`,
      'utf8'
    );
    const bad = runCli(['check'], dir);
    expect(bad.status).not.toBe(0);
    expect(`${bad.stdout}\n${bad.stderr}`).toContain('E0308');
  }, 360_000);
});
