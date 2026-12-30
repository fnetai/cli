import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FNET_CLI = path.resolve(import.meta.dir, '..', 'dist', 'fnet', 'index.js');
const FNODE_CLI = path.resolve(import.meta.dir, '..', 'dist', 'fnode', 'index.js');

function runCli(cli, args, cwd, timeout = 240_000) {
  const res = Bun.spawnSync([process.execPath, cli, ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, NO_COLOR: '1' },
  });
  return {
    status: res.exitCode,
    stdout: res.stdout.toString('utf8'),
    stderr: res.stderr.toString('utf8'),
  };
}

function seedCopyAssets(dir) {
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'assets', 'keep.txt'), 'kept\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'assets', 'drop.txt'), 'dropped\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'assets', '.hidden'), 'secret-dot\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'assets', 'one.dat'), 'renamed-data\n', 'utf8');
}

function findWorkspaceDir(projectDir) {
  const wsRoot = path.join(projectDir, '.workspace');
  const entries = fs.readdirSync(wsRoot).filter((n) => !n.startsWith('.'));
  return path.join(wsRoot, entries[0]);
}

describe('features.copy on Rust (#639)', () => {
  test('Rust fnode copies literal, glob, ! negation, dot, and rename into workspace and warns on missing/transform', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rust-copy-node-'));
    try {
      seedCopyAssets(dir);
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'src', 'index.rs'),
        'use serde_json::{json, Value};\npub fn default(_input: Value) -> Result<Value, Box<dyn std::error::Error>> { Ok(json!({"ok": true})) }\n',
        'utf8'
      );
      fs.writeFileSync(
        path.join(dir, 'fnode.yml'),
        [
          'name: rust-copy-node',
          'features:',
          '  runtime:',
          '    type: rust',
          '  cli: false',
          '  copy:',
          '    enabled: true',
          '    options:',
          '      targets:',
          '        - src:',
          '            - assets/*.txt',
          '            - "!assets/drop.txt"',
          '          dest: out/txt',
          '        - src: assets/.*',
          '          dest: out/dot',
          '          dot: true',
          '        - src: assets/one.dat',
          '          dest: out/renamed',
          '          rename: two.dat',
          '          transform: noop',
          '        - src: assets/missing.nope',
          '          dest: out/miss',
          '',
        ].join('\n'),
        'utf8'
      );

      const r = runCli(FNODE_CLI, ['build'], dir);
      const out = r.stdout + r.stderr;
      expect({ status: r.status, out }).toMatchObject({ status: 0 });
      expect(out).toContain('Warning: copy: nothing is at assets/missing.nope');
      expect(out).toContain('Warning: copy: "transform" of a target is not applied by the rust runtime');

      const ws = findWorkspaceDir(dir);
      expect(fs.readFileSync(path.join(ws, 'out/txt/keep.txt'), 'utf8')).toBe('kept\n');
      expect(fs.existsSync(path.join(ws, 'out/txt/drop.txt'))).toBe(false);
      expect(fs.readFileSync(path.join(ws, 'out/dot/.hidden'), 'utf8')).toBe('secret-dot\n');
      expect(fs.readFileSync(path.join(ws, 'out/renamed/two.dat'), 'utf8')).toBe('renamed-data\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 240_000);

  test('Rust fnet copies targets into workspace during build', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rust-copy-flow-'));
    try {
      seedCopyAssets(dir);
      fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'fnet', 'flows.yaml'),
        'main:\n  steps:\n    - ok:\n        return: true\n',
        'utf8'
      );
      fs.writeFileSync(
        path.join(dir, 'fnet.yml'),
        [
          'name: rust-copy-flow',
          'features:',
          '  runtime:',
          '    type: rust',
          '  cli: false',
          '  copy:',
          '    enabled: true',
          '    options:',
          '      targets:',
          '        - src: assets/keep.txt',
          '          dest: dist/assets',
          '',
        ].join('\n'),
        'utf8'
      );

      const r = runCli(FNET_CLI, ['build'], dir);
      expect({ status: r.status, out: r.stdout + r.stderr }).toMatchObject({ status: 0 });
      const ws = findWorkspaceDir(dir);
      expect(fs.readFileSync(path.join(ws, 'dist/assets/keep.txt'), 'utf8')).toBe('kept\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 240_000);
});
