import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { multipart } from './helpers/page-contract.js';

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
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rust-663-home-'));
}

function makeIsolatedTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rust-663-tmp-'));
}

function tempEnv(homeDir, tmpDir) {
  const realHome = process.env.HOME || os.homedir();
  return {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    RUSTUP_HOME: process.env.RUSTUP_HOME || path.join(realHome, '.rustup'),
    CARGO_HOME: process.env.CARGO_HOME || path.join(realHome, '.cargo'),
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

function findRustBinary(wsDir, binName) {
  const exe = IS_WIN ? `${binName}.exe` : binName;
  for (const profile of ['debug', 'release']) {
    const candidate = path.join(wsDir, 'target', profile, exe);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  const binDir = path.join(wsDir, '.bin');
  if (fs.existsSync(binDir)) {
    for (const e of fs.readdirSync(binDir, { withFileTypes: true })) {
      if (e.isFile() && !e.name.endsWith('.fbin.json')) return path.join(binDir, e.name);
    }
  }
  throw new Error(`Could not locate Rust binary ${binName} under ${wsDir}`);
}

function runCmd(bin, args, cwd, env, timeout = 240_000) {
  try {
    const stdout = execFileSync(bin, args, {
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

async function startApp(command, args, { cwd, env }) {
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

async function forceStop(p) {
  if (!p) return;
  if (!p.exit) {
    if (!IS_WIN) {
      try { process.kill(-p.child.pid, 'SIGKILL'); } catch {}
    }
    try { p.child.kill('SIGKILL'); } catch {}
  }
  await Promise.race([p.ended, sleep(2000)]);
}

async function waitWhileAlive(p, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until && !p.exit) {
    await sleep(15);
  }
}

function openConnection(port, kind) {
  return new Promise((resolve) => {
    const sock = net.connect(port, '127.0.0.1');
    sock.on('error', () => {});
    sock.once('connect', () => {
      if (kind === 'half') sock.write('GET / HTTP/1.1\r\nHost: 127');
      resolve(sock);
    });
  });
}

function readHttpResponseRaw(port, rawRequest, { slowDelayMs = 0, onFirstBodyChunk } = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    const chunks = [];
    let headerEnd = -1;
    let bodyLen = 0;
    let contentLength = null;
    let status = null;
    let fired = false;
    let closed = false;

    const finish = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      const all = Buffer.concat(chunks);
      const body = headerEnd >= 0 ? all.subarray(headerEnd + 4) : Buffer.alloc(0);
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

describe('Rust app mode graceful shutdown parity (#663)', () => {
  let projDir;
  let homeDir;
  let binPath;
  let bigSha256;

  beforeAll(() => {
    projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rust-app-663-'));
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
    const env = tempEnv(homeDir, tmpDir);
    try {
      const build = runCmd(process.execPath, [CLI_BIN, 'build', '--ftag', 'rust'], projDir, env, 240_000);
      expect({ status: build.status, stderr: build.stderr, stdout: build.stdout.slice(-1000) }).toMatchObject({ status: 0 });
      const wsDir = findWorkspaceDir(projDir);
      try {
        binPath = findRustBinary(wsDir, 'page-contract');
      } catch {
        const cargo = runCmd('cargo', ['build', '--bin', 'page-contract'], wsDir, env, 240_000);
        expect({ status: cargo.status, stderr: cargo.stderr.slice(-2000) }).toMatchObject({ status: 0 });
        binPath = findRustBinary(wsDir, 'page-contract');
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 300_000);

  afterAll(() => {
    if (projDir) fs.rmSync(projDir, { recursive: true, force: true });
    if (homeDir) fs.rmSync(homeDir, { recursive: true, force: true });
  });

  if (!IS_WIN) {
    for (const kind of ['silent', 'half']) {
      for (const sig of ['SIGINT', 'SIGTERM']) {
        test(`direct ${kind} connection exits fast with code 0 on ${sig}`, async () => {
          const tmpDir = makeIsolatedTmp();
          const p = await startApp([binPath], ['--cli-mode', 'app', '--cli-port', '0'], {
            cwd: projDir,
            env: tempEnv(homeDir, tmpDir),
          });
          let sock;
          try {
            expect(p.port, `rust app did not start (${p.stderr})`).toBeNumber();
            sock = await openConnection(p.port, kind);
            await waitWhileAlive(p, 250);

            const t0 = Date.now();
            process.kill(p.child.pid, sig);
            const ex = await Promise.race([p.ended, sleep(5000).then(() => null)]);
            const elapsed = Date.now() - t0;

            expect(ex, `rust ${kind} ${sig} exit`).toEqual({ code: 0, signal: null });
            expect(elapsed, `rust ${kind} ${sig} took ${elapsed}ms`).toBeLessThan(1500);
          } finally {
            sock?.destroy();
            await forceStop(p);
            fs.rmSync(tmpDir, { recursive: true, force: true });
          }
        }, 60_000);
      }
    }

    test('running request still gets its answer when SIGTERM arrives alongside a silent connection', async () => {
      const tmpDir = makeIsolatedTmp();
      const mark = path.join(tmpDir, 'rust-slow-mark');
      const p = await startApp([binPath], ['--cli-mode', 'app', '--cli-port', '0'], {
        cwd: projDir,
        env: tempEnv(homeDir, tmpDir),
      });
      let silent;
      try {
        expect(p.port, `rust app did not start (${p.stderr})`).toBeNumber();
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
        const ex = await Promise.race([p.ended, sleep(5000).then(() => null)]);
        const elapsed = Date.now() - t0;

        expect([200, 502, 503]).toContain(res.status);
        if (res.status === 200) {
          expect(fs.existsSync(mark)).toBe(true);
        }
        expect(ex).toEqual({ code: 0, signal: null });
        expect(elapsed).toBeLessThan(3000);
      } finally {
        silent?.destroy();
        await forceStop(p);
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }, 60_000);

    test('slow reader still receives all 30 MB of big.bin when SIGTERM arrives alongside a silent connection', async () => {
      const tmpDir = makeIsolatedTmp();
      const p = await startApp([binPath], ['--cli-mode', 'app', '--cli-port', '0'], {
        cwd: projDir,
        env: tempEnv(homeDir, tmpDir),
      });
      let silent;
      let signalSentAt = null;
      try {
        expect(p.port, `rust app did not start (${p.stderr})`).toBeNumber();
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
        await forceStop(p);
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }, 90_000);

    test('temporary upload folders are gone after stop', async () => {
      const tmpDir = makeIsolatedTmp();
      const mark = path.join(tmpDir, 'rust-upload-mark');
      const p = await startApp([binPath], ['--cli-mode', 'app', '--cli-port', '0'], {
        cwd: projDir,
        env: tempEnv(homeDir, tmpDir),
      });
      let silent;
      try {
        expect(p.port, `rust app did not start (${p.stderr})`).toBeNumber();
        silent = await openConnection(p.port, 'silent');
        const mp = multipart({ file: null, mark }, [{ at: '/file', name: 'sample.bin', bytes: Buffer.from('hello rust upload') }]);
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
        const ex = await Promise.race([p.ended, sleep(5000).then(() => null)]);
        const elapsed = Date.now() - t0;

        expect(ex).toEqual({ code: 0, signal: null });
        expect(elapsed).toBeLessThan(1500);
        expect(listAppTempDirs(tmpDir)).toEqual([]);
      } finally {
        silent?.destroy();
        await forceStop(p);
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }, 60_000);

    test('idle keep-alive and half-body (1st and 2nd request) exit fast with code 0 on SIGTERM', async () => {
      // Idle keep-alive after an answered request.
      {
        const tmpDir = makeIsolatedTmp();
        const p = await startApp([binPath], ['--cli-mode', 'app', '--cli-port', '0'], {
          cwd: projDir,
          env: tempEnv(homeDir, tmpDir),
        });
        const sock = net.connect(p.port, '127.0.0.1');
        sock.on('error', () => {});
        try {
          await new Promise((r) => sock.once('connect', r));
          let buf = '';
          await new Promise((resolve) => {
            const onData = (d) => {
              buf += d.toString('latin1');
              if (buf.includes('\r\n\r\n')) {
                sock.off('data', onData);
                resolve();
              }
            };
            sock.on('data', onData);
            sock.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${p.port}\r\nConnection: keep-alive\r\n\r\n`);
          });
          await waitWhileAlive(p, 100);
          const t0 = Date.now();
          process.kill(p.child.pid, 'SIGTERM');
          const ex = await Promise.race([p.ended, sleep(4000).then(() => null)]);
          const elapsed = Date.now() - t0;
          expect(ex).toEqual({ code: 0, signal: null });
          expect(elapsed, `idle keep-alive took ${elapsed}ms`).toBeLessThan(1500);
        } finally {
          sock.destroy();
          await forceStop(p);
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }

      // Half-body on 1st request and on 2nd keep-alive request.
      for (const keepAliveFirst of [false, true]) {
        const tmpDir = makeIsolatedTmp();
        const p = await startApp([binPath], ['--cli-mode', 'app', '--cli-port', '0'], {
          cwd: projDir,
          env: tempEnv(homeDir, tmpDir),
        });
        const sock = net.connect(p.port, '127.0.0.1');
        sock.on('error', () => {});
        try {
          await new Promise((r) => sock.once('connect', r));
          if (keepAliveFirst) {
            let buf = '';
            await new Promise((resolve) => {
              const onData = (d) => {
                buf += d.toString('latin1');
                if (buf.includes('\r\n\r\n')) {
                  sock.off('data', onData);
                  resolve();
                }
              };
              sock.on('data', onData);
              sock.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${p.port}\r\nConnection: keep-alive\r\n\r\n`);
            });
          }
          sock.write(`POST /api/slow HTTP/1.1\r\nHost: 127.0.0.1:${p.port}\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\n{"no`);
          await waitWhileAlive(p, 150);
          const t0 = Date.now();
          process.kill(p.child.pid, 'SIGTERM');
          const ex = await Promise.race([p.ended, sleep(4000).then(() => null)]);
          const elapsed = Date.now() - t0;
          expect(ex, `half-body keepAliveFirst=${keepAliveFirst}`).toEqual({ code: 0, signal: null });
          expect(elapsed, `half-body keepAliveFirst=${keepAliveFirst} took ${elapsed}ms`).toBeLessThan(1500);
        } finally {
          sock.destroy();
          await forceStop(p);
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    }, 60_000);

    test('completely stalled reader on 30 MB big.bin still exits at the 7.5 s cap on SIGTERM', async () => {
      const tmpDir = makeIsolatedTmp();
      const p = await startApp([binPath], ['--cli-mode', 'app', '--cli-port', '0'], {
        cwd: projDir,
        env: tempEnv(homeDir, tmpDir),
      });
      const sock = net.connect(p.port, '127.0.0.1');
      sock.on('error', () => {});
      try {
        await new Promise((r) => sock.once('connect', r));
        let paused = false;
        sock.on('data', () => {
          if (!paused) {
            paused = true;
            sock.pause();
          }
        });
        sock.write(`GET /pics/big.bin HTTP/1.1\r\nHost: 127.0.0.1:${p.port}\r\nConnection: close\r\n\r\n`);
        const waitUntil = Date.now() + 5000;
        while (!paused && Date.now() < waitUntil) await sleep(15);
        expect(paused).toBe(true);

        const t0 = Date.now();
        process.kill(p.child.pid, 'SIGTERM');
        const ex = await Promise.race([p.ended, sleep(11_000).then(() => null)]);
        const elapsed = Date.now() - t0;
        expect(ex).toEqual({ code: 0, signal: null });
        expect(elapsed, `stalled reader took ${elapsed}ms`).toBeLessThan(9500);
      } finally {
        sock.destroy();
        await forceStop(p);
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }, 60_000);
  }
});
