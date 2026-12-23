import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import pickNpmVersions from '../src/builder/api/common/pick-npm-versions.js';

const REPO_ROOT = path.resolve(import.meta.dir, '..');

function runHelp(binName, subcmd) {
  return spawnSync(process.execPath, [path.join(REPO_ROOT, 'bin', binName), subcmd, '--help'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: process.env,
  });
}

describe('pickNpmVersions cache & build --update', () => {
  test('keeps cached version indefinitely until update: true, dedupes per build, and prints changes', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-pick-cache-')));
    try {
      let calls = 0;
      const logs = [];
      const pickV1 = async () => {
        calls++;
        return { versions: ['1.0.0'], patchRange: '^1.0.0', minorRange: '^1.0', majorRange: '^1' };
      };
      const pickV2 = async () => {
        calls++;
        return { versions: ['2.1.0'], patchRange: '^2.1.0', minorRange: '^2.1', majorRange: '^2' };
      };

      const first = await pickNpmVersions({ projectDir: dir, name: 'ms', pick: pickV1, log: (m) => logs.push(m) });
      expect(first.minorRange).toBe('^1.0');
      expect(calls).toBe(1);

      // Without update: true, cached choice stays even if picker would return v2
      const second = await pickNpmVersions({ projectDir: dir, name: 'ms', pick: pickV2, log: (m) => logs.push(m) });
      expect(second.minorRange).toBe('^1.0');
      expect(calls).toBe(1);
      expect(logs).toEqual([]);

      // With update: true, re-fetches once per build and prints change
      const updatedKeys = new Set();
      const third = await pickNpmVersions({
        projectDir: dir,
        name: 'ms',
        update: true,
        updatedKeys,
        pick: pickV2,
        log: (m) => logs.push(m),
      });
      expect(third.minorRange).toBe('^2.1');
      expect(calls).toBe(2);
      expect(logs).toEqual(['ms ^1.0 -> ^2.1']);

      // Second caller in same build with updatedKeys hits cache without re-fetching
      const fourth = await pickNpmVersions({
        projectDir: dir,
        name: 'ms',
        update: true,
        updatedKeys,
        pick: async () => {
          calls++;
          return { versions: ['3.0.0'], minorRange: '^3.0' };
        },
        log: (m) => logs.push(m),
      });
      expect(fourth.minorRange).toBe('^2.1');
      expect(calls).toBe(2);

      // Unchanged range on next --update prints nothing
      const fifth = await pickNpmVersions({
        projectDir: dir,
        name: 'ms',
        update: true,
        updatedKeys: new Set(),
        pick: pickV2,
        log: (m) => logs.push(m),
      });
      expect(fifth.minorRange).toBe('^2.1');
      expect(logs).toEqual(['ms ^1.0 -> ^2.1']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('registry failure during update: true throws and leaves previous cache intact', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-pick-fail-')));
    try {
      await pickNpmVersions({
        projectDir: dir,
        name: 'ms',
        pick: async () => ({ versions: ['1.0.0'], patchRange: '^1.0.0', minorRange: '^1.0', majorRange: '^1' }),
      });
      const cacheDir = path.join(dir, '.cache');
      const [file] = fs.readdirSync(cacheDir);
      const cacheFile = path.join(cacheDir, file);
      const before = fs.readFileSync(cacheFile, 'utf8');

      await expect(
        pickNpmVersions({
          projectDir: dir,
          name: 'ms',
          update: true,
          updatedKeys: new Set(),
          pick: async () => {
            throw new Error('registry unreachable');
          },
        })
      ).rejects.toThrow('registry unreachable');

      expect(fs.readFileSync(cacheFile, 'utf8')).toBe(before);
      expect(fs.readdirSync(cacheDir)).toEqual([file]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('build --update and project --update help text cross-reference each other without saying npm', () => {
    for (const cli of ['fnode', 'fnet']) {
      const buildHelp = runHelp(cli, 'build');
      expect(buildHelp.status).toBe(0);
      expect(buildHelp.stdout).toContain('--update');
      expect(buildHelp.stdout).toContain('Renew the chosen package versions');
      expect(buildHelp.stdout).toContain('not project --update');
      expect(buildHelp.stdout.toLowerCase()).not.toContain('npm');

      const projHelp = runHelp(cli, 'project');
      expect(projHelp.status).toBe(0);
      expect(projHelp.stdout).toContain('--update');
      expect(projHelp.stdout).toContain('not build --update');
      expect(projHelp.stdout).toContain('renews the chosen package versions');
      expect(projHelp.stdout.toLowerCase()).not.toContain('npm');
    }
  }, 60_000);

  test('Rust runCargoUpdate runs cargo update and restores Cargo.lock on failure', async () => {
    const { runCargoUpdate } = await import('../src/builder/runtimes/rust/api/run-cargo-build.js');
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-cargo-upd-')));
    try {
      const lockPath = path.join(dir, 'Cargo.lock');
      const original = '# original Cargo.lock\n';
      fs.writeFileSync(lockPath, original, 'utf8');

      const okScript = path.join(dir, 'fake-cargo-ok.js');
      const okFlag = path.join(dir, 'ran-update.txt');
      fs.writeFileSync(
        okScript,
        `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(okFlag)}, process.argv.slice(2).join(' ')); fs.writeFileSync(${JSON.stringify(lockPath)}, '# updated Cargo.lock\\n'); console.log('Updating itoa v1.0.10 -> v1.0.15');\n`,
        'utf8'
      );
      const okBin = path.join(dir, process.platform === 'win32' ? 'cargo-ok.cmd' : 'cargo-ok');
      fs.writeFileSync(
        okBin,
        process.platform === 'win32'
          ? `@echo off\r\n"${process.execPath}" "${okScript}" %*\r\n`
          : `#!/bin/sh\nexec "${process.execPath}" "${okScript}" "$@"\n`,
        'utf8'
      );
      if (process.platform !== 'win32') fs.chmodSync(okBin, 0o755);

      await runCargoUpdate({ workspaceDir: dir, inherit: false, cargoBin: okBin });
      expect(fs.readFileSync(okFlag, 'utf8')).toBe('update');
      expect(fs.readFileSync(lockPath, 'utf8')).toBe('# updated Cargo.lock\n');

      // Failure case: simulate partial write + non-zero exit -> Cargo.lock MUST be restored
      fs.writeFileSync(lockPath, original, 'utf8');
      const failScript = path.join(dir, 'fake-cargo-fail.js');
      fs.writeFileSync(
        failScript,
        `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(lockPath)}, '# corrupt\\n'); console.error('network error'); process.exit(101);\n`,
        'utf8'
      );
      const failBin = path.join(dir, process.platform === 'win32' ? 'cargo-fail.cmd' : 'cargo-fail');
      fs.writeFileSync(
        failBin,
        process.platform === 'win32'
          ? `@echo off\r\n"${process.execPath}" "${failScript}" %*\r\n`
          : `#!/bin/sh\nexec "${process.execPath}" "${failScript}" "$@"\n`,
        'utf8'
      );
      if (process.platform !== 'win32') fs.chmodSync(failBin, 0o755);

      await expect(
        runCargoUpdate({ workspaceDir: dir, inherit: false, cargoBin: failBin })
      ).rejects.toThrow('cargo update failed with exit code 101');
      expect(fs.readFileSync(lockPath, 'utf8')).toBe(original);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
