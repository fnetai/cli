import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const FNET_BIN = path.resolve(import.meta.dir, '..', 'dist', 'fnet', 'index.js');
const FNODE_BIN = path.resolve(import.meta.dir, '..', 'dist', 'fnode', 'index.js');
const IS_WIN = process.platform === 'win32';

function makeIsolatedEnv(root) {
  const realHome = process.env.HOME || os.homedir();
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    RUSTUP_HOME: process.env.RUSTUP_HOME || path.join(realHome, '.rustup'),
    CARGO_HOME: process.env.CARGO_HOME || path.join(realHome, '.cargo'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    NO_COLOR: '1',
    PORT: '',
  };
}

function listFiles(dir, base = dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(p, base));
    else out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out;
}

function makeRustProject(root, name, { kind, app }) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'assets', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'assets', 'ok.txt'), 'ok\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'assets', 'no.txt'), 'no\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'assets', '.env'), 'SECRET=1\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'assets', 'sub', 'no.txt'), 'subno\n', 'utf8');

  const ymlFile = kind === 'flow' ? 'fnet.yml' : 'fnode.yml';
  if (kind === 'flow') {
    fs.writeFileSync(
      path.join(dir, 'src', 'index.yml'),
      'main:\n  steps:\n    - d:\n        return: ok\napp:\n  steps:\n    - d:\n        return: ok\n',
      'utf8'
    );
  } else {
    fs.writeFileSync(
      path.join(dir, 'src', 'lib.rs'),
      'pub fn run() -> Result<String, Box<dyn std::error::Error>> { Ok("ok".into()) }\n',
      'utf8'
    );
  }

  const dest = app && kind === 'flow' ? './dist/app/esm/copied' : './dist/copied';
  fs.writeFileSync(
    path.join(dir, ymlFile),
    `name: excl-${name}\nversion: 1.0.0\nfeatures:\n  runtime:\n    type: rust\n  cli:\n    enabled: true\n    app:\n      enabled: ${app}\n  copy:\n    enabled: true\n    options:\n      targets:\n        - src: ["./assets", "!./assets/no.txt", "!assets/sub/*", "!./assets/.env"]\n          dest: ${JSON.stringify(dest)}\n`,
    'utf8'
  );
  return { dir, dest, bin: kind === 'flow' ? FNET_BIN : FNODE_BIN };
}

function makeAlias(realDir, aliasDir) {
  if (IS_WIN) {
    const res = spawnSync('cmd', ['/c', 'mklink', '/J', aliasDir, realDir], { encoding: 'utf8' });
    if (res.status !== 0) throw new Error(`mklink /J failed: ${res.stderr || res.stdout}`);
    return () => {
      try { spawnSync('cmd', ['/c', 'rmdir', aliasDir], { stdio: 'ignore' }); } catch {}
    };
  }
  fs.symlinkSync(realDir, aliasDir);
  return () => {
    try { fs.unlinkSync(aliasDir); } catch {}
  };
}

describe('Rust features.copy ! exclusion parity (#664)', () => {
  test('Rust node, flow without page, and flow with page exclude ! entries identically', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-664-rust-'));
    const env = makeIsolatedEnv(root);
    try {
      for (const [name, kind, app] of [
        ['nr', 'node', false],
        ['fr', 'flow', false],
        ['fra', 'flow', true],
      ]) {
        const proj = makeRustProject(root, name, { kind, app });
        const res = spawnSync(process.execPath, [proj.bin, 'build'], { cwd: proj.dir, env, encoding: 'utf8' });
        expect({ name, status: res.status, stderr: res.stderr.slice(-600) }).toMatchObject({ name, status: 0 });
        const baseOut = app && kind === 'flow'
          ? path.join(proj.dir, '.workspace', 'rust', '.page', 'dist', 'app', 'esm', 'copied')
          : path.join(proj.dir, '.workspace', 'rust', 'dist', 'copied');
        expect(listFiles(baseOut), name).toEqual(['assets/ok.txt']);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 300_000);

  test('Rust flow built through symlink/junction excludes ! entries cleanly', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-664-rust-alias-'));
    const env = makeIsolatedEnv(root);
    const aliasDir = path.join(root, 'alias-rust');
    let removeAlias = () => {};
    try {
      const proj = makeRustProject(root, 'real-rust', { kind: 'flow', app: false });
      removeAlias = makeAlias(proj.dir, aliasDir);
      const res = spawnSync(process.execPath, [proj.bin, 'build'], { cwd: aliasDir, env, encoding: 'utf8' });
      expect({ status: res.status, stderr: res.stderr.slice(-600) }).toMatchObject({ status: 0 });
      const outDir = path.join(proj.dir, '.workspace', 'rust', 'dist', 'copied');
      expect(listFiles(outDir)).toEqual(['assets/ok.txt']);
    } finally {
      removeAlias();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 240_000);
});
