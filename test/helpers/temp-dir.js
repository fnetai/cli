import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const REGISTERED_MANAGERS = new Set();
let hooksInstalled = false;

function cleanupAllRegistered() {
  for (const mgr of REGISTERED_MANAGERS) {
    mgr.cleanup();
  }
}

function installProcessHooks() {
  if (hooksInstalled) return;
  hooksInstalled = true;
  process.once('exit', () => {
    cleanupAllRegistered();
  });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, () => {
      cleanupAllRegistered();
      process.kill(process.pid, sig);
    });
  }
}

/**
 * Create a temp-directory manager that removes created directories (and optional
 * registered git worktrees) on explicit `cleanup()`, normal exit, test failure,
 * SIGINT, or SIGTERM.
 */
export function createTempDirManager() {
  installProcessHooks();
  const dirs = new Set();
  const worktrees = [];

  const cleanup = () => {
    while (worktrees.length > 0) {
      const { repoDir, dir } = worktrees.pop();
      try {
        spawnSync('git', ['worktree', 'remove', '--force', dir], {
          cwd: repoDir,
          stdio: 'ignore',
          timeout: 10_000,
        });
      } catch {}
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
      dirs.delete(dir);
    }
    for (const dir of [...dirs]) {
      dirs.delete(dir);
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  };

  const track = (dir) => {
    if (dir) dirs.add(dir);
    return dir;
  };

  const makeDir = (prefix, files = {}) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    track(dir);
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }
    return dir;
  };

  const registerWorktree = (repoDir, dir) => {
    worktrees.push({ repoDir, dir });
    track(dir);
    return dir;
  };

  const mgr = { makeDir, track, registerWorktree, cleanup };
  REGISTERED_MANAGERS.add(mgr);
  return mgr;
}

const BUSY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);

/**
 * Remove a temp directory. Windows can keep the folder of a program busy for a
 * moment after that program has exited, so a busy answer is tried again for up
 * to `timeoutMs`. Any other error, and a folder that stays busy, still throws.
 */
export function removeTempDir(dir, { timeoutMs = 10_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (!BUSY_CODES.has(error?.code) || Date.now() >= deadline) throw error;
      Bun.sleepSync(100);
    }
  }
}
