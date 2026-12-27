import { describe, test, expect, afterAll } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(REPO_ROOT, 'src', 'fnode-cli', 'index.js');
const FNET_CLI = path.join(REPO_ROOT, 'src', 'fnet-cli', 'index.js');

const hasCargo = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;
const target = resolveTestCargoTargetDir('fnet-rust-pipe-584-');
const tmpDirs = [];

function makeProject(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-pipe-optout-584-'));
  tmpDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

function buildBinary(cli, cwd, binName) {
  const env = {
    ...process.env,
    CARGO_TARGET_DIR: target.dir,
    RUSTFLAGS: `${process.env.RUSTFLAGS || ''} -D warnings`.trim(),
    NO_COLOR: '1',
  };
  const res = spawnSync(process.execPath, [cli, 'build'], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 240_000,
  });
  if (res.status !== 0) {
    throw new Error(`Build failed (exit ${res.status}):\n${res.stdout}\n${res.stderr}`);
  }
  const exe = process.platform === 'win32' ? `${binName}.exe` : binName;
  const binPath = path.join(target.dir, 'release', exe);
  expect(fs.existsSync(binPath)).toBe(true);
  return binPath;
}

afterAll(() => {
  target.cleanup();
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe.skipIf(!hasCargo)('Rust --cli-mode pipeline default-on and explicit opt-out (#584)', () => {
  test('sync fnode with features.cli.pipeline: false omits pipeline cleanly under -D warnings', () => {
    const dir = makeProject({
      'fnode.yml': `name: rn-pipe-off\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    pipeline: false\n`,
      'src/index.rs': `use serde_json::{json, Value};\npub fn default(args: Value) -> Result<Value, String> { Ok(json!({ "echo": args })) }\n`,
    });
    const bin = buildBinary(FNODE_CLI, dir, 'rn-pipe-off');

    const help = spawnSync(bin, ['--help'], { encoding: 'utf8' });
    expect(help.status).toBe(0);
    expect(help.stdout).not.toContain('pipeline');
    expect(help.stdout).not.toContain('--pipeline-mode');

    const pipe = spawnSync(bin, ['--cli-mode', 'pipeline'], { input: '{"a":1}\n', encoding: 'utf8' });
    expect(pipe.status).toBe(1);
    expect(pipe.stderr).toContain('Unknown CLI mode: pipeline');
    expect(pipe.stderr).toContain('Available modes:');
    expect(pipe.stderr).not.toMatch(/Available modes:.*pipeline/);
  }, 240_000);

  test('async fnet with features.cli.pipeline.enabled: false omits pipeline cleanly under -D warnings', () => {
    const dir = makeProject({
      'fnet.yml': `name: rf-pipe-off\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    pipeline:\n      enabled: false\n`,
      'fnet/flows.yaml': `main:\n  params:\n    - name: world\n  steps:\n    - done:\n        return:\n          hello: v::name\n`,
    });
    const bin = buildBinary(FNET_CLI, dir, 'rf-pipe-off');

    const help = spawnSync(bin, ['--help'], { encoding: 'utf8' });
    expect(help.status).toBe(0);
    expect(help.stdout).not.toContain('pipeline');
    expect(help.stdout).not.toContain('--pipeline-mode');

    const pipe = spawnSync(bin, ['--cli-mode', 'pipeline'], { input: '{"name":"Ada"}\n', encoding: 'utf8' });
    expect(pipe.status).toBe(1);
    expect(pipe.stderr).toContain('Unknown CLI mode: pipeline');
    expect(pipe.stderr).toContain('Available modes:');
    expect(pipe.stderr).not.toMatch(/Available modes:.*pipeline/);
  }, 240_000);

  test('default fnode without features.cli.pipeline keeps pipeline mode enabled', () => {
    const dir = makeProject({
      'fnode.yml': `name: rn-pipe-default\nfeatures:\n  s::runtime.type: rust\n  app: false\n`,
      'src/index.rs': `use serde_json::{json, Value};\npub fn default(args: Value) -> Result<Value, String> { Ok(json!({ "echo": args })) }\n`,
    });
    const bin = buildBinary(FNODE_CLI, dir, 'rn-pipe-default');

    const help = spawnSync(bin, ['--help'], { encoding: 'utf8' });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('pipeline');

    const pipe = spawnSync(bin, ['--cli-mode', 'pipeline'], { input: '{"a":1}\n', encoding: 'utf8' });
    expect(pipe.status).toBe(0);
    expect(JSON.parse(pipe.stdout.trim())).toEqual({ echo: { a: 1 } });
  }, 240_000);
});
