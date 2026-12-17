import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const EXE_EXT = process.platform === 'win32' ? '.exe' : '';
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;

const SHARED_TARGET_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rust-mcp-http-target-'));
const TMP_DIRS = [SHARED_TARGET_DIR];

function makeTempDir(prefix, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_DIRS.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

function runFnode(cwd, args, envExtra = {}) {
  return spawnSync(process.execPath, [FNODE_CLI, ...args], {
    cwd,
    env: {
      ...process.env,
      CARGO_TARGET_DIR: SHARED_TARGET_DIR,
      RUSTFLAGS: '-Dwarnings',
      ...envExtra,
    },
    encoding: 'utf8',
    timeout: 240_000,
  });
}

function parseSseDataMessages(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('data:')) {
      const payload = line.slice(5).trim();
      if (payload) out.push(JSON.parse(payload));
    }
  }
  return out;
}

function rawHttp(port, raw, { host = '127.0.0.1', timeoutMs = 3000 } = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, host, () => sock.write(raw));
    let data = '';
    const timer = setTimeout(() => { sock.destroy(); resolve(data); }, timeoutMs);
    sock.on('data', (chunk) => { data += chunk.toString('utf8'); });
    sock.on('end', () => { clearTimeout(timer); resolve(data); });
    sock.on('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

async function startMcpHttpServer(binPath, args, { env = process.env, timeoutMs = 8000 } = {}) {
  const child = spawn(binPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  let exited = false;
  let exitCode = null;

  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      exited = true;
      exitCode = code;
      resolve({ code, signal });
    });
  });

  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for MCP HTTP startup. stdout=${stdout} stderr=${stderr}`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      const m = stdout.match(/Listening on [^:\s]+:(\d+)/) || stdout.match(/Listening on \[[^\]]+\]:(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`MCP HTTP server exited early (code=${code}, signal=${signal}): ${stderr || stdout}`));
    });
  });

  const stop = async () => {
    if (!exited) child.kill('SIGTERM');
    const res = await Promise.race([
      exitPromise,
      new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 3000)),
    ]);
    if (res.timeout && !exited) {
      child.kill('SIGKILL');
      await exitPromise;
    }
    return { code: exitCode, stdout, stderr };
  };

  return { child, port, stop, getLogs: () => ({ stdout, stderr }) };
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Rust --cli-mode mcp --mcp-transport http: crate gating', () => {
  test('gates transport-streamable-http-server on mcpEnabled and tokio-tungstenite on cli.mcp.ws', () => {
    const mcpOnlyDir = makeTempDir('fnet-rust-mcp-http-gate1-', {
      'fnode.yml': `name: mcp-only-gate
features:
  s::runtime.type: rust
  cli:
    mcp:
      enabled: true
`,
      'src/index.rs': `pub fn default(input: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> { Ok(input) }\n`,
    });
    expect(runFnode(mcpOnlyDir, ['build', '--mode', 'file']).status).toBe(0);
    const cargo1 = fs.readFileSync(path.join(mcpOnlyDir, '.workspace', 'Cargo.toml'), 'utf8');
    expect(cargo1).toContain('transport-streamable-http-server');
    expect(cargo1).toContain('hyper');
    expect(cargo1).not.toContain('tokio-tungstenite');

    const mcpWsDir = makeTempDir('fnet-rust-mcp-http-gate2-', {
      'fnode.yml': `name: mcp-ws-gate
features:
  s::runtime.type: rust
  cli:
    mcp:
      enabled: true
      ws: true
`,
      'src/index.rs': `pub fn default(input: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> { Ok(input) }\n`,
    });
    expect(runFnode(mcpWsDir, ['build', '--mode', 'file']).status).toBe(0);
    const cargo2 = fs.readFileSync(path.join(mcpWsDir, '.workspace', 'Cargo.toml'), 'utf8');
    expect(cargo2).toContain('tokio-tungstenite');
    expect(cargo2).toContain('futures-util');
  });
});

describe.skipIf(!HAS_CARGO)('Rust --cli-mode mcp --mcp-transport http: runtime behavior', () => {
  let syncBin;

  test('builds full sync MCP HTTP node with RUSTFLAGS=-Dwarnings', () => {
    const dir = makeTempDir('fnet-rust-mcp-http-sync-', {
      'fnode.yml': `name: mcp-http-demo
version: 2.0.0
input:
  type: object
  required: [name]
  properties:
    name: { type: string }
    fail: { type: boolean }
features:
  s::runtime.type: rust
  cli:
    host: 127.0.0.1
    port: 3000
    mcp:
      enabled: true
      resources: true
      path: custom-mcp
      hosts: [proxy.example.com]
      origins: [app.example.com, "moz-extension://*"]
      session_idle: 2
      http: true
      ws: true
`,
      'readme.md': `# mcp-http-demo\n\nStreamable HTTP test node.\n`,
      'src/index.rs': `use crate::FlowError;
use serde_json::{json, Value};

pub fn default(input: Value) -> Result<Value, FlowError> {
    if input.get("fail").and_then(Value::as_bool) == Some(true) {
        return Err(FlowError::new("No matcha left")
            .with_name("item.unknown")
            .with_code("OUT_OF_STOCK")
            .with_status(404));
    }
    let name = input.get("name").and_then(Value::as_str).unwrap_or("world");
    Ok(json!({ "hello": name }))
}
`,
    });
    const build = runFnode(dir, ['build', '--dev']);
    if (build.status !== 0) {
      throw new Error(`Rust MCP HTTP build failed:\n${build.stdout}\n${build.stderr}`);
    }
    syncBin = path.join(dir, '.workspace', '.bin', `mcp-http-demo${EXE_EXT}`);
    expect(fs.existsSync(syncBin)).toBe(true);
  }, 240_000);

  test('2025 sessions, batches, 2026-07-28 stateless, Accept/CORS/405, Host/Origin guards (before body), /input, /ws, smuggling & session eviction', async () => {
    const srv = await startMcpHttpServer(syncBin, ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-port', '0', '--cli-verbose']);
    try {
      const { port } = srv;
      const baseUrl = `http://127.0.0.1:${port}`;
      const mcpUrl = `${baseUrl}/custom-mcp`;
      const inputUrl = `${baseUrl}/custom-mcp/input`;

      // Startup stdout lines match Bun
      const logs = srv.getLogs().stdout;
      expect(logs).toContain('MCP server started with Streamable HTTP transport');
      expect(logs).toContain(`MCP endpoint: http://127.0.0.1:${port}/custom-mcp`);
      expect(logs).toContain(`HTTP endpoint: http://127.0.0.1:${port}/custom-mcp/input`);
      expect(logs).toContain(`WebSocket endpoint: ws://127.0.0.1:${port}/custom-mcp/ws`);
      expect(logs).toContain(`Listening on 127.0.0.1:${port}`);

      // 1. 2025 stateful session lifecycle: initialize -> notify -> tools/call -> resources -> batches -> DELETE -> 404
      const initResp = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
        }),
      });
      expect(initResp.status).toBe(200);
      expect(initResp.headers.get('content-type')).toContain('text/event-stream');
      expect(initResp.headers.get('access-control-allow-origin')).toBeNull();
      const sid = initResp.headers.get('mcp-session-id');
      expect(sid).toBeTruthy();
      const initMsgs = parseSseDataMessages(await initResp.text());
      expect(initMsgs[0].result.protocolVersion).toBe('2025-06-18');
      expect(initMsgs[0].result.capabilities.tools).toEqual({ listChanged: true });
      expect(initMsgs[0].result.capabilities.resources).toEqual({ listChanged: true });

      const notifResp = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', 'Mcp-Session-Id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      });
      expect(notifResp.status).toBe(202);

      // Query string on MCP path works (matching Bun url.pathname === mcpEndpoint)
      const callResp = await fetch(`${mcpUrl}?foo=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', 'Mcp-Session-Id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mcp-http-demo', arguments: { name: 'HttpAda' } } }),
      });
      expect(callResp.status).toBe(200);
      const callMsgs = parseSseDataMessages(await callResp.text());
      expect(JSON.parse(callMsgs[0].result.content[0].text)).toEqual({ hello: 'HttpAda' });

      // FlowError _meta over Streamable HTTP
      const failResp = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', 'Mcp-Session-Id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'mcp-http-demo', arguments: { name: 'Ada', fail: true } } }),
      });
      expect(failResp.status).toBe(200);
      const failMsgs = parseSseDataMessages(await failResp.text());
      expect(failMsgs[0].result.isError).toBe(true);
      expect(failMsgs[0].result._meta).toEqual({
        'ai.flownet/error': { name: 'item.unknown', code: 'OUT_OF_STOCK', status: 404 },
      });

      // Batches on 2025 session: requests -> 200 SSE with both replies; notifications only -> 202
      const batchResp = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', 'Mcp-Session-Id': sid },
        body: JSON.stringify([
          { jsonrpc: '2.0', id: 10, method: 'ping' },
          { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'mcp-http-demo', arguments: { name: 'BatchAda' } } },
        ]),
      });
      expect(batchResp.status).toBe(200);
      expect(batchResp.headers.get('content-type')).toContain('text/event-stream');
      const batchMsgs = parseSseDataMessages(await batchResp.text());
      expect(batchMsgs.find((m) => m.id === 10)?.result).toEqual({});
      expect(JSON.parse(batchMsgs.find((m) => m.id === 11)?.result?.content?.[0]?.text)).toEqual({ hello: 'BatchAda' });

      const notifBatch = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', 'Mcp-Session-Id': sid },
        body: JSON.stringify([{ jsonrpc: '2.0', method: 'notifications/initialized' }]),
      });
      expect(notifBatch.status).toBe(202);

      const batchNoSid = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
        body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }]),
      });
      expect(batchNoSid.status).toBe(400);

      // Bad session id -> 404; missing session id -> 400
      const badSidPost = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', 'Mcp-Session-Id': 'unknown-sid' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} }),
      });
      expect(badSidPost.status).toBe(404);

      const noSidPost = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} }),
      });
      expect(noSidPost.status).toBe(400);

      const badSidGet = await fetch(mcpUrl, {
        method: 'GET',
        headers: { 'Accept': 'text/event-stream', 'Mcp-Session-Id': 'unknown-sid' },
      });
      expect(badSidGet.status).toBe(404);

      const noSidGet = await fetch(mcpUrl, {
        method: 'GET',
        headers: { 'Accept': 'text/event-stream' },
      });
      expect(noSidGet.status).toBe(400);

      // DELETE ends session -> subsequent POST gets 404
      const delResp = await fetch(mcpUrl, { method: 'DELETE', headers: { 'Mcp-Session-Id': sid } });
      expect([200, 202]).toContain(delResp.status);
      const afterDel = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', 'Mcp-Session-Id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/list', params: {} }),
      });
      expect(afterDel.status).toBe(404);

      // 2. 2026-07-28 stateless discover & tools/call
      const meta26 = {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'c26', version: '1.0' },
        'io.modelcontextprotocol/clientCapabilities': {},
      };
      const discResp = await fetch(mcpUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/event-stream',
          'MCP-Protocol-Version': '2026-07-28',
          'Mcp-Method': 'server/discover',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 20, method: 'server/discover', params: { _meta: meta26 } }),
      });
      expect(discResp.status).toBe(200);
      expect(discResp.headers.get('content-type')).toContain('application/json');
      expect(discResp.headers.get('mcp-session-id')).toBeNull();
      const discJson = await discResp.json();
      expect(discJson.result.supportedVersions).toContain('2026-07-28');

      const call26Resp = await fetch(mcpUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/event-stream',
          'MCP-Protocol-Version': '2026-07-28',
          'Mcp-Method': 'tools/call',
          'Mcp-Name': 'mcp-http-demo',
        },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 21, method: 'tools/call',
          params: { name: 'mcp-http-demo', arguments: { name: 'Stateless26' }, _meta: meta26 },
        }),
      });
      expect(call26Resp.status).toBe(200);
      const call26Json = await call26Resp.json();
      expect(JSON.parse(call26Json.result.content[0].text)).toEqual({ hello: 'Stateless26' });

      // 3. Accept / Content-Type / OPTIONS 405 / 404
      for (const acc of ['application/json', 'text/event-stream', '*/*', null]) {
        const hdrs = { 'Content-Type': 'application/json' };
        if (acc) hdrs['Accept'] = acc;
        const r = await fetch(mcpUrl, { method: 'POST', headers: hdrs, body: '{}' });
        expect(r.status).toBe(406);
      }
      const badCt = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain', 'Accept': 'application/json, text/event-stream' },
        body: '{}',
      });
      expect(badCt.status).toBe(415);

      const optResp = await fetch(mcpUrl, { method: 'OPTIONS', headers: { 'Origin': 'http://localhost:3000' } });
      expect(optResp.status).toBe(405);
      expect(optResp.headers.get('allow')).toBe('GET, POST, DELETE');
      expect(optResp.headers.get('access-control-allow-origin')).toBeNull();

      const notFound = await fetch(`${baseUrl}/wrong`, { method: 'POST' });
      expect(notFound.status).toBe(404);

      // 4. Host & Origin DNS-rebinding guards (tested BEFORE reading body via huge Content-Length + no body!)
      for (const ep of ['/custom-mcp', '/custom-mcp/input', '/custom-mcp/ws']) {
        const evilHostRaw = await rawHttp(
          port,
          `POST ${ep} HTTP/1.1\r\nHost: evil.com:${port}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: 999999\r\n\r\n`,
          { timeoutMs: 1500 },
        );
        expect(evilHostRaw).toContain('HTTP/1.1 403 Forbidden');
        expect(evilHostRaw).toContain('Invalid Host: evil.com');

        const evilOriginRaw = await rawHttp(
          port,
          `POST ${ep} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: http://evil.com\r\nContent-Type: application/json\r\nContent-Length: 999999\r\n\r\n`,
          { timeoutMs: 1500 },
        );
        expect(evilOriginRaw).toContain('HTTP/1.1 403 Forbidden');
        expect(evilOriginRaw).toContain('Invalid Origin: evil.com');
      }

      const nullOrigin = await fetch(mcpUrl, { method: 'POST', headers: { 'Origin': 'null', 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' }, body: '{}' });
      expect(nullOrigin.status).toBe(403);
      expect((await nullOrigin.json()).error.message).toContain('Invalid Origin header: null');

      // Allowed custom Host (proxy.example.com) and custom Origins (app.example.com, moz-extension://*)
      const okProxyRaw = await rawHttp(
        port,
        `POST /custom-mcp/input HTTP/1.1\r\nHost: proxy.example.com:${port}\r\nOrigin: https://app.example.com:8443\r\nContent-Type: application/json\r\nContent-Length: 15\r\nConnection: close\r\n\r\n{"name":"Prox"}`,
      );
      expect(okProxyRaw).toContain('HTTP/1.1 200 OK');
      expect(okProxyRaw).toContain('{"hello":"Prox"}');

      const okExtOrigin = await fetch(inputUrl, {
        method: 'POST',
        headers: { 'Origin': 'moz-extension://1234-5678', 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'ExtAda' }),
      });
      expect(okExtOrigin.status).toBe(200);
      expect(await okExtOrigin.json()).toEqual({ hello: 'ExtAda' });

      // 5. Companion /<path>/input error & non-POST 404
      const inputErr = await fetch(inputUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Ada', fail: true }) });
      expect(inputErr.status).toBe(500);
      expect((await inputErr.json()).error).toContain('No matcha left');
      expect((await fetch(inputUrl)).status).toBe(404);

      // 6. Companion /<path>/ws (JSON + Core error keeping socket open)
      await new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/custom-mcp/ws`);
        const replies = [];
        const timer = setTimeout(() => { ws.close(); reject(new Error('WS timeout')); }, 5000);
        ws.onopen = () => {
          ws.send(JSON.stringify({ name: 'WsAda' }));
          ws.send(JSON.stringify({ name: 'WsFail', fail: true }));
        };
        ws.onmessage = (ev) => {
          replies.push(JSON.parse(String(ev.data)));
          if (replies.length === 2) {
            clearTimeout(timer);
            ws.close();
            expect(replies).toContainEqual({ hello: 'WsAda' });
            expect(replies.some((r) => typeof r.error === 'string' && r.error.includes('No matcha left'))).toBe(true);
            resolve();
          }
        };
        ws.onerror = (e) => { clearTimeout(timer); reject(e); };
      });

      // 7. Shared HTTP hardening: CL+TE smuggling (400), >16 KiB header (431), HTTP/1.1 missing Host (400)
      const smuggle = await rawHttp(
        port,
        `POST /custom-mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n0\r\n\r\n`,
      );
      expect(smuggle).toContain('HTTP/1.1 400');

      const hugeHdr = await rawHttp(
        port,
        `GET /custom-mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nX-Big: ${'a'.repeat(17 * 1024)}\r\nConnection: close\r\n\r\n`,
      );
      expect(hugeHdr).toContain('HTTP/1.1 431');

      const noHost = await rawHttp(port, `GET /custom-mcp HTTP/1.1\r\nConnection: close\r\n\r\n`);
      expect(noHost).toContain('HTTP/1.1 400');

      // 8. Session idle eviction (cli.mcp.session_idle: 2)
      const idleInit = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 50, method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'idle', version: '1.0' } },
        }),
      });
      expect(idleInit.status).toBe(200);
      const idleSid = idleInit.headers.get('mcp-session-id');
      await idleInit.text();
      await new Promise((r) => setTimeout(r, 2600));
      const evicted = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', 'Mcp-Session-Id': idleSid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 51, method: 'tools/list', params: {} }),
      });
      expect(evicted.status).toBe(404);

      // Verbose log recorded requests
      expect(srv.getLogs().stdout).toContain('[MCP] POST /custom-mcp');
    } finally {
      await srv.stop();
    }
  }, 30_000);

  test('GET SSE stream stays open past the 12s header timeout and delivers server-initiated SSE events past 12s', async () => {
    const srv = await startMcpHttpServer(syncBin, ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-port', '0']);
    try {
      const mcpUrl = `http://127.0.0.1:${srv.port}/custom-mcp`;
      const initResp = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'sse', version: '1.0' } },
        }),
      });
      expect(initResp.status).toBe(200);
      const sid = initResp.headers.get('mcp-session-id');
      await initResp.text();

      const ac = new AbortController();
      const sseResp = await fetch(mcpUrl, {
        method: 'GET',
        headers: { 'Accept': 'text/event-stream', 'Mcp-Session-Id': sid },
        signal: ac.signal,
      });
      expect(sseResp.status).toBe(200);
      expect(sseResp.headers.get('content-type')).toContain('text/event-stream');

      const reader = sseResp.body.getReader();
      const decoder = new TextDecoder();
      const t0 = Date.now();
      let receivedInitial = '';
      let receivedAfter12s = '';

      // Read initial priming frame, then wait past 12s (rmcp keep-alive fires at 15s)
      while (true) {
        const { done, value } = await Promise.race([
          reader.read(),
          new Promise((_, rej) => setTimeout(() => rej(new Error('Timed out waiting for SSE keep-alive past 12s')), 20_000)),
        ]);
        if (done) {
          throw new Error(`SSE stream closed unexpectedly after ${Date.now() - t0}ms`);
        }
        const chunk = decoder.decode(value, { stream: true });
        const elapsed = Date.now() - t0;
        if (elapsed < 12_000) {
          receivedInitial += chunk;
        } else {
          receivedAfter12s += chunk;
          break;
        }
      }
      ac.abort();
      expect(receivedInitial).toContain('retry:');
      expect(receivedAfter12s.length).toBeGreaterThan(0);
    } finally {
      await srv.stop();
    }
  }, 30_000);

  test('async Core MCP HTTP + non-loopback 0.0.0.0 bind + <BIN>_PORT env precedence + panic recovery', async () => {
    const dir = makeTempDir('fnet-rust-mcp-http-async-', {
      'fnode.yml': `name: mcp-async-http
features:
  s::runtime.type: rust
  cli:
    port: 3000
    mcp:
      enabled: true
`,
      'src/index.rs': `use serde_json::{json, Value};

pub async fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    if input.get("panic").and_then(Value::as_bool) == Some(true) {
        panic!("async http mcp panic");
    }
    let name = input.get("name").and_then(Value::as_str).unwrap_or("world");
    Ok(json!({ "async_hello": name }))
}
`,
    });
    const build = runFnode(dir, ['build', '--dev']);
    if (build.status !== 0) {
      throw new Error(`Async MCP HTTP build failed:\n${build.stdout}\n${build.stderr}`);
    }
    const asyncBin = path.join(dir, '.workspace', '.bin', `mcp-async-http${EXE_EXT}`);
    const srv = await startMcpHttpServer(
      asyncBin,
      ['--cli-mode', 'mcp', '--mcp-transport', 'http'],
      { env: { ...process.env, MCP_ASYNC_HTTP_PORT: '0' } },
    );
    try {
      const { port } = srv;
      expect(port).toBeGreaterThan(0);

      // Non-loopback default bind (no cli.mcp.hosts/origins) allows arbitrary Host & Origin (matching Bun)
      const initBody = JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'a', version: '1.0' } },
      });
      const rawInit = await rawHttp(
        port,
        `POST /mcp HTTP/1.1\r\nHost: custom.example:${port}\r\nOrigin: https://anywhere.example\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: ${Buffer.byteLength(initBody)}\r\nConnection: close\r\n\r\n${initBody}`,
      );
      expect(rawInit).toContain('HTTP/1.1 200 OK');
      const sidMatch = rawInit.match(/mcp-session-id:\s*([^\r\n]+)/i);
      expect(sidMatch).toBeTruthy();
      const sid = sidMatch[1].trim();

      // Async panic returns isError: true and server stays alive
      const panicResp = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', 'Mcp-Session-Id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mcp-async-http', arguments: { panic: true } } }),
      });
      expect(panicResp.status).toBe(200);
      const panicMsgs = parseSseDataMessages(await panicResp.text());
      expect(panicMsgs[0].result.isError).toBe(true);
      expect(panicMsgs[0].result.content[0].text).toContain('async http mcp panic');

      const aliveResp = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', 'Mcp-Session-Id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'mcp-async-http', arguments: { name: 'StillUp' } } }),
      });
      expect(aliveResp.status).toBe(200);
      const aliveMsgs = parseSseDataMessages(await aliveResp.text());
      expect(JSON.parse(aliveMsgs[0].result.content[0].text)).toEqual({ async_hello: 'StillUp' });
    } finally {
      await srv.stop();
    }
  }, 240_000);
});
