import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const TEST_TIMEOUT = 120_000;

function makeDeepObj(depth) {
  return '{"a":'.repeat(depth) + '1' + '}'.repeat(depth);
}

function makeDeepArr(depth) {
  return '['.repeat(depth) + '1' + ']'.repeat(depth);
}

import { reserveFreePort } from './helpers/server-port.js';

const getFreePort = reserveFreePort;

async function startServer(entry, args, pattern) {
  const child = spawn(process.execPath, [entry, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`Timeout waiting for startup: stdout=${stdout} stderr=${stderr}`));
    }, 15_000);
    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
      const m = stdout.match(pattern);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Exited early (${code}): ${stderr || stdout}`));
    });
  });
  const stop = async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((r) => child.once('exit', r));
    }
  };
  return { port, child, stop };
}

async function wsRoundTrip(url, messages) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const replies = [];
    let idx = 0;
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error(`WS timeout after ${replies.length}/${messages.length} replies`));
    }, 10_000);
    ws.onopen = () => {
      ws.send(messages[idx++]);
    };
    ws.onmessage = (ev) => {
      replies.push(typeof ev.data === 'string' ? ev.data : new TextDecoder().decode(ev.data));
      if (idx < messages.length) {
        ws.send(messages[idx++]);
      } else {
        clearTimeout(timer);
        ws.close();
        resolve(replies);
      }
    };
    ws.onerror = (err) => {
      clearTimeout(timer);
      reject(err);
    };
  });
}

describe('Bun server JSON nesting depth guard (#278)', () => {
  const tmpDirs = [];

  function makeTempDir(prefix, files = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }
    return dir;
  }

  afterAll(() => {
    for (const dir of tmpDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test(
    'zero-leak guard: plain Bun CLI omits checkJsonDepth and Transform',
    () => {
      const plainBunDir = makeTempDir('fnet-278-plain-bun-', {
        'fnode.yml': `name: plain-bun-guard
features:
  s::runtime.type: bun
  app: false
`,
        'src/index.js': 'export default async (x) => x;\n',
      });
      const r2 = spawnSync(process.execPath, [FNODE_CLI, 'build', '--mode', 'file'], {
        cwd: plainBunDir,
        encoding: 'utf8',
        timeout: 60_000,
      });
      expect(r2.status).toBe(0);
      const plainCliSrc = fs.readFileSync(
        path.join(plainBunDir, '.workspace', 'bun', 'src', 'cli', 'index.js'),
        'utf8'
      );
      expect(plainCliSrc).not.toContain('checkJsonDepth');
      expect(plainCliSrc).not.toContain('createDepthGuardedStdioInput');
    },
    TEST_TIMEOUT
  );

  test(
    'Bun fnode HTTP, webhook, WebSocket, MCP stdio, and MCP HTTP (+ /input & /ws) survive 10k-deep JSON and enforce 127/128 boundary',
    async () => {
      const dir = makeTempDir('fnet-278-bun-node-', {
        'fnode.yml': `name: depth-node
features:
  s::runtime.type: bun
  app: false
  cli:
    host: 127.0.0.1
    http: { enabled: true }
    webhook: { enabled: true }
    websocket: { enabled: true }
    mcp:
      enabled: true
      http: true
      ws: true
`,
        'src/index.js': `export default async (args) => ({ ok: true, kind: Array.isArray(args) ? 'array' : typeof args, hasData: typeof args?.data === 'string' });\n`,
      });

      const built = spawnSync(process.execPath, [FNODE_CLI, 'build', '--dev'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 120_000,
      });
      expect(built.status).toBe(0);
      const cli = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');

      const deep127 = makeDeepObj(127);
      const deep128 = makeDeepObj(128);
      const deep10k = makeDeepObj(10_000);
      const deepArr10k = makeDeepArr(10_000);
      const bracketsInString = JSON.stringify({ text: '\\"' + '['.repeat(500) + '{'.repeat(500) });

      // 1. HTTP mode
      const httpSrv = await startServer(
        cli,
        ['--cli-mode', 'http', '--cli-port', '0', '--cli-host', '127.0.0.1'],
        /HTTP server started on port (\d+)/
      );
      try {
        const url = `http://127.0.0.1:${httpSrv.port}/depth-node`;
        const rStr = await fetch(url, { method: 'POST', body: bracketsInString });
        expect(rStr.status).toBe(200);

        const r127 = await fetch(url, { method: 'POST', body: deep127 });
        expect(r127.status).toBe(200);

        const r128 = await fetch(url, { method: 'POST', body: deep128 });
        expect(r128.status).toBe(400);
        expect((await r128.json()).error).toContain('maximum nesting depth of 128');

        const r10k = await fetch(url, { method: 'POST', body: deep10k });
        expect(r10k.status).toBe(400);
        expect((await r10k.json()).error).toContain('maximum nesting depth of 128');

        // Server stays up and answers the next request cleanly
        const rAfter = await fetch(url, { method: 'POST', body: JSON.stringify({ ping: 1 }) });
        expect(rAfter.status).toBe(200);
        expect(await rAfter.json()).toEqual({ ok: true, kind: 'object', hasData: false });
      } finally {
        await httpSrv.stop();
      }

      // 2. Webhook mode
      const whSrv = await startServer(
        cli,
        ['--cli-mode', 'webhook', '--cli-port', '0', '--cli-host', '127.0.0.1'],
        /Webhook server started on port (\d+)/
      );
      try {
        const url = `http://127.0.0.1:${whSrv.port}/webhook`;
        const r127 = await fetch(url, { method: 'POST', body: deep127 });
        expect(r127.status).toBe(200);

        const r128 = await fetch(url, { method: 'POST', body: deep128 });
        expect(r128.status).toBe(400);
        expect(await r128.json()).toEqual({ error: 'Invalid JSON payload' });

        const r10k = await fetch(url, { method: 'POST', body: deep10k });
        expect(r10k.status).toBe(400);
        expect(await r10k.json()).toEqual({ error: 'Invalid JSON payload' });

        const rAfter = await fetch(url, { method: 'POST', body: JSON.stringify({ ping: 2 }) });
        expect(rAfter.status).toBe(200);
        expect(await rAfter.json()).toEqual({ ok: true, kind: 'object', hasData: false });
      } finally {
        await whSrv.stop();
      }

      // 3. WebSocket mode (matches Rust: unparseable/deep JSON falls back to { data: raw }, socket stays open)
      const wsSrv = await startServer(
        cli,
        ['--cli-mode', 'websocket', '--cli-port', '0', '--cli-host', '127.0.0.1'],
        /WebSocket server started on port (\d+)/
      );
      try {
        const replies = await wsRoundTrip(`ws://127.0.0.1:${wsSrv.port}`, [
          deep127,
          deep10k,
          JSON.stringify({ ping: 3 }),
        ]);
        expect(JSON.parse(replies[0])).toEqual({ ok: true, kind: 'object', hasData: false });
        expect(JSON.parse(replies[1])).toEqual({ ok: true, kind: 'object', hasData: true });
        expect(JSON.parse(replies[2])).toEqual({ ok: true, kind: 'object', hasData: false });
      } finally {
        await wsSrv.stop();
      }

      // 4. MCP stdio mode (drops 128+ and 10k-deep lines like Rust, stays up for next JSON-RPC message)
      const mcpStdio = spawn(process.execPath, [cli, '--cli-mode', 'mcp', '--mcp-transport', 'stdio'], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      try {
        const lines = [];
        let outBuf = '';
        mcpStdio.stdout.on('data', (d) => {
          outBuf += d.toString('utf8');
          let nl = outBuf.indexOf('\n');
          while (nl !== -1) {
            const line = outBuf.slice(0, nl).trim();
            if (line) lines.push(JSON.parse(line));
            outBuf = outBuf.slice(nl + 1);
            nl = outBuf.indexOf('\n');
          }
        });

        const initReq = JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'depth-test', version: '1.0.0' },
          },
        });
        const listReq = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });

        mcpStdio.stdin.write(deep10k + '\n');
        mcpStdio.stdin.write(initReq + '\n');
        mcpStdio.stdin.write(deep128 + '\n');
        mcpStdio.stdin.write(listReq + '\n');

        await new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error(`MCP stdio timeout; got ${lines.length} replies`)), 10_000);
          const check = setInterval(() => {
            if (lines.length >= 2) {
              clearInterval(check);
              clearTimeout(t);
              resolve();
            }
          }, 25);
        });

        expect(lines.map((m) => m.id)).toEqual([1, 2]);
        expect(lines[1].result.tools[0].name).toBe('depth-node');
        // 4b. MCP stdio preserves the SDK 10 MiB ReadBuffer cap (both flat and deep no-newline payloads exit promptly)
        for (const fillByte of ['a', '[']) {
          const capChild = spawn(process.execPath, [cli, '--cli-mode', 'mcp', '--mcp-transport', 'stdio'], {
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          try {
            let capOut = '';
            const gotInit = new Promise((resolve, reject) => {
              const t = setTimeout(() => reject(new Error('capChild init timeout')), 10_000);
              capChild.stdout.on('data', (d) => {
                capOut += d.toString('utf8');
                if (capOut.includes('\n')) {
                  clearTimeout(t);
                  resolve();
                }
              });
            });
            capChild.stdin.write(initReq + '\n');
            await gotInit;

            let capErr = '';
            capChild.stderr.on('data', (d) => {
              capErr += d.toString('utf8');
            });
            const oneMiB = Buffer.alloc(1024 * 1024, fillByte);
            capChild.stdin.on('error', () => {});
            const gotDiscard = new Promise((resolve, reject) => {
              const t = setTimeout(() => reject(new Error(`MCP stdio did not discard >16 MiB (${fillByte}) line\nerr=${capErr}`)), 10_000);
              capChild.stderr.on('data', () => {
                if (capErr.includes('MCP stdio message exceeded 16 MiB limit; discarding')) {
                  clearTimeout(t);
                  resolve();
                }
              });
            });
            for (let i = 0; i < 17; i += 1) {
              if (capChild.exitCode !== null || capChild.stdin.destroyed) break;
              capChild.stdin.write(oneMiB);
            }
            capChild.stdin.write('\n');
            await gotDiscard;
            // Server stays alive after discarding the oversized line and still answers requests.
            const gotPing = new Promise((resolve, reject) => {
              const t = setTimeout(() => reject(new Error(`MCP stdio did not stay alive after >16 MiB (${fillByte}) line`)), 10_000);
              capChild.stdout.on('data', () => {
                if (capOut.includes('"id":901')) {
                  clearTimeout(t);
                  resolve();
                }
              });
            });
            capChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 901, method: 'ping' }) + '\n');
            await gotPing;
            capChild.stdin.end();
            const res = await new Promise((resolve) => capChild.once('exit', (code) => resolve({ code })));
            expect(res.code).toBe(0);
          } finally {
            if (capChild.exitCode === null) {
              capChild.kill('SIGTERM');
              await new Promise((r) => capChild.once('exit', r));
            }
          }
        }

        // 4c. MCP stdio exits promptly when transport closes (e.g. stdout EPIPE) while stdin stays open
        {
          const epipeChild = spawn(process.execPath, [cli, '--cli-mode', 'mcp', '--mcp-transport', 'stdio'], {
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          try {
            let epipeOut = '';
            const gotInit = new Promise((resolve, reject) => {
              const t = setTimeout(() => reject(new Error('epipeChild init timeout')), 10_000);
              epipeChild.stdout.on('data', (d) => {
                epipeOut += d.toString('utf8');
                if (epipeOut.includes('\n')) {
                  clearTimeout(t);
                  resolve();
                }
              });
            });
            epipeChild.stdin.write(initReq + '\n');
            await gotInit;

            const exitP = new Promise((resolve, reject) => {
              const t = setTimeout(() => reject(new Error('MCP stdio hung after stdout EPIPE with stdin open')), 5_000);
              epipeChild.once('exit', (code, signal) => {
                clearTimeout(t);
                resolve({ code, signal });
              });
            });
            // The pipe must be closed before the request is sent: an answer written into a pipe that is
            // still open gives no EPIPE, and the program rightly waits for the next request.
            const closed = new Promise((resolve) => epipeChild.stdout.once('close', resolve));
            epipeChild.stdout.destroy();
            await closed;
            epipeChild.stdin.on('error', () => {});
            epipeChild.stdin.write(listReq + '\n');
            const res = await exitP;
            expect(res.code).toBe(0);
          } finally {
            if (epipeChild.exitCode === null) {
              epipeChild.kill('SIGTERM');
              await new Promise((r) => epipeChild.once('exit', r));
            }
          }
        }
      } finally {
        if (mcpStdio.exitCode === null) {
          mcpStdio.stdin.end();
          mcpStdio.kill('SIGTERM');
          await new Promise((r) => mcpStdio.once('exit', r));
        }
      }

      // 5. MCP Streamable HTTP + companion /mcp/input + companion /mcp/ws
      const mcpHttp = await startServer(
        cli,
        ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-port', '0', '--cli-host', '127.0.0.1'],
        /Listening on [^:]+:(\d+)/
      );
      try {
        const mcpUrl = `http://127.0.0.1:${mcpHttp.port}/mcp`;
        const rMcpDeep = await fetch(mcpUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: deep10k,
        });
        expect(rMcpDeep.status).toBe(400);
        expect(await rMcpDeep.json()).toEqual({
          jsonrpc: '2.0',
          error: { code: -32700, message: 'Parse error: Invalid JSON' },
          id: null,
        });

        // Non-JSON Content-Type (including json-seq & parameter spoofing) still hits SDK's 415 check before depth guard
        for (const ct of ['text/plain', 'application/json-seq', 'text/plain; x=application/json']) {
          const rMcpWrongCt = await fetch(mcpUrl, {
            method: 'POST',
            headers: {
              'Content-Type': ct,
              Accept: 'application/json, text/event-stream',
            },
            body: deep10k,
          });
          expect(rMcpWrongCt.status).toBe(415);
        }

        // Server stays up and answers a real MCP initialize request
        const rMcpInit = await fetch(mcpUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              clientInfo: { name: 'depth-test', version: '1.0.0' },
            },
          }),
        });
        expect(rMcpInit.status).toBe(200);

        // Companion /mcp/input (matches Rust & Bun invalid-JSON 400 path, #426)
        const inputUrl = `http://127.0.0.1:${mcpHttp.port}/mcp/input`;
        const rInDeep = await fetch(inputUrl, { method: 'POST', body: deepArr10k });
        expect(rInDeep.status).toBe(400);
        expect((await rInDeep.json()).error).toContain('maximum nesting depth of 128');

        const rInOk = await fetch(inputUrl, { method: 'POST', body: JSON.stringify({ ping: 4 }) });
        expect(rInOk.status).toBe(200);
        expect(await rInOk.json()).toEqual({ ok: true, kind: 'object', hasData: false });

        // Companion /mcp/ws
        const wsReplies = await wsRoundTrip(`ws://127.0.0.1:${mcpHttp.port}/mcp/ws`, [
          deep10k,
          JSON.stringify({ ping: 5 }),
        ]);
        expect(JSON.parse(wsReplies[0]).error).toContain('maximum nesting depth of 128');
        expect(JSON.parse(wsReplies[1])).toEqual({ ok: true, kind: 'object', hasData: false });
      } finally {
        await mcpHttp.stop();
      }
    },
    TEST_TIMEOUT
  );

  test(
    'Bun fnet flow HTTP (400) and A2A (200 -32700) reject 10k-deep JSON and keep serving',
    async () => {
      const dir = makeTempDir('fnet-278-bun-flow-', {
        'fnet.yml': `name: depth-flow
features:
  s::runtime.type: bun
  app: false
  cli:
    host: 127.0.0.1
    http: { enabled: true }
`,
        'src/index.yml': `main:
  skill:
    description: Echo test skill
  params:
    - ping: 0
  steps:
    - done:
        return:
          ok: true
          ping: v::ping
`,
      });

      const built = spawnSync(process.execPath, [FNET_CLI, 'build', '--dev'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 120_000,
      });
      expect(built.status).toBe(0);
      const cli = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');
      const deep10k = makeDeepObj(10_000);

      // Flow HTTP mode
      const httpSrv = await startServer(
        cli,
        ['--cli-mode', 'http', '--cli-port', '0', '--cli-host', '127.0.0.1'],
        /HTTP server started on port (\d+)/
      );
      try {
        const url = `http://127.0.0.1:${httpSrv.port}/depth-flow`;
        const rDeep = await fetch(url, { method: 'POST', body: deep10k });
        expect(rDeep.status).toBe(400);
        expect((await rDeep.json()).error).toContain('maximum nesting depth of 128');

        const rOk = await fetch(url, { method: 'POST', body: JSON.stringify({ ping: 42 }) });
        expect(rOk.status).toBe(200);
        expect(await rOk.json()).toEqual({ ok: true, ping: 42 });
      } finally {
        await httpSrv.stop();
      }

      // Flow A2A mode
      const a2aPort = await getFreePort();
      const a2aSrv = await startServer(
        cli,
        ['--cli-mode', 'a2a', '--cli-port', String(a2aPort), '--cli-host', '127.0.0.1'],
        /A2A endpoint \(JSON-RPC\): http:\/\/[^:]+:(\d+)\/a2a/
      );
      try {
        const rDeep = await fetch(`http://127.0.0.1:${a2aSrv.port}/a2a`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: deep10k,
        });
        expect(rDeep.status).toBe(200);
        expect(await rDeep.json()).toEqual({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        });

        const cardRes = await fetch(`http://127.0.0.1:${a2aSrv.port}/.well-known/agent-card.json`);
        expect(cardRes.status).toBe(200);
        expect((await cardRes.json()).name).toBe('depth-flow');
      } finally {
        await a2aSrv.stop();
      }
    },
    TEST_TIMEOUT
  );
});
