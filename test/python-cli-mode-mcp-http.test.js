import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  computePythonCliMeta,
  PYTHON_MCP_VERSION,
  PYTHON_WEBSOCKETS_VERSION,
} from '../src/builder/api/init-features/python.js';
import deployToPypi from '../src/builder/deploy/pypi/index.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');

function findPython() {
  for (const bin of ['python3', 'python']) {
    const r = spawnSync(bin, ['--version'], { encoding: 'utf8' });
    if (r.status === 0) return bin;
  }
  return null;
}

const PYTHON_BIN = findPython();
const HAS_MCP_WS = Boolean(
  PYTHON_BIN &&
  spawnSync(PYTHON_BIN, ['-c', 'import mcp.server.streamable_http_manager, h11, websockets.server'], { stdio: 'ignore' }).status === 0
);
const HAS_CONDA = spawnSync('conda', ['--version'], { stdio: 'ignore' }).status === 0;

const TMP_DIRS = [];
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
    env: { ...process.env, ...envExtra },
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
    sock.on('error', (err) => { clearTimeout(timer); if (data) resolve(data); else reject(err); });
  });
}

async function startMcpHttpServer(pyBin, cliFile, wsSrc, args, { cwd, env = {}, timeoutMs = 10_000 } = {}) {
  const child = spawn(pyBin, [cliFile, ...args], {
    cwd,
    env: { ...process.env, PYTHONPATH: wsSrc, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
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
      reject(new Error(`Timed out waiting for Python MCP HTTP startup. stdout=${stdout} stderr=${stderr}`));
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
      reject(new Error(`Python MCP HTTP server exited early (code=${code}, signal=${signal}): ${stderr || stdout}`));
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

describe('Phase 6.4b: Python --cli-mode mcp --mcp-transport http: dependency gating & to-pyip', () => {
  test('gates websockets==15.0.1 strictly on cli.mcp.ws: true and rejects <0.16.0 h11 / <14.0 websockets pins', async () => {
    const mcpOnlyMeta = computePythonCliMeta({
      name: 'mcp-only-gate',
      features: { runtime: { type: 'python' }, cli: { mcp: { enabled: true } } },
    });
    expect(mcpOnlyMeta.mcpEnabled).toBe(true);
    expect(mcpOnlyMeta.mcpWsEndpointEnabled).toBe(false);
    expect(mcpOnlyMeta.requiredPackages).toEqual([{ package: 'mcp', version: PYTHON_MCP_VERSION }]);

    const mcpWsMeta = computePythonCliMeta({
      name: 'mcp-ws-gate',
      features: { runtime: { type: 'python' }, cli: { mcp: { enabled: true, ws: true } } },
    });
    expect(mcpWsMeta.mcpWsEndpointEnabled).toBe(true);
    expect(mcpWsMeta.requiredPackages).toEqual([
      { package: 'websockets', version: PYTHON_WEBSOCKETS_VERSION },
      { package: 'mcp', version: PYTHON_MCP_VERSION },
    ]);

    // Refuse unsafe h11 pin on MCP project (CVE-2025-43859)
    expect(() =>
      computePythonCliMeta({
        name: 'bad-h11',
        dependencies: ['h11==0.14.0'],
        features: { runtime: { type: 'python' }, cli: { mcp: { enabled: true } } },
      })
    ).toThrow(/h11>=0\.16\.0/);

    // Refuse unsafe websockets pin when cli.mcp.ws: true
    expect(() =>
      computePythonCliMeta({
        name: 'bad-ws',
        dependencies: ['websockets==12.0'],
        features: { runtime: { type: 'python' }, cli: { mcp: { enabled: true, ws: true } } },
      })
    ).toThrow(/websockets>=14\.0/);

    // Verify to-pyip dryRun matches gating for mcp-ws
    const mcpWsDir = makeTempDir('fnet-py64b-gate-', {
      'fnode.yml': `name: mcp-ws-gate\nfeatures:\n  s::runtime.type: python\n  cli:\n    mcp:\n      enabled: true\n      ws: true\n`,
      'src/index.py': `def default(**kwargs):\n    return kwargs\n`,
    });
    expect(runFnode(mcpWsDir, ['build', '--mode', 'file']).status).toBe(0);
    const pyipRes = await deployToPypi({
      atom: {
        doc: {
          name: 'mcp-ws-gate',
          features: { runtime: { type: 'python' }, cli: { enabled: true, mcp: { enabled: true, ws: true } } },
        },
      },
      target: { name: 'pypi', version: '0.1.0', dryRun: true, params: { name: 'mcp_ws_gate' } },
      projectDir: path.join(mcpWsDir, '.workspace'),
      context: { tags: [] },
      yamlTarget: { set() {} },
      dependencies: [],
    });
    const setupPy = fs.readFileSync(path.join(pyipRes.deployer.outDir, 'setup.py'), 'utf8');
    expect(setupPy).toContain(`"mcp==${PYTHON_MCP_VERSION}"`);
    expect(setupPy).toContain(`"websockets==${PYTHON_WEBSOCKETS_VERSION}"`);
  });
});

describe.skipIf(!(HAS_MCP_WS || HAS_CONDA))('Phase 6.4b: Python --cli-mode mcp --mcp-transport http: runtime behavior & #289 security', () => {
  let pyBin;
  let syncDir;
  let syncWsSrc;
  let syncCliFile;

  test('builds full sync MCP HTTP node (with /input, /ws, resources, hosts, origins, session_idle)', () => {
    syncDir = makeTempDir('fnet-py64b-sync-', {
      'fnode.yml': `name: mcp-http-demo
version: 2.0.0
input:
  type: object
  required: [name]
  properties:
    name: { type: string }
    fail: { type: boolean }
features:
  s::runtime.type: python
  cli:
    host: 127.0.0.1
    port: 3000
    mcp:
      enabled: true
      resources: true
      path: custom-mcp
      hosts: [proxy.example.com, CaseHost.Example]
      origins: [app.example.com, "moz-extension://*"]
      session_idle: 2
      http: true
      ws: true
`,
      'readme.md': `# mcp-http-demo\n\nStreamable HTTP test node.\n`,
      'src/index.py': `CALL_COUNT = 0

class DemoFlowError(Exception):
    def __init__(self, message, *, name=None, code=None, status=None):
        super().__init__(message)
        self.message = message
        self.name = name
        self.code = code
        self.status = status

def default(name="world", fail=False, **kwargs):
    global CALL_COUNT
    CALL_COUNT += 1
    if fail:
        raise DemoFlowError("No matcha left", name="item.unknown", code="OUT_OF_STOCK", status=404)
    return {"hello": name, "calls": CALL_COUNT, "len": len(str(name))}
`,
    });
    const build = runFnode(syncDir, ['build', ...(HAS_MCP_WS ? ['--mode', 'file'] : [])]);
    if (build.status !== 0) {
      throw new Error(`Python MCP HTTP build failed:\n${build.stdout}\n${build.stderr}`);
    }
    syncWsSrc = path.join(syncDir, '.workspace', 'src');
    syncCliFile = path.join(syncWsSrc, 'cli', 'index.py');
    const condaPy = path.join(syncDir, '.workspace', '.conda', process.platform === 'win32' ? 'python.exe' : path.join('bin', 'python'));
    pyBin = HAS_MCP_WS ? PYTHON_BIN : condaPy;
    expect(fs.existsSync(syncCliFile)).toBe(true);
  }, 240_000);

  test('2025 sessions, atomic batches, 2026-07-28 stateless, Accept/CORS/405, pre-body Host/Origin guards, /input, /ws, #289 smuggling & session eviction', async () => {
    const srv = await startMcpHttpServer(
      pyBin,
      syncCliFile,
      syncWsSrc,
      ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-port', '0', '--cli-verbose'],
      { cwd: syncDir }
    );
    try {
      const { port } = srv;
      const baseUrl = `http://127.0.0.1:${port}`;
      const mcpUrl = `${baseUrl}/custom-mcp`;
      const inputUrl = `${baseUrl}/custom-mcp/input`;

      // Startup stdout lines match Bun & Rust
      const logs = srv.getLogs().stdout;
      expect(logs).toContain('MCP server started with Streamable HTTP transport');
      expect(logs).toContain(`MCP endpoint: http://127.0.0.1:${port}/custom-mcp`);
      expect(logs).toContain(`HTTP endpoint: http://127.0.0.1:${port}/custom-mcp/input`);
      expect(logs).toContain(`WebSocket endpoint: ws://127.0.0.1:${port}/custom-mcp/ws`);
      expect(logs).toContain(`Listening on 127.0.0.1:${port}`);

      // 1. 2025 stateful session lifecycle: initialize -> notify -> tools/call -> batches -> DELETE -> 404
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
      expect(initMsgs[0].result.capabilities.resources).toMatchObject({ listChanged: true });

      const notifResp = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', 'Mcp-Session-Id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      });
      expect(notifResp.status).toBe(202);

      // Query string on MCP path works & echoes mcp-session-id header
      const callResp = await fetch(`${mcpUrl}?foo=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', 'Mcp-Session-Id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mcp-http-demo', arguments: { name: 'HttpAda' } } }),
      });
      expect(callResp.status).toBe(200);
      expect(callResp.headers.get('mcp-session-id')).toBe(sid);
      const callMsgs = parseSseDataMessages(await callResp.text());
      expect(JSON.parse(callMsgs[0].result.content[0].text).hello).toBe('HttpAda');

      // Re-initialize on existing session -> 400 JSON-RPC -32600
      const reInitResp = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', 'Mcp-Session-Id': sid },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 201, method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
        }),
      });
      expect(reInitResp.status).toBe(400);
      expect(await reInitResp.json()).toEqual({
        jsonrpc: '2.0',
        error: { code: -32600, message: 'Invalid Request: Server already initialized' },
        id: null,
      });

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

      // Batches on 2025 session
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
      expect(batchResp.headers.get('mcp-session-id')).toBe(sid);
      const batchMsgs = parseSseDataMessages(await batchResp.text());
      expect(batchMsgs.find((m) => m.id === 10)?.result).toEqual({});
      const batchCallData = JSON.parse(batchMsgs.find((m) => m.id === 11)?.result?.content?.[0]?.text);
      expect(batchCallData.hello).toBe('BatchAda');
      const callsBeforeBadBatch = batchCallData.calls;

      // Atomic batch validation: [valid tools/call, invalid element] -> 400 -32600, runs NOTHING
      const atomicBadBatch = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', 'Mcp-Session-Id': sid },
        body: JSON.stringify([
          { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'mcp-http-demo', arguments: { name: 'MustNotRun' } } },
          { foo: 'bar' },
        ]),
      });
      expect(atomicBadBatch.status).toBe(400);
      expect(await atomicBadBatch.json()).toEqual({
        jsonrpc: '2.0',
        error: { code: -32600, message: 'Bad Request: JSON-RPC batch contains an invalid message' },
        id: null,
      });

      const verifyCountResp = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', 'Mcp-Session-Id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'mcp-http-demo', arguments: { name: 'AfterBadBatch' } } }),
      });
      expect(verifyCountResp.status).toBe(200);
      expect(JSON.parse(parseSseDataMessages(await verifyCountResp.text())[0].result.content[0].text).calls).toBe(callsBeforeBadBatch + 1);

      // Empty batch [] -> 400 -32600
      const emptyBatch = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', 'Mcp-Session-Id': sid },
        body: '[]',
      });
      expect(emptyBatch.status).toBe(400);
      expect(await emptyBatch.json()).toEqual({
        jsonrpc: '2.0',
        error: { code: -32600, message: 'Bad Request: empty JSON-RPC batch' },
        id: null,
      });

      // Batch re-initialize -> 400 -32600
      const reInitBatch = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', 'Mcp-Session-Id': sid },
        body: JSON.stringify([
          { jsonrpc: '2.0', id: 14, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'b', version: '1.0' } } },
        ]),
      });
      expect(reInitBatch.status).toBe(400);
      expect((await reInitBatch.json()).error).toEqual({ code: -32600, message: 'Invalid Request: Server already initialized' });

      // [initialize] batch without session opens a new session
      const initBatchResp = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
        body: JSON.stringify([
          { jsonrpc: '2.0', id: 15, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'binit', version: '1.0' } } },
        ]),
      });
      expect(initBatchResp.status).toBe(200);
      const batchSid = initBatchResp.headers.get('mcp-session-id');
      expect(batchSid).toBeTruthy();
      expect(parseSseDataMessages(await initBatchResp.text()).find((m) => m.id === 15)?.result?.protocolVersion).toBe('2025-06-18');
      await fetch(mcpUrl, { method: 'DELETE', headers: { 'Mcp-Session-Id': batchSid } });

      // 2026-07-28 batch -> 400 -32600
      const batch26 = await fetch(mcpUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/event-stream',
          'MCP-Protocol-Version': '2026-07-28',
        },
        body: JSON.stringify([{ jsonrpc: '2.0', id: 16, method: 'ping' }]),
      });
      expect(batch26.status).toBe(400);
      expect((await batch26.json()).error).toEqual({
        code: -32600,
        message: 'Bad Request: batches may not contain 2026-07-28 requests',
      });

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
      expect((await batchNoSid.json()).error).toEqual({ code: -32000, message: 'Bad Request: Server not initialized' });

      // Bad session id -> 404 -32001; missing session id -> 400 -32000; bad protocol version -> 400 -32000; invalid JSON -> 400 -32700
      const badSidPost = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', 'Mcp-Session-Id': 'unknown-sid' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} }),
      });
      expect(badSidPost.status).toBe(404);
      expect(await badSidPost.json()).toEqual({ jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null });

      const noSidPost = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} }),
      });
      expect(noSidPost.status).toBe(400);
      expect(await noSidPost.json()).toEqual({ jsonrpc: '2.0', error: { code: -32000, message: 'Bad Request: Server not initialized' }, id: null });

      const badProtoPost = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', 'Mcp-Session-Id': sid, 'MCP-Protocol-Version': '1999-01-01' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 55, method: 'tools/list', params: {} }),
      });
      expect(badProtoPost.status).toBe(400);
      const badProtoJson = await badProtoPost.json();
      expect(badProtoJson.error.code).toBe(-32000);
      expect(badProtoJson.error.message).toContain('Unsupported protocol version: 1999-01-01');

      const invalidJsonPost = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', 'Mcp-Session-Id': sid },
        body: '{not-valid-json',
      });
      expect(invalidJsonPost.status).toBe(400);
      expect(await invalidJsonPost.json()).toEqual({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error: Invalid JSON' }, id: null });

      const badSidGet = await fetch(mcpUrl, { method: 'GET', headers: { 'Accept': 'text/event-stream', 'Mcp-Session-Id': 'unknown-sid' } });
      expect(badSidGet.status).toBe(404);
      expect((await badSidGet.json()).error).toEqual({ code: -32001, message: 'Session not found' });

      const noSidGet = await fetch(mcpUrl, { method: 'GET', headers: { 'Accept': 'text/event-stream' } });
      expect(noSidGet.status).toBe(400);
      expect((await noSidGet.json()).error).toEqual({ code: -32000, message: 'Bad Request: Server not initialized' });

      // GET / DELETE with MCP-Protocol-Version: 2026-07-28 and no session -> 400 -32000
      const get26NoSid = await fetch(mcpUrl, { method: 'GET', headers: { 'Accept': 'text/event-stream', 'MCP-Protocol-Version': '2026-07-28' } });
      expect(get26NoSid.status).toBe(400);
      expect((await get26NoSid.json()).error).toEqual({ code: -32000, message: 'Bad Request: Server not initialized' });

      const del26NoSid = await fetch(mcpUrl, { method: 'DELETE', headers: { 'MCP-Protocol-Version': '2026-07-28' } });
      expect(del26NoSid.status).toBe(400);
      expect((await del26NoSid.json()).error).toEqual({ code: -32000, message: 'Bad Request: Server not initialized' });

      // DELETE ends session -> subsequent POST gets 404 -32001
      const delResp = await fetch(mcpUrl, { method: 'DELETE', headers: { 'Mcp-Session-Id': sid } });
      expect([200, 202]).toContain(delResp.status);
      const afterDel = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', 'Mcp-Session-Id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/list', params: {} }),
      });
      expect(afterDel.status).toBe(404);
      expect((await afterDel.json()).error).toEqual({ code: -32001, message: 'Session not found' });

      // 2. 2026-07-28 stateless server/discover & tools/call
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
      expect(discJson.result.capabilities.tools).toEqual({ listChanged: true });
      expect(discJson.result.capabilities.resources).toMatchObject({ listChanged: true });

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
      expect(JSON.parse((await call26Resp.json()).result.content[0].text).hello).toBe('Stateless26');

      // 3. Accept / Content-Type / OPTIONS 405 (no CORS) / 413 body cap (4 MiB MCP, 128 MiB /input)
      for (const acc of ['application/json', 'text/event-stream', '*/*', null]) {
        const hdrs = { 'Content-Type': 'application/json' };
        if (acc) hdrs['Accept'] = acc;
        const r = await fetch(mcpUrl, { method: 'POST', headers: hdrs, body: '{}' });
        expect(r.status).toBe(406);
        expect((await r.json()).error.code).toBe(-32000);
      }
      const badCt = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain', 'Accept': 'application/json, text/event-stream' },
        body: '{}',
      });
      expect(badCt.status).toBe(415);
      expect(await badCt.json()).toEqual({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Unsupported Media Type: Content-Type must be application/json' },
        id: null,
      });

      const optResp = await fetch(mcpUrl, { method: 'OPTIONS', headers: { 'Origin': 'http://localhost:3000' } });
      expect(optResp.status).toBe(405);
      expect(optResp.headers.get('allow')).toBe('GET, POST, DELETE');
      expect(optResp.headers.get('access-control-allow-origin')).toBeNull();
      expect(await optResp.json()).toEqual({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });

      // > 4 MiB on MCP endpoint -> 413 JSON-RPC -32000
      const over4MiB = JSON.stringify({
        jsonrpc: '2.0', id: 99, method: 'tools/call',
        params: { name: 'mcp-http-demo', arguments: { name: 'x'.repeat(4 * 1024 * 1024 + 128) } },
      });
      const tooBigMcp = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
        body: over4MiB,
      });
      expect(tooBigMcp.status).toBe(413);
      expect(await tooBigMcp.json()).toEqual({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Payload Too Large: Request body must not exceed 4194304 bytes' },
        id: null,
      });

      // > 4 MiB on /<path>/input allowed (up to 128 MiB), > 128 MiB -> 413
      const bigInputName = 'y'.repeat(4 * 1024 * 1024 + 128);
      const bigInputResp = await fetch(inputUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: bigInputName }),
      });
      expect(bigInputResp.status).toBe(200);
      expect((await bigInputResp.json()).len).toBe(bigInputName.length);

      const over128MiBInput = await rawHttp(
        port,
        `POST /custom-mcp/input HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: ${129 * 1024 * 1024}\r\nConnection: close\r\n\r\n`,
        { timeoutMs: 1500 },
      );
      expect(over128MiBInput).toContain('HTTP/1.1 413');

      const wrong404 = await fetch(`${baseUrl}/wrong`, { method: 'POST' });
      expect(wrong404.status).toBe(404);
      expect(wrong404.headers.get('content-type')).toContain('text/plain');
      expect(await wrong404.text()).toBe('Not found');

      // Non-upgraded GET /<path>/ws also returns 404 text/plain "Not found"
      const ws404 = await fetch(`${baseUrl}/custom-mcp/ws`, { method: 'GET' });
      expect(ws404.status).toBe(404);
      expect(ws404.headers.get('content-type')).toContain('text/plain');
      expect(await ws404.text()).toBe('Not found');

      // 4. Pre-body Host & Origin DNS-rebinding guards (huge Content-Length + no body!)
      for (const ep of ['/custom-mcp', '/custom-mcp/input', '/custom-mcp/ws']) {
        const evilHostRaw = await rawHttp(
          port,
          `POST ${ep} HTTP/1.1\r\nHost: evil.com:${port}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: 999999\r\n\r\n`,
          { timeoutMs: 1500 },
        );
        expect(evilHostRaw).toContain('HTTP/1.1 403');
        expect(evilHostRaw).toContain('Invalid Host: evil.com');

        const evilOriginRaw = await rawHttp(
          port,
          `POST ${ep} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: http://evil.com\r\nContent-Type: application/json\r\nContent-Length: 999999\r\n\r\n`,
          { timeoutMs: 1500 },
        );
        expect(evilOriginRaw).toContain('HTTP/1.1 403');
        expect(evilOriginRaw).toContain('Invalid Origin: evil.com');
      }

      const nullOrigin = await fetch(mcpUrl, { method: 'POST', headers: { 'Origin': 'null', 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' }, body: '{}' });
      expect(nullOrigin.status).toBe(403);
      expect((await nullOrigin.json()).error.message).toContain('Invalid Origin header: null');

      // Duplicate Host headers -> 403 JSON-RPC -32000
      const dupHostRaw = await rawHttp(
        port,
        `POST /custom-mcp/input HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nHost: evil.com\r\nContent-Type: application/json\r\nContent-Length: 14\r\nConnection: close\r\n\r\n{"name":"Dup"}`,
      );
      expect(dupHostRaw).toContain('HTTP/1.1 403');
      expect(dupHostRaw).toContain('duplicate Host headers');

      // Case-sensitive cli.mcp.hosts
      const caseHostRaw = await rawHttp(
        port,
        `POST /custom-mcp/input HTTP/1.1\r\nHost: casehost.example:${port}\r\nContent-Type: application/json\r\nContent-Length: 15\r\nConnection: close\r\n\r\n{"name":"Case"}`,
      );
      expect(caseHostRaw).toContain('HTTP/1.1 403');
      expect(caseHostRaw).toContain('Invalid Host: casehost.example');

      // Allowed custom Host (proxy.example.com) and Origins (app.example.com, moz-extension://*),
      // with case-insensitive incoming scheme & host matching Bun, plus empty Origin passing,
      // userinfo Origin refused like Rust, and Missing Host header wording.
      const okProxyRaw = await rawHttp(
        port,
        `POST /custom-mcp/input HTTP/1.1\r\nHost: PROXY.EXAMPLE.COM:${port}\r\nOrigin: HTTPS://APP.EXAMPLE.COM:8443\r\nContent-Type: application/json\r\nContent-Length: 15\r\nConnection: close\r\n\r\n{"name":"Prox"}`,
      );
      expect(okProxyRaw).toContain('HTTP/1.1 200');
      expect(okProxyRaw).toContain('"hello":"Prox"');

      const okExtOrigin = await fetch(inputUrl, {
        method: 'POST',
        headers: { 'Origin': 'MOZ-EXTENSION://1234-5678', 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'ExtAda' }),
      });
      expect(okExtOrigin.status).toBe(200);
      expect((await okExtOrigin.json()).hello).toBe('ExtAda');

      const emptyOrigin = await rawHttp(
        port,
        `POST /custom-mcp/input HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: \r\nContent-Type: application/json\r\nContent-Length: 15\r\nConnection: close\r\n\r\n{"name":"Empt"}`,
      );
      expect(emptyOrigin).toContain('HTTP/1.1 200');
      expect(emptyOrigin).toContain('"hello":"Empt"');

      const userinfoOrigin = await rawHttp(
        port,
        `POST /custom-mcp/input HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: http://user@localhost\r\nContent-Type: application/json\r\nContent-Length: 15\r\nConnection: close\r\n\r\n{"name":"User"}`,
      );
      expect(userinfoOrigin).toContain('HTTP/1.1 403');
      expect(userinfoOrigin).toContain('Invalid Origin header: http://user@localhost');

      const missingHostHttp10 = await rawHttp(
        port,
        `POST /custom-mcp/input HTTP/1.0\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}`,
      );
      expect(missingHostHttp10).toContain('403');
      expect(missingHostHttp10).toContain('Missing Host header');

      // 5. Companion /<path>/input error & non-POST 404 (text/plain "Not found")
      const inputErr = await fetch(inputUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Ada', fail: true }) });
      expect(inputErr.status).toBe(500);
      expect((await inputErr.json()).error).toContain('No matcha left');
      const getInput404 = await fetch(inputUrl);
      expect(getInput404.status).toBe(404);
      expect(getInput404.headers.get('content-type')).toContain('text/plain');
      expect(await getInput404.text()).toBe('Not found');

      // 6. Companion /<path>/ws (JSON + invalid JSON parse error + non-object + Core error without type:processing_error + 16 MiB cap 1009 + HTTP/1.0 400)
      await new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/custom-mcp/ws`);
        const replies = [];
        const timer = setTimeout(() => { ws.close(); reject(new Error('WS timeout')); }, 5000);
        ws.onopen = () => {
          ws.send(JSON.stringify({ name: 'WsAda' }));
          ws.send(JSON.stringify({ name: 'WsFail', fail: true }));
          ws.send('{bad');
        };
        ws.onmessage = (ev) => {
          replies.push(JSON.parse(String(ev.data)));
          if (replies.length === 3) {
            clearTimeout(timer);
            ws.close();
            expect(replies.some((r) => r.hello === 'WsAda')).toBe(true);
            const failReply = replies.find((r) => typeof r.error === 'string' && r.error.includes('No matcha left'));
            expect(failReply).toBeTruthy();
            expect(failReply.type).toBeUndefined();
            const badJsonReply = replies.find((r) => typeof r.error === 'string' && r.error.startsWith('JSON Parse error'));
            expect(badJsonReply).toBeTruthy();
            expect(badJsonReply.type).toBeUndefined();
            resolve();
          }
        };
        ws.onerror = (e) => { clearTimeout(timer); reject(e); };
      });

      await new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/custom-mcp/ws`);
        const timer = setTimeout(() => { ws.close(); reject(new Error('WS 16MiB close timeout')); }, 5000);
        ws.onopen = () => { ws.send(JSON.stringify({ name: 'z'.repeat(16 * 1024 * 1024 + 128) })); };
        ws.onclose = (ev) => { clearTimeout(timer); expect(ev.code).toBe(1009); resolve(); };
        ws.onerror = () => {};
      });

      const http10Ws = await rawHttp(
        port,
        `GET /custom-mcp/ws HTTP/1.0\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        { timeoutMs: 1500 },
      );
      expect(http10Ws).toContain('400 Bad Request');
      expect(http10Ws).not.toContain('101');

      // 7. #274/#289 smuggling & Upgrade-bypass regression tests (#1-#4)
      const smuggle = await rawHttp(
        port,
        `POST /custom-mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n0\r\n\r\n`,
      );
      expect(smuggle).toContain('HTTP/1.1 400');

      const upgBypass1 = await rawHttp(
        port,
        `GET /other HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: foo\r\n\r\n` +
        `POST /custom-mcp/input HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 13\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\nd\r\n{"name":"ok"}\r\n0\r\n\r\n`,
      );
      expect(upgBypass1).toContain('HTTP/1.1 400');
      expect(upgBypass1).not.toContain('"hello":"ok"');

      const upgBypass2 = await rawHttp(
        port,
        `POST /custom-mcp/input HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nContent-Type: application/json\r\nContent-Length: 14\r\n\r\n{"name":"one"}` +
        `POST /custom-mcp/input HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 13\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\nd\r\n{"name":"sm"}\r\n0\r\n\r\n`,
      );
      expect(upgBypass2).toContain('HTTP/1.1 400');
      expect(upgBypass2).not.toContain('"hello":"sm"');

      const upgBypass3 = await rawHttp(
        port,
        `GET /custom-mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: h2c\r\n\r\n` +
        `POST /custom-mcp/input HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 13\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\nd\r\n{"name":"h2"}\r\n0\r\n\r\n`,
      );
      expect(upgBypass3).toContain('HTTP/1.1 400');
      expect(upgBypass3).not.toContain('"hello":"h2"');

      const upgBypass4 = await rawHttp(
        port,
        `GET /custom-mcp/ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n` +
        `POST /custom-mcp/input HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 14\r\nConnection: close\r\n\r\n{"name":"pip"}`,
      );
      expect(upgBypass4).toContain('HTTP/1.1 400');
      expect(upgBypass4).not.toContain('HTTP/1.1 101');
      expect(upgBypass4).not.toContain('"hello":"pip"');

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
      expect((await evicted.json()).error).toEqual({ code: -32001, message: 'Session not found' });

      // Verbose log recorded requests & session open/close lifecycle
      const finalLogs = srv.getLogs().stdout;
      expect(finalLogs).toContain('[MCP] POST /custom-mcp');
      expect(finalLogs).toContain(`[MCP] session ${sid}`);
      expect(finalLogs).toContain(`[MCP] session closed ${sid}`);
    } finally {
      await srv.stop();
    }
  }, 40_000);

  test('GET SSE stream stays open past the 12s header timeout and delivers keep-alive past 12s', async () => {
    const srv = await startMcpHttpServer(
      pyBin,
      syncCliFile,
      syncWsSrc,
      ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-port', '0'],
      { cwd: syncDir }
    );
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

  test('async Core MCP HTTP + non-loopback bind + <BIN>_PORT env precedence + bare ::1 != [::1]', async () => {
    const asyncDir = makeTempDir('fnet-py64b-async-', {
      'fnode.yml': `name: mcp-async-http
features:
  s::runtime.type: python
  cli:
    port: 3000
    mcp:
      enabled: true
`,
      'src/index.py': `async def default(name="world", crash=False):
    if crash:
        raise RuntimeError("async http mcp crash")
    return {"async_hello": name}
`,
    });
    expect(runFnode(asyncDir, ['build', '--mode', 'file']).status).toBe(0);
    const asyncWsSrc = path.join(asyncDir, '.workspace', 'src');
    const asyncCliFile = path.join(asyncWsSrc, 'cli', 'index.py');

    const srv = await startMcpHttpServer(
      pyBin,
      asyncCliFile,
      asyncWsSrc,
      ['--cli-mode', 'mcp', '--mcp-transport', 'http'],
      { cwd: asyncDir, env: { MCP_ASYNC_HTTP_PORT: '0' } }
    );
    try {
      const { port } = srv;
      expect(port).toBeGreaterThan(0);

      // Non-loopback default bind (no cli.mcp.hosts/origins) allows arbitrary Host & Origin
      const initBody = JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'a', version: '1.0' } },
      });
      const rawInit = await rawHttp(
        port,
        `POST /mcp HTTP/1.1\r\nHost: custom.example:${port}\r\nOrigin: https://anywhere.example\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: ${Buffer.byteLength(initBody)}\r\nConnection: close\r\n\r\n${initBody}`,
      );
      expect(rawInit).toContain('HTTP/1.1 200');
      const sidMatch = rawInit.match(/mcp-session-id:\s*([^\r\n]+)/i);
      expect(sidMatch).toBeTruthy();
      const sid = sidMatch[1].trim();

      // Async exception returns isError: true and server stays alive
      const crashResp = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', 'Mcp-Session-Id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mcp-async-http', arguments: { crash: true } } }),
      });
      expect(crashResp.status).toBe(200);
      const crashMsgs = parseSseDataMessages(await crashResp.text());
      expect(crashMsgs[0].result.isError).toBe(true);
      expect(crashMsgs[0].result.content[0].text).toContain('async http mcp crash');

      const aliveResp = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', 'Mcp-Session-Id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'mcp-async-http', arguments: { name: 'StillUp' } } }),
      });
      expect(aliveResp.status).toBe(200);
      expect(JSON.parse(parseSseDataMessages(await aliveResp.text())[0].result.content[0].text)).toEqual({ async_hello: 'StillUp' });
    } finally {
      await srv.stop();
    }

    // Bare ::1 in cli.mcp.hosts on non-loopback 0.0.0.0 MUST NOT allow Host: [::1]
    const bareV6Dir = makeTempDir('fnet-py64b-barev6-', {
      'fnode.yml': `name: bare-v6
features:
  s::runtime.type: python
  cli:
    mcp:
      enabled: true
      hosts: ["::1"]
`,
      'src/index.py': `def default(**kwargs):\n    return kwargs\n`,
    });
    expect(runFnode(bareV6Dir, ['build', '--mode', 'file']).status).toBe(0);
    const v6WsSrc = path.join(bareV6Dir, '.workspace', 'src');
    const v6CliFile = path.join(v6WsSrc, 'cli', 'index.py');
    const v6Srv = await startMcpHttpServer(
      pyBin,
      v6CliFile,
      v6WsSrc,
      ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '0.0.0.0', '--cli-port', '0'],
      { cwd: bareV6Dir }
    );
    try {
      const res = await rawHttp(
        v6Srv.port,
        `POST /mcp HTTP/1.1\r\nHost: [::1]:${v6Srv.port}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
      );
      expect(res).toContain('HTTP/1.1 403');
      expect(res).toContain('Invalid Host: [::1]');
    } finally {
      await v6Srv.stop();
    }
  }, 30_000);

  test('#312 review regressions: origin wildcards refused, independent hosts/origins on non-loopback, 20/20 413 without TCP RST, /ws non-object passthrough & kwargs-only TypeError', async () => {
    const pyBin = path.join(syncDir, '.workspace', '.conda', process.platform === 'win32' ? 'python.exe' : path.join('bin', 'python'));

    // 1. Origin wildcards: http://*, https://*, and https://app.example.com* MUST NOT allow evil origins
    const wildDir = makeTempDir('fnet-py64b-wild-', {
      'fnode.yml': `name: wild-origins
features:
  s::runtime.type: python
  cli:
    mcp:
      enabled: true
      http: true
      origins: ["http://*", "https://*", "https://app.example.com*"]
`,
      'src/index.py': `def default(**kwargs):\n    return {"ok": True}\n`,
    });
    expect(runFnode(wildDir, ['build', '--mode', 'file']).status).toBe(0);
    const wildWsSrc = path.join(wildDir, '.workspace', 'src');
    const wildCliFile = path.join(wildWsSrc, 'cli', 'index.py');
    const wildSrv = await startMcpHttpServer(
      pyBin,
      wildCliFile,
      wildWsSrc,
      ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '0.0.0.0', '--cli-port', '0'],
      { cwd: wildDir }
    );
    try {
      for (const badOrigin of ['http://evil.com', 'https://evil.com', 'https://app.example.com.evil.net']) {
        const resp = await fetch(`http://127.0.0.1:${wildSrv.port}/mcp/input`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Origin': badOrigin },
          body: '{}',
        });
        expect([badOrigin, resp.status]).toEqual([badOrigin, 403]);
      }

      // Non-loopback origins-only: Host is NOT checked (arbitrary Host allowed when Origin is absent)
      const anyHost = await rawHttp(
        wildSrv.port,
        `POST /mcp/input HTTP/1.1\r\nHost: random-proxy.internal:${wildSrv.port}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
      );
      expect(anyHost).toContain('HTTP/1.1 200');
      expect(anyHost).toContain('"ok":true');
    } finally {
      await wildSrv.stop();
    }

    // 2. Non-loopback hosts-only: Host IS checked, Origin is NOT checked (browsers not locked out)
    const hostsOnlyDir = makeTempDir('fnet-py64b-hostsonly-', {
      'fnode.yml': `name: hosts-only
features:
  s::runtime.type: python
  cli:
    mcp:
      enabled: true
      http: true
      hosts: ["api.internal"]
`,
      'src/index.py': `def default(**kwargs):\n    return {"ok": True}\n`,
    });
    expect(runFnode(hostsOnlyDir, ['build', '--mode', 'file']).status).toBe(0);
    const hoWsSrc = path.join(hostsOnlyDir, '.workspace', 'src');
    const hoCliFile = path.join(hoWsSrc, 'cli', 'index.py');
    const hoSrv = await startMcpHttpServer(
      pyBin,
      hoCliFile,
      hoWsSrc,
      ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '0.0.0.0', '--cli-port', '0'],
      { cwd: hostsOnlyDir }
    );
    try {
      const okBrowser = await rawHttp(
        hoSrv.port,
        `POST /mcp/input HTTP/1.1\r\nHost: api.internal:${hoSrv.port}\r\nOrigin: https://any-browser.example\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
      );
      expect(okBrowser).toContain('HTTP/1.1 200');
      expect(okBrowser).toContain('"ok":true');

      const badHost = await rawHttp(
        hoSrv.port,
        `POST /mcp/input HTTP/1.1\r\nHost: evil.example:${hoSrv.port}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
      );
      expect(badHost).toContain('HTTP/1.1 403');
      expect(badHost).toContain('Invalid Host: evil.example');
    } finally {
      await hoSrv.stop();
    }

    // 3. 20/20 consecutive 5 MiB 413 uploads without TCP RST on async Core + /ws positional vs kwargs-only non-object
    const wsPosDir = makeTempDir('fnet-py64b-wspos-', {
      'fnode.yml': `name: ws-pos
features:
  s::runtime.type: python
  cli:
    mcp:
      enabled: true
      ws: true
`,
      'src/index.py': `async def default(data=None):\n    return {"got": data}\n`,
    });
    expect(runFnode(wsPosDir, ['build', '--mode', 'file']).status).toBe(0);
    const wpWsSrc = path.join(wsPosDir, '.workspace', 'src');
    const wpCliFile = path.join(wpWsSrc, 'cli', 'index.py');
    const wpSrv = await startMcpHttpServer(
      pyBin,
      wpCliFile,
      wpWsSrc,
      ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0'],
      { cwd: wsPosDir }
    );
    try {
      const bigBody = JSON.stringify({ data: 'x'.repeat(5 * 1024 * 1024) });
      for (let i = 0; i < 20; i++) {
        const r = await fetch(`http://127.0.0.1:${wpSrv.port}/mcp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
          body: bigBody,
        });
        expect([i, r.status]).toEqual([i, 413]);
        const j = await r.json();
        expect(j.error.code).toBe(-32000);
      }

      // Positional Core receives non-object [1, 2] directly on /ws
      await new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${wpSrv.port}/mcp/ws`);
        const timer = setTimeout(() => { ws.close(); reject(new Error('WS pos timeout')); }, 5000);
        ws.onopen = () => { ws.send('[1, 2]'); };
        ws.onmessage = (ev) => {
          clearTimeout(timer);
          ws.close();
          expect(JSON.parse(String(ev.data))).toEqual({ got: [1, 2] });
          resolve();
        };
        ws.onerror = (e) => { clearTimeout(timer); reject(e); };
      });
    } finally {
      await wpSrv.stop();
    }

    // kwargs-only Core on /ws reports TypeError as {"error": "..."} (no type: "processing_error")
    const wsKwDir = makeTempDir('fnet-py64b-wskw-', {
      'fnode.yml': `name: ws-kw
features:
  s::runtime.type: python
  cli:
    mcp:
      enabled: true
      ws: true
`,
      'src/index.py': `def default(**kwargs):\n    return kwargs\n`,
    });
    expect(runFnode(wsKwDir, ['build', '--mode', 'file']).status).toBe(0);
    const wkWsSrc = path.join(wsKwDir, '.workspace', 'src');
    const wkCliFile = path.join(wkWsSrc, 'cli', 'index.py');
    const wkSrv = await startMcpHttpServer(
      pyBin,
      wkCliFile,
      wkWsSrc,
      ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0'],
      { cwd: wsKwDir }
    );
    try {
      await new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${wkSrv.port}/mcp/ws`);
        const timer = setTimeout(() => { ws.close(); reject(new Error('WS kw timeout')); }, 5000);
        ws.onopen = () => { ws.send('[1, 2]'); };
        ws.onmessage = (ev) => {
          clearTimeout(timer);
          ws.close();
          const msg = JSON.parse(String(ev.data));
          expect(typeof msg.error).toBe('string');
          expect(msg.error).toContain('positional');
          expect(msg.type).toBeUndefined();
          resolve();
        };
        ws.onerror = (e) => { clearTimeout(timer); reject(e); };
      });
    } finally {
      await wkSrv.stop();
    }
  }, 60_000);
});
