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

const CARGO_TARGET = resolveTestCargoTargetDir('fnet-rust-http-target-');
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

async function startServerAndReadPort(binPath, args, { env = process.env, timeoutMs = 8000 } = {}) {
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
      reject(new Error(`Timed out waiting for HTTP startup line. stdout=${stdout} stderr=${stderr}`));
    }, timeoutMs);

    const onData = (chunk) => {
      stdout += chunk.toString('utf8');
      const m = stdout.match(/HTTP server started on port (\d+) \(native http\)/);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`Server exited early (code=${code}, signal=${signal}): ${stderr || stdout}`));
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

async function rawHttpRequest(port, payload, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ port, host }, () => {
      sock.write(payload);
    });
    let raw = '';
    sock.on('data', (d) => { raw += d.toString('utf8'); });
    sock.on('close', () => resolve(raw));
    sock.on('error', (err) => {
      if (raw) resolve(raw);
      else reject(err);
    });
    setTimeout(() => { sock.destroy(); resolve(raw); }, 2000);
  });
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const SYNC_HTTP_CORE_RS = `use crate::FlowError;
use serde_json::{json, Value};
use std::time::Duration;

pub fn default(input: Value) -> Result<Value, FlowError> {
    if input.get("panic").and_then(Value::as_bool) == Some(true) {
        panic!("sync boom");
    }
    if input.get("fail").and_then(Value::as_bool) == Some(true) {
        return Err(FlowError::new("http boom"));
    }
    if let Some(kind) = input.get("kind").and_then(Value::as_str) {
        return match kind {
            "null" => Ok(Value::Null),
            "str" => Ok(Value::String("hi".to_string())),
            "num" => Ok(json!(42)),
            "slow" => {
                std::thread::sleep(Duration::from_millis(200));
                Ok(json!({ "id": input.get("id").cloned().unwrap_or(Value::Null) }))
            }
            _ => Ok(json!({ "got": input })),
        };
    }
    if let Some(big) = input.get("big").and_then(Value::as_str) {
        return Ok(json!({ "len": big.len() }));
    }
    Ok(json!({ "got": input }))
}
`;

const ASYNC_HTTP_CORE_RS = `use crate::FlowError;
use serde_json::{json, Value};

pub async fn default(input: Value) -> Result<Value, FlowError> {
    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    if input.get("panic").and_then(Value::as_bool) == Some(true) {
        panic!("async boom");
    }
    Ok(json!({ "async": true, "got": input }))
}
`;

describe('Rust --cli-mode http parity with Bun (fnetai/cli#253 Phase 3.1)', () => {
  test('omits HTTP crates, HTTP code, and cli.port/host normalization when features.cli.http.enabled is not true', () => {
    const dir = makeTempDir('fnet-rust-nohttp-', {
      'fnode.yml': 'name: no-http\nfeatures:\n  s::runtime.type: rust\n  cli:\n    port: abc\n',
      'src/index.rs': SYNC_HTTP_CORE_RS,
    });

    expect(runFnode(dir, ['build', '--mode', 'file']).status).toBe(0);
    const cargoToml = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'Cargo.toml'), 'utf8');
    const cliRs = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'src', 'bin', 'cli.rs'), 'utf8');
    const wsYml = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'fnode.yml'), 'utf8');
    expect(cargoToml).not.toContain('hyper');
    expect(cargoToml).not.toContain('tokio');
    expect(cargoToml).not.toContain('socket2');
    expect(cliRs).not.toContain('run_http_server');
    expect(wsYml).not.toContain('serves:');
  }, 60_000);

  test('derives <BIN>_PORT and <BIN>_HOST env var names identically to Bun (@scope/my-tool and 3d-tool)', () => {
    const scopedDir = makeTempDir('fnet-rust-scoped-env-', {
      'fnode.yml': 'name: "@scope/my-tool"\nfeatures:\n  s::runtime.type: rust\n  cli:\n    port: 8792\n    http: { enabled: true }\n',
      'src/index.rs': SYNC_HTTP_CORE_RS,
    });
    expect(runFnode(scopedDir, ['build', '--mode', 'file']).status).toBe(0);
    const scopedCli = fs.readFileSync(path.join(scopedDir, '.workspace', 'rust', 'src', 'bin', 'cli.rs'), 'utf8');
    expect(scopedCli).toContain('"MY_TOOL_PORT"');
    expect(scopedCli).toContain('"MY_TOOL_HOST"');
    expect(scopedCli).not.toContain('"SCOPE_MY_TOOL_PORT"');

    const digitDir = makeTempDir('fnet-rust-digit-env-', {
      'fnode.yml': 'name: "3d-tool"\nfeatures:\n  s::runtime.type: rust\n  cli:\n    port: 8792\n    http: { enabled: true }\n',
      'src/index.rs': SYNC_HTTP_CORE_RS,
    });
    expect(runFnode(digitDir, ['build', '--mode', 'file']).status).toBe(0);
    const digitCli = fs.readFileSync(path.join(digitDir, '.workspace', 'rust', 'src', 'bin', 'cli.rs'), 'utf8');
    expect(digitCli).toContain('"_3D_TOOL_PORT"');
    expect(digitCli).toContain('"_3D_TOOL_HOST"');
    expect(digitCli).not.toContain('"FNODE_3D_TOOL_PORT"');
  }, 60_000);

  test('validates cli.port and cli.host at build time identically to Bun', () => {
    const badPortDir = makeTempDir('fnet-rust-badport-', {
      'fnode.yml': 'name: bad-port\nfeatures:\n  s::runtime.type: rust\n  cli:\n    port: 70000\n    http: { enabled: true }\n',
      'src/index.rs': SYNC_HTTP_CORE_RS,
    });
    const rPort = runFnode(badPortDir, ['build', '--mode', 'file']);
    expect(rPort.status).not.toBe(0);
    expect(`${rPort.stderr}\n${rPort.stdout}`).toContain('cli.port must be a port number');

    const badHostDir = makeTempDir('fnet-rust-badhost-', {
      'fnode.yml': 'name: bad-host\nfeatures:\n  s::runtime.type: rust\n  cli:\n    host: "   "\n    http: { enabled: true }\n',
      'src/index.rs': SYNC_HTTP_CORE_RS,
    });
    const rHost = runFnode(badHostDir, ['build', '--mode', 'file']);
    expect(rHost.status).not.toBe(0);
    expect(`${rHost.stderr}\n${rHost.stdout}`).toContain('cli.host must be an address');
  }, 60_000);

  test.if(HAS_CARGO)('matches Bun HTTP behavior: CORS, 405/404/400/500/200, return types, non-object/large bodies, parallel requests, keep-alive, port 0, and SIGTERM/SIGINT codes', async () => {
    const dir = makeTempDir('fnet-rust-http-sync-', {
      'fnode.yml': `name: http-demo
features:
  s::runtime.type: rust
  s::runtime.validate_input: false
  cli:
    http:
      enabled: true
input:
  type: object
  required: [name]
  properties:
    name: { type: string }
    count: { type: integer, minimum: 1 }
`,
      'src/index.rs': SYNC_HTTP_CORE_RS,
    });

    expect(runFnode(dir, ['build', '--dev']).status).toBe(0);
    const binPath = path.join(dir, '.workspace', 'rust', '.bin', `http-demo${EXE_EXT}`);

    // Default-mode passthrough: --cli-port / --cli-host still reach Core unchanged
    const defRun = spawnSync(
      binPath,
      ['--name', 'Ada', '--cli-port', '8791', '--cli-host', '127.0.0.1', '--stdout-format', 'json'],
      { encoding: 'utf8' }
    );
    expect(defRun.status).toBe(0);
    const defOut = JSON.parse(defRun.stdout).got;
    expect(defOut['cli-port']).toBe(8791);
    expect(defOut['cli-host']).toBe('127.0.0.1');

    // Start on ephemeral port 0 and read bound port from startup line
    const srv = await startServerAndReadPort(binPath, ['--cli-mode', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0']);
    const base = `http://127.0.0.1:${srv.port}`;

    try {
      // 1. POST ok
      const rOk = await fetch(`${base}/http-demo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Ada', count: 2 }),
      });
      expect(rOk.status).toBe(200);
      expect(rOk.headers.get('content-type')).toBe('application/json');
      expect(rOk.headers.get('access-control-allow-origin')).toBe('*');
      expect(rOk.headers.get('access-control-allow-methods')).toBe('POST, OPTIONS');
      expect(rOk.headers.get('access-control-allow-headers')).toBe('Content-Type');
      expect(await rOk.json()).toEqual({ got: { name: 'Ada', count: 2 } });

      // 2. Body is NOT validated when validate_input: false (matches Bun)
      const rUnval = await fetch(`${base}/http-demo`, {
        method: 'POST',
        body: JSON.stringify({ count: 0 }),
      });
      expect(rUnval.status).toBe(200);
      expect(await rUnval.json()).toEqual({ got: { count: 0 } });

      // 3. Return types: null, string, number
      const rNull = await fetch(`${base}/http-demo`, { method: 'POST', body: JSON.stringify({ kind: 'null' }) });
      expect(rNull.status).toBe(200);
      expect(rNull.headers.get('content-type')).toBe('application/json');
      expect(await rNull.text()).toBe('null');

      const rStr = await fetch(`${base}/http-demo`, { method: 'POST', body: JSON.stringify({ kind: 'str' }) });
      expect(rStr.status).toBe(200);
      expect(await rStr.text()).toBe('"hi"');

      const rNum = await fetch(`${base}/http-demo`, { method: 'POST', body: JSON.stringify({ kind: 'num' }) });
      expect(rNum.status).toBe(200);
      expect(await rNum.text()).toBe('42');

      // 4. Non-object JSON bodies ([1], "x") + charset Content-Type
      const rArr = await fetch(`${base}/http-demo`, { method: 'POST', body: '[1]' });
      expect(rArr.status).toBe(200);
      expect(await rArr.json()).toEqual({ got: [1] });

      const rCharset = await fetch(`${base}/http-demo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: '"x"',
      });
      expect(rCharset.status).toBe(200);
      expect(await rCharset.json()).toEqual({ got: 'x' });

      // 5. Large body (2 MB)
      const rBig = await fetch(`${base}/http-demo`, {
        method: 'POST',
        body: JSON.stringify({ big: 'a'.repeat(2 * 1024 * 1024) }),
      });
      expect(rBig.status).toBe(200);
      expect(await rBig.json()).toEqual({ len: 2 * 1024 * 1024 });

      // 6. Concurrent requests run in parallel (2 x 200ms < 380ms)
      const t0 = Date.now();
      const [c1, c2] = await Promise.all([
        fetch(`${base}/http-demo`, { method: 'POST', body: JSON.stringify({ kind: 'slow', id: 1 }) }).then(r => r.json()),
        fetch(`${base}/http-demo`, { method: 'POST', body: JSON.stringify({ kind: 'slow', id: 2 }) }).then(r => r.json()),
      ]);
      const elapsed = Date.now() - t0;
      expect(c1).toEqual({ id: 1 });
      expect(c2).toEqual({ id: 2 });
      expect(elapsed).toBeLessThan(380);

      // 7. Keep-alive: 2 requests over 1 TCP socket
      const kaCount = await new Promise((resolve, reject) => {
        const sock = net.connect(srv.port, '127.0.0.1', () => {
          const b1 = JSON.stringify({ a: 1 });
          const b2 = JSON.stringify({ a: 2 });
          sock.write(`POST /http-demo HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\nContent-Length: ${b1.length}\r\n\r\n${b1}`);
          setTimeout(() => {
            sock.write(`POST /http-demo HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nContent-Length: ${b2.length}\r\n\r\n${b2}`);
          }, 40);
        });
        let raw = '';
        sock.on('data', (d) => { raw += d.toString('utf8'); });
        sock.on('end', () => resolve((raw.match(/HTTP\/1\.1 200/g) || []).length));
        sock.on('error', reject);
      });
      expect(kaCount).toBe(2);

      // 8. OPTIONS (any path) -> 200 empty body, CORS, no Content-Type
      const rOpt = await fetch(`${base}/anything`, { method: 'OPTIONS' });
      expect(rOpt.status).toBe(200);
      expect(rOpt.headers.get('access-control-allow-origin')).toBe('*');
      expect(rOpt.headers.get('content-type')).toBeNull();
      expect(await rOpt.text()).toBe('');

      // 9. Non-POST checked BEFORE path -> 405
      const rGetWrong = await fetch(`${base}/wrong`, { method: 'GET' });
      expect(rGetWrong.status).toBe(405);
      expect(rGetWrong.headers.get('access-control-allow-origin')).toBe('*');
      expect(await rGetWrong.json()).toEqual({ error: 'Method not allowed' });

      // 10. Wrong path and query string -> 404
      const r404 = await fetch(`${base}/wrong`, { method: 'POST', body: '{}' });
      expect(r404.status).toBe(404);
      expect(await r404.json()).toEqual({ error: 'Not found' });

      const rQuery = await fetch(`${base}/http-demo?a=1`, { method: 'POST', body: '{}' });
      expect(rQuery.status).toBe(404);
      expect(await rQuery.json()).toEqual({ error: 'Not found' });

      // 11. Core Err & sync panic -> 500; invalid JSON & empty body -> 400 (#426)
      const rErr = await fetch(`${base}/http-demo`, { method: 'POST', body: JSON.stringify({ fail: true }) });
      expect(rErr.status).toBe(500);
      expect(await rErr.json()).toEqual({ error: 'http boom' });

      const rPanic = await fetch(`${base}/http-demo`, { method: 'POST', body: JSON.stringify({ panic: true }) });
      expect(rPanic.status).toBe(500);
      expect((await rPanic.json()).error).toContain('sync boom');

      const rBad = await fetch(`${base}/http-demo`, { method: 'POST', body: '{bad' });
      expect(rBad.status).toBe(400);
      expect(typeof (await rBad.json()).error).toBe('string');

      const rEmpty = await fetch(`${base}/http-demo`, { method: 'POST', body: '' });
      expect(rEmpty.status).toBe(400);
      expect(typeof (await rEmpty.json()).error).toBe('string');

      // 12. Protocol edges: missing Host (400), CL+TE in either order & after keep-alive chunked (400), absolute-form (404)
      const noHostRaw = await rawHttpRequest(srv.port, 'POST /http-demo HTTP/1.1\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}');
      expect(noHostRaw.startsWith('HTTP/1.1 400')).toBe(true);

      const clTeRaw = await rawHttpRequest(
        srv.port,
        'POST /http-demo HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n2\r\n{}\r\n0\r\n\r\n'
      );
      expect(clTeRaw.startsWith('HTTP/1.1 400')).toBe(true);

      const teClRaw = await rawHttpRequest(
        srv.port,
        'POST /http-demo HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\nContent-Length: 2\r\nConnection: close\r\n\r\n2\r\n{}\r\n0\r\n\r\n'
      );
      expect(teClRaw.startsWith('HTTP/1.1 400')).toBe(true);

      const kaChunkedThenClTe = await rawHttpRequest(
        srv.port,
        'POST /http-demo HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\nConnection: keep-alive\r\n\r\n7\r\n{"a":1}\r\n0\r\n\r\n' +
        'POST /http-demo HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n2\r\n{}\r\n0\r\n\r\n'
      );
      expect(kaChunkedThenClTe).toContain('HTTP/1.1 200');
      expect(kaChunkedThenClTe).toContain('HTTP/1.1 400');

      const absFormRaw = await rawHttpRequest(
        srv.port,
        'POST http://example.com/http-demo HTTP/1.1\r\nHost: example.com\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}'
      );
      expect(absFormRaw.startsWith('HTTP/1.1 404')).toBe(true);
      expect(absFormRaw).toContain('{"error":"Not found"}');

      // 12b. Oversized headers (>16 KiB) -> 431 and closes connection (no smuggling bypass for pipelined CL+TE)
      const bigHeader20k = `X-Pad: ${'a'.repeat(20 * 1024)}\r\n`;
      const oversizedRaw = await rawHttpRequest(
        srv.port,
        `POST /http-demo HTTP/1.1\r\nHost: 127.0.0.1\r\n${bigHeader20k}Content-Length: 2\r\nConnection: close\r\n\r\n{}`
      );
      expect(oversizedRaw.startsWith('HTTP/1.1 431')).toBe(true);

      const bigHeader70k = `X-Pad: ${'b'.repeat(70 * 1024)}\r\n`;
      const oversizedThenClTe = await rawHttpRequest(
        srv.port,
        `POST /http-demo HTTP/1.1\r\nHost: 127.0.0.1\r\n${bigHeader70k}Content-Length: 2\r\nConnection: keep-alive\r\n\r\n{}` +
        'POST /http-demo HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n2\r\n{}\r\n0\r\n\r\n'
      );
      expect(oversizedThenClTe.startsWith('HTTP/1.1 431')).toBe(true);
      expect(oversizedThenClTe).not.toContain('HTTP/1.1 200');
      expect((oversizedThenClTe.match(/HTTP\/1\.1 \d{3}/g) || [])).toEqual(['HTTP/1.1 431']);
    } finally {
      const stopRes = await srv.stop('SIGTERM');
      if (process.platform !== 'win32') {
        expect(stopRes.code).toBeNull();
        expect(stopRes.signal).toBe('SIGTERM');
      }
    }

    // 13. SIGINT kills by signal (default disposition, matching Bun) + dual-stack default bind + bracketed [::1]
    if (process.platform !== 'win32') {
      const srvDual = await startServerAndReadPort(binPath, ['--cli_mode', 'http', '--cli_port', '0']);
      try {
        const r4 = await fetch(`http://127.0.0.1:${srvDual.port}/http-demo`, { method: 'POST', body: '{"v":4}' });
        expect(r4.status).toBe(200);
        expect(await r4.json()).toEqual({ got: { v: 4 } });

        try {
          const r6 = await fetch(`http://[::1]:${srvDual.port}/http-demo`, { method: 'POST', body: '{"v":6}' });
          expect(r6.status).toBe(200);
          expect(await r6.json()).toEqual({ got: { v: 6 } });
        } catch (err) {
          // Only skip IPv6 assertion if the host environment has no IPv6 loopback.
          if (!/EADDRNOTAVAIL|EAFNOSUPPORT|ECONNREFUSED|ENETUNREACH/i.test(String(err))) throw err;
        }
      } finally {
        const stopInt = await srvDual.stop('SIGINT');
        expect(stopInt.code).toBeNull();
        expect(stopInt.signal).toBe('SIGINT');
      }

      // Bracketed IPv6 host literal --cli-host [::1]
      const probeV6 = net.createServer();
      const hasIpv6 = await new Promise((resolve) => {
        probeV6.once('error', () => resolve(false));
        probeV6.listen(0, '::1', () => { probeV6.close(() => resolve(true)); });
      });
      if (hasIpv6) {
        const srvV6 = await startServerAndReadPort(binPath, ['--cli-mode', 'http', '--cli-host', '[::1]', '--cli-port', '0']);
        try {
          const r6 = await fetch(`http://[::1]:${srvV6.port}/http-demo`, { method: 'POST', body: '{"bracketed":true}' });
          expect(r6.status).toBe(200);
          expect(await r6.json()).toEqual({ got: { bracketed: true } });
        } finally {
          await srvV6.stop('SIGTERM');
        }
      }
    }
  }, 180_000);

  test.if(HAS_CARGO)('supports custom cli.http.path, cli.port/cli.host + <BIN>_PORT env precedence, and async Core', async () => {
    const dir = makeTempDir('fnet-rust-http-async-', {
      'fnode.yml': `name: async-api
features:
  s::runtime.type: rust
  cli:
    port: 8792
    host: 127.0.0.1
    http:
      enabled: true
      path: custom/run
`,
      'src/index.rs': ASYNC_HTTP_CORE_RS,
    });

    expect(runFnode(dir, ['build', '--dev']).status).toBe(0);
    const binPath = path.join(dir, '.workspace', 'rust', '.bin', `async-api${EXE_EXT}`);

    // Env override ASYNC_API_PORT=8791 wins over cli.port=8792
    const srv = await startServerAndReadPort(binPath, ['--cli-mode', 'http'], {
      env: { ...process.env, ASYNC_API_PORT: '8791' },
    });
    try {
      expect(srv.port).toBe(8791);
      const res = await fetch('http://127.0.0.1:8791/custom/run', {
        method: 'POST',
        body: JSON.stringify({ hello: 'world' }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ async: true, got: { hello: 'world' } });

      // Async Core panic returns 500 JSON (not connection reset) and server stays alive
      const rPanic = await fetch('http://127.0.0.1:8791/custom/run', {
        method: 'POST',
        body: JSON.stringify({ panic: true }),
      });
      expect(rPanic.status).toBe(500);
      expect((await rPanic.json()).error).toContain('async boom');

      const rAfter = await fetch('http://127.0.0.1:8791/custom/run', {
        method: 'POST',
        body: JSON.stringify({ alive: true }),
      });
      expect(rAfter.status).toBe(200);
      expect(await rAfter.json()).toEqual({ async: true, got: { alive: true } });
    } finally {
      await srv.stop('SIGTERM');
    }
  }, 180_000);
});
