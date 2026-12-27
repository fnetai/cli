import { describe, test, expect, afterAll } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(REPO_ROOT, 'src', 'fnet-cli', 'index.js');

const hasCargo = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;
const CLEANUP_TIMEOUT_MS = 180_000;
const target = resolveTestCargoTargetDir('fnet-rust-max-body-277-');
const tmpDirs = [];
const liveProcs = [];

function makeProject(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rust-mb-'));
  tmpDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

function startServer(bin, args, readyRe, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, args, {
      env: { ...process.env, NO_COLOR: '1', ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    liveProcs.push(proc);
    let out = '';
    let err = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`Rust server startup timeout.\nstdout:\n${out}\nstderr:\n${err}`));
    }, 15_000);
    const check = () => {
      const m = readyRe.exec(out);
      if (m && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve({
          proc,
          port: Number(m[1]),
          getLogs: () => `${out}\n${err}`,
          stop: () =>
            new Promise((done) => {
              if (proc.exitCode !== null || proc.signalCode !== null) return done();
              const killTimer = setTimeout(() => {
                try {
                  if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
                } catch {}
              }, 3000);
              killTimer.unref?.();
              proc.once('exit', () => {
                clearTimeout(killTimer);
                done();
              });
              try {
                proc.kill('SIGTERM');
              } catch {
                clearTimeout(killTimer);
                done();
              }
            }),
        });
      }
    };
    proc.stdout.on('data', (c) => {
      out += c.toString();
      check();
    });
    proc.stderr.on('data', (c) => {
      err += c.toString();
    });
    proc.once('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Rust server exited early (${code}).\nstdout:\n${out}\nstderr:\n${err}`));
      }
    });
  });
}

function rawHttpRequest({ port, method = 'POST', urlPath, headers = {}, body = '', chunked = false }) {
  return new Promise((resolve, reject) => {
    const reqHeaders = { ...headers };
    if (!chunked) reqHeaders['Content-Length'] = String(Buffer.byteLength(body));
    else reqHeaders['Transfer-Encoding'] = 'chunked';
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers: reqHeaders }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function streamOversizedRequest({ port, urlPath, totalBytes, headers = {} }) {
  return new Promise((resolve, reject) => {
    const chunk = Buffer.alloc(64 * 1024, 'x');
    chunk[0] = 123;
    let sent = 0;
    let settled = false;
    let resp = null;
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: urlPath,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(totalBytes),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resp = { status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') };
          if (!settled) {
            settled = true;
            resolve(resp);
          }
        });
      }
    );
    let gotHeaders = false;
    let failedReq = null;
    req.on('error', (err) => {
      if (resp && !settled) {
        settled = true;
        resolve(resp);
        return;
      }
      // On 413 + Connection: close, a streaming writer legitimately sees EPIPE/ECONNRESET
      // while reading the server's 413 response; stop writing and wait for the response.
      if (err && (err.code === 'EPIPE' || err.code === 'ECONNRESET' || err.code === 'ECONNABORTED')) {
        failedReq = err;
        sent = totalBytes;
        if (!gotHeaders) {
          setTimeout(() => {
            if (!settled) {
              settled = true;
              reject(failedReq);
            }
          }, 2000).unref?.();
        }
        return;
      }
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    req.on('response', () => { gotHeaders = true; });
    const pump = () => {
      if (settled) return;
      while (sent < totalBytes) {
        const n = Math.min(chunk.length, totalBytes - sent);
        sent += n;
        const ok = req.write(n === chunk.length ? chunk : chunk.subarray(0, n));
        if (!ok) {
          req.once('drain', pump);
          return;
        }
      }
      req.end();
    };
    pump();
  });
}

function makeExactJson(exactBytes, base = { msg: '' }) {
  const raw = JSON.stringify(base);
  const pad = exactBytes - Buffer.byteLength(raw);
  return JSON.stringify({ ...base, msg: 'a'.repeat(pad) });
}

function wsSendAndExpectClose(url, message, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let gotMsg = null;
    const timer = setTimeout(() => {
      try { ws.close(); } catch {}
      reject(new Error(`WebSocket timeout for ${url}`));
    }, timeoutMs);
    ws.onopen = () => ws.send(message);
    ws.onmessage = (ev) => {
      gotMsg = String(ev.data);
      clearTimeout(timer);
      ws.close();
      resolve({ closed: false, data: gotMsg });
    };
    ws.onclose = (ev) => {
      if (gotMsg !== null) return;
      clearTimeout(timer);
      resolve({ closed: true, code: ev.code, reason: ev.reason });
    };
    ws.onerror = () => {};
  });
}

afterAll(() => {
  for (const proc of liveProcs) {
    try {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    } catch {}
  }
  target.cleanup();
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}, CLEANUP_TIMEOUT_MS);

describe.skipIf(!hasCargo)('Server request/message body limits (#277, Rust)', () => {
  test('single all-modes Rust flow compiles under -D warnings and enforces limits across all 5 server modes', async () => {
    const dir = makeProject({
      'fnet.yml': `name: srv-limit-rust\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    port: 4123\n    host: 127.0.0.1\n    max_body: 2kb\n    http:\n      enabled: true\n    webhook:\n      enabled: true\n    websocket:\n      enabled: true\n    mcp:\n      enabled: true\n      http: true\n      ws: true\n    a2a:\n      enabled: true\n`,
      'fnet/flows.yaml': `main:\n  tool:\n    name: echo\n    description: Echo size\n  skill:\n    name: Echo\n    description: Echo size\n  params:\n    - msg: ""\n  steps:\n    - done:\n        return:\n          msg: v::msg\n`,
    });
    const build = spawnSync(process.execPath, [FNET_CLI, 'build'], {
      cwd: dir,
      env: {
        ...process.env,
        CARGO_TARGET_DIR: target.dir,
        RUSTFLAGS: `${process.env.RUSTFLAGS || ''} -D warnings`.trim(),
        NO_COLOR: '1',
      },
      encoding: 'utf8',
      timeout: 300_000,
    });
    if (build.status !== 0) {
      throw new Error(`Rust build failed (exit ${build.status}):\n${build.stdout}\n${build.stderr}`);
    }
    const exe = process.platform === 'win32' ? 'srv-limit-rust.exe' : 'srv-limit-rust';
    const bin = path.join(target.dir, 'release', exe);
    expect(fs.existsSync(bin)).toBe(true);

    // --help prints configured defaults + invalid flag exits 1 before listening
    const help = spawnSync(bin, ['--help'], { encoding: 'utf8', timeout: 30_000 });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('--cli-max-body');
    expect(help.stdout).toContain('default: 4123');
    expect(help.stdout).toContain('default: 127.0.0.1');
    expect(help.stdout).toContain('default: 2kb');

    for (const bad of ['0', '-1', '1.5mb', '9tb', 'nope']) {
      const r = spawnSync(bin, ['--cli-mode', 'http', '--cli-port', '0', '--cli-max-body', bad], { encoding: 'utf8', timeout: 30_000 });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('--cli-max-body');
    }
    const emptyFlag = spawnSync(bin, ['--cli-mode', 'http', '--cli-port', '0', '--cli-max-body='], { encoding: 'utf8', timeout: 30_000 });
    expect(emptyFlag.status).toBe(1);
    expect(emptyFlag.stderr).toContain('--cli-max-body');

    // 1. Baked-in cli.max_body: 2kb on HTTP
    const http2k = await startServer(bin, ['--cli-mode', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0'], /HTTP server started on port (\d+)/);
    try {
      expect((await rawHttpRequest({ port: http2k.port, urlPath: '/srv-limit-rust', headers: { 'Content-Type': 'application/json' }, body: makeExactJson(2048) })).status).toBe(200);
      const rBad = await rawHttpRequest({ port: http2k.port, urlPath: '/srv-limit-rust', headers: { 'Content-Type': 'application/json' }, body: makeExactJson(2049) });
      expect(rBad.status).toBe(413);
      expect(JSON.parse(rBad.text)).toEqual({ error: 'Payload Too Large: Request body must not exceed 2048 bytes' });
      expect((await rawHttpRequest({ port: http2k.port, urlPath: '/srv-limit-rust', headers: { 'Content-Type': 'application/json' }, body: makeExactJson(2049), chunked: true })).status).toBe(413);
    } finally {
      await http2k.stop();
    }

    // 2. Webhook: --cli-max-body 1kb overrides 2kb, 413 fires BEFORE HMAC 401
    const secret = 'wh-secret';
    const wh = await startServer(bin, ['--cli-mode', 'webhook', '--cli-host', '127.0.0.1', '--cli-port', '0', '--cli-max-body', '1kb'], /Webhook server started on port (\d+)/, { WEBHOOK_SECRET: secret });
    try {
      const ok1024 = makeExactJson(1024);
      const sigOk = `sha256=${crypto.createHmac('sha256', secret).update(ok1024).digest('hex')}`;
      expect((await rawHttpRequest({ port: wh.port, urlPath: '/webhook', headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': sigOk }, body: ok1024 })).status).toBe(200);
      expect((await rawHttpRequest({ port: wh.port, urlPath: '/webhook', headers: { 'Content-Type': 'application/json' }, body: makeExactJson(1025) })).status).toBe(413);
    } finally {
      await wh.stop();
    }

    // 3. WebSocket close code 1009 (1kb)
    const wsSrv = await startServer(bin, ['--cli-mode', 'websocket', '--cli-host', '127.0.0.1', '--cli-port', '0', '--cli-max-body', '1kb'], /WebSocket server started on port (\d+)/);
    try {
      expect((await wsSendAndExpectClose(`ws://127.0.0.1:${wsSrv.port}`, makeExactJson(1024))).closed).toBe(false);
      const bigRes = await wsSendAndExpectClose(`ws://127.0.0.1:${wsSrv.port}`, makeExactJson(1025));
      expect(bigRes.closed).toBe(true);
      expect(bigRes.code).toBe(1009);
    } finally {
      await wsSrv.stop();
    }

    // 4. MCP HTTP (/mcp, /mcp/input, /mcp/ws)
    const mcp = await startServer(bin, ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0', '--cli-max-body', '1kb'], /Listening on 127\.0\.0\.1:(\d+)/);
    try {
      const badOrigin = await rawHttpRequest({
        port: mcp.port,
        urlPath: '/mcp',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Origin: 'https://evil.example' },
        body: makeExactJson(2048),
      });
      expect(badOrigin.status).toBe(403);

      const mcp413 = await rawHttpRequest({
        port: mcp.port,
        urlPath: '/mcp',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: makeExactJson(1025),
      });
      expect(mcp413.status).toBe(413);
      expect(JSON.parse(mcp413.text)).toEqual({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: 'Payload Too Large: Request body must not exceed 1024 bytes' },
      });

      expect((await rawHttpRequest({ port: mcp.port, urlPath: '/mcp/input', headers: { 'Content-Type': 'application/json' }, body: makeExactJson(1024) })).status).toBe(200);
      expect((await rawHttpRequest({ port: mcp.port, urlPath: '/mcp/input', headers: { 'Content-Type': 'application/json' }, body: makeExactJson(1025) })).status).toBe(413);

      expect((await wsSendAndExpectClose(`ws://127.0.0.1:${mcp.port}/mcp/ws`, makeExactJson(1024))).closed).toBe(false);
      const mcpWsBig = await wsSendAndExpectClose(`ws://127.0.0.1:${mcp.port}/mcp/ws`, makeExactJson(1025));
      expect(mcpWsBig.closed).toBe(true);
      expect(mcpWsBig.code).toBe(1009);
    } finally {
      await mcp.stop();
    }

    // 5. A2A
    const a2a = await startServer(bin, ['--cli-mode', 'a2a', '--cli-host', '127.0.0.1', '--cli-port', '0', '--cli-max-body', '1kb'], /A2A endpoint \(JSON-RPC\): http:\/\/127\.0\.0\.1:(\d+)\/a2a/);
    try {
      const badOrigin = await rawHttpRequest({
        port: a2a.port,
        urlPath: '/a2a',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: makeExactJson(2048),
      });
      expect(badOrigin.status).toBe(403);

      const a2a413 = await rawHttpRequest({
        port: a2a.port,
        urlPath: '/a2a',
        headers: { 'Content-Type': 'application/json' },
        body: makeExactJson(1025),
      });
      expect(a2a413.status).toBe(413);
      expect(JSON.parse(a2a413.text)).toEqual({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: 'Payload Too Large: Request body must not exceed 1024 bytes' },
      });
    } finally {
      await a2a.stop();
    }

    // 6. 200 MB streaming client vs 1 MB limit on Rust HTTP & MCP
    const TWO_HUNDRED_MB = 200 * 1024 * 1024;
    const http1m = await startServer(bin, ['--cli-mode', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0', '--cli-max-body', '1mb'], /HTTP server started on port (\d+)/);
    try {
      const bigResp = await streamOversizedRequest({ port: http1m.port, urlPath: '/srv-limit-rust', totalBytes: TWO_HUNDRED_MB });
      expect(bigResp.status).toBe(413);
      expect(bigResp.text).toContain('1048576');
      const nextOk = await rawHttpRequest({ port: http1m.port, urlPath: '/srv-limit-rust', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ msg: 'after' }) });
      expect(nextOk.status).toBe(200);
      expect(JSON.parse(nextOk.text)).toEqual({ msg: 'after' });
      expect(http1m.getLogs()).not.toContain('xxxxxxxxxx');
    } finally {
      await http1m.stop();
    }

    const mcp1m = await startServer(bin, ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0', '--cli-max-body', '1mb'], /Listening on 127\.0\.0\.1:(\d+)/);
    try {
      const bigResp = await streamOversizedRequest({ port: mcp1m.port, urlPath: '/mcp', totalBytes: TWO_HUNDRED_MB, headers: { Accept: 'application/json, text/event-stream' } });
      expect(bigResp.status).toBe(413);
      expect(JSON.parse(bigResp.text).error.code).toBe(-32000);
      const nextOk = await rawHttpRequest({ port: mcp1m.port, urlPath: '/mcp/input', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ msg: 'after' }) });
      expect(nextOk.status).toBe(200);
      expect(mcp1m.getLogs()).not.toContain('xxxxxxxxxx');
    } finally {
      await mcp1m.stop();
    }
  }, 360_000);
});
