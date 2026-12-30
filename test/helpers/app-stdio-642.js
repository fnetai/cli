import { spawn } from 'node:child_process';
import { expect } from 'bun:test';

export const KIND_HEAD = 1;
export const KIND_DATA = 2;
export const KIND_END = 3;
export const MAX_DATA = 256 * 1024;

export function encodeFrame(reqId, kind, payload = null) {
  const body = payload ? (Buffer.isBuffer(payload) ? payload : Buffer.from(payload)) : Buffer.alloc(0);
  const frame = Buffer.allocUnsafe(9 + body.length);
  frame.writeUInt32BE(reqId >>> 0, 0);
  frame.writeUInt8(kind, 4);
  frame.writeUInt32BE(body.length >>> 0, 5);
  if (body.length > 0) body.copy(frame, 9);
  return frame;
}

export function startStdioApp(cmd, args, { cwd, env, timeoutMs = 15_000 } = {}) {
  const child = spawn(cmd, args, {
    cwd,
    env: { ...process.env, NO_COLOR: '1', ...(env || {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  let rxBuf = Buffer.alloc(0);
  const waiters = new Map();
  const readyWaiters = [];
  let closed = false;
  let closeInfo = null;
  const closeWaiters = [];

  const isReady = () => /(?:^|\n)App ready(?:\r?\n|$)/.test(stderr);

  const checkReady = () => {
    if (isReady()) {
      while (readyWaiters.length) readyWaiters.shift().resolve();
    }
  };

  child.stderr.on('data', (d) => {
    stderr += d.toString('utf8');
    checkReady();
  });

  const handleFrame = (reqId, kind, payload) => {
    const entry = waiters.get(reqId);
    if (!entry) return;
    if (kind === KIND_HEAD) {
      entry.head = JSON.parse(payload.toString('utf8'));
    } else if (kind === KIND_DATA) {
      entry.chunks.push(Buffer.from(payload));
    } else if (kind === KIND_END) {
      waiters.delete(reqId);
      entry.resolve({
        status: entry.head.status,
        headers: entry.head.headers || {},
        body: entry.chunks.length === 1 ? entry.chunks[0] : Buffer.concat(entry.chunks),
      });
    }
  };

  child.stdout.on('data', (d) => {
    const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
    rxBuf = rxBuf.length === 0 ? buf : Buffer.concat([rxBuf, buf]);
    while (rxBuf.length >= 9) {
      const reqId = rxBuf.readUInt32BE(0);
      const kind = rxBuf.readUInt8(4);
      const len = rxBuf.readUInt32BE(5);
      if (rxBuf.length < 9 + len) break;
      const payload = rxBuf.subarray(9, 9 + len);
      rxBuf = rxBuf.subarray(9 + len);
      handleFrame(reqId, kind, payload);
    }
  });

  child.on('close', (code, signal) => {
    closed = true;
    closeInfo = { code, signal, stderr, trailingStdout: rxBuf.length };
    for (const w of readyWaiters.splice(0)) w.reject(new Error(`Exited before ready: code=${code} signal=${signal} stderr=${stderr}`));
    for (const entry of waiters.values()) entry.reject(new Error(`Closed before response end: code=${code} signal=${signal} stderr=${stderr}`));
    waiters.clear();
    for (const w of closeWaiters.splice(0)) w(closeInfo);
  });

  const waitReady = () => {
    if (isReady()) return Promise.resolve();
    if (closed) return Promise.reject(new Error(`Already closed: ${closeInfo.stderr}`));
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`Timed out waiting for App ready; stderr=${stderr}`)), timeoutMs);
      readyWaiters.push({
        resolve: () => { clearTimeout(t); resolve(); },
        reject: (e) => { clearTimeout(t); reject(e); },
      });
    });
  };

  const waitClose = (ms = timeoutMs) => {
    if (closed) return Promise.resolve(closeInfo);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        reject(new Error(`Timed out waiting for exit; stderr=${stderr}`));
      }, ms);
      closeWaiters.push((info) => { clearTimeout(t); resolve(info); });
    });
  };

  const sendRaw = (buf) => new Promise((resolve, reject) => {
    if (closed) { reject(new Error('stdin closed')); return; }
    child.stdin.write(buf, (err) => (err ? reject(err) : resolve()));
  });

  const beginRequest = (reqId, { method, path: reqPath, headers = {} }) => {
    let resolveP;
    let rejectP;
    const promise = new Promise((res, rej) => { resolveP = res; rejectP = rej; });
    waiters.set(reqId, { head: null, chunks: [], resolve: resolveP, reject: rejectP });
    const headBuf = Buffer.from(JSON.stringify({ method, path: reqPath, headers }), 'utf8');
    return {
      promise,
      sendHead: () => sendRaw(encodeFrame(reqId, KIND_HEAD, headBuf)),
    };
  };

  const request = async (reqId, opts, body = null) => {
    const req = beginRequest(reqId, opts);
    await req.sendHead();
    if (body && body.length > 0) {
      const b = Buffer.isBuffer(body) ? body : Buffer.from(body);
      for (let off = 0; off < b.length; off += MAX_DATA) {
        await sendRaw(encodeFrame(reqId, KIND_DATA, b.subarray(off, Math.min(off + MAX_DATA, b.length))));
      }
    }
    await sendRaw(encodeFrame(reqId, KIND_END));
    return await req.promise;
  };

  const closeStdin = () => new Promise((resolve) => {
    if (child.stdin.destroyed) { resolve(); return; }
    child.stdin.end(resolve);
  });

  return {
    child,
    getStderr: () => stderr,
    waitReady,
    waitClose,
    sendRaw,
    beginRequest,
    request,
    closeStdin,
    kill: (sig = 'SIGTERM') => child.kill(sig),
  };
}

export async function runStdioContractChecks(cmd, args, { cwd, expectOrigin = 'fnet://localhost' } = {}) {
  // 1. Asset GET & HEAD + /pics/logo.txt
  const app = startStdioApp(cmd, [...args, '--cli-mode', 'app', '--app-transport', 'stdio', '--cli-app-origin', expectOrigin], { cwd });
  try {
    await app.waitReady();
    const idx = await app.request(1, { method: 'GET', path: '/', headers: { host: 'localhost' } });
    expect(idx.status).toBe(200);
    expect(idx.body.length).toBeGreaterThan(0);

    const logo = await app.request(2, { method: 'GET', path: '/pics/logo.txt', headers: { host: 'localhost' } });
    expect(logo.status).toBe(200);

    const headIdx = await app.request(3, { method: 'HEAD', path: '/', headers: { host: 'localhost' } });
    expect(headIdx.status).toBe(200);
    expect(headIdx.body.length).toBe(0);

    // 1b. Query string in path (matches HTTP): API + asset + early asset refusal
    const apiQuery = await app.request(31, {
      method: 'POST',
      path: '/api/echo?a=1',
      headers: { host: 'localhost', origin: expectOrigin, 'content-type': 'application/json' },
    }, Buffer.from(JSON.stringify({ q: 'ok' })));
    expect(apiQuery.status).toBe(200);
    expect(JSON.parse(apiQuery.body.toString('utf8'))).toEqual({ q: 'ok' });

    const assetQuery = await app.request(32, { method: 'GET', path: '/pics/logo.txt?v=2', headers: { host: 'localhost' } });
    expect(assetQuery.status).toBe(200);
    const assetPostQuery = await app.request(33, { method: 'POST', path: '/pics/logo.txt?v=2', headers: { host: 'localhost' } });
    expect(assetPostQuery.status).toBe(405);

    // 1c. HEAD responses never include a body, even when refused
    const headRefusedEcho = await app.request(34, {
      method: 'HEAD',
      path: '/api/echo',
      headers: { host: 'localhost', origin: expectOrigin, 'content-type': 'application/json' },
    });
    expect(headRefusedEcho.status).toBe(405);
    expect(headRefusedEcho.body.length).toBe(0);

    const headRefusedNone = await app.request(35, {
      method: 'HEAD',
      path: '/api/none',
      headers: { host: 'localhost', origin: expectOrigin, 'content-type': 'application/json' },
    });
    expect(headRefusedNone.status).toBe(405);
    expect(headRefusedNone.body.length).toBe(0);

    const headMissingAsset = await app.request(36, { method: 'HEAD', path: '/missing.txt', headers: { host: 'localhost' } });
    expect(headMissingAsset.status).toBe(404);
    expect(headMissingAsset.body.length).toBe(0);

    // 2. Request ID reuse after end (reuse id 1)
    const reuse = await app.request(1, {
      method: 'POST',
      path: '/api/echo',
      headers: { host: 'localhost', origin: expectOrigin, 'content-type': 'application/json' },
    }, Buffer.from(JSON.stringify({ msg: 'reused-id' })));
    expect(reuse.status).toBe(200);
    expect(JSON.parse(reuse.body.toString('utf8'))).toEqual({ msg: 'reused-id' });

    // 3. W10 origin checks: allowed custom scheme, rejected stranger, rejected null, allowed Sec-Fetch-Site
    const okCustom = await app.request(4, {
      method: 'POST',
      path: '/api/echo',
      headers: { host: 'localhost', origin: expectOrigin, 'content-type': 'application/json' },
    }, Buffer.from(JSON.stringify({ ok: 1 })));
    expect(okCustom.status).toBe(200);

    const badOrigin = await app.request(5, {
      method: 'POST',
      path: '/api/echo',
      headers: { host: 'localhost', origin: 'https://evil.example', 'content-type': 'application/json' },
    }, Buffer.from('{}'));
    expect(badOrigin.status).toBe(403);

    const nullOrigin = await app.request(6, {
      method: 'POST',
      path: '/api/echo',
      headers: { host: 'localhost', origin: 'null', 'content-type': 'application/json' },
    }, Buffer.from('{}'));
    expect(nullOrigin.status).toBe(403);

    const badHost = await app.request(7, {
      method: 'GET',
      path: '/',
      headers: { host: 'evil.example' },
    });
    expect(badHost.status).toBe(421);

    // 4. W7 early refusal (404/405/400) discards following data without breaking stream
    const req404 = app.beginRequest(8, {
      method: 'POST',
      path: '/api/missing',
      headers: { host: 'localhost', origin: expectOrigin, 'content-type': 'application/json' },
    });
    await req404.sendHead();
    const r404 = await req404.promise;
    expect(r404.status).toBe(404);
    await app.sendRaw(encodeFrame(8, KIND_DATA, Buffer.alloc(1024, 0x41)));
    await app.sendRaw(encodeFrame(8, KIND_END));

    // 5. W7 streaming 413 on JSON > 1 MiB answers BEFORE end frame, discards rest
    const req413 = app.beginRequest(9, {
      method: 'POST',
      path: '/api/echo',
      headers: { host: 'localhost', origin: expectOrigin, 'content-type': 'application/json' },
    });
    await req413.sendHead();
    for (let i = 0; i < 5; i++) {
      await app.sendRaw(encodeFrame(9, KIND_DATA, Buffer.alloc(MAX_DATA, 0x61)));
    }
    const r413 = await req413.promise;
    expect(r413.status).toBe(413);
    await app.sendRaw(encodeFrame(9, KIND_DATA, Buffer.from('discard')));
    await app.sendRaw(encodeFrame(9, KIND_END));

    // 6. W6 concurrent requests: send head + partial data of req 10, finish req 11 in front, then finish req 10
    const req10 = app.beginRequest(10, {
      method: 'POST',
      path: '/api/echo',
      headers: { host: 'localhost', origin: expectOrigin, 'content-type': 'application/json' },
    });
    await req10.sendHead();
    await app.sendRaw(encodeFrame(10, KIND_DATA, Buffer.from('{"part":"')));
    const r11 = await app.request(11, {
      method: 'POST',
      path: '/api/echo',
      headers: { host: 'localhost', origin: expectOrigin, 'content-type': 'application/json' },
    }, Buffer.from('{"fast":true}'));
    expect(r11.status).toBe(200);
    expect(JSON.parse(r11.body.toString('utf8'))).toEqual({ fast: true });
    await app.sendRaw(encodeFrame(10, KIND_DATA, Buffer.from('slow"}')));
    await app.sendRaw(encodeFrame(10, KIND_END));
    const r10 = await req10.promise;
    expect(r10.status).toBe(200);
    expect(JSON.parse(r10.body.toString('utf8'))).toEqual({ part: 'slow' });

    // 7. W9 incomplete request (no end) dropped cleanly on EOF -> exit 0
    const dangling = app.beginRequest(12, {
      method: 'POST',
      path: '/api/echo',
      headers: { host: 'localhost', origin: expectOrigin, 'content-type': 'application/json' },
    });
    await dangling.sendHead();
    await app.sendRaw(encodeFrame(12, KIND_DATA, Buffer.from('{"never":"ends')));
    dangling.promise.catch(() => {});
    await app.closeStdin();
    const info = await app.waitClose();
    expect(info.code).toBe(0);
    expect(info.trailingStdout).toBe(0);
  } finally {
    try { app.kill('SIGKILL'); } catch {}
  }
}

export async function runOddFramingCase(cmd, args, cwd, rawBytes) {
  const app = startStdioApp(cmd, [...args, '--cli-mode', 'app', '--app-transport', 'stdio', '--cli-app-origin', 'fnet://localhost'], { cwd });
  try {
    await app.waitReady();
    await app.sendRaw(rawBytes);
    await app.closeStdin();
    return await app.waitClose();
  } finally {
    try { app.kill('SIGKILL'); } catch {}
  }
}
