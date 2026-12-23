import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const EXE_EXT = process.platform === 'win32' ? '.exe' : '';
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;
const PYTHON_BIN = ['python3', 'python'].find(
  (b) => spawnSync(b, ['--version'], { stdio: 'ignore' }).status === 0,
);
const IS_UNIX = process.platform !== 'win32';

const CARGO_TARGET = resolveTestCargoTargetDir('fnet-rust-305-target-');
const SHARED_TARGET_DIR = CARGO_TARGET.dir;
const TMP_DIRS = CARGO_TARGET.owned ? [SHARED_TARGET_DIR] : [];

function makeTempDir(prefix, files = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

afterAll(() => {
  for (const d of TMP_DIRS) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

function buildRustNode(dir) {
  return spawnSync('bun', [FNODE_CLI, 'build', '--dev'], {
    cwd: dir,
    env: { ...process.env, NO_COLOR: '1', CARGO_TARGET_DIR: SHARED_TARGET_DIR },
    encoding: 'utf8',
    timeout: 240_000,
  });
}

// Spawn a server either with fd 2 closed (`2>&-`, which Rust's std runtime
// reopens on /dev/null before main so base already survives it) or with fd 2
// pointing to a pipe whose read end is already closed (guaranteed EPIPE on
// every stderr write — only this broken-pipe half fails on base, panicking
// Rust's eprintln! with exit code 101 before #305).
function spawnWithDeadStderr(bin, args, { mode, cwd, stdio = ['ignore', 'pipe', 'ignore'] }) {
  if (mode === 'closed-fd') {
    const quotedArgs = args.map((_, i) => `"$${i + 2}"`).join(' ');
    return spawn(
      '/bin/sh',
      ['-c', `exec 2>&-; exec "$1" ${quotedArgs}`, '_', bin, ...args],
      { cwd, stdio },
    );
  }
  if (mode === 'broken-pipe') {
    const pyExec =
      'import os, sys; r, w = os.pipe(); os.close(r); os.dup2(w, 2); os.close(w); os.execv(sys.argv[1], sys.argv[1:])';
    return spawn(PYTHON_BIN, ['-c', pyExec, bin, ...args], { cwd, stdio });
  }
  throw new Error(`unknown mode: ${mode}`);
}

function waitForReadyPort(child, regex, label, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(
      () => reject(new Error(`${label} ready timeout (stdout=${JSON.stringify(out)})`)),
      timeoutMs,
    );
    child.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
      const m = out.match(regex);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`${label} exited early (code=${code}, signal=${signal}, stdout=${JSON.stringify(out)})`));
    });
  });
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise((resolve) => {
    const t = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      resolve();
    }, 3000);
    child.once('exit', () => {
      clearTimeout(t);
      resolve();
    });
  });
}

// Send an unmasked client WebSocket text frame to trigger `WebSocket error: ...` on stderr.
function sendUnmaskedWsFrame(port) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    let buf = Buffer.alloc(0);
    let upgraded = false;
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error('WS upgrade timeout'));
    }, 5000);
    sock.on('error', (err) => {
      clearTimeout(timer);
      if (upgraded) resolve();
      else reject(err);
    });
    sock.on('connect', () => {
      sock.write(
        'GET / HTTP/1.1\r\n' +
        `Host: 127.0.0.1:${port}\r\n` +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
        'Sec-WebSocket-Version: 13\r\n\r\n',
      );
    });
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded && buf.includes('\r\n\r\n')) {
        upgraded = true;
        // Unmasked FIN+TEXT frame ("hi"): violates RFC 6455 -> server logs WebSocket error to stderr and sends Close 1002
        sock.write(Buffer.from([0x81, 0x02, 0x68, 0x69]));
      }
    });
    sock.on('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

describe.skipIf(!HAS_CARGO || !IS_UNIX)('Rust server modes survive closed stderr (fnetai/cli#305)', () => {
  let projectDir;
  let binPath;

  test('builds a single Rust node with http, webhook, websocket, and mcp enabled', () => {
    projectDir = makeTempDir('fnet-rust-305-', {
      'fnode.yml': `name: rust-stderr-demo
features:
  s::runtime.type: rust
  cli:
    http:
      enabled: true
    webhook:
      enabled: true
    websocket:
      enabled: true
    mcp:
      enabled: true
`,
      'src/index.rs': `use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
pub struct Input {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub noisy: bool,
}

#[derive(Serialize)]
pub struct Output {
    pub greeting: String,
}

pub fn default(input: Input) -> Result<Output, Box<dyn std::error::Error>> {
    if input.noisy {
        println!("NOISY_CLOSED_STDERR_LINE");
    }
    let who = if input.name.is_empty() { "world" } else { &input.name };
    Ok(Output { greeting: format!("hello {who}") })
}
`,
    });

    const build = buildRustNode(projectDir);
    if (build.status !== 0) {
      throw new Error(`Rust build failed:\n${build.stdout}\n${build.stderr}`);
    }
    binPath = path.join(projectDir, '.workspace', 'rust', '.bin', `rust-stderr-demo${EXE_EXT}`);
    expect(fs.existsSync(binPath)).toBe(true);
  }, 240_000);

  const stderrModes = PYTHON_BIN ? ['closed-fd', 'broken-pipe'] : ['closed-fd'];

  for (const mode of stderrModes) {
    test(`HTTP, webhook, WebSocket, MCP stdio, and MCP HTTP survive ${mode} stderr`, async () => {
      // 1. HTTP (no --cli-host so the all-interfaces notice writes to stderr on startup)
      const httpChild = spawnWithDeadStderr(binPath, ['--cli-mode', 'http', '--cli-port', '0'], {
        mode,
        cwd: projectDir,
      });
      try {
        const port = await waitForReadyPort(httpChild, /HTTP server started on port (\d+)/, `http(${mode})`);
        const res = await fetch(`http://127.0.0.1:${port}/rust-stderr-demo`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'http-ok' }),
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ greeting: 'hello http-ok' });
        expect(httpChild.exitCode).toBeNull();
      } finally {
        await stopChild(httpChild);
      }

      // 2. Webhook (no --cli-host so the all-interfaces notice writes to stderr on startup)
      const whChild = spawnWithDeadStderr(binPath, ['--cli-mode', 'webhook', '--cli-port', '0'], {
        mode,
        cwd: projectDir,
      });
      try {
        const port = await waitForReadyPort(whChild, /Webhook server started on port (\d+)/, `webhook(${mode})`);
        const res = await fetch(`http://127.0.0.1:${port}/webhook`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'wh-ok' }),
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ greeting: 'hello wh-ok' });
        expect(whChild.exitCode).toBeNull();
      } finally {
        await stopChild(whChild);
      }

      // 3. WebSocket (no --cli-host for startup stderr notice + unmasked frame for per-connection stderr log)
      const wsChild = spawnWithDeadStderr(binPath, ['--cli-mode', 'websocket', '--cli-port', '0'], {
        mode,
        cwd: projectDir,
      });
      try {
        const port = await waitForReadyPort(wsChild, /WebSocket server started on port (\d+)/, `ws(${mode})`);
        await sendUnmaskedWsFrame(port);
        // Server must STILL be alive and handle a normal WebSocket call after logging the protocol error to dead stderr
        const reply = await new Promise((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
          const timer = setTimeout(() => {
            ws.close();
            reject(new Error('WS reply timeout'));
          }, 5000);
          ws.onopen = () => ws.send(JSON.stringify({ name: 'ws-ok' }));
          ws.onmessage = (ev) => {
            clearTimeout(timer);
            ws.close();
            resolve(JSON.parse(String(ev.data)));
          };
          ws.onerror = (ev) => {
            clearTimeout(timer);
            reject(new Error(`WS error: ${ev?.message || ev}`));
          };
        });
        expect(reply).toEqual({ greeting: 'hello ws-ok' });
        expect(wsChild.exitCode).toBeNull();
      } finally {
        await stopChild(wsChild);
      }

      // 4. MCP HTTP (no --cli-host so the all-interfaces notice writes to stderr on startup)
      const mcpHttpChild = spawnWithDeadStderr(
        binPath,
        ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-port', '0'],
        { mode, cwd: projectDir },
      );
      try {
        const port = await waitForReadyPort(mcpHttpChild, /MCP endpoint: http:\/\/[^:]+:(\d+)/, `mcp-http(${mode})`);
        const initRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-06-18',
              capabilities: {},
              clientInfo: { name: 't', version: '1.0' },
            },
          }),
        });
        expect(initRes.status).toBe(200);
        const sid = initRes.headers.get('mcp-session-id');
        expect(sid).toBeTruthy();

        const notifRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'mcp-session-id': sid,
          },
          body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        });
        expect(notifRes.status).toBe(202);

        const callRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'mcp-session-id': sid,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'rust-stderr-demo', arguments: { name: 'mcp-http-ok' } },
          }),
        });
        expect(callRes.status).toBe(200);
        const callRaw = await callRes.text();
        const callJson = callRes.headers.get('content-type')?.includes('text/event-stream')
          ? JSON.parse(callRaw.split('\n').find((l) => l.startsWith('data: ') && l.slice(6).trim().length > 0).slice(6))
          : JSON.parse(callRaw);
        expect(JSON.parse(callJson.result.content[0].text)).toEqual({ greeting: 'hello mcp-http-ok' });
        expect(mcpHttpChild.exitCode).toBeNull();
      } finally {
        await stopChild(mcpHttpChild);
      }

      // 5. MCP stdio: oversized (>16 MiB) line triggers stderr warning without panicking,
      // and (under closed-fd) printing Core succeeds without leaking onto protocol stdout.
      const oversizedLine = `{"jsonrpc":"2.0","id":99,"method":"tools/call","params":{"pad":"${'x'.repeat(16 * 1024 * 1024 + 64)}"}}`;
      const stdioMsgs = [
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 't', version: '1.0' },
          },
        }),
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        oversizedLine,
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'rust-stderr-demo',
            arguments: { name: 'mcp-stdio-ok', noisy: mode === 'closed-fd' },
          },
        }),
      ].join('\n') + '\n';

      const mcpStdioChild = spawnWithDeadStderr(binPath, ['--cli-mode', 'mcp'], {
        mode,
        cwd: projectDir,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      const stdioOut = await new Promise((resolve, reject) => {
        let out = '';
        const timer = setTimeout(() => {
          mcpStdioChild.kill('SIGKILL');
          reject(new Error(`mcp-stdio(${mode}) timeout`));
        }, 20_000);
        mcpStdioChild.stdout.on('data', (chunk) => { out += chunk.toString('utf8'); });
        mcpStdioChild.once('exit', (code) => {
          clearTimeout(timer);
          resolve({ code, out });
        });
        mcpStdioChild.stdin.end(stdioMsgs);
      });
      expect(stdioOut.code).toBe(0);
      expect(stdioOut.out).not.toContain('NOISY_CLOSED_STDERR_LINE');
      const parsedLines = stdioOut.out
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const oversizedReply = parsedLines.find((m) => m.id === 99);
      expect(oversizedReply?.error?.code).toBe(-32600);
      expect(oversizedReply?.error?.message).toBe('Request too large');
      const callReply = parsedLines.find((m) => m.id === 2)?.result;
      expect(callReply?.isError).toBeFalsy();
      expect(JSON.parse(callReply.content[0].text)).toEqual({ greeting: 'hello mcp-stdio-ok' });
    }, 60_000);
  }
});
