// Migrated from test/process-manager.test.js onto src/utils/run-process.js + @fnet/shell-flow ProcessManager (#531).
import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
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

async function waitUntilReparented(pid, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const out = spawnSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
    if (out === '1') return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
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

  test('runProcess merges partial env with process.env', async () => {
    const res = await runProcess(
      process.execPath,
      ['-e', 'console.log(JSON.stringify({ hasPath: Boolean(process.env.PATH), custom: process.env.FNET_PARTIAL_ENV_TEST }))'],
      { env: { FNET_PARTIAL_ENV_TEST: 'ok' } }
    );
    expect(res.code).toBe(0);
    expect(JSON.parse(res.stdout.trim())).toEqual({ hasPath: true, custom: 'ok' });
  }, 15_000);

  test.skipIf(process.platform !== 'darwin')('dual-copy shared state: vendored startIn pipe is ended by @fnet/end-tree follow/endChildren', async () => {
    const { startIn } = await import('../template/common/end-tree.js');
    const { follow, endChildren } = await import('@fnet/end-tree');
    const pidFile = path.join(os.tmpdir(), `fnet-rp-dual-${Date.now()}-${Math.random().toString(16).slice(2)}.pid`);
    const mark = `dual-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    let sleepPid = null;
    let release = () => {};
    let child = null;
    try {
      child = startIn(
        mark,
        { stdio: 'ignore' },
        (opts) => spawn('/bin/sh', ['-c', '/bin/sh -c "/bin/sleep 47 </dev/null >/dev/null 2>&1 & echo \\$! > \\"$1\\"" && /bin/sleep 5', '_', pidFile], opts)
      );
      release = follow(child, { mark });

      const deadline = Date.now() + 4000;
      while ((!fs.existsSync(pidFile) || !fs.readFileSync(pidFile, 'utf8').trim()) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(fs.existsSync(pidFile)).toBe(true);
      sleepPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      expect(sleepPid).toBeGreaterThan(1);
      expect(await waitUntilReparented(sleepPid, 4000)).toBe(true);
      expect(isAlive(sleepPid)).toBe(true);

      await endChildren([child], { mark, silent: false });
      release();
      expect(await waitUntilDead(sleepPid, 4000)).toBe(true);
    } finally {
      try { release(); } catch {}
      forceCleanup([sleepPid, child?.pid]);
      try { fs.rmSync(pidFile, { force: true }); } catch {}
    }
  }, 30_000);

  test.skipIf(process.platform !== 'darwin')('bundled runProcess + ProcessManager ends fast-exit SIP grandchild on SIGTERM', async () => {
    const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-bundled-startin-')));
    const entrySrc = path.join(tmpDir, 'entry.js');
    const outDir = path.join(tmpDir, 'out');
    const pidFile = path.join(tmpDir, 'sleep.pid');
    const runProcessPath = path.resolve(import.meta.dir, '..', 'src', 'utils', 'run-process.js');
    fs.writeFileSync(
      entrySrc,
      [
        `import { ProcessManager } from '@fnet/shell-flow';`,
        `import { runProcess, setCliProcessManager } from ${JSON.stringify(runProcessPath)};`,
        `const pm = new ProcessManager({ leaves: true });`,
        `setCliProcessManager(pm);`,
        `await runProcess('/bin/sh', ['-c', '/bin/sh -c "/bin/sleep 47 </dev/null >/dev/null 2>&1 & echo \\\\$! > \\\\"$1\\\\"" && /bin/sleep 5', '_', ${JSON.stringify(pidFile)}]);`,
        '',
      ].join('\n'),
      'utf8'
    );
    let proc = null;
    let sleepPid = null;
    try {
      const built = await Bun.build({
        entrypoints: [entrySrc],
        outdir: outDir,
        target: 'bun',
        format: 'esm',
        minify: true,
        external: ['@fnet/end-tree', '@fnet/shell-flow'],
      });
      expect(built.success, built.logs.map((l) => l.message || String(l)).join('\n')).toBe(true);
      const bundleEntry = path.join(outDir, 'entry.js');
      proc = spawn(process.execPath, [bundleEntry], {
        cwd: path.resolve(import.meta.dir, '..'),
        stdio: 'ignore',
      });
      const exited = new Promise((resolve) => proc.once('exit', () => resolve()));

      const deadline = Date.now() + 8000;
      while ((!fs.existsSync(pidFile) || !fs.readFileSync(pidFile, 'utf8').trim()) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(fs.existsSync(pidFile)).toBe(true);
      sleepPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      expect(sleepPid).toBeGreaterThan(1);
      expect(await waitUntilReparented(sleepPid, 4000)).toBe(true);
      expect(isAlive(sleepPid)).toBe(true);

      proc.kill('SIGTERM');
      await exited;
      expect(await waitUntilDead(sleepPid, 4000)).toBe(true);
    } finally {
      forceCleanup([sleepPid, proc?.pid]);
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }, 30_000);
});
