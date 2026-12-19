import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FNODE_ENTRY = path.join(REPO_ROOT, 'src', 'fnode-cli', 'index.js');
const FNET_ENTRY = path.join(REPO_ROOT, 'src', 'fnet-cli', 'index.js');
const TEST_TIMEOUT = 60_000;

function runCli(entry, args, { cwd, env }) {
  return spawnSync(process.execPath, [entry, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 30_000,
    stdin: 'ignore',
  });
}

describe('CLI create and express without editor integration', () => {
  let tmpDir;
  let tmpHome;
  let fakeBinDir;
  let codeMarker;
  let testEnv;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-no-editor-'));
    tmpHome = path.join(tmpDir, 'home');
    fakeBinDir = path.join(tmpDir, 'bin');
    codeMarker = path.join(tmpDir, 'editor-was-invoked');

    fs.mkdirSync(tmpHome, { recursive: true });
    fs.mkdirSync(fakeBinDir, { recursive: true });

    if (process.platform !== 'win32') {
      const codeStub = path.join(fakeBinDir, 'code');
      fs.writeFileSync(
        codeStub,
        `#!/bin/sh\necho "invoked" > ${JSON.stringify(codeMarker)}\nexit 99\n`,
        { mode: 0o755 }
      );

      // Shims for `express create`, which spawns `fnode`/`fnet create ...`.
      // Append --no-build --no-git so the end-to-end test runs offline and fast.
      for (const [name, entry] of [
        ['fnode', FNODE_ENTRY],
        ['fnet', FNET_ENTRY],
      ]) {
        const shim = path.join(fakeBinDir, name);
        fs.writeFileSync(
          shim,
          `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(entry)} "$@" --no-build --no-git\n`,
          { mode: 0o755 }
        );
      }
    }

    testEnv = {
      ...process.env,
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH || ''}`,
      NO_COLOR: '1',
    };
  });

  afterAll(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('removed editor helper and project template folders do not exist', () => {
    expect(fs.existsSync(path.join(REPO_ROOT, 'src', 'utils', 'project-files.js'))).toBe(false);
    for (const cli of ['fnet', 'fnode']) {
      const entries = fs.readdirSync(path.join(REPO_ROOT, 'template', cli));
      expect(entries.filter((e) => e.startsWith('project-'))).toEqual([]);
    }
  });

  test(
    'create, project, and express --help expose no editor options or open subcommand',
    () => {
      const helpCases = [
        [FNODE_ENTRY, ['create', '--help']],
        [FNET_ENTRY, ['create', '--help']],
        [FNODE_ENTRY, ['project', '--help']],
        [FNET_ENTRY, ['project', '--help']],
        [FNODE_ENTRY, ['express', '--help']],
        [FNET_ENTRY, ['express', '--help']],
      ];

      for (const [entry, args] of helpCases) {
        const res = runCli(entry, args, { cwd: tmpDir, env: testEnv });
        expect(res.status).toBe(0);
        const out = `${res.stdout}\n${res.stderr}`;
        expect(out).not.toMatch(/--vs\b/i);
        expect(out).not.toMatch(/Open in/i);
        expect(out).not.toMatch(/\bIDE\b/);
        if (args[0] === 'express') {
          expect(out).not.toMatch(/\bopen \[project-name\]/);
        }
      }
    },
    TEST_TIMEOUT
  );

  test(
    'fnode create and fnet create scaffold only project files and never invoke code',
    () => {
      const nodeRes = runCli(
        FNODE_ENTRY,
        ['create', '--name', 'sample-node', '--no-build', '--no-git'],
        { cwd: tmpDir, env: testEnv }
      );
      expect(nodeRes.status).toBe(0);
      expect(fs.readdirSync(path.join(tmpDir, 'sample-node')).sort()).toEqual([
        '.gitignore',
        'fnet',
        'fnode.yml',
      ]);

      const flowRes = runCli(
        FNET_ENTRY,
        ['create', '--name', 'sample-flow', '--no-build', '--no-git'],
        { cwd: tmpDir, env: testEnv }
      );
      expect(flowRes.status).toBe(0);
      expect(fs.readdirSync(path.join(tmpDir, 'sample-flow')).sort()).toEqual([
        '.gitignore',
        'fnet.yml',
        'src',
      ]);

      expect(fs.existsSync(codeMarker)).toBe(false);
    },
    TEST_TIMEOUT
  );

  test(
    'fnode express and fnet express create and list projects without opening an editor',
    () => {
      if (process.platform === 'win32') return;

      const fnodeExp = runCli(
        FNODE_ENTRY,
        ['express', 'create', 'exp-node', '--runtime', 'bun', '--yes'],
        { cwd: tmpDir, env: testEnv }
      );
      expect(fnodeExp.status).toBe(0);
      expect(fnodeExp.stdout).toContain('created successfully');

      const fnetExp = runCli(
        FNET_ENTRY,
        ['express', 'create', 'exp-flow', '--yes'],
        { cwd: tmpDir, env: testEnv }
      );
      expect(fnetExp.status).toBe(0);
      expect(fnetExp.stdout).toContain('created successfully');

      const fnodeList = runCli(FNODE_ENTRY, ['express', 'list'], { cwd: tmpDir, env: testEnv });
      expect(fnodeList.status).toBe(0);
      expect(fnodeList.stdout).toContain('exp-node');

      const fnetList = runCli(FNET_ENTRY, ['express', 'list'], { cwd: tmpDir, env: testEnv });
      expect(fnetList.status).toBe(0);
      expect(fnetList.stdout).toContain('exp-flow');

      expect(fs.existsSync(codeMarker)).toBe(false);
    },
    TEST_TIMEOUT
  );
});
