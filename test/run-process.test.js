// Migrated from test/process-manager.test.js onto src/utils/run-process.js + @fnet/shell-flow ProcessManager (#1175 C5, #531).
import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ProcessManager } from '@fnet/shell-flow';
import { runProcess, splitArgs } from '../src/utils/run-process.js';

const IS_WIN = process.platform === 'win32';

function isAlive(pid) {
  if (!pid) return false;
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

function forceCleanup(pids) {
  for (const pid of pids) {
    if (!pid) continue;
    try {
      if (IS_WIN) process.kill(pid, 'SIGKILL');
      else {
        try { process.kill(-pid, 'SIGKILL'); } catch { process.kill(pid, 'SIGKILL'); }
      }
    } catch {
      // already gone
    }
  }
}

describe('run-process (ProcessManager / @fnet/end-tree)', () => {
  test('dispose() ends a tracked runProcess parent and its grandchild', async () => {
    const pm = new ProcessManager({ gracefulTimeout: 1000 });
    const pidFile = path.join(os.tmpdir(), `fnet-rp-pids-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
    let parentPid = null;
    let grandPid = null;
    const parentScript = `
      const fs = require('node:fs');
      const { spawn } = require('node:child_process');
      const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ parentPid: process.pid, grandPid: grand.pid }));
      setInterval(() => {}, 1000);
    `;
    try {
      const pending = runProcess(process.execPath, ['-e', parentScript], { processManager: pm });
      const deadline = Date.now() + 4000;
      while (!fs.existsSync(pidFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(fs.existsSync(pidFile)).toBe(true);
      ({ parentPid, grandPid } = JSON.parse(fs.readFileSync(pidFile, 'utf8')));
      expect(isAlive(parentPid)).toBe(true);
      expect(isAlive(grandPid)).toBe(true);

      await pm.dispose();
      await pending;
      expect(await waitUntilDead(parentPid, 4000)).toBe(true);
      expect(await waitUntilDead(grandPid, 4000)).toBe(true);
    } finally {
      forceCleanup([grandPid, parentPid]);
      try { fs.rmSync(pidFile, { force: true }); } catch {}
      await pm.dispose();
    }
  }, 30_000);

  test('grandchild trapping SIGTERM is escalated to SIGKILL on dispose()', async () => {
    const pm = new ProcessManager({ gracefulTimeout: 800 });
    const marker = `FNET_RP_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    const childCode = `
      const { spawn } = require('node:child_process');
      const grand = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], {
        stdio: 'ignore',
        windowsHide: true,
        env: { ...process.env, RP_MARKER: ${JSON.stringify(marker)} },
      });
      process.stdout.write(JSON.stringify({ parentPid: process.pid, grandPid: grand.pid }) + '\\n');
      setInterval(() => {}, 1000);
    `;
    let parentPid = null;
    let grandPid = null;
    try {
      const child = spawn(process.execPath, ['-e', childCode], {
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
      const line = await new Promise((resolve, reject) => {
        let buf = '';
        const timer = setTimeout(() => reject(new Error('Timed out reading pid JSON')), 4000);
        child.stdout.on('data', (d) => {
          buf += d.toString('utf8');
          const nl = buf.indexOf('\n');
          if (nl !== -1) {
            clearTimeout(timer);
            resolve(buf.slice(0, nl).trim());
          }
        });
      });
      ({ parentPid, grandPid } = JSON.parse(line));
      pm.track(child, { grace: 800 });

      expect(isAlive(parentPid)).toBe(true);
      expect(isAlive(grandPid)).toBe(true);

      await pm.dispose();
      expect(await waitUntilDead(parentPid, 4000)).toBe(true);
      expect(await waitUntilDead(grandPid, 4000)).toBe(true);
    } finally {
      forceCleanup([grandPid, parentPid]);
      await pm.dispose();
    }
  }, 30_000);

  test('runProcess handles clean exit, non-zero exit, and splitArgs quoting', async () => {
    const ok = await runProcess(process.execPath, ['-e', 'console.log("ok")']);
    expect(ok.code).toBe(0);
    expect(ok.stdout.trim()).toBe('ok');

    const fail = await runProcess(process.execPath, ['-e', 'process.exit(7)']);
    expect(fail.code).toBe(7);

    expect(splitArgs(`--flag="a b" 'c d' e\\ f`)).toEqual(['--flag=a b', 'c d', 'e f']);
    expect(() => splitArgs('--unclosed "abc')).toThrow(/Unclosed quote/);
  }, 15_000);
});
