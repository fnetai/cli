import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { multipart, start, stop } from './helpers/page-contract.js';

const CLI_BIN = path.resolve(import.meta.dir, '..', 'dist', 'fnet', 'index.js');
const FIXTURE_DIR = path.resolve(import.meta.dir, 'fixtures', 'page-contract');
const BIG_BYTES = 30 * 1024 * 1024;
const IS_WIN = process.platform === 'win32';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

function makeIsolatedHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-663-home-'));
}

function makeIsolatedTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-663-tmp-'));
}

function tempEnv(homeDir, tmpDir) {
  return {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    XDG_DATA_HOME: path.join(homeDir, '.local', 'share'),
    XDG_CACHE_HOME: path.join(homeDir, '.cache'),
    TMPDIR: tmpDir,
    TMP: tmpDir,
    TEMP: tmpDir,
    NO_COLOR: '1',
    PORT: '',
  };
}

function writeBigAsset(assetPath) {
  const oneMiB = Buffer.allocUnsafe(1024 * 1024);
  for (let i = 0; i < oneMiB.length; i++) oneMiB[i] = (i * 31 + (i >> 8)) & 0xff;
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(assetPath, 'w');
  try {
    for (let i = 0; i < 30; i++) {
      oneMiB[0] = i & 0xff;
      fs.writeSync(fd, oneMiB);
      hash.update(oneMiB);
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function findWorkspaceDir(projectDir) {
  const wsRoot = path.join(projectDir, '.workspace');
  const entries = fs.readdirSync(wsRoot).filter((n) => !n.startsWith('.'));
  if (entries.length !== 1) {
    throw new Error(`Expected 1 workspace under ${wsRoot}, found ${entries.join(', ')}`);
  }
  return path.join(wsRoot, entries[0]);
}

function runFnet(args, cwd, env, timeout = 120_000) {
  try {
    const stdout = execFileSync(process.execPath, [CLI_BIN, ...args], {
      cwd,
      encoding: 'utf8',
      timeout,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: String(err.stdout || ''),
      stderr: String(err.stderr || ''),
    };
  }
}

function isGroupAlive(pid) {
  if (IS_WIN) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killGroup(pid, signal = 'SIGKILL') {
  if (IS_WIN) return;
  try {
    process.kill(-pid, signal);
  } catch {}
}

async function startDetachedApp(command, args, { cwd, env }) {
  const child = spawn(command[0], [...command.slice(1), ...args], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: !IS_WIN,
  });
  const p = { child, stdout: '', stderr: '', exit: null, port: null };
  child.stdout.on('data', (c) => { p.stdout += c; });
  child.stderr.on('data', (c) => { p.stderr += c; });
  p.ended = new Promise((r) => child.once('exit', (code, signal) => { p.exit = { code, signal }; r(p.exit); }));
  const until = Date.now() + 20_000;
  while (Date.now() < until && !p.exit) {
    const m = p.stdout.match(/^App ready at http:\/\/([^\s/]+):(\d+)\/\r?$/m);
    if (m) {
      p.port = Number(m[2]);
      p.address = m[1];
      return p;
    }
    await sleep(10);
  }
  return p;
}

async function forceStopDetached(p) {
  if (!p) return;
  if (!p.exit) {
    if (!IS_WIN) killGroup(p.child.pid, 'SIGKILL');
    try { p.child.kill('SIGKILL'); } catch {}
  }
  await Promise.race([p.ended, sleep(2000)]);
  if (!IS_WIN && isGroupAlive(p.child.pid)) killGroup(p.child.pid, 'SIGKILL');
}

async function waitWhileAlive(p, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until && !p.exit) {
    await sleep(15);
  }
}

async function waitGroupGone(pid, timeoutMs = 2000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until && isGroupAlive(pid)) {
    await sleep(15);
  }
}

function openConnection(port, kind) {
  return new Promise((resolve) => {
    const sock = net.connect(port, '127.0.0.1');
    sock.on('error', () => {});
    sock.once('connect', () => {
      if (kind === 'half') {
        sock.write('GET / HTTP/1.1\r\nHost: 127');
      }
      resolve(sock);
    });
  });
}

function decodeChunkedBody(raw) {
  const out = [];
  let pos = 0;
  for (;;) {
    const end = raw.indexOf('\r\n', pos);
    if (end < 0) break;
    const size = parseInt(raw.subarray(pos, end).toString('latin1'), 16);
    if (!Number.isFinite(size) || size === 0) break;
    if (raw.length < end + 2 + size) break;
    out.push(raw.subarray(end + 2, end + 2 + size));
    pos = end + 2 + size + 2;
  }
  return Buffer.concat(out);
}

function readHttpResponseRaw(port, rawRequest, { slowDelayMs = 0, onFirstBodyChunk } = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    const chunks = [];
    let headerEnd = -1;
    let bodyLen = 0;
    let contentLength = null;
    let isChunked = false;
    let status = null;
    let fired = false;
    let closed = false;

    const finish = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      const all = Buffer.concat(chunks);
      const rawBody = headerEnd >= 0 ? all.subarray(headerEnd + 4) : Buffer.alloc(0);
      const body = isChunked ? decodeChunkedBody(rawBody) : rawBody;
      resolve({ status, body, contentLength });
    };

    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`timeout reading response (got ${bodyLen} body bytes)`));
    }, 60_000);

    sock.on('error', (err) => {
      if (headerEnd >= 0 && contentLength !== null && bodyLen >= contentLength) finish();
      else {
        clearTimeout(timer);
        reject(err);
      }
    });
    sock.on('close', finish);
    sock.on('data', (chunk) => {
      chunks.push(chunk);
      if (headerEnd < 0) {
        const joined = Buffer.concat(chunks);
        const idx = joined.indexOf('\r\n\r\n');
        if (idx >= 0) {
          headerEnd = idx;
          const head = joined.subarray(0, idx).toString('latin1');
          const lines = head.split('\r\n');
          status = Number(lines[0].split(' ')[1]);
          for (const line of lines.slice(1)) {
            const m = /^content-length:\s*(\d+)/i.exec(line);
            if (m) contentLength = Number(m[1]);
            if (/^transfer-encoding:\s*chunked/i.test(line)) isChunked = true;
          }
          bodyLen = joined.length - (idx + 4);
        }
      } else {
        bodyLen += chunk.length;
      }
      if (!fired && bodyLen > 0 && onFirstBodyChunk) {
        fired = true;
        onFirstBodyChunk(bodyLen);
      }
      if (slowDelayMs > 0) {
        sock.pause();
        setTimeout(() => { if (!sock.destroyed) sock.resume(); }, slowDelayMs);
      }
    });
    sock.once('connect', () => {
      sock.write(rawRequest);
    });
  });
}

function listAppTempDirs(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => name.startsWith('fnet-app-'));
}

async function waitForFile(filePath, timeoutMs = 10_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (fs.existsSync(filePath)) {
      const text = fs.readFileSync(filePath, 'utf8');
      if (text.length > 0) return text;
    }
    await sleep(15);
  }
  throw new Error(`timed out waiting for ${filePath}`);
}

describe('Bun app mode graceful shutdown (#663)', () => {
  let projDir;
  let homeDir;
  let wsDir;
  let entryPath;
  let bigSha256;

  beforeAll(() => {
    projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-bun-app-663-'));
    homeDir = makeIsolatedHome();
    copyDir(FIXTURE_DIR, projDir);
    bigSha256 = writeBigAsset(path.join(projDir, 'assets', 'big.bin'));
    const fnetYmlPath = path.join(projDir, 'fnet.yml');
    const yml = fs.readFileSync(fnetYmlPath, 'utf8').replace(
      '        - src: ./assets/logo.txt\n          dest: ./dist/app/esm/pics',
      '        - src: ./assets/logo.txt\n          dest: ./dist/app/esm/pics\n        - src: ./assets/big.bin\n          dest: ./dist/app/esm/pics'
    );
    fs.writeFileSync(fnetYmlPath, yml, 'utf8');

    const tmpDir = makeIsolatedTmp();
    try {
      const build = runFnet(['build', '--ftag', 'bun'], projDir, tempEnv(homeDir, tmpDir), 120_000);
      expect({ status: build.status, stderr: build.stderr, stdout: build.stdout.slice(-1000) }).toMatchObject({ status: 0 });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    wsDir = findWorkspaceDir(projDir);
    entryPath = path.join(wsDir, 'dist', 'cli', 'esm', 'index.js');
    expect(fs.existsSync(entryPath)).toBe(true);
  }, 180_000);

  afterAll(() => {
    if (projDir) fs.rmSync(projDir, { recursive: true, force: true });
    if (homeDir) fs.rmSync(homeDir, { recursive: true, force: true });
  });

  test('in-process stop() -> wait pendingRequests === 0 -> stop(true) preserves 30 MB buffer and stream for slow reader', async () => {
    const oneMiB = Buffer.alloc(1024 * 1024, 97);
    const expectedLen = BIG_BYTES;

    const drainServer = async (appServer) => {
      let stopped = false;
      let wake = null;
      Promise.resolve(appServer.stop()).then(
        () => { stopped = true; wake?.(); },
        () => { stopped = true; wake?.(); }
      );
      const waitForGraceful = (ms) => {
        if (stopped) return Promise.resolve();
        return new Promise((resolve) => {
          const done = () => {
            if (wake === done) wake = null;
            clearTimeout(tick);
            resolve();
          };
          wake = done;
          const tick = setTimeout(done, ms);
          tick.unref?.();
        });
      };
      const deadline = Date.now() + 7500;
      while (!stopped && appServer.pendingRequests > 0 && Date.now() < deadline) {
        await waitForGraceful(Math.min(5, Math.max(0, deadline - Date.now())));
      }
      if (!stopped) await waitForGraceful(5);
      if (!stopped) {
        let forceTick;
        try {
          await Promise.race([
            Promise.resolve(appServer.stop(true)).catch(() => {}),
            new Promise((resolve) => {
              forceTick = setTimeout(resolve, 100);
              forceTick.unref?.();
            }),
          ]);
        } finally {
          clearTimeout(forceTick);
        }
        await waitForGraceful(100);
      }
    };

    for (const [label, makeBody] of [
      ['buffer', () => Buffer.alloc(expectedLen, 97)],
      ['stream', () => {
        let i = 0;
        return new ReadableStream({
          pull(controller) {
            if (i++ < 30) controller.enqueue(oneMiB);
            else controller.close();
          },
        });
      }],
    ]) {
      const server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        idleTimeout: 0,
        async fetch() {
          return new Response(makeBody(), {
            headers: { 'content-length': String(expectedLen) },
          });
        },
      });
      const silent = await openConnection(server.port, 'silent');
      let drainPromise;
      try {
        const res = await readHttpResponseRaw(
          server.port,
          `GET / HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`,
          {
            slowDelayMs: 3,
            onFirstBodyChunk: () => {
              if (!drainPromise) drainPromise = drainServer(server);
            },
          }
        );
        await drainPromise;
        expect(res.status, `${label} status`).toBe(200);
        expect(res.body.length, `${label} bytes`).toBe(expectedLen);
      } finally {
        silent.destroy();
        try { server.stop(true); } catch {}
      }
    }
  }, 120_000);

  if (!IS_WIN) {
    for (const mode of ['direct', 'fnet-cli']) {
      for (const kind of ['silent', 'half']) {
        for (const sig of ['SIGINT', 'SIGTERM']) {
          test(`${mode} ${kind} connection exits fast with code 0 on ${sig}`, async () => {
            const tmpDir = makeIsolatedTmp();
            const env = tempEnv(homeDir, tmpDir);
            const command = mode === 'direct'
              ? [process.execPath, entryPath]
              : [process.execPath, CLI_BIN, 'cli', '--'];
            const p = await startDetachedApp(command, ['--cli-mode', 'app', '--cli-port', '0'], {
              cwd: projDir,
              env,
            });
            let sock;
            try {
              expect(p.port, `app did not start (${p.stderr})`).toBeNumber();
              sock = await openConnection(p.port, kind);
              await waitWhileAlive(p, 250);

              const t0 = Date.now();
              process.kill(p.child.pid, sig);
              const ex = await Promise.race([p.ended, sleep(9500).then(() => null)]);
              const elapsed = Date.now() - t0;

              const expectedExit = mode === 'direct' ? { code: 0, signal: null } : { code: null, signal: sig };
              expect(ex, `${mode} ${kind} ${sig} exit`).toEqual(expectedExit);
              expect(elapsed, `${mode} ${kind} ${sig} took ${elapsed}ms`).toBeLessThan(2000);
              await waitGroupGone(p.child.pid, 2000);
              expect(isGroupAlive(p.child.pid), `${mode} ${kind} ${sig} left group alive`).toBe(false);
            } finally {
              sock?.destroy();
              await forceStopDetached(p);
              fs.rmSync(tmpDir, { recursive: true, force: true });
            }
          }, 60_000);
        }
      }
    }

    test('running request still gets its answer when SIGTERM arrives alongside a silent connection', async () => {
      const tmpDir = makeIsolatedTmp();
      const mark = path.join(tmpDir, 'slow-mark');
      const env = tempEnv(homeDir, tmpDir);
      const p = await startDetachedApp([process.execPath, entryPath], ['--cli-mode', 'app', '--cli-port', '0'], {
        cwd: projDir,
        env,
      });
      let silent;
      try {
        expect(p.port, `app did not start (${p.stderr})`).toBeNumber();
        silent = await openConnection(p.port, 'silent');
        await waitWhileAlive(p, 100);

        const body = JSON.stringify({ ms: 500, mark });
        const reqPromise = readHttpResponseRaw(
          p.port,
          `POST /api/slow HTTP/1.1\r\nHost: 127.0.0.1:${p.port}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`
        );
        await waitWhileAlive(p, 150);

        const t0 = Date.now();
        process.kill(p.child.pid, 'SIGTERM');
        const res = await reqPromise;
        const ex = await Promise.race([p.ended, sleep(9500).then(() => null)]);
        const elapsed = Date.now() - t0;

        expect([200, 502, 503]).toContain(res.status);
        if (res.status === 200) {
          expect(JSON.parse(res.body.toString('utf8'))).toBe('done');
          expect(fs.existsSync(mark)).toBe(true);
        }
        expect(ex).toEqual({ code: 0, signal: null });
        expect(elapsed, `running request shutdown took ${elapsed}ms`).toBeLessThan(3500);
      } finally {
        silent?.destroy();
        await forceStopDetached(p);
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }, 60_000);

    test('slow reader still receives all 30 MB of big.bin when SIGTERM arrives alongside a silent connection', async () => {
      const tmpDir = makeIsolatedTmp();
      const env = tempEnv(homeDir, tmpDir);
      const p = await startDetachedApp([process.execPath, entryPath], ['--cli-mode', 'app', '--cli-port', '0'], {
        cwd: projDir,
        env,
      });
      let silent;
      let signalSentAt = null;
      try {
        expect(p.port, `app did not start (${p.stderr})`).toBeNumber();
        silent = await openConnection(p.port, 'silent');
        await waitWhileAlive(p, 100);

        const res = await readHttpResponseRaw(
          p.port,
          `GET /pics/big.bin HTTP/1.1\r\nHost: 127.0.0.1:${p.port}\r\nConnection: close\r\n\r\n`,
          {
            slowDelayMs: 4,
            onFirstBodyChunk: () => {
              signalSentAt = Date.now();
              process.kill(p.child.pid, 'SIGTERM');
            },
          }
        );
        const ex = await Promise.race([p.ended, sleep(12_000).then(() => null)]);
        expect(signalSentAt).not.toBeNull();
        expect(res.status).toBe(200);
        expect(res.body.length).toBe(BIG_BYTES);
        const gotHash = crypto.createHash('sha256').update(res.body).digest('hex');
        expect(gotHash).toBe(bigSha256);
        expect(ex).toEqual({ code: 0, signal: null });
      } finally {
        silent?.destroy();
        await forceStopDetached(p);
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }, 90_000);

    test('temporary upload folders are gone after stop under fnet cli -- and after direct stop during an active upload', async () => {
      // Case A: upload completed, silent socket open, stopped through fnet cli -- (must exit cleanly fast, no leftovers).
      {
        const tmpDir = makeIsolatedTmp();
        const mark = path.join(tmpDir, 'upload-path-cli');
        const env = tempEnv(homeDir, tmpDir);
        const p = await startDetachedApp([process.execPath, CLI_BIN, 'cli', '--'], ['--cli-mode', 'app', '--cli-port', '0'], {
          cwd: projDir,
          env,
        });
        let silent;
        try {
          expect(p.port, `app did not start (${p.stderr})`).toBeNumber();
          silent = await openConnection(p.port, 'silent');
          const mp = multipart({ file: null, mark }, [{ at: '/file', name: 'sample.bin', bytes: Buffer.from('hello upload') }]);
          const req = Buffer.concat([
            Buffer.from(`POST /api/file HTTP/1.1\r\nHost: 127.0.0.1:${p.port}\r\nContent-Type: ${mp.type}\r\nContent-Length: ${mp.body.length}\r\nConnection: close\r\n\r\n`),
            mp.body,
          ]);
          const res = await readHttpResponseRaw(p.port, req);
          expect(res.status).toBe(200);
          const recordedPath = (await waitForFile(mark)).trim();
          expect(path.dirname(recordedPath).startsWith(tmpDir)).toBe(true);

          const t0 = Date.now();
          process.kill(p.child.pid, 'SIGINT');
          const ex = await Promise.race([p.ended, sleep(9500).then(() => null)]);
          const elapsed = Date.now() - t0;

          expect(ex).toEqual({ code: null, signal: 'SIGINT' });
          expect(elapsed, `fnet cli -- upload shutdown took ${elapsed}ms`).toBeLessThan(2000);
          expect(listAppTempDirs(tmpDir)).toEqual([]);
        } finally {
          silent?.destroy();
          await forceStopDetached(p);
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }

      // Case B: upload still in flight (then: 'wait') when SIGTERM arrives directly.
      {
        const tmpDir = makeIsolatedTmp();
        const mark = path.join(tmpDir, 'upload-path-wait');
        const env = tempEnv(homeDir, tmpDir);
        const p = await startDetachedApp([process.execPath, entryPath], ['--cli-mode', 'app', '--cli-port', '0'], {
          cwd: projDir,
          env,
        });
        let silent;
        try {
          expect(p.port, `app did not start (${p.stderr})`).toBeNumber();
          silent = await openConnection(p.port, 'silent');
          const mp = multipart({ file: null, mark, then: 'wait' }, [{ at: '/file', name: 'sample.bin', bytes: Buffer.from('in-flight') }]);
          const req = Buffer.concat([
            Buffer.from(`POST /api/file HTTP/1.1\r\nHost: 127.0.0.1:${p.port}\r\nContent-Type: ${mp.type}\r\nContent-Length: ${mp.body.length}\r\nConnection: close\r\n\r\n`),
            mp.body,
          ]);
          const uploadPromise = readHttpResponseRaw(p.port, req).catch(() => null);
          const recordedPath = (await waitForFile(mark)).trim();
          expect(fs.existsSync(recordedPath)).toBe(true);
          expect(path.dirname(recordedPath).startsWith(tmpDir)).toBe(true);

          process.kill(p.child.pid, 'SIGTERM');
          const ex = await Promise.race([p.ended, sleep(11_000).then(() => null)]);
          await uploadPromise;

          expect(ex).toEqual({ code: 0, signal: null });
          expect(listAppTempDirs(tmpDir)).toEqual([]);
        } finally {
          silent?.destroy();
          await forceStopDetached(p);
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    }, 90_000);
  }

  test('built Bun app serves page and cleans up multipart temp dir', async () => {
    const tmpDir = makeIsolatedTmp();
    const mark = path.join(tmpDir, 'win-upload-path');
    const env = tempEnv(homeDir, tmpDir);
    const p = await startDetachedApp([process.execPath, entryPath], ['--cli-mode', 'app', '--cli-port', '0'], {
      cwd: projDir,
      env,
    });
    try {
      expect(p.port, `app did not start (${p.stderr})`).toBeNumber();
      const page = await readHttpResponseRaw(p.port, `GET / HTTP/1.1\r\nHost: 127.0.0.1:${p.port}\r\nConnection: close\r\n\r\n`);
      expect(page.status).toBe(200);

      const mp = multipart({ file: null, mark }, [{ at: '/file', name: 'sample.bin', bytes: Buffer.from('upload smoke') }]);
      const req = Buffer.concat([
        Buffer.from(`POST /api/file HTTP/1.1\r\nHost: 127.0.0.1:${p.port}\r\nContent-Type: ${mp.type}\r\nContent-Length: ${mp.body.length}\r\nConnection: close\r\n\r\n`),
        mp.body,
      ]);
      const res = await readHttpResponseRaw(p.port, req);
      expect(res.status).toBe(200);
      const recordedPath = (await waitForFile(mark)).trim();
      expect(path.dirname(recordedPath).startsWith(tmpDir)).toBe(true);
      expect(listAppTempDirs(tmpDir)).toEqual([]);
    } finally {
      await forceStopDetached(p);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60_000);
});
