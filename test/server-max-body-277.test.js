import { describe, test, expect, afterAll } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_HTTP_MAX_BODY_BYTES,
  DEFAULT_MCP_WS_MAX_BODY_BYTES,
  DEFAULT_WS_MAX_BODY_BYTES,
  normalizeCliMaxBody,
  parseByteSize,
} from '../src/builder/common/cli-serves.js';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(REPO_ROOT, 'src', 'fnet-cli', 'index.js');

const tmpDirs = [];
const liveProcs = [];

function makeProject(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-max-body-277-'));
  tmpDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

function buildFlow(dir) {
  const res = spawnSync(process.execPath, [FNET_CLI, 'build'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, NO_COLOR: '1' },
  });
  if (res.status !== 0) {
    throw new Error(`fnet build failed (exit ${res.status}):\n${res.stdout}\n${res.stderr}`);
  }
  const ws = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');
  if (fs.existsSync(ws)) return ws;
  return path.join(dir, '.workspace', 'dist', 'cli', 'esm', 'index.js');
}

function startServer(entry, args, readyRe, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [entry, ...args], {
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
      reject(new Error(`Server startup timeout.\nstdout:\n${out}\nstderr:\n${err}`));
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
        reject(new Error(`Server exited early (${code}).\nstdout:\n${out}\nstderr:\n${err}`));
      }
    });
  });
}

function rawHttpRequest({ port, method = 'POST', urlPath, headers = {}, body = '', chunked = false }) {
  return new Promise((resolve, reject) => {
    const reqHeaders = { ...headers };
    if (!chunked) {
      reqHeaders['Content-Length'] = String(Buffer.byteLength(body));
    } else {
      reqHeaders['Transfer-Encoding'] = 'chunked';
    }
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers: reqHeaders }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

// Stream `totalBytes` in chunks until the server replies (413) or all bytes are sent.
function streamOversizedRequest({ port, urlPath, totalBytes, headers = {} }) {
  return new Promise((resolve, reject) => {
    const chunk = Buffer.alloc(64 * 1024, 'x');
    chunk[0] = 123; // '{'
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

// Open a raw TCP socket, pause reads (write-first client like Python http.client),
// write the full request before reading anything, then resume and read the HTTP response.
function rawWriteFirstOversized({ port, urlPath, totalBytes, extraHeaders = '' }) {
  return new Promise((resolve) => {
    const chunk = Buffer.alloc(64 * 1024, 'x');
    chunk[0] = 123;
    const head =
      `POST ${urlPath} HTTP/1.1\r\n` +
      `Host: 127.0.0.1:${port}\r\n` +
      `Content-Type: application/json\r\n` +
      `Content-Length: ${totalBytes}\r\n` +
      extraHeaders +
      `\r\n`;
    const sock = net.connect(port, '127.0.0.1');
    sock.setTimeout(15_000);
    sock.pause();
    let sent = 0;
    let writeErr = null;
    let reading = false;
    const respChunks = [];
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      const raw = Buffer.concat(respChunks).toString('utf8');
      const m = /^HTTP\/1\.[01] (\d{3})\b/.exec(raw);
      resolve({ status: m ? Number(m[1]) : null, raw, writeErr: writeErr ? String(writeErr.code || writeErr.message) : null });
    };
    const startReading = () => {
      if (reading) return;
      reading = true;
      sock.on('data', (c) => respChunks.push(c));
      sock.once('end', finish);
      sock.once('close', finish);
      sock.resume();
    };
    sock.on('timeout', () => {
      writeErr = new Error('timeout');
      finish();
    });
    sock.on('error', (err) => {
      if (!writeErr) writeErr = err;
      startReading();
      if (err.code === 'ECONNRESET' || err.code === 'ECONNABORTED') finish();
    });
    const pump = () => {
      if (reading || settled) return;
      while (sent < totalBytes) {
        const n = Math.min(chunk.length, totalBytes - sent);
        sent += n;
        const ok = sock.write(n === chunk.length ? chunk : chunk.subarray(0, n));
        if (!ok) {
          sock.once('drain', pump);
          return;
        }
      }
      startReading();
    };
    sock.once('connect', () => {
      sock.write(head);
      pump();
    });
  });
}

function makeExactJson(exactBytes, base = { msg: '' }) {
  const raw = JSON.stringify(base);
  const pad = exactBytes - Buffer.byteLength(raw);
  if (pad < 0) throw new Error(`Base JSON (${raw.length}) larger than target ${exactBytes}`);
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

const CLEANUP_TIMEOUT_MS = 180_000;
afterAll(() => {
  for (const proc of liveProcs) {
    try {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    } catch {}
  }
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}, CLEANUP_TIMEOUT_MS);

describe('Server request/message body limits (#277, Bun)', () => {
  test('parseByteSize and normalizeCliMaxBody accept valid sizes and reject invalid ones', () => {
    expect(DEFAULT_HTTP_MAX_BODY_BYTES).toBe(128 * 1024 * 1024);
    expect(DEFAULT_WS_MAX_BODY_BYTES).toBe(100 * 1024 * 1024);
    expect(DEFAULT_MCP_WS_MAX_BODY_BYTES).toBe(16 * 1024 * 1024);

    expect(parseByteSize(1024)).toBe(1024);
    expect(parseByteSize('512')).toBe(512);
    expect(parseByteSize('512b')).toBe(512);
    expect(parseByteSize('2kb')).toBe(2048);
    expect(parseByteSize('2KiB')).toBe(2048);
    expect(parseByteSize('16mb')).toBe(16 * 1024 * 1024);
    expect(parseByteSize('1GB')).toBe(1024 * 1024 * 1024);
    expect(parseByteSize('  4 mb ')).toBe(4 * 1024 * 1024);

    for (const bad of [0, -1, 1.5, '0', '-5kb', '1.5mb', '10k', '1tb', '', 'abc', true, {}, []]) {
      expect(parseByteSize(bad)).toBeNull();
    }

    const cfg = { max_body: '2kb' };
    normalizeCliMaxBody(cfg);
    expect(cfg.max_body).toBe(2048);

    expect(() => normalizeCliMaxBody({ max_body: '10k' })).toThrow(/cli\.max_body/);
  }, 30_000);

  test('build refuses invalid features.cli.max_body naming cli.max_body', () => {
    const dir = makeProject({
      'fnet.yml': `name: bad-max-body\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    http:\n      enabled: true\n    max_body: "1.5mb"\n`,
      'fnet/flows.yaml': `main:\n  steps:\n    - done:\n        return: ok\n`,
    });
    const res = spawnSync(process.execPath, [FNET_CLI, 'build', '--mode', 'file'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, NO_COLOR: '1' },
    });
    expect(res.status).not.toBe(0);
    expect(`${res.stdout}\n${res.stderr}`).toContain('cli.max_body');
  }, 60_000);

  test('all Bun server modes enforce N vs N+1, precedence, guard order, WS 1009, and 200 MB vs 1 MB answer-before-close', async () => {
    const dir = makeProject({
      'fnet.yml': `name: srv-limit-bun\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    port: 4123\n    host: 127.0.0.1\n    max_body: 2kb\n    http:\n      enabled: true\n    webhook:\n      enabled: true\n    websocket:\n      enabled: true\n    mcp:\n      enabled: true\n      http: true\n      ws: true\n    a2a:\n      enabled: true\n`,
      'fnet/flows.yaml': `main:\n  tool:\n    name: echo\n    description: Echo size\n  skill:\n    name: Echo\n    description: Echo size\n  params:\n    - msg: ""\n  steps:\n    - done:\n        return:\n          len: "e::(v.msg || '').length"\n`,
    });
    const entry = buildFlow(dir);

    // Server-mode --help prints configured defaults and --cli-max-body; bad flag exits 1 before listening.
    const help = spawnSync(process.execPath, [entry, '--cli-mode', 'http', '--help'], { encoding: 'utf8', timeout: 30_000 });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('--cli-max-body');
    expect(help.stdout).toContain('default: 4123');
    expect(help.stdout).toContain('default: 127.0.0.1');
    expect(help.stdout).toContain('default: 2kb');

    for (const bad of ['0', '-1', '1.5mb', '9tb', 'nope']) {
      const r = spawnSync(process.execPath, [entry, '--cli-mode', 'http', '--cli-port', '0', '--cli-max-body', bad], {
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('--cli-max-body');
    }
    const emptyFlag = spawnSync(process.execPath, [entry, '--cli-mode', 'http', '--cli-port', '0', '--cli-max-body='], {
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(emptyFlag.status).toBe(1);
    expect(emptyFlag.stderr).toContain('--cli-max-body');

    // 1. Baked-in cli.max_body: 2kb (2048 bytes) on HTTP
    const http2k = await startServer(entry, ['--cli-mode', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0'], /HTTP server started on port (\d+)/);
    try {
      const ok2048 = makeExactJson(2048);
      const rOk = await rawHttpRequest({ port: http2k.port, urlPath: '/srv-limit-bun', headers: { 'Content-Type': 'application/json' }, body: ok2048 });
      expect(rOk.status).toBe(200);

      const bad2049 = makeExactJson(2049);
      const rBad = await rawHttpRequest({ port: http2k.port, urlPath: '/srv-limit-bun', headers: { 'Content-Type': 'application/json' }, body: bad2049 });
      expect(rBad.status).toBe(413);
      expect(JSON.parse(rBad.text)).toEqual({ error: 'Payload Too Large: Request body must not exceed 2048 bytes' });

      const rChunked = await rawHttpRequest({ port: http2k.port, urlPath: '/srv-limit-bun', headers: { 'Content-Type': 'application/json' }, body: bad2049, chunked: true });
      expect(rChunked.status).toBe(413);
    } finally {
      await http2k.stop();
    }

    // 2. --cli-max-body overrides cli.max_body: 1kb (1024 bytes) on webhook (413 BEFORE HMAC 401!)
    const secret = 'wh-secret';
    const wh = await startServer(entry, ['--cli-mode', 'webhook', '--cli-host', '127.0.0.1', '--cli-port', '0', '--cli-max-body', '1kb'], /Webhook server started on port (\d+)/, { WEBHOOK_SECRET: secret });
    try {
      const ok1024 = makeExactJson(1024);
      const sigOk = `sha256=${crypto.createHmac('sha256', secret).update(ok1024).digest('hex')}`;
      const rOk = await rawHttpRequest({ port: wh.port, urlPath: '/webhook', headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': sigOk }, body: ok1024 });
      expect(rOk.status).toBe(200);

      // Missing signature + 1025 bytes MUST return 413 (not 401!)
      const bad1025 = makeExactJson(1025);
      const rBad = await rawHttpRequest({ port: wh.port, urlPath: '/webhook', headers: { 'Content-Type': 'application/json' }, body: bad1025 });
      expect(rBad.status).toBe(413);
    } finally {
      await wh.stop();
    }

    // 3. WebSocket close code 1009 (1kb limit)
    const wsSrv = await startServer(entry, ['--cli-mode', 'websocket', '--cli-host', '127.0.0.1', '--cli-port', '0', '--cli-max-body', '1kb'], /WebSocket server started on port (\d+)/);
    try {
      const okRes = await wsSendAndExpectClose(`ws://127.0.0.1:${wsSrv.port}`, makeExactJson(1024));
      expect(okRes.closed).toBe(false);
      const bigRes = await wsSendAndExpectClose(`ws://127.0.0.1:${wsSrv.port}`, makeExactJson(1025));
      expect(bigRes.closed).toBe(true);
      expect(bigRes.code).toBe(1009);
    } finally {
      await wsSrv.stop();
    }

    // 4. MCP HTTP (/mcp, /mcp/input, /mcp/ws): Host/Origin 403 BEFORE 413; exact N vs N+1; JSON-RPC -32000
    const mcp = await startServer(entry, ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0', '--cli-max-body', '1kb'], /Listening on 127\.0\.0\.1:(\d+)/);
    try {
      // Origin 403 comes before 413
      const badOrigin = await rawHttpRequest({
        port: mcp.port,
        urlPath: '/mcp',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Origin: 'https://evil.example' },
        body: makeExactJson(2048),
      });
      expect(badOrigin.status).toBe(403);

      // /mcp 1025 bytes -> 413 JSON-RPC -32000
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

      // /mcp/input 1024 accepted, 1025 -> 413
      expect((await rawHttpRequest({ port: mcp.port, urlPath: '/mcp/input', headers: { 'Content-Type': 'application/json' }, body: makeExactJson(1024) })).status).toBe(200);
      expect((await rawHttpRequest({ port: mcp.port, urlPath: '/mcp/input', headers: { 'Content-Type': 'application/json' }, body: makeExactJson(1025) })).status).toBe(413);

      // /mcp/ws 1024 accepted, 1025 -> close 1009
      expect((await wsSendAndExpectClose(`ws://127.0.0.1:${mcp.port}/mcp/ws`, makeExactJson(1024))).closed).toBe(false);
      const mcpWsBig = await wsSendAndExpectClose(`ws://127.0.0.1:${mcp.port}/mcp/ws`, makeExactJson(1025));
      expect(mcpWsBig.closed).toBe(true);
      expect(mcpWsBig.code).toBe(1009);
    } finally {
      await mcp.stop();
    }

    // 5. A2A: Host/Origin 403 BEFORE 413; 413 JSON-RPC -32000
    const a2a = await startServer(entry, ['--cli-mode', 'a2a', '--cli-host', '127.0.0.1', '--cli-port', '0', '--cli-max-body', '1kb'], /A2A endpoint \(JSON-RPC\): http:\/\/127\.0\.0\.1:(\d+)\/a2a/);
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

    // 6. 200 MB streaming client vs 1 MB limit: client receives 413 JSON, server stays healthy, no body leaked in logs
    const TWO_HUNDRED_MB = 200 * 1024 * 1024;
    const http1m = await startServer(entry, ['--cli-mode', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0', '--cli-max-body', '1mb'], /HTTP server started on port (\d+)/);
    try {
      const bigResp = await streamOversizedRequest({ port: http1m.port, urlPath: '/srv-limit-bun', totalBytes: TWO_HUNDRED_MB });
      expect(bigResp.status).toBe(413);
      expect(bigResp.text).toContain('1048576');
      const nextOk = await rawHttpRequest({ port: http1m.port, urlPath: '/srv-limit-bun', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ msg: 'after' }) });
      expect(nextOk.status).toBe(200);
      expect(JSON.parse(nextOk.text)).toEqual({ len: 5 });
      expect(http1m.getLogs()).not.toContain('xxxxxxxxxx');
    } finally {
      await http1m.stop();
    }

    const mcp1m = await startServer(entry, ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0', '--cli-max-body', '1mb'], /Listening on 127\.0\.0\.1:(\d+)/);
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

    // 6b. Write-first raw TCP client (20 MiB against 1 MiB limit, reads nothing until write finishes/errors)
    const TWENTY_MB = 20 * 1024 * 1024;
    const httpWf = await startServer(entry, ['--cli-mode', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0', '--cli-max-body', '1mb'], /HTTP server started on port (\d+)/);
    try {
      const wf = await rawWriteFirstOversized({ port: httpWf.port, urlPath: '/srv-limit-bun', totalBytes: TWENTY_MB });
      expect(wf.status).toBe(413);
      expect(wf.raw).toContain('1048576');
    } finally {
      await httpWf.stop();
    }

    const mcpWf = await startServer(entry, ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0', '--cli-max-body', '1mb'], /Listening on 127\.0\.0\.1:(\d+)/);
    try {
      const wf = await rawWriteFirstOversized({ port: mcpWf.port, urlPath: '/mcp', totalBytes: TWENTY_MB, extraHeaders: 'Accept: application/json, text/event-stream\r\n' });
      expect(wf.status).toBe(413);
      expect(wf.raw).toContain('-32000');
    } finally {
      await mcpWf.stop();
    }

    const a2aWf = await startServer(entry, ['--cli-mode', 'a2a', '--cli-host', '127.0.0.1', '--cli-port', '0', '--cli-max-body', '1mb'], /A2A endpoint \(JSON-RPC\): http:\/\/127\.0\.0\.1:(\d+)\/a2a/);
    try {
      const wf = await rawWriteFirstOversized({ port: a2aWf.port, urlPath: '/a2a', totalBytes: TWENTY_MB });
      expect(wf.status).toBe(413);
      expect(wf.raw).toContain('-32000');
    } finally {
      await a2aWf.stop();
    }

    // 7. MCP stdio stays at 16 MiB (unaffected by cli.max_body: 2kb or --cli-max-body 1kb)
    const stdioInit = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'a'.repeat(3000), version: '1.0.0' },
      },
    });
    const stdioRes = spawnSync(
      process.execPath,
      [entry, '--cli-mode', 'mcp', '--mcp-transport', 'stdio', '--cli-max-body', '1kb'],
      {
        input: `${stdioInit}\n`,
        encoding: 'utf8',
        timeout: 30_000,
        env: { ...process.env, NO_COLOR: '1' },
      }
    );
    expect(stdioRes.status).toBe(0);
    const stdioLine = stdioRes.stdout.trim().split('\n').find((l) => l.startsWith('{'));
    expect(stdioLine).toBeTruthy();
    const stdioMsg = JSON.parse(stdioLine);
    expect(stdioMsg.jsonrpc).toBe('2.0');
    expect(stdioMsg.id).toBe(1);
    expect(stdioMsg.result).toBeTruthy();
  }, 180_000);

  test('MCP SDK v1 accepts a 200 KB body by default (was 100 KiB express.json limit)', async () => {
    const dir = makeProject({
      'fnet.yml': `name: mcp-v1-limit\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    mcp:\n      enabled: true\n      sdk: 1\n      http: true\n`,
      'fnet/flows.yaml': `main:\n  params:\n    - msg: ""\n  steps:\n    - done:\n        return:\n          len: "e::(v.msg || '').length"\n`,
    });
    const entry = buildFlow(dir);
    const srv = await startServer(entry, ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0'], /Listening on 127\.0\.0\.1:(\d+)/);
    try {
      const body200k = JSON.stringify({ msg: 'a'.repeat(200 * 1024) });
      const res = await rawHttpRequest({
        port: srv.port,
        urlPath: '/mcp-v1-limit/input',
        headers: { 'Content-Type': 'application/json' },
        body: body200k,
      });
      // Route path is /<name>/input or /mcp/input (default mcpBasePath is 'mcp')
      const res2 = res.status === 404
        ? await rawHttpRequest({ port: srv.port, urlPath: '/mcp/input', headers: { 'Content-Type': 'application/json' }, body: body200k })
        : res;
      expect(res2.status).toBe(200);
      expect(JSON.parse(res2.text)).toEqual({ len: 200 * 1024 });
    } finally {
      await srv.stop();
    }
  }, 120_000);
});
