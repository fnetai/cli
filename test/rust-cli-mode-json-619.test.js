import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const EXE_EXT = process.platform === 'win32' ? '.exe' : '';
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;

const CARGO_TARGET = resolveTestCargoTargetDir('fnet-rust-cli619-target-');
const TMP_DIRS = CARGO_TARGET.owned ? [CARGO_TARGET.dir] : [];

function makeTempDir(prefix, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_DIRS.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

function runFnode(cwd, args) {
  return spawnSync(process.execPath, [FNODE_CLI, ...args], {
    cwd,
    env: { ...process.env, CARGO_TARGET_DIR: CARGO_TARGET.dir },
    encoding: 'utf8',
    timeout: 180_000,
  });
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const ECHO_RS = `use serde_json::Value;

pub fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    Ok(input)
}
`;

describe('Rust --cli_mode, bare --cli-mode, and node input.properties.json (#619)', () => {
  test.if(HAS_CARGO)('handles --cli_mode without server modes, refuses --cli-mode --name ab, and passes --json to node declaring json', () => {
    const dir = makeTempDir('fnet-rust-619-p13-', {
      'fnode.yml': `name: rust-p13
features:
  s::runtime.type: rust
  s::runtime.validate_input: true
input:
  type: object
  properties:
    name: { type: string }
    json: { type: boolean }
`,
      'src/index.rs': ECHO_RS,
    });

    const build = runFnode(dir, ['build', '--dev']);
    expect(build.status, `${build.stdout}\n${build.stderr}`).toBe(0);
    const binPath = path.join(dir, '.workspace', 'rust', '.bin', `rust-p13${EXE_EXT}`);

    // 1. --cli_mode works without any server mode enabled (must not leak into input)
    const underMode = spawnSync(binPath, ['--cli_mode', 'pipeline', '--pipeline-mode', 'full'], {
      input: '{"name":"Ada"}',
      encoding: 'utf8',
    });
    expect(underMode.status, underMode.stderr).toBe(0);
    expect(JSON.parse(underMode.stdout)).toEqual({ name: 'Ada' });

    const underModeEq = spawnSync(binPath, ['--cli_mode=pipeline', '--pipeline-mode', 'full'], {
      input: '{"name":"Grace"}',
      encoding: 'utf8',
    });
    expect(underModeEq.status, underModeEq.stderr).toBe(0);
    expect(JSON.parse(underModeEq.stdout)).toEqual({ name: 'Grace' });

    // 2. --cli-mode followed by another --flag reports missing value instead of taking --name as the mode
    const missingMode = spawnSync(binPath, ['--cli-mode', '--name', 'ab'], { encoding: 'utf8' });
    expect(missingMode.status).toBe(1);
    expect(missingMode.stderr).toContain('Missing value for --cli-mode');

    const missingUnderMode = spawnSync(binPath, ['--cli_mode', '--name', 'ab'], { encoding: 'utf8' });
    expect(missingUnderMode.status).toBe(1);
    expect(missingUnderMode.stderr).toContain('Missing value for --cli_mode');

    // 3. A Rust node declaring `json` in input.properties disables the --json override flag and receives it
    const nodeJson = spawnSync(binPath, ['--json', '--stdout-format', 'json'], { encoding: 'utf8' });
    expect(nodeJson.status, nodeJson.stderr).toBe(0);
    expect(JSON.parse(nodeJson.stdout)).toEqual({ json: true });

    const help = spawnSync(binPath, ['--help'], { encoding: 'utf8' });
    expect(help.status).toBe(0);
    expect(help.stdout).not.toContain('--json <json>');
  }, 180_000);
});
