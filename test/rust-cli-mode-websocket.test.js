import { describe, test, expect, afterAll } from 'bun:test';
import crypto from 'node:crypto';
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

const CARGO_TARGET = resolveTestCargoTargetDir('fnet-rust-ws-target-');
const TMP_DIRS = CARGO_TARGET.owned ? [CARGO_TARGET.dir] : [];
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

function runFnode(cwd, args) {
  return spawnSync(process.execPath, [FNODE_CLI, ...args], {
    cwd,
    env: { ...process.env, CARGO_TARGET_DIR: CARGO_TARGET.dir },
    encoding: 'utf8',
    timeout: 180_000,
  });
}

async function startWsServer(binPath, args, { env = process.env, expectHeartbeat = true, timeoutMs = 8000 } = {}) {
  const child = spawn(binPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  let exited = false;
  let exitCode = null;
  let exitSignal = null;

  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      exited = true;
      exitCode = code;
      exitSignal = signal;
      resolve({ code, signal });
    });
  });

  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for WS startup line. stdout=${stdout} stderr=${stderr}`));
    }, timeoutMs);

    const onData = (chunk) => {
      stdout += chunk.toString('utf8');
      const m = stdout.match(/WebSocket server started on port (\d+)/);
      if (m && (!expectHeartbeat || /Heartbeat interval: \d+ms/.test(stdout))) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`WS server exited early (code=${code}, signal=${signal}): ${stderr || stdout}`));
    });
  });

  const stop = async (sig = 'SIGTERM') => {
    if (!exited) child.kill(sig);
    const res = await Promise.race([
      exitPromise,
      new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 3000)),
    ]);
    if (res.timeout && !exited) {
      child.kill('SIGKILL');
      await exitPromise;
    }
    return { code: exitCode, signal: exitSignal, stdout, stderr };
  };

  return { child, port, stop, getLogs: () => ({ stdout, stderr }) };
}

function openWs(url, protocols) {
  return new Promise((resolve, reject) => {
    const ws = protocols ? new WebSocket(url, protocols) : new WebSocket(url);
    const timer = setTimeout(() => reject(new Error(`WS open timeout: ${url}`)), 4000);
    ws.onopen = () => { clearTimeout(timer); resolve(ws); };
    ws.onerror = () => { clearTimeout(timer); reject(new Error(`WS open error: ${url}`)); };
  });
}

function rawTcpReq(port, payload) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => sock.write(payload));
    let out = '';
    sock.on('data', (d) => { out += d.toString('utf8'); });
    sock.on('close', () => resolve(out));
    sock.on('error', (err) => { if (out) resolve(out); else reject(err); });
    setTimeout(() => { sock.destroy(); resolve(out); }, 2000);
  });
}

function makeClientFrame(opcode, payloadBuf, { masked = true } = {}) {
  const len = payloadBuf.length;
  const maskBit = masked ? 0x80 : 0x00;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, maskBit | len]);
  } else {
    header = Buffer.from([0x80 | opcode, maskBit | 126, (len >> 8) & 0xff, len & 0xff]);
  }
  if (!masked) return Buffer.concat([header, payloadBuf]);
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const body = Buffer.alloc(len);
  for (let i = 0; i < len; i++) body[i] = payloadBuf[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, body]);
}

function rawWsExchange(port, framesToSend, { waitMs = 250, destroyAfterUpgrade = false } = {}) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(
        `GET /raw HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
      );
    });
    let buf = Buffer.alloc(0);
    let upgraded = false;
    let bodyBuf = Buffer.alloc(0);
    let timer = null;
    const finish = () => {
      if (timer) clearTimeout(timer);
      sock.destroy();
      resolve(bodyBuf);
    };
    sock.on('data', (chunk) => {
      if (!upgraded) {
        buf = Buffer.concat([buf, chunk]);
        const idx = buf.indexOf('\r\n\r\n');
        if (idx !== -1) {
          upgraded = true;
          bodyBuf = Buffer.concat([bodyBuf, buf.subarray(idx + 4)]);
          if (destroyAfterUpgrade) {
            sock.destroy();
            resolve(bodyBuf);
            return;
          }
          for (const f of framesToSend) sock.write(f);
          timer = setTimeout(finish, waitMs);
        }
      } else {
        bodyBuf = Buffer.concat([bodyBuf, chunk]);
      }
    });
    sock.on('close', () => { if (timer) clearTimeout(timer); resolve(bodyBuf); });
    sock.on('error', () => { if (timer) clearTimeout(timer); resolve(bodyBuf); });
  });
}

function sendRecv(ws, payload) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS reply timeout')), 4000);
    const onMsg = (ev) => {
      clearTimeout(timer);
      ws.removeEventListener('message', onMsg);
      resolve(String(ev.data));
    };
    ws.addEventListener('message', onMsg);
    ws.send(payload);
  });
}

async function waitForLog(getLogs, needle, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (getLogs().stdout.includes(needle)) return true;
    await new Promise((r) => setTimeout(r, 30));
  }
  return getLogs().stdout.includes(needle);
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const SYNC_WS_CORE_RS = `use crate::FlowError;
use serde_json::{json, Value};
use std::time::Duration;

pub fn default(input: Value) -> Result<Value, FlowError> {
    if input.get("panic").and_then(Value::as_bool) == Some(true) {
        panic!("ws sync boom");
    }
    if input.get("fail").and_then(Value::as_bool) == Some(true) {
        return Err(FlowError::new("ws boom"));
    }
    if let Some(delay) = input.get("delayMs").and_then(Value::as_u64) {
        std::thread::sleep(Duration::from_millis(delay));
        return Ok(json!({ "id": input.get("id").cloned().unwrap_or(Value::Null) }));
    }
    Ok(json!({ "got": input }))
}
`;

const ASYNC_WS_CORE_RS = `use crate::FlowError;
use serde_json::{json, Value};

pub async fn default(input: Value) -> Result<Value, FlowError> {
    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    if input.get("panic").and_then(Value::as_bool) == Some(true) {
        panic!("ws async boom");
    }
    if input.get("fail").and_then(Value::as_bool) == Some(true) {
        return Err(FlowError::new("ws async error"));
    }
    Ok(json!({ "async": true, "got": input }))
}
`;

describe('Rust --cli-mode websocket parity with Bun (fnetai/cli#253 Phase 3.3)', () => {
  test('gates websocket crates cleanly: none when disabled, untouched http-only help, ws-only omits hyper/hmac', () => {
    const noneDir = makeTempDir('fnet-rust-nows-', {
      'fnode.yml': 'name: no-ws\nfeatures:\n  s::runtime.type: rust\n  cli:\n    port: abc\n',
      'src/index.rs': SYNC_WS_CORE_RS,
    });
    expect(runFnode(noneDir, ['build', '--mode', 'file']).status).toBe(0);
    const noneCargo = fs.readFileSync(path.join(noneDir, '.workspace', 'rust', 'Cargo.toml'), 'utf8');
    const noneCli = fs.readFileSync(path.join(noneDir, '.workspace', 'rust', 'src', 'bin', 'cli.rs'), 'utf8');
    expect(noneCargo).not.toContain('tokio-tungstenite');
    expect(noneCargo).not.toContain('futures-util');
    expect(noneCli).not.toContain('run_websocket_server');

    const httpOnlyDir = makeTempDir('fnet-rust-http-not-ws-', {
      'fnode.yml': 'name: http-only\nfeatures:\n  s::runtime.type: rust\n  cli:\n    http: { enabled: true }\n',
      'src/index.rs': SYNC_WS_CORE_RS,
    });
    expect(runFnode(httpOnlyDir, ['build', '--mode', 'file']).status).toBe(0);
    const httpCargo = fs.readFileSync(path.join(httpOnlyDir, '.workspace', 'rust', 'Cargo.toml'), 'utf8');
    const httpCli = fs.readFileSync(path.join(httpOnlyDir, '.workspace', 'rust', 'src', 'bin', 'cli.rs'), 'utf8');
    expect(httpCargo).not.toContain('tokio-tungstenite');
    expect(httpCli).toContain('HTTP server port');
    expect(httpCli).toContain('HTTP server bind host');

    const wsOnlyDir = makeTempDir('fnet-rust-wsonly-', {
      'fnode.yml': 'name: "@scope/my-ws"\nfeatures:\n  s::runtime.type: rust\n  cli:\n    port: 8792\n    websocket: { enabled: true }\n',
      'src/index.rs': SYNC_WS_CORE_RS,
    });
    expect(runFnode(wsOnlyDir, ['build', '--mode', 'file']).status).toBe(0);
    const wsCargo = fs.readFileSync(path.join(wsOnlyDir, '.workspace', 'rust', 'Cargo.toml'), 'utf8');
    const wsCli = fs.readFileSync(path.join(wsOnlyDir, '.workspace', 'rust', 'src', 'bin', 'cli.rs'), 'utf8');
    expect(wsCargo).toContain('tokio-tungstenite');
    expect(wsCargo).toContain('futures-util');
    expect(wsCargo).toContain('socket2');
    expect(wsCargo).not.toContain('hyper');
    expect(wsCargo).not.toContain('hmac');
    expect(wsCli).toContain('run_websocket_server');
    expect(wsCli).not.toContain('run_http_server');
    expect(wsCli).not.toContain('run_webhook_server');
    expect(wsCli).toContain('"MY_WS_PORT"');
    expect(wsCli).toContain('"MY_WS_HOST"');
  }, 60_000);

  test.if(HAS_CARGO)('matches Bun websocket behavior: JSON/text/binary, concurrency, errors keeping socket open, heartbeat disable & termination, and signals', async () => {
    const dir = makeTempDir('fnet-rust-ws-sync-', {
      'fnode.yml': `name: ws-demo
features:
  s::runtime.type: rust
  s::runtime.validate_input: false
  cli:
    websocket:
      enabled: true
input:
  type: object
  required: [name]
  properties:
    name: { type: string }
`,
      'src/index.rs': SYNC_WS_CORE_RS,
    });

    expect(runFnode(dir, ['build', '--dev']).status).toBe(0);
    const binPath = path.join(dir, '.workspace', 'rust', '.bin', `ws-demo${EXE_EXT}`);

    // Default-mode passthrough: --ws-heartbeat reaches Core unchanged
    const defRun = spawnSync(
      binPath,
      ['--name', 'Ada', '--ws-heartbeat', '1234', '--stdout-format', 'json'],
      { encoding: 'utf8' }
    );
    expect(defRun.status).toBe(0);
    expect(JSON.parse(defRun.stdout).got['ws-heartbeat']).toBe(1234);

    // 1. Default heartbeat (30000ms) + any path + JSON, non-object JSON, plain text, empty, binary (valid & invalid UTF-8), errors, concurrency
    const srv = await startWsServer(
      binPath,
      ['--cli-mode', 'websocket', '--cli-host', '127.0.0.1', '--cli-port', '0', '--no-ws-heartbeat']
    );
    try {
      expect(srv.getLogs().stdout).toContain(`WebSocket server started on port ${srv.port}`);
      expect(srv.getLogs().stdout).toContain('Heartbeat interval: 30000ms');

      // Plain HTTP GET & handshake failure responses match Bun ws
      const rPlain = await fetch(`http://127.0.0.1:${srv.port}/`);
      expect(rPlain.status).toBe(426);
      expect(await rPlain.text()).toBe('Upgrade Required');

      const noConn = await rawTcpReq(
        srv.port,
        'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
      );
      expect(noConn.startsWith('HTTP/1.1 426')).toBe(true);

      const postUpgrade = await rawTcpReq(
        srv.port,
        'POST / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
      );
      expect(postUpgrade.startsWith('HTTP/1.1 405')).toBe(true);
      expect(postUpgrade).toContain('Invalid HTTP method');

      const missingKey = await rawTcpReq(
        srv.port,
        'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n\r\n'
      );
      expect(missingKey.startsWith('HTTP/1.1 400')).toBe(true);
      expect(missingKey).toContain('Missing or invalid Sec-WebSocket-Key header');

      const badKey = await rawTcpReq(
        srv.port,
        'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: bad\r\nSec-WebSocket-Version: 13\r\n\r\n'
      );
      expect(badKey.startsWith('HTTP/1.1 400')).toBe(true);
      expect(badKey).toContain('Missing or invalid Sec-WebSocket-Key header');

      const missingVer = await rawTcpReq(
        srv.port,
        'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n'
      );
      expect(missingVer.startsWith('HTTP/1.1 400')).toBe(true);
      expect(missingVer).toContain('Missing or invalid Sec-WebSocket-Version header');

      // Subprotocol negotiation: echoes first requested protocol
      const wsSub = await openWs(`ws://127.0.0.1:${srv.port}/sub`, ['chat', 'superchat']);
      expect(wsSub.protocol).toBe('chat');
      expect(JSON.parse(await sendRecv(wsSub, JSON.stringify({ sub: true })))).toEqual({ got: { sub: true } });
      wsSub.close();

      // Single Pong (no double pong) on client Ping
      const pongBytes = await rawWsExchange(srv.port, [makeClientFrame(0x9, Buffer.from('hi'))], { waitMs: 200 });
      // Exact single Pong frame: 0x8a (FIN+Pong), 0x02 (len 2), 'h', 'i'
      expect(pongBytes.equals(Buffer.from([0x8a, 0x02, 0x68, 0x69]))).toBe(true);

      // Invalid UTF-8 in Text frame -> Close frame with code 1007 (0x03ef)
      const invalidUtf8Reply = await rawWsExchange(srv.port, [makeClientFrame(0x1, Buffer.from([0x80, 0xff]))], { waitMs: 250 });
      expect(invalidUtf8Reply.length).toBeGreaterThanOrEqual(4);
      expect(invalidUtf8Reply[0]).toBe(0x88);
      expect(invalidUtf8Reply.readUInt16BE(2)).toBe(1007);

      // Unmasked client frame -> Close frame with code 1002 (0x03ea)
      const unmaskedReply = await rawWsExchange(srv.port, [makeClientFrame(0x1, Buffer.from('{}'), { masked: false })], { waitMs: 250 });
      expect(unmaskedReply.length).toBeGreaterThanOrEqual(4);
      expect(unmaskedReply[0]).toBe(0x88);
      expect(unmaskedReply.readUInt16BE(2)).toBe(1002);

      // Abrupt disconnect without close handshake -> silent on stderr (no ResetWithoutClosingHandshake error log)
      const stderrBeforeAbrupt = srv.getLogs().stderr;
      await rawWsExchange(srv.port, [], { destroyAfterUpgrade: true });
      await new Promise((r) => setTimeout(r, 80));
      expect(srv.getLogs().stderr).toBe(stderrBeforeAbrupt);

      const ws1 = await openWs(`ws://127.0.0.1:${srv.port}/any/custom/path`);
      const ws2 = await openWs(`ws://127.0.0.1:${srv.port}/`);

      // JSON object (skips input: validation since `name` is omitted)
      expect(JSON.parse(await sendRecv(ws1, JSON.stringify({ hello: 'ws' })))).toEqual({ got: { hello: 'ws' } });

      // Non-object JSON ([1], "hi", 42, null)
      expect(JSON.parse(await sendRecv(ws1, '[1]'))).toEqual({ got: [1] });
      expect(JSON.parse(await sendRecv(ws1, '"hi"'))).toEqual({ got: 'hi' });
      expect(JSON.parse(await sendRecv(ws1, '42'))).toEqual({ got: 42 });
      expect(JSON.parse(await sendRecv(ws1, 'null'))).toEqual({ got: null });

      // Plain text & empty string -> { data }
      expect(JSON.parse(await sendRecv(ws1, 'plain text'))).toEqual({ got: { data: 'plain text' } });
      expect(JSON.parse(await sendRecv(ws1, ''))).toEqual({ got: { data: '' } });

      // Binary frame: valid UTF-8 JSON & invalid UTF-8 lossy -> { data }
      expect(JSON.parse(await sendRecv(ws1, Buffer.from(JSON.stringify({ bin: true }))))).toEqual({ got: { bin: true } });
      const badBin = JSON.parse(await sendRecv(ws1, Buffer.from([0x80, 0xff, 0x61])));
      expect(badBin.got.data).toBe('\uFFFD\uFFFDa');

      // Core Err & sync panic -> processing_error JSON, socket stays open!
      expect(JSON.parse(await sendRecv(ws1, JSON.stringify({ fail: true })))).toEqual({
        error: 'ws boom',
        type: 'processing_error',
      });
      const panicReply = JSON.parse(await sendRecv(ws1, JSON.stringify({ panic: true })));
      expect(panicReply.type).toBe('processing_error');
      expect(panicReply.error).toContain('ws sync boom');
      expect(JSON.parse(await sendRecv(ws1, JSON.stringify({ alive: true })))).toEqual({ got: { alive: true } });

      // Same-client concurrent in-flight messages: slow (220ms) then fast (0ms) -> fast replies FIRST, total < 380ms
      const t0 = Date.now();
      const sameClientReplies = await new Promise((resolve, reject) => {
        const out = [];
        const timer = setTimeout(() => reject(new Error('concurrent timeout')), 4000);
        const onMsg = (ev) => {
          out.push(JSON.parse(String(ev.data)));
          if (out.length === 2) {
            clearTimeout(timer);
            ws1.removeEventListener('message', onMsg);
            resolve(out);
          }
        };
        ws1.addEventListener('message', onMsg);
        ws1.send(JSON.stringify({ id: 'slow', delayMs: 220 }));
        ws1.send(JSON.stringify({ id: 'fast', delayMs: 0 }));
      });
      expect(Date.now() - t0).toBeLessThan(380);
      expect(sameClientReplies[0]).toEqual({ id: 'fast' });
      expect(sameClientReplies[1]).toEqual({ id: 'slow' });

      // Parallel across two clients (2 x 200ms < 380ms)
      const t1 = Date.now();
      const [r1, r2] = await Promise.all([
        sendRecv(ws1, JSON.stringify({ id: 1, delayMs: 200 })).then(JSON.parse),
        sendRecv(ws2, JSON.stringify({ id: 2, delayMs: 200 })).then(JSON.parse),
      ]);
      expect(Date.now() - t1).toBeLessThan(380);
      expect(r1).toEqual({ id: 1 });
      expect(r2).toEqual({ id: 2 });

      ws1.close();
      ws2.close();
      expect(await waitForLog(srv.getLogs, 'WebSocket client connected')).toBe(true);
      expect(await waitForLog(srv.getLogs, 'WebSocket client disconnected')).toBe(true);
    } finally {
      const stopRes = await srv.stop('SIGTERM');
      if (process.platform !== 'win32') {
        expect(stopRes.code).toBeNull();
        expect(stopRes.signal).toBe('SIGTERM');
      }
    }

    // 2. --ws-heartbeat 0 disables heartbeat (does not print Heartbeat interval:) + SIGINT default disposition
    const srvZeroHb = await startWsServer(
      binPath,
      ['--cli_mode', 'websocket', '--cli_port', '0', '--ws_heartbeat', '0'],
      { expectHeartbeat: false }
    );
    try {
      await new Promise((r) => setTimeout(r, 80));
      expect(srvZeroHb.getLogs().stdout).not.toContain('Heartbeat interval:');
      const ws = await openWs(`ws://127.0.0.1:${srvZeroHb.port}/`);
      expect(JSON.parse(await sendRecv(ws, '{"hb":0}'))).toEqual({ got: { hb: 0 } });
      ws.close();
    } finally {
      const stopInt = await srvZeroHb.stop('SIGINT');
      if (process.platform !== 'win32') {
        expect(stopInt.code).toBeNull();
        expect(stopInt.signal).toBe('SIGINT');
      }
    }

    // 3. Heartbeat terminates silent client that never answers Ping
    const srvHb = await startWsServer(
      binPath,
      ['--cli-mode', 'websocket', '--cli-host', '127.0.0.1', '--cli-port', '0', '--ws-heartbeat', '120']
    );
    try {
      expect(srvHb.getLogs().stdout).toContain('Heartbeat interval: 120ms');
      // Raw TCP WebSocket handshake that intentionally ignores all incoming Ping frames
      const closedByServer = await new Promise((resolve, reject) => {
        const key = crypto.randomBytes(16).toString('base64');
        const sock = net.connect(srvHb.port, '127.0.0.1', () => {
          sock.write(
            `GET /silent HTTP/1.1\r\nHost: 127.0.0.1:${srvHb.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
          );
        });
        let upgraded = false;
        sock.on('data', (d) => {
          if (!upgraded && d.toString('utf8').includes('101 Switching Protocols')) {
            upgraded = true;
          }
        });
        sock.on('close', () => resolve(upgraded));
        sock.on('error', () => resolve(upgraded));
        setTimeout(() => { sock.destroy(); resolve(false); }, 2500);
      });
      expect(closedByServer).toBe(true);
      expect(await waitForLog(srvHb.getLogs, 'Terminating inactive client')).toBe(true);
      expect(await waitForLog(srvHb.getLogs, 'WebSocket client disconnected')).toBe(true);
    } finally {
      await srvHb.stop('SIGTERM');
    }

    // 4. EPIPE resilience: closing stdout pipe reader must NOT kill the server
    const srvPipe = await startWsServer(
      binPath,
      ['--cli-mode', 'websocket', '--cli-host', '127.0.0.1', '--cli-port', '0', '--ws-heartbeat', '0'],
      { expectHeartbeat: false }
    );
    try {
      srvPipe.child.stdout.destroy();
      await new Promise((r) => setTimeout(r, 50));
      const wsPipe = await openWs(`ws://127.0.0.1:${srvPipe.port}/pipe`);
      expect(JSON.parse(await sendRecv(wsPipe, JSON.stringify({ epipe: 'survived' })))).toEqual({
        got: { epipe: 'survived' },
      });
      wsPipe.close();
      await new Promise((r) => setTimeout(r, 80));
      // Still running and answering another connection even after disconnect log hit EPIPE
      const wsPipe2 = await openWs(`ws://127.0.0.1:${srvPipe.port}/pipe2`);
      expect(JSON.parse(await sendRecv(wsPipe2, JSON.stringify({ still: 'alive' })))).toEqual({
        got: { still: 'alive' },
      });
      wsPipe2.close();
    } finally {
      await srvPipe.stop('SIGTERM');
    }
  }, 180_000);

  test.if(HAS_CARGO)('supports cli.port/cli.host env precedence and async Core panics over WebSocket', async () => {
    const dir = makeTempDir('fnet-rust-ws-async-', {
      'fnode.yml': `name: async-ws
features:
  s::runtime.type: rust
  cli:
    port: 8792
    host: 127.0.0.1
    websocket:
      enabled: true
`,
      'src/index.rs': ASYNC_WS_CORE_RS,
    });

    expect(runFnode(dir, ['build', '--dev']).status).toBe(0);
    const binPath = path.join(dir, '.workspace', 'rust', '.bin', `async-ws${EXE_EXT}`);

    const srv = await startWsServer(
      binPath,
      ['--cli-mode', 'websocket'],
      { env: { ...process.env, ASYNC_WS_PORT: '8791' } }
    );
    try {
      expect(srv.port).toBe(8791);
      const ws = await openWs('ws://127.0.0.1:8791/async');
      expect(JSON.parse(await sendRecv(ws, JSON.stringify({ ok: 1 })))).toEqual({ async: true, got: { ok: 1 } });

      // Async Core panic -> processing_error JSON, socket stays open
      const pReply = JSON.parse(await sendRecv(ws, JSON.stringify({ panic: true })));
      expect(pReply.type).toBe('processing_error');
      expect(pReply.error).toContain('ws async boom');
      expect(JSON.parse(await sendRecv(ws, JSON.stringify({ still: 'alive' })))).toEqual({ async: true, got: { still: 'alive' } });
      ws.close();
    } finally {
      await srv.stop('SIGTERM');
    }
  }, 180_000);
});
