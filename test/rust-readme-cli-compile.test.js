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

const CARGO_TARGET = resolveTestCargoTargetDir('fnet-rust-p1-target-');
const TMP_DIRS = CARGO_TARGET.owned ? [CARGO_TARGET.dir] : [];
function makeTempProject(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rust-p1-'));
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

const BASE_FNODE_YML = `name: rust-sample
title: Rust Sample Tool
description: Sample Rust node description.
features:
  runtime:
    type: rust
`;

const BASE_CORE_RS = `use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
pub struct Input {
    #[serde(default = "default_name")]
    pub name: String,
}

fn default_name() -> String {
    "world".to_string()
}

#[derive(Serialize)]
pub struct Output {
    pub message: String,
}

pub fn default(input: Input) -> Result<Output, Box<dyn std::error::Error>> {
    Ok(Output {
        message: format!("Hello, {}!", input.name),
    })
}
`;

describe('Rust README generation (fnetai/cli#253 Phase 1)', () => {
  test('renders readme.md + how-to.md + input.yaml + output.yaml matching Bun', () => {
    const dir = makeTempProject({
      'fnode.yml': BASE_FNODE_YML,
      'src/index.rs': BASE_CORE_RS,
      'readme.md': '# Custom Rust Title\n\nBody text.',
      'fnet/how-to.md': '## How To\n\nRun `fnode cli`.',
      'fnet/input.yaml': 'type: object\nproperties:\n  name:\n    type: string\n',
      'fnet/output.yaml': 'type: object\nproperties:\n  message:\n    type: string\n',
    });

    const r = runFnode(dir, ['build', '--mode', 'file']);
    expect(r.status).toBe(0);

    const readme = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'README.md'), 'utf8');
    expect(readme).toContain('# Custom Rust Title');
    expect(readme).toContain('Body text.');
    expect(readme).toContain('## How To');
    expect(readme).toContain('# Input Schema');
    expect(readme).toContain('name:');
    expect(readme).toContain('# Output Schema');
    expect(readme).toContain('message:');
  }, 60_000);

  test('falls back to title/name + description + Flownet Rust note when readme.md is empty', () => {
    const dir = makeTempProject({
      'fnode.yml': BASE_FNODE_YML,
      'src/index.rs': BASE_CORE_RS,
      'readme.md': '   \n',
    });

    const r = runFnode(dir, ['build', '--mode', 'file']);
    expect(r.status).toBe(0);

    const readme = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'README.md'), 'utf8');
    expect(readme).toContain('# Rust Sample Tool');
    expect(readme).toContain('Sample Rust node description.');
    expect(readme).toContain('Built with Flownet (`@fnet/cli`, Rust runtime).');
    expect(readme).not.toMatch(/^#\s*$/m);
  }, 60_000);

  test('writes no README.md when project has no readme.md (consistent with Bun)', () => {
    const dir = makeTempProject({
      'fnode.yml': BASE_FNODE_YML,
      'src/index.rs': BASE_CORE_RS,
    });

    const r = runFnode(dir, ['build', '--mode', 'file']);
    expect(r.status).toBe(0);
    expect(fs.existsSync(path.join(dir, '.workspace', 'rust', 'README.md'))).toBe(false);
  }, 60_000);
});

describe('Rust cli:compile and cli:compile:dev staging into .bin', () => {
  test('generated package.json defines both cli:compile and cli:compile:dev staging scripts', () => {
    const dir = makeTempProject({
      'fnode.yml': BASE_FNODE_YML,
      'src/index.rs': BASE_CORE_RS,
    });

    const r = runFnode(dir, ['build', '--mode', 'file']);
    expect(r.status).toBe(0);

    const pkg = JSON.parse(fs.readFileSync(path.join(dir, '.workspace', 'rust', 'package.json'), 'utf8'));
    expect(typeof pkg.scripts['cli:compile']).toBe('string');
    expect(typeof pkg.scripts['cli:compile:dev']).toBe('string');
    expect(pkg.scripts['cli:compile']).toContain("'--profile','dist'");
    expect(pkg.scripts['cli:compile']).toContain('.bin');
    expect(pkg.scripts['cli:compile:dev']).not.toContain("'--profile','dist'");
    expect(pkg.scripts['cli:compile:dev']).not.toContain('--release');
    expect(pkg.scripts['cli:compile:dev']).toContain('.bin');
  }, 60_000);

  test.if(HAS_CARGO)('fnode cli:compile:dev, fnode cli:compile, and direct bun run scripts all stage .bin/<name>', () => {
    const dir = makeTempProject({
      'fnode.yml': BASE_FNODE_YML,
      'src/index.rs': BASE_CORE_RS,
    });

    // Generate workspace files only: .workspace/.bin does not exist yet.
    const gen = runFnode(dir, ['build', '--mode', 'file']);
    expect(gen.status).toBe(0);

    const wsDir = path.join(dir, '.workspace', 'rust');
    const binPath = path.join(wsDir, '.bin', `rust-sample${EXE_EXT}`);
    const metaPath = `${binPath}.fbin.json`;
    expect(fs.existsSync(binPath)).toBe(false);

    // 1. fnode cli:compile:dev stages debug binary + .fbin.json with real entry path
    const devRes = runFnode(dir, ['cli:compile:dev']);
    expect(devRes.status).toBe(0);
    expect(fs.existsSync(binPath)).toBe(true);
    expect(fs.existsSync(metaPath)).toBe(true);
    const devMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    expect(devMeta.entry).toBe(fs.realpathSync(path.join(dir, 'src', 'index.rs')));
    const runDev = spawnSync(binPath, ['--name', 'Ada', '--stdout-format', 'json'], { encoding: 'utf8' });
    expect(runDev.status).toBe(0);
    expect(JSON.parse(runDev.stdout).message).toBe('Hello, Ada!');

    // 2. Direct `bun run cli:compile:dev` inside .workspace stages even when .bin is removed AND clears stale .fbin.json
    fs.rmSync(binPath, { force: true });
    fs.writeFileSync(metaPath, '{"sha256":"stale"}\n', 'utf8');
    const pkgDev = spawnSync('bun', ['run', 'cli:compile:dev'], {
      cwd: wsDir,
      env: { ...process.env, CARGO_TARGET_DIR: CARGO_TARGET.dir },
      encoding: 'utf8',
      timeout: 180_000,
    });
    expect(pkgDev.status).toBe(0);
    expect(fs.existsSync(binPath)).toBe(true);
    expect(fs.existsSync(metaPath)).toBe(false);

    // 3. fnode cli:compile stages release binary + .fbin.json with real entry path from clean .bin
    fs.rmSync(binPath, { force: true });
    fs.rmSync(metaPath, { force: true });
    const relRes = runFnode(dir, ['cli:compile']);
    expect(relRes.status).toBe(0);
    expect(fs.existsSync(binPath)).toBe(true);
    expect(fs.existsSync(metaPath)).toBe(true);
    const relMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    expect(relMeta.entry).toBe(fs.realpathSync(path.join(dir, 'src', 'index.rs')));
    const runRel = spawnSync(binPath, ['--name', 'Grace', '--stdout-format', 'json'], { encoding: 'utf8' });
    expect(runRel.status).toBe(0);
    expect(JSON.parse(runRel.stdout).message).toBe('Hello, Grace!');

    // 4. Extra Cargo flags are forwarded in both `fnode cli:compile` and `bun run cli:compile --`
    const badFnode = runFnode(dir, ['cli:compile', '--no-such-cargo-flag']);
    expect(badFnode.status).not.toBe(0);
    expect(badFnode.stderr + badFnode.stdout).toContain('--no-such-cargo-flag');

    const badPkg = spawnSync('bun', ['run', 'cli:compile', '--', '--no-such-cargo-flag'], {
      cwd: wsDir,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(badPkg.status).not.toBe(0);
    expect(badPkg.stderr + badPkg.stdout).toContain('--no-such-cargo-flag');

    // 5. Missing cargo in generated script prints a clear message instead of TypeError
    const bunDir = path.dirname(process.execPath);
    const noCargo = spawnSync(process.execPath, ['run', 'cli:compile:dev'], {
      cwd: wsDir,
      env: { ...process.env, PATH: bunDir },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(noCargo.status).toBe(127);
    expect(noCargo.stderr).toContain('cargo was not found on the PATH');
    expect(noCargo.stderr).not.toContain('TypeError');
  }, 180_000);
});
