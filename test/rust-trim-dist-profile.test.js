import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readRustWorkspaceMeta } from '../src/builder/runtimes/rust/api/run-cargo-build.js';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const BIN_FNODE = path.join(REPO_ROOT, 'bin', 'fnode');
const EXE = process.platform === 'win32' ? '.exe' : '';

const CORE_RS = `use serde::{Deserialize, Serialize};
#[derive(Deserialize)] pub struct Input { pub name: String }
#[derive(Serialize)] pub struct Output { pub message: String }
pub fn default(input: Input) -> Result<Output, String> {
  Ok(Output { message: format!("Hello, {}!", input.name) })
}
`;

function rustEnv(home) {
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    RUSTUP_HOME: process.env.RUSTUP_HOME || path.join(os.homedir(), '.rustup'),
    CARGO_HOME: process.env.CARGO_HOME || path.join(os.homedir(), '.cargo'),
    NO_COLOR: '1',
  };
}

describe('Rust [profile.dist] for default trim', () => {
  test('Cargo.toml gets [profile.dist] (never [profile.release]) by default, omitted when features.cli.trim: false', () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rs-dist-')));
    const home = path.join(tmp, 'home');
    fs.mkdirSync(home, { recursive: true });
    const env = rustEnv(home);
    try {
      const proj = path.join(tmp, 'proj');
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'src', 'index.rs'), CORE_RS, 'utf8');

      // Default (trim omitted -> on)
      fs.writeFileSync(
        path.join(proj, 'fnode.yml'),
        'name: rs-dist-demo\nfeatures:\n  runtime:\n    type: rust\n  app: false\n  cli: true\n',
        'utf8'
      );
      const b1 = spawnSync(process.execPath, [BIN_FNODE, 'build', '--mode', 'file'], { cwd: proj, env, encoding: 'utf8', timeout: 60_000 });
      expect(b1.status, b1.stderr + b1.stdout).toBe(0);
      const ws = path.join(proj, '.workspace', 'rust');
      const toml1 = fs.readFileSync(path.join(ws, 'Cargo.toml'), 'utf8');
      expect(toml1).toContain('[profile.dist]');
      expect(toml1).toContain('inherits = "release"');
      expect(toml1).toContain('strip = true');
      expect(toml1).toContain('codegen-units = 1');
      expect(toml1).not.toContain('lto =');
      expect(toml1).not.toContain('[profile.release]');
      expect(toml1).not.toContain('opt-level = "s"');
      const pkg1 = JSON.parse(fs.readFileSync(path.join(ws, 'package.json'), 'utf8'));
      expect(pkg1.scripts['cli:compile']).toContain("'--profile','dist'");
      expect(pkg1.scripts['cli:compile:dev']).not.toContain("'--profile','dist'");
      expect(readRustWorkspaceMeta(ws)?.cliTrim).toBe(true);

      // trim: false -> omit [profile.dist], cli:compile uses --release
      fs.writeFileSync(
        path.join(proj, 'fnode.yml'),
        'name: rs-dist-demo\nfeatures:\n  runtime:\n    type: rust\n  app: false\n  cli:\n    enabled: true\n    trim: false\n',
        'utf8'
      );
      const b2 = spawnSync(process.execPath, [BIN_FNODE, 'build', '--mode', 'file'], { cwd: proj, env, encoding: 'utf8', timeout: 60_000 });
      expect(b2.status, b2.stderr + b2.stdout).toBe(0);
      const toml2 = fs.readFileSync(path.join(ws, 'Cargo.toml'), 'utf8');
      expect(toml2).not.toContain('[profile.dist]');
      expect(toml2).not.toContain('[profile.release]');
      const pkg2 = JSON.parse(fs.readFileSync(path.join(ws, 'package.json'), 'utf8'));
      expect(pkg2.scripts['cli:compile']).toContain("'--release'");
      expect(readRustWorkspaceMeta(ws)?.cliTrim).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test('cli:compile builds target/dist/ and produces a smaller working binary than release', () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rs-dist-bin-')));
    const home = path.join(tmp, 'home');
    fs.mkdirSync(home, { recursive: true });
    const env = rustEnv(home);
    delete env.CARGO_TARGET_DIR;
    try {
      const proj = path.join(tmp, 'proj');
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'src', 'index.rs'), CORE_RS, 'utf8');
      fs.writeFileSync(
        path.join(proj, 'fnode.yml'),
        'name: rs-dist-bin\nfeatures:\n  runtime:\n    type: rust\n  app: false\n  cli: true\n',
        'utf8'
      );

      // Plain fnode build still builds release (never dist)
      const b = spawnSync(process.execPath, [BIN_FNODE, 'build'], { cwd: proj, env, encoding: 'utf8', timeout: 180_000 });
      expect(b.status, b.stderr + b.stdout).toBe(0);
      const ws = path.join(proj, '.workspace', 'rust');
      const releaseExe = path.join(ws, 'target', 'release', `rs-dist-bin${EXE}`);
      expect(fs.existsSync(releaseExe)).toBe(true);
      const releaseSize = fs.statSync(releaseExe).size;

      // fnode cli:compile builds dist and stages .bin/rs-dist-bin
      const c = spawnSync(process.execPath, [BIN_FNODE, 'cli:compile'], { cwd: proj, env, encoding: 'utf8', timeout: 180_000 });
      expect(c.status, c.stderr + c.stdout).toBe(0);
      const distExe = path.join(ws, 'target', 'dist', `rs-dist-bin${EXE}`);
      expect(fs.existsSync(distExe)).toBe(true);
      const distSize = fs.statSync(distExe).size;
      expect(distSize).toBeLessThan(releaseSize);

      const staged = path.join(ws, '.bin', `rs-dist-bin${EXE}`);
      const r = spawnSync(staged, ['--name', 'Ada', '--stdout-format', 'json'], { cwd: proj, env, encoding: 'utf8', timeout: 30_000 });
      expect(r.status, r.stderr + r.stdout).toBe(0);
      expect(JSON.parse(r.stdout.trim())).toEqual({ message: 'Hello, Ada!' });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 240_000);
});
