import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { renderWindowProject } from '../src/builder/common/window/render.js';
import { buildWindowToolEnv } from '../src/builder/common/window/run.js';

const CLI_BIN = path.resolve(import.meta.dir, '..', 'dist', 'fnet', 'index.js');
const HAS_WEBKITGTK =
  process.platform !== 'linux' ||
  spawnSync('pkg-config', ['--exists', 'webkit2gtk-4.1']).status === 0;

function runCmd(cmd, args, cwd, { timeout = 240_000, env = {} } = {}) {
  try {
    const stdout = execFileSync(cmd, args, {
      cwd,
      encoding: 'utf8',
      timeout,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NO_COLOR: '1', ...env },
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return { status: err.status ?? 1, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') };
  }
}

function snapshotFiles(rootDir, skipNames = new Set(['target', 'Cargo.lock', '.bin', '.page', '.window', 'fnet.yml'])) {
  const out = new Map();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skipNames.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const rel = path.relative(rootDir, full).split(path.sep).join('/');
        out.set(rel, fs.readFileSync(full));
      }
    }
  };
  walk(rootDir);
  return out;
}

describe('#642 Step 2: Rust window crate & W1 zero-byte guarantee', () => {
  test('W1: window.enabled changes zero bytes of Rust generated program sources', () => {
    const makeProj = (extraWindowYaml) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rust-win-w1-'));
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'fnet.yml'), `name: rust-win-w1
features:
  runtime:
    type: rust
  cli:
    app:
      enabled: true
${extraWindowYaml}`);
      fs.writeFileSync(path.join(dir, 'src', 'index.yml'), `main:
  steps:
    - done:
        return: ok
app:
  steps:
    - call_echo:
        call: api:echo
        args:
          msg: hi
        result: out
    - done:
        return: v::out
echo:
  params:
    - msg
  steps:
    - done:
        return: v::msg
`);
      return dir;
    };

    const dirOff = makeProj('');
    const dirOn = makeProj(`      window:
        enabled: true
        title: Rust Window
`);
    try {
      const bOff = runCmd(process.execPath, [CLI_BIN, 'build', '--mode', 'file', '--ftag', 'rust'], dirOff, { timeout: 120_000 });
      const bOn = runCmd(process.execPath, [CLI_BIN, 'build', '--mode', 'file', '--ftag', 'rust'], dirOn, { timeout: 120_000 });
      expect(bOff.status, bOff.stderr).toBe(0);
      expect(bOn.status, bOn.stderr).toBe(0);

      const wsOff = path.join(dirOff, '.workspace', fs.readdirSync(path.join(dirOff, '.workspace'))[0]);
      const wsOn = path.join(dirOn, '.workspace', fs.readdirSync(path.join(dirOn, '.workspace'))[0]);
      const snapOff = snapshotFiles(wsOff);
      const snapOn = snapshotFiles(wsOn);

      expect([...snapOn.keys()].sort()).toEqual([...snapOff.keys()].sort());
      const diffs = [];
      for (const [rel, buf] of snapOff.entries()) {
        if (!buf.equals(snapOn.get(rel))) diffs.push(rel);
      }
      expect(diffs).toEqual([]);

      // Rebuilding must preserve .window/ so Cargo target cache is not wiped.
      const sentinel = path.join(wsOn, '.window', 'sentinel.txt');
      fs.mkdirSync(path.dirname(sentinel), { recursive: true });
      fs.writeFileSync(sentinel, 'keep-me');
      const bOnAgain = runCmd(process.execPath, [CLI_BIN, 'build', '--mode', 'file', '--ftag', 'rust'], dirOn, { timeout: 120_000 });
      expect(bOnAgain.status, bOnAgain.stderr).toBe(0);
      expect(fs.existsSync(sentinel)).toBe(true);
    } finally {
      fs.rmSync(dirOff, { recursive: true, force: true });
      fs.rmSync(dirOn, { recursive: true, force: true });
    }
  }, 180_000);

  test.skipIf(!HAS_WEBKITGTK)('rendered fnet-window crate passes cargo test --locked with -Dwarnings', async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rust-win-crate-'));
    try {
      await renderWindowProject({
        atom: { doc: { name: 'crate-test', features: { cli: { app: { enabled: true, window: { enabled: true, title: 'Çalışma "Test"' } } } } } },
        projectRoot: outDir,
        outDir,
        programCmd: '/bin/sh',
        programEntry: '',
        programBundled: false,
      });

      const toolEnv = buildWindowToolEnv();
      const cargoEnv = { ...toolEnv, RUSTFLAGS: '-Dwarnings' };
      const buildRes = runCmd('cargo', ['build', '--locked'], outDir, {
        timeout: 240_000,
        env: cargoEnv,
      });
      expect(buildRes.status, `${buildRes.stdout}\n${buildRes.stderr}`).toBe(0);
      expect(buildRes.stderr).not.toContain('warning:');

      const res = runCmd('cargo', ['test', '--locked'], outDir, {
        timeout: 240_000,
        env: cargoEnv,
      });
      expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
      const expectedPassed = process.platform === 'win32' ? '8 passed' : '13 passed';
      expect(res.stdout).toContain(`test result: ok. ${expectedPassed}`);
      expect(res.stderr).not.toContain('warning:');
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }, 260_000);
});
