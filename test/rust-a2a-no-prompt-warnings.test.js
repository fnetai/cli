import { describe, test, expect, afterAll } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(REPO_ROOT, 'src', 'fnet-cli', 'index.js');

const hasCargo = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;
const target = resolveTestCargoTargetDir('fnet-rust-a2a-warn-');
const tmpDirs = [];

function makeProject(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-a2a-noprompt-'));
  tmpDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

afterAll(() => {
  target.cleanup();
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe.skipIf(!hasCargo)('Rust A2A skill-only flow compiles cleanly under -D warnings', () => {
  test('flow with skill: and no prompt/ask compiles with zero dead-code warnings', () => {
    const dir = makeProject({
      'fnet.yml': `name: rf-a2a-noprompt\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    a2a:\n      enabled: true\n`,
      'fnet/flows.yaml': `main:\n  steps:\n    - done:\n        return: ok\ngreet:\n  skill:\n    name: Greet\n    description: Greets without asking questions\n  steps:\n    - done:\n        return:\n          hello: world\n`,
    });
    const env = {
      ...process.env,
      CARGO_TARGET_DIR: target.dir,
      RUSTFLAGS: `${process.env.RUSTFLAGS || ''} -D warnings`.trim(),
      NO_COLOR: '1',
    };
    const build = spawnSync(process.execPath, [FNET_CLI, 'build'], {
      cwd: dir,
      env,
      encoding: 'utf8',
      timeout: 240_000,
    });
    if (build.status !== 0) {
      throw new Error(`Build failed (exit ${build.status}):\n${build.stdout}\n${build.stderr}`);
    }
    const exe = process.platform === 'win32' ? 'rf-a2a-noprompt.exe' : 'rf-a2a-noprompt';
    const binPath = path.join(target.dir, 'release', exe);
    expect(fs.existsSync(binPath)).toBe(true);

    const help = spawnSync(binPath, ['--help'], { encoding: 'utf8' });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('a2a');
  }, 240_000);
});
