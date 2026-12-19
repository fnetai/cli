import { test, expect, describe } from 'bun:test';
import { spawn } from 'node:child_process';
import {
  killProcessTree,
  isProcessExiting,
  setProcessExiting,
} from '../src/utils/process-manager.js';

const PROCESS_MANAGER_URL = new URL('../src/utils/process-manager.js', import.meta.url).href;
const IS_WIN = process.platform === 'win32';

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function waitUntilDead(pid, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return !isAlive(pid);
}

function readFirstLine(stream, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for line; got: ${JSON.stringify(buf)}`)), timeoutMs);
    const onData = (chunk) => {
      buf += chunk.toString('utf8');
      const idx = buf.indexOf('\n');
      if (idx !== -1) {
        clearTimeout(timer);
        stream.off('data', onData);
        resolve(buf.slice(0, idx).trim());
      }
    };
    stream.on('data', onData);
  });
}

function waitExit(child, timeoutMs = 5000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for child exit')), timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

function forceCleanup(pids) {
  for (const pid of pids) {
    if (!pid) continue;
    try {
      if (IS_WIN) {
        process.kill(pid, 'SIGKILL');
      } else {
        try { process.kill(-pid, 'SIGKILL'); } catch { process.kill(pid, 'SIGKILL'); }
      }
    } catch {
      // already gone
    }
  }
}

describe('process-manager (process groups / taskkill)', () => {
  test('killProcessTree kills a parent and its grandchild', async () => {
    const parentScript = `
      const { spawn } = require('node:child_process');
      const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      process.stdout.write(JSON.stringify({ parentPid: process.pid, grandPid: grand.pid }) + '\\n');
      setInterval(() => {}, 1000);
    `;

    const parent = spawn(process.execPath, ['-e', parentScript], {
      detached: !IS_WIN,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let parentPid = parent.pid;
    let grandPid = null;
    try {
      const line = await readFirstLine(parent.stdout);
      const parsed = JSON.parse(line);
      parentPid = parsed.parentPid;
      grandPid = parsed.grandPid;

      expect(isAlive(parentPid)).toBe(true);
      expect(isAlive(grandPid)).toBe(true);

      await killProcessTree(parentPid, 'SIGTERM');
      await waitExit(parent);

      expect(await waitUntilDead(parentPid)).toBe(true);
      expect(await waitUntilDead(grandPid)).toBe(true);
    } finally {
      forceCleanup([grandPid, parentPid]);
    }
  }, 60_000);

  test('terminateSubprocess escalates to SIGKILL for a grandchild that traps SIGTERM and exits with 143', async () => {
    const harnessScript = `
      import { spawn } from 'node:child_process';
      import { terminateSubprocess } from ${JSON.stringify(PROCESS_MANAGER_URL)};

      const grandCode = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);";
      const parentCode = \`
        const { spawn } = require('node:child_process');
        const grand = spawn(process.execPath, ['-e', \${JSON.stringify(grandCode)}], {
          stdio: 'ignore',
          windowsHide: true,
        });
        process.stdout.write(JSON.stringify({ parentPid: process.pid, grandPid: grand.pid }) + '\\\\n');
        setInterval(() => {}, 1000);
      \`;

      const child = spawn(process.execPath, ['-e', parentCode], {
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });

      let buf = '';
      child.stdout.on('data', async (chunk) => {
        buf += chunk.toString('utf8');
        const idx = buf.indexOf('\\n');
        if (idx === -1) return;
        const line = buf.slice(0, idx).trim();
        process.stdout.write(line + '\\n');
        await terminateSubprocess(child, 'SIGTERM');
      });
    `;

    const harness = spawn(process.execPath, ['-e', harnessScript], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let parentPid = null;
    let grandPid = null;
    try {
      const line = await readFirstLine(harness.stdout);
      const parsed = JSON.parse(line);
      parentPid = parsed.parentPid;
      grandPid = parsed.grandPid;

      const { code } = await waitExit(harness, 8000);
      expect(code).toBe(143);
      expect(await waitUntilDead(parentPid)).toBe(true);
      expect(await waitUntilDead(grandPid)).toBe(true);
    } finally {
      forceCleanup([grandPid, parentPid, harness.pid]);
    }
  }, 60_000);

  test('killProcessTree falls back to direct pid when child is not detached', async () => {
    const child = spawn(process.execPath, ['-e', 'process.stdout.write("ready\\n"); setInterval(() => {}, 1000);'], {
      detached: false,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });

    try {
      expect(await readFirstLine(child.stdout)).toBe('ready');
      expect(isAlive(child.pid)).toBe(true);

      await killProcessTree(child.pid, 'SIGTERM');
      await waitExit(child);
      expect(await waitUntilDead(child.pid)).toBe(true);
    } finally {
      forceCleanup([child.pid]);
    }
  }, 60_000);

  test('killProcessTree handles already-exited and invalid pids without throwing', async () => {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    await waitExit(child);
    await waitUntilDead(child.pid);

    await expect(killProcessTree(child.pid, 'SIGTERM')).resolves.toBeUndefined();
    await expect(killProcessTree(null, 'SIGTERM')).resolves.toBeUndefined();
    await expect(killProcessTree(undefined, 'SIGTERM')).resolves.toBeUndefined();
  }, 60_000);

  test('isProcessExiting / setProcessExiting track state', () => {
    const initial = isProcessExiting();
    try {
      setProcessExiting(true);
      expect(isProcessExiting()).toBe(true);
      setProcessExiting(false);
      expect(isProcessExiting()).toBe(false);
    } finally {
      setProcessExiting(initial);
    }
  });
});
