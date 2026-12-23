import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const BIN_FNODE = path.join(REPO_ROOT, 'bin', 'fnode');
const BIN_FNET = path.join(REPO_ROOT, 'bin', 'fnet');

function installFakeCli(binDir, name, sentinelFile) {
  if (process.platform === 'win32') {
    const cmdPath = path.join(binDir, `${name}.cmd`);
    fs.writeFileSync(
      cmdPath,
      `@echo off\r\necho CALLED>>"${sentinelFile}"\r\nexit /b 99\r\n`,
      'utf8'
    );
  } else {
    const shPath = path.join(binDir, name);
    fs.writeFileSync(
      shPath,
      `#!/bin/sh\necho CALLED >> "${sentinelFile}"\nexit 99\n`,
      'utf8'
    );
    fs.chmodSync(shPath, 0o755);
  }
}

describe('fnode/fnet create builds with self, not PATH (fnetai/cli#324)', () => {
  test('fnode create ignores a fake older fnode placed first on PATH', () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-324-node-')));
    try {
      const fakeBin = path.join(tmp, 'fake-bin');
      fs.mkdirSync(fakeBin, { recursive: true });
      const sentinel = path.join(tmp, 'fake-fnode-called.txt');
      installFakeCli(fakeBin, 'fnode', sentinel);

      const env = { ...process.env, PATH: `${fakeBin}${path.delimiter}${process.env.PATH || ''}` };
      const res = spawnSync(process.execPath, [BIN_FNODE, 'create', '--name', 'self-node', '--no-git'], {
        cwd: tmp,
        env,
        encoding: 'utf8',
        timeout: 120_000,
      });

      expect(res.status, res.stderr + res.stdout).toBe(0);
      expect(fs.existsSync(sentinel)).toBe(false);
      expect(fs.existsSync(path.join(tmp, 'self-node', '.workspace', 'bun', 'package.json'))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 120_000);

  test('fnet create ignores a fake older fnet placed first on PATH', () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-324-flow-')));
    try {
      const fakeBin = path.join(tmp, 'fake-bin');
      fs.mkdirSync(fakeBin, { recursive: true });
      const sentinel = path.join(tmp, 'fake-fnet-called.txt');
      installFakeCli(fakeBin, 'fnet', sentinel);

      const env = { ...process.env, PATH: `${fakeBin}${path.delimiter}${process.env.PATH || ''}` };
      const res = spawnSync(process.execPath, [BIN_FNET, 'create', '--name', 'self-flow', '--no-git'], {
        cwd: tmp,
        env,
        encoding: 'utf8',
        timeout: 120_000,
      });

      expect(res.status, res.stderr + res.stdout).toBe(0);
      expect(fs.existsSync(sentinel)).toBe(false);
      expect(fs.existsSync(path.join(tmp, 'self-flow', '.workspace', 'bun', 'package.json'))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 120_000);
});
