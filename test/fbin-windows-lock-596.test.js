import { describe, test, expect } from 'bun:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createBinDirectoryStructure } from '../src/utils/bin-system.js';
import { withRegistry } from '../src/utils/fbin/registry.js';
import { replaceWith } from '../src/utils/fbin/install.js';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FBIN_BIN = path.join(REPO_ROOT, 'bin', 'fbin');
const REGISTRY_MODULE = path.join(REPO_ROOT, 'src', 'utils', 'fbin', 'registry.js');
const EXE = process.platform === 'win32' ? '.exe' : '';

function makeFsError(code, message = code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

async function withTempHome(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbin-596-'));
  const origHome = process.env.HOME;
  const origUserProfile = process.env.USERPROFILE;
  try {
    process.env.HOME = dir;
    process.env.USERPROFILE = dir;
    return await fn(dir);
  } finally {
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    if (origUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = origUserProfile;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function runChild(args, { cwd = REPO_ROOT, env, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: timedOut ? 124 : code, stdout, stderr, timedOut });
    });
  });
}

function startLockHolder(lockPath, env) {
  const script = [
    "import { Database } from 'bun:sqlite';",
    `globalThis.__db = new Database(${JSON.stringify(lockPath)}, { create: true });`,
    "globalThis.__db.exec('BEGIN EXCLUSIVE');",
    "console.log('LOCKED');",
    "setInterval(() => { if (!globalThis.__db.inTransaction) process.exit(2); }, 1000);",
  ].join(' ');
  const child = spawn(process.execPath, ['-e', script], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  const ready = new Promise((resolve, reject) => {
    let stdout = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`lock holder did not report LOCKED within 15s: ${stderr}`));
    }, 15_000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      if (stdout.includes('LOCKED')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (!stdout.includes('LOCKED')) {
        reject(new Error(`lock holder exited ${code} before locking: ${stderr}`));
      }
    });
  });
  const waitExit = () => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, 10_000);
    child.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  return { child, ready, waitExit };
}

describe('fbin SQLite registry lock and first-install rename retries (#596)', () => {
  test('16 concurrent fbin install processes from an empty home keep every binary and record', async () => {
    await withTempHome(async (home) => {
      const dummySrc = path.join(home, `src-tool${EXE}`);
      fs.writeFileSync(dummySrc, 'fake-binary');
      const isolatedHome = path.join(home, 'empty-home');
      fs.mkdirSync(isolatedHome, { recursive: true });
      const env = { ...process.env, HOME: isolatedHome, USERPROFILE: isolatedHome };

      const count = 16;
      const results = await Promise.all(
        Array.from({ length: count }, (_, i) =>
          runChild([FBIN_BIN, 'install', dummySrc, '--force', '--name', `tool${i}`], {
            env,
            timeoutMs: 60_000,
          })
        )
      );

      const okCount = results.filter((r) => r.code === 0).length;
      const failures = results.filter((r) => r.code !== 0).map((r) => ({ code: r.code, out: `${r.stdout}${r.stderr}`.trim() }));
      expect(okCount, JSON.stringify(failures)).toBe(count);

      const regFile = path.join(isolatedHome, '.fnet', 'metadata', 'binaries.json');
      const reg = JSON.parse(fs.readFileSync(regFile, 'utf8'));
      const keys = Object.keys(reg.binaries);
      expect(keys.length).toBe(okCount);
      for (let i = 0; i < count; i += 1) {
        const name = `tool${i}${EXE}`;
        expect(reg.binaries[name]).toBeDefined();
        expect(fs.existsSync(path.join(isolatedHome, '.fnet', 'bin', name))).toBe(true);
      }
    });
  }, 120_000);

  test('16 concurrent withRegistry processes lose zero records across 3 rounds', async () => {
    const workerScript = [
      `import { withRegistry } from ${JSON.stringify(REGISTRY_MODULE)};`,
      'const key = process.argv[1];',
      'await withRegistry(async (registry) => {',
      '  await Promise.resolve();',
      '  registry.binaries[key] = { path: `/bin/${key}` };',
      '});',
    ].join('\n');

    await withTempHome(async (base) => {
      const count = 16;
      for (let round = 1; round <= 3; round += 1) {
        const roundHome = path.join(base, `round-${round}`);
        fs.mkdirSync(roundHome, { recursive: true });
        const env = { ...process.env, HOME: roundHome, USERPROFILE: roundHome };

        const results = await Promise.all(
          Array.from({ length: count }, (_, i) =>
            runChild(['-e', workerScript, `worker-${i}`], { env, timeoutMs: 60_000 })
          )
        );
        const okCount = results.filter((r) => r.code === 0).length;
        const failures = results.filter((r) => r.code !== 0).map((r) => ({ code: r.code, out: `${r.stdout}${r.stderr}`.trim() }));
        expect(okCount, `round ${round}: ${JSON.stringify(failures)}`).toBe(count);

        const regFile = path.join(roundHome, '.fnet', 'metadata', 'binaries.json');
        const reg = JSON.parse(fs.readFileSync(regFile, 'utf8'));
        expect(Object.keys(reg.binaries).length).toBe(okCount);
        for (let i = 0; i < count; i += 1) {
          expect(reg.binaries[`worker-${i}`]).toEqual({ path: `/bin/worker-${i}` });
        }
      }
    });
  }, 120_000);

  test('createBinDirectoryStructure does not create or overwrite binaries.json', async () => {
    await withTempHome(async (home) => {
      const binDir = path.join(home, '.fnet', 'bin');
      const metaDir = path.join(home, '.fnet', 'metadata');
      const regFile = path.join(metaDir, 'binaries.json');

      await createBinDirectoryStructure();
      expect(fs.existsSync(binDir)).toBe(true);
      expect(fs.existsSync(metaDir)).toBe(true);
      expect(fs.existsSync(regFile)).toBe(false);

      await withRegistry((registry) => {
        registry.binaries.kept = { path: path.join(binDir, 'kept') };
      });
      expect(JSON.parse(fs.readFileSync(regFile, 'utf8')).binaries.kept).toEqual({
        path: path.join(binDir, 'kept'),
      });

      await createBinDirectoryStructure();
      expect(JSON.parse(fs.readFileSync(regFile, 'utf8')).binaries.kept).toEqual({
        path: path.join(binDir, 'kept'),
      });
    });
  });

  test('SIGKILL lock holder releases SQLite lock immediately and timeout error omits remove advice', async () => {
    await withTempHome(async (home) => {
      const metaDir = path.join(home, '.fnet', 'metadata');
      fs.mkdirSync(metaDir, { recursive: true });
      const lockPath = path.join(metaDir, 'binaries.json.lockdb');
      const env = { ...process.env, HOME: home, USERPROFILE: home };
      const holder = startLockHolder(lockPath, env);
      try {
        await holder.ready;

        let timeoutError = null;
        try {
          await withRegistry(() => 'never', { timeoutMs: 250 });
        } catch (err) {
          timeoutError = err;
        }
        expect(timeoutError).not.toBeNull();
        expect(timeoutError.message).toMatch(/in use by another fbin/);
        expect(timeoutError.message).not.toMatch(/remove that file/i);
      } finally {
        holder.child.kill('SIGKILL');
        await holder.waitExit();
      }

      const started = Date.now();
      const result = await withRegistry((registry) => {
        registry.binaries.afterkill = { path: '/afterkill' };
        return 'acquired';
      }, { timeoutMs: 10_000 });
      expect(result).toBe('acquired');
      expect(Date.now() - started).toBeLessThan(10_000);
      const reg = JSON.parse(fs.readFileSync(path.join(metaDir, 'binaries.json'), 'utf8'));
      expect(reg.binaries.afterkill).toEqual({ path: '/afterkill' });
    });
  }, 60_000);

  test('withRegistry throws non-busy filesystem error immediately without waiting timeoutMs', async () => {
    await withTempHome(async (home) => {
      // A regular file where .fnet/metadata directory must be created fails immediately on POSIX
      // and Windows (including under root inside Linux containers).
      const fnetDir = path.join(home, '.fnet');
      fs.mkdirSync(fnetDir, { recursive: true });
      fs.writeFileSync(path.join(fnetDir, 'metadata'), 'not-a-directory');

      const started = Date.now();
      let err = null;
      try {
        await withRegistry(() => 'never', { timeoutMs: 30_000 });
      } catch (e) {
        err = e;
      }
      expect(err).not.toBeNull();
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(err.message).not.toMatch(/in use by another fbin/);
    });
  });

  test('replaceWith on win32 retries missing target without moving anything aside', () => {
    for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
      const renames = [];
      let waits = 0;
      let calls = 0;
      const fakeFs = {
        existsSync: () => false,
        renameSync(from, to) {
          renames.push([from, to]);
          calls += 1;
          if (calls <= 3) throw makeFsError(code);
        },
      };
      replaceWith('C:\\bin\\.app.tmp', 'C:\\bin\\app.exe', 'app.exe', {
        fs: fakeFs,
        platform: 'win32',
        wait: () => { waits += 1; },
      });
      // Initial attempt + 2 failed retries + 1 success (all targeting temporary -> target, never aside)
      expect(renames.every(([from, to]) => from === 'C:\\bin\\.app.tmp' && to === 'C:\\bin\\app.exe')).toBe(true);
      expect(calls).toBe(4);
      expect(waits).toBe(2);
    }
  });

  test('replaceWith on win32 moves existing target aside when rename hits busy error', () => {
    const renames = [];
    const fakeFs = {
      existsSync: (p) => p === 'C:\\bin\\app.exe',
      renameSync(from, to) {
        renames.push([from, to]);
        if (renames.length === 1) throw makeFsError('EPERM');
      },
    };
    replaceWith('C:\\bin\\.app.tmp', 'C:\\bin\\app.exe', 'app.exe', {
      fs: fakeFs,
      platform: 'win32',
      wait: () => {},
    });
    expect(renames).toHaveLength(3);
    expect(renames[0]).toEqual(['C:\\bin\\.app.tmp', 'C:\\bin\\app.exe']);
    expect(renames[1][0]).toBe('C:\\bin\\app.exe');
    expect(renames[1][1]).toContain('.fbin-aside.app.exe.');
    expect(renames[2]).toEqual(['C:\\bin\\.app.tmp', 'C:\\bin\\app.exe']);
  });

  test('replaceWith on non-Windows throws EPERM immediately', () => {
    let calls = 0;
    const fakeFs = {
      existsSync: () => false,
      renameSync() {
        calls += 1;
        throw makeFsError('EPERM');
      },
    };
    expect(() => replaceWith('/bin/.app.tmp', '/bin/app', 'app', {
      fs: fakeFs,
      platform: 'darwin',
      wait: () => {},
    })).toThrow('EPERM');
    expect(calls).toBe(1);
  });
});
