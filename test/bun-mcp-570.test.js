import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE = path.join(ROOT, 'bin', 'fnode');
const FNET = path.join(ROOT, 'bin', 'fnet');
const TMP_DIRS = [];

function makeTemp(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function buildMcpNode() {
  const dir = makeTemp('bun-mcp-570-node-');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnode.yml'),
    `name: mcp570\ninput:\n  type: object\n  properties:\n    mode: { type: string }\n    delay_ms: { type: integer }\n  required: []\nfeatures:\n  runtime:\n    type: bun\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n      transport: both\n      session_idle: 1\n`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'src', 'index.js'),
    `export default async function ({ mode = 'ok', delay_ms = 0 } = {}) {
  if (delay_ms > 0) await new Promise((r) => setTimeout(r, delay_ms));
  if (mode === 'err') throw new Error('boom-tool');
  if (mode === 'rss') { Bun.gc(true); return { ok: true, rss: process.memoryUsage().rss }; }
  return { ok: true, mode };
}
`,
    'utf8'
  );
  const res = spawnSync(FNODE, ['build'], { cwd: dir, encoding: 'utf8', timeout: 60_000 });
  expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
  return path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');
}

function buildMcpFlow(name, flowsYaml) {
  const dir = makeTemp(`bun-mcp-570-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n      transport: stdio\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  const b = spawnSync(FNET, ['build', '--mode', 'file'], { cwd: dir, encoding: 'utf8', timeout: 60_000 });
  expect(b.status, `${b.stdout}\n${b.stderr}`).toBe(0);
  const ws = path.join(dir, '.workspace', 'bun');
  expect(spawnSync('bun', ['install', '--ignore-scripts'], { cwd: ws, encoding: 'utf8', timeout: 60_000 }).status).toBe(0);
  expect(spawnSync('bun', ['run', 'build'], { cwd: ws, encoding: 'utf8', timeout: 60_000 }).status).toBe(0);
  return path.join(ws, 'dist', 'cli', 'esm', 'index.js');
}

function startHttpMcp(entry) {
  return new Promise((resolve, reject) => {
    const p = spawn('bun', [entry, '--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-port', '0', '--cli-verbose'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const waiters = [];
    const notify = () => {
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i];
        if (w.match(out)) {
          waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve();
        }
      }
    };
    const t = setTimeout(() => { p.kill(); reject(new Error(`timeout starting mcp http:\n${out}\n${err}`)); }, 8_000);
    p.stdout.on('data', (d) => {
      out += d.toString();
      const m = out.match(/Listening on [^\s]+:(\d+)/i);
      if (m && t._idleTimeout !== -1) {
        clearTimeout(t);
        resolve({
          proc: p,
          port: Number(m[1]),
          url: `http://127.0.0.1:${m[1]}/mcp`,
          waitForLog(substr, timeoutMs = 5_000) {
            if (out.includes(substr)) return Promise.resolve();
            return new Promise((res, rej) => {
              const timer = setTimeout(() => rej(new Error(`log timeout waiting for ${substr}\nout=${out}`)), timeoutMs);
              waiters.push({ match: (s) => s.includes(substr), resolve: res, timer });
            });
          },
          getOut: () => out,
        });
      }
      notify();
    });
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('exit', (code) => { clearTimeout(t); reject(new Error(`exited ${code}:\n${out}\n${err}`)); });
  });
}

async function mcpPost(url, body, headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, headers: Object.fromEntries(res.headers.entries()), text: await res.text() };
}

async function initSession(url) {
  const r = await mcpPost(url, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
  });
  expect(r.status).toBe(200);
  const sid = r.headers['mcp-session-id'];
  expect(Boolean(sid)).toBe(true);
  return sid;
}

async function expectSessionEvicted(srv, sid) {
  await srv.waitForLog(`session idle, closed ${sid}`, 5_000);
  const r = await mcpPost(srv.url, { jsonrpc: '2.0', id: 99, method: 'ping' }, { 'Mcp-Session-Id': sid });
  expect(r.status).toBe(404);
}

function runStdio(entry, lines, { waitMs = 10_000 } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const p = spawn('bun', [entry, '--cli-mode', 'mcp', '--mcp-transport', 'stdio'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d.toString(); });
    p.stderr.on('data', (d) => { err += d.toString(); });
    const t = setTimeout(() => { p.kill(); resolve({ code: 'TIMEOUT', ms: Date.now() - t0, out, err }); }, waitMs);
    p.on('exit', (code, signal) => { clearTimeout(t); resolve({ code, signal, ms: Date.now() - t0, out, err }); });
    for (const line of lines) p.stdin.write(line + '\n');
    p.stdin.end();
  });
}

describe('Bun MCP server (#570)', () => {
  test('stdio EOF drains in-flight calls (2025 and 2026-07-28), bounds hang at ~5 s, respects SIGTERM, and exits fast when idle', async () => {
    const entry = buildMcpNode();

    const idle = await runStdio(entry, [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
    ]);
    expect(idle.code).toBe(0);
    expect(idle.ms).toBeLessThan(1_500);

    const drain25 = await runStdio(entry, [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mcp570', arguments: { delay_ms: 400 } } }),
    ]);
    expect(drain25.code).toBe(0);
    const lines25 = drain25.out.trim().split('\n').map((l) => JSON.parse(l));
    expect(lines25.some((m) => m.id === 2 && m.result?.content?.[0]?.text?.includes('"ok":true'))).toBe(true);

    const drain26 = await runStdio(entry, [
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'mcp570',
          arguments: { delay_ms: 400 },
          _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} },
        },
      }),
    ]);
    expect(drain26.code).toBe(0);
    const lines26 = drain26.out.trim().split('\n').map((l) => JSON.parse(l));
    expect(lines26.some((m) => m.id === 1 && m.result?.content?.[0]?.text?.includes('"ok":true'))).toBe(true);

    const hang = await runStdio(entry, [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mcp570', arguments: { delay_ms: 15_000 } } }),
    ], { waitMs: 10_000 });
    expect(hang.code).toBe(0);
    expect(hang.ms).toBeGreaterThanOrEqual(4_800);
    expect(hang.ms).toBeLessThan(7_500);

    const sigterm = await new Promise((resolve) => {
      const t0 = Date.now();
      const p = spawn('bun', [entry, '--cli-mode', 'mcp', '--mcp-transport', 'stdio'], { stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      p.stdout.on('data', (d) => {
        out += d.toString();
        if (out.includes('"id":1')) {
          p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
          p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mcp570', arguments: { delay_ms: 15_000 } } }) + '\n');
          p.stdin.end();
          setTimeout(() => p.kill('SIGTERM'), 150);
        }
      });
      p.on('exit', (code, signal) => resolve({ code, signal, ms: Date.now() - t0 }));
      p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }) + '\n');
    });
    expect(sigterm.signal).toBe('SIGTERM');
    expect(sigterm.ms).toBeLessThan(2_500);
  }, 60_000);

  test('stdio EOF fails pending elicitation/create immediately and stops schedule: tasks', async () => {
    const elicitEntry = buildMcpFlow(
      'elicit570',
      `ask:\n  tool:\n    description: asks user\n  steps:\n    - q:\n        prompt: "Your name?"\n        return: v::name\n    - done:\n        return: v::name\nmain:\n  steps:\n    - done:\n        return: ok\n`
    );
    const elicitRes = await new Promise((resolve) => {
      const t0 = Date.now();
      const p = spawn('bun', [elicitEntry, '--cli-mode', 'mcp', '--mcp-transport', 'stdio'], { stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      let sentEnd = false;
      p.stdout.on('data', (d) => {
        out += d.toString();
        if (!sentEnd && out.includes('"method":"elicitation/create"')) {
          sentEnd = true;
          p.stdin.end();
        }
      });
      p.on('exit', (code) => resolve({ code, ms: Date.now() - t0, out }));
      p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: { elicitation: {} }, clientInfo: { name: 't', version: '1' } } }) + '\n');
      p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ask', arguments: {} } }) + '\n');
    });
    expect(elicitRes.code).toBe(0);
    expect(elicitRes.ms).toBeLessThan(3_000);
    expect(elicitRes.out).toContain('Client disconnected');

    const schedEntry = buildMcpFlow(
      'sched570',
      `start:\n  tool:\n    description: starts cron\n  steps:\n    - tick:\n        schedule: "* * * * *"\n        steps:\n          - noop:\n              return: ok\n    - done:\n        return: started\nmain:\n  steps:\n    - done:\n        return: ok\n`
    );
    const schedRes = await runStdio(schedEntry, [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'start', arguments: {} } }),
    ], { waitMs: 5_000 });
    expect(schedRes.code).toBe(0);
    expect(schedRes.ms).toBeLessThan(3_000);
    expect(schedRes.out).toContain('started');
  }, 120_000);

  test('stdio 17 MiB lines between small calls return -32600, drop notifications, and do not retain discarded bytes', async () => {
    const entry = buildMcpNode();
    const big17 = JSON.stringify({ jsonrpc: '2.0', method: 'ping', pad: 'x'.repeat(17 * 1024 * 1024), id: 22 });
    const bigNotif = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', pad: 'y'.repeat(17 * 1024 * 1024) });
    const big17b = JSON.stringify({ jsonrpc: '2.0', method: 'ping', pad: 'z'.repeat(17 * 1024 * 1024), id: 23 });
    const big17c = JSON.stringify({ jsonrpc: '2.0', method: 'ping', pad: 'w'.repeat(17 * 1024 * 1024), id: 24 });
    const res = await runStdio(entry, [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'mcp570', arguments: { mode: 'rss' } } }),
      big17,
      bigNotif,
      big17b,
      big17c,
      JSON.stringify({ jsonrpc: '2.0', id: 30, method: 'tools/call', params: { name: 'mcp570', arguments: { mode: 'rss' } } }),
    ], { waitMs: 12_000 });
    expect(res.code, res.err).toBe(0);
    const msgs = res.out.trim().split('\n').map((l) => JSON.parse(l));
    const rssBefore = JSON.parse(msgs.find((m) => m.id === 10).result.content[0].text).rss;
    const rssAfter = JSON.parse(msgs.find((m) => m.id === 30).result.content[0].text).rss;
    expect(msgs.some((m) => m.id === 22 && m.error?.code === -32600 && m.error?.message === 'Request too large')).toBe(true);
    expect(msgs.some((m) => m.id === 23 && m.error?.code === -32600 && m.error?.message === 'Request too large')).toBe(true);
    expect(msgs.some((m) => m.id === 24 && m.error?.code === -32600 && m.error?.message === 'Request too large')).toBe(true);
    expect(res.err.match(/MCP stdio message exceeded 16 MiB limit; discarding/g)?.length).toBe(4);
    // 4 x 17 MiB = 68 MiB discarded; after explicit GC, RSS growth must stay below a single 17 MiB line.
    expect(rssAfter - rssBefore).toBeLessThan(12 * 1024 * 1024);
  }, 60_000);

  test('stdio exact 16 MiB lines (\\n and \\r\\n) succeed, 16 MiB + 1 fails with -32600, cancelled calls & subscriptions/listen exit fast on EOF', async () => {
    const entry = buildMcpNode();
    const CAP = 16 * 1024 * 1024;
    const makeExact = (id, mode, targetLen) => {
      const base = JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'mcp570', arguments: { mode } } });
      const padLen = targetLen - base.length;
      const line = base.slice(0, -1) + ' '.repeat(padLen) + '}';
      expect(Buffer.byteLength(line, 'utf8')).toBe(targetLen);
      return line;
    };

    // A) Exact 16 MiB with \n and \r\n succeed; 16 MiB + 1 with \n returns -32600 and stays open.
    const exactRes = await new Promise((resolve) => {
      const p = spawn('bun', [entry, '--cli-mode', 'mcp', '--mcp-transport', 'stdio'], { stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      p.stdout.on('data', (d) => { out += d.toString(); });
      p.stderr.on('data', (d) => { err += d.toString(); });
      const t = setTimeout(() => { p.kill(); resolve({ code: 'TIMEOUT', out, err }); }, 12_000);
      p.on('exit', (code) => { clearTimeout(t); resolve({ code, out, err }); });
      p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }) + '\n');
      p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      p.stdin.write(makeExact(101, 'exact_lf', CAP) + '\n');
      p.stdin.write(makeExact(102, 'exact_crlf', CAP) + '\r\n');
      p.stdin.write(makeExact(103, 'over_one', CAP + 1) + '\n');
      p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 104, method: 'ping' }) + '\n');
      p.stdin.end();
    });
    expect(exactRes.code, exactRes.err).toBe(0);
    const exactMsgs = exactRes.out.trim().split('\n').map((l) => JSON.parse(l));
    expect(exactMsgs.some((m) => m.id === 101 && m.result?.content?.[0]?.text?.includes('exact_lf'))).toBe(true);
    expect(exactMsgs.some((m) => m.id === 102 && m.result?.content?.[0]?.text?.includes('exact_crlf'))).toBe(true);
    expect(exactMsgs.some((m) => m.id === 103 && m.error?.code === -32600 && m.error?.message === 'Request too large')).toBe(true);
    expect(exactMsgs.some((m) => m.id === 104 && m.result)).toBe(true);
    expect(exactRes.err.match(/MCP stdio message exceeded 16 MiB limit; discarding/g)?.length).toBe(1);

    // B) Cancelled calls do not hold EOF drain for 5 s (2025 and 2026-07-28).
    const cancel25 = await runStdio(entry, [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mcp570', arguments: { delay_ms: 15_000 } } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } }),
    ], { waitMs: 4_000 });
    expect(cancel25.code).toBe(0);
    expect(cancel25.ms).toBeLessThan(1_500);

    const cancel26 = await runStdio(entry, [
      JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'mcp570',
          arguments: { delay_ms: 15_000 },
          _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} },
        },
      }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 5 } }),
    ], { waitMs: 4_000 });
    expect(cancel26.code).toBe(0);
    expect(cancel26.ms).toBeLessThan(1_500);

    // C) Open subscriptions/listen does not hold EOF drain for 5 s.
    const subEntry = buildMcpFlow(
      'sub570',
      `doc:\n  resource:\n    uri: res://demo/doc\n    description: demo\n  steps:\n    - done:\n        return: hello\nmain:\n  steps:\n    - done:\n        return: ok\n`
    );
    const subRes = await runStdio(subEntry, [
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'server/discover',
        params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } },
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'subscriptions/listen',
        params: {
          notifications: { resourceListChanged: {} },
          _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} },
        },
      }),
    ], { waitMs: 4_000 });
    expect(subRes.code, subRes.err).toBe(0);
    expect(subRes.ms).toBeLessThan(1_500);
  }, 90_000);

  test('HTTP session_idle stays alive during active call and GET SSE, and returns to 0 on normal end, error, disconnect, and DELETE', async () => {
    const entry = buildMcpNode();
    const srv = await startHttpMcp(entry);
    try {
      // (a) Slow tool call (> session_idle=1s) stays alive, then evicts after normal end.
      const sidA = await initSession(srv.url);
      const slowCall = await mcpPost(
        srv.url,
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mcp570', arguments: { delay_ms: 2_300 } } },
        { 'Mcp-Session-Id': sidA }
      );
      expect(slowCall.status).toBe(200);
      const pingA = await mcpPost(srv.url, { jsonrpc: '2.0', id: 3, method: 'ping' }, { 'Mcp-Session-Id': sidA });
      expect(pingA.status).toBe(200);
      await expectSessionEvicted(srv, sidA);

      // (b) Tool error still returns activeCount to 0 and evicts after idle.
      const sidB = await initSession(srv.url);
      const errCall = await mcpPost(
        srv.url,
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mcp570', arguments: { mode: 'err', delay_ms: 1_500 } } },
        { 'Mcp-Session-Id': sidB }
      );
      expect(errCall.status).toBe(200);
      expect(errCall.text).toContain('boom-tool');
      await expectSessionEvicted(srv, sidB);

      // (c) Standalone GET SSE keeps session alive while open (measured via a concurrent slow call > session_idle), then evicts once client disconnects.
      const sidC = await initSession(srv.url);
      const ac = new AbortController();
      const sseRes = await fetch(srv.url, {
        method: 'GET',
        headers: { Accept: 'text/event-stream', 'Mcp-Session-Id': sidC },
        signal: ac.signal,
      });
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body.getReader();
      // Start reading without blocking so Bun holds the open SSE stream like a real client.
      const readLoop = reader.read().catch(() => {});
      // Wait for an unrelated session to expire so we prove at least 2 idle sweeps passed while sidC stayed open.
      const sidProbe = await initSession(srv.url);
      await expectSessionEvicted(srv, sidProbe);
      const pingC = await mcpPost(srv.url, { jsonrpc: '2.0', id: 2, method: 'ping' }, { 'Mcp-Session-Id': sidC });
      expect(pingC.status, `sidC=${sidC}\n${srv.getOut()}`).toBe(200);
      ac.abort();
      await reader.cancel().catch(() => {});
      await readLoop;
      await expectSessionEvicted(srv, sidC);

      // (d) DELETE during an active call cleans up cleanly with no ghost session.
      const sidD = await initSession(srv.url);
      const callD = mcpPost(
        srv.url,
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mcp570', arguments: { delay_ms: 1_500 } } },
        { 'Mcp-Session-Id': sidD }
      );
      await srv.waitForLog('POST /mcp', 3_000);
      const delD = await fetch(srv.url, { method: 'DELETE', headers: { 'Mcp-Session-Id': sidD } });
      expect(delD.status).toBe(200);
      await callD.catch(() => {});
      const pingD = await mcpPost(srv.url, { jsonrpc: '2.0', id: 3, method: 'ping' }, { 'Mcp-Session-Id': sidD });
      expect(pingD.status).toBe(404);
    } finally {
      srv.proc.kill();
    }
  }, 60_000);
});
