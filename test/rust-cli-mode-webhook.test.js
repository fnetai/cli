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

const CARGO_TARGET = resolveTestCargoTargetDir('fnet-rust-webhook-target-');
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

function signHmac(secret, body) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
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

async function startWebhookAndReadLines(binPath, args, { env = process.env, timeoutMs = 8000 } = {}) {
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

  const startup = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for webhook startup lines. stdout=${stdout} stderr=${stderr}`));
    }, timeoutMs);

    const onData = (chunk) => {
      stdout += chunk.toString('utf8');
      const lines = stdout.split('\n').map((l) => l.trim()).filter(Boolean);
      if (lines.length >= 3) {
        const m = lines[0].match(/^Webhook server started on port (\d+)$/);
        if (m) {
          clearTimeout(timer);
          resolve({ port: Number(m[1]), lines });
        }
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`Webhook server exited early (code=${code}, signal=${signal}): ${stderr || stdout}`));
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

  return { child, port: startup.port, lines: startup.lines, stop };
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const SYNC_WEBHOOK_CORE_RS = `use crate::FlowError;
use serde_json::{json, Value};
use std::time::Duration;

pub fn default(input: Value) -> Result<Value, FlowError> {
    if input.get("panic").and_then(Value::as_bool) == Some(true) {
        panic!("webhook sync boom");
    }
    if input.get("fail").and_then(Value::as_bool) == Some(true) {
        return Err(FlowError::new("webhook boom"));
    }
    if input.get("slow").and_then(Value::as_bool) == Some(true) {
        std::thread::sleep(Duration::from_millis(200));
        return Ok(json!({ "id": input.get("id").cloned().unwrap_or(Value::Null) }));
    }
    Ok(json!({ "got": input }))
}
`;

const ASYNC_WEBHOOK_CORE_RS = `use crate::FlowError;
use serde_json::{json, Value};

pub async fn default(input: Value) -> Result<Value, FlowError> {
    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    if input.get("panic").and_then(Value::as_bool) == Some(true) {
        panic!("webhook async boom");
    }
    if input.get("fail").and_then(Value::as_bool) == Some(true) {
        return Err(FlowError::new("async webhook boom"));
    }
    Ok(json!({ "async": true, "got": input }))
}
`;

describe('Rust --cli-mode webhook parity with Bun (fnetai/cli#253 Phase 3.2)', () => {
  test('gates webhook crates cleanly: none when disabled, no hmac/sha2/hex for http-only, no run_http_server for webhook-only', () => {
    const noneDir = makeTempDir('fnet-rust-nowebhook-', {
      'fnode.yml': 'name: no-webhook\nfeatures:\n  s::runtime.type: rust\n  cli:\n    port: abc\n',
      'src/index.rs': SYNC_WEBHOOK_CORE_RS,
    });
    expect(runFnode(noneDir, ['build', '--mode', 'file']).status).toBe(0);
    const noneCargo = fs.readFileSync(path.join(noneDir, '.workspace', 'rust', 'Cargo.toml'), 'utf8');
    const noneCli = fs.readFileSync(path.join(noneDir, '.workspace', 'rust', 'src', 'bin', 'cli.rs'), 'utf8');
    expect(noneCargo).not.toContain('hmac');
    expect(noneCargo).not.toContain('sha2');
    expect(noneCargo).not.toContain('hyper');
    expect(noneCli).not.toContain('run_webhook_server');

    const httpOnlyDir = makeTempDir('fnet-rust-httponly-', {
      'fnode.yml': 'name: http-only\nfeatures:\n  s::runtime.type: rust\n  cli:\n    http: { enabled: true }\n',
      'src/index.rs': SYNC_WEBHOOK_CORE_RS,
    });
    expect(runFnode(httpOnlyDir, ['build', '--mode', 'file']).status).toBe(0);
    const httpCargo = fs.readFileSync(path.join(httpOnlyDir, '.workspace', 'rust', 'Cargo.toml'), 'utf8');
    const httpCli = fs.readFileSync(path.join(httpOnlyDir, '.workspace', 'rust', 'src', 'bin', 'cli.rs'), 'utf8');
    expect(httpCargo).toContain('hyper');
    expect(httpCargo).not.toContain('hmac');
    expect(httpCargo).not.toContain('sha2');
    expect(httpCli).not.toContain('run_webhook_server');
    expect(httpCli).toContain('HTTP server port');
    expect(httpCli).toContain('HTTP server bind host');

    const webhookOnlyDir = makeTempDir('fnet-rust-whonly-', {
      'fnode.yml': 'name: "@scope/my-hook"\nfeatures:\n  s::runtime.type: rust\n  cli:\n    port: 8792\n    webhook: { enabled: true }\n',
      'src/index.rs': SYNC_WEBHOOK_CORE_RS,
    });
    expect(runFnode(webhookOnlyDir, ['build', '--mode', 'file']).status).toBe(0);
    const whCargo = fs.readFileSync(path.join(webhookOnlyDir, '.workspace', 'rust', 'Cargo.toml'), 'utf8');
    const whCli = fs.readFileSync(path.join(webhookOnlyDir, '.workspace', 'rust', 'src', 'bin', 'cli.rs'), 'utf8');
    expect(whCargo).toContain('hmac = "0.12"');
    expect(whCargo).toContain('sha2 = "0.10"');
    expect(whCargo).toContain('hex = "0.4"');
    expect(whCargo).toContain('hyper');
    expect(whCli).toContain('run_webhook_server');
    expect(whCli).not.toContain('run_http_server');
    expect(whCli).toContain('"MY_HOOK_PORT"');
    expect(whCli).toContain('"MY_HOOK_HOST"');
  }, 60_000);

  test.if(HAS_CARGO)('matches Bun webhook behavior: raw-bytes HMAC, dispatch order, CORS casing, 401/400/404/405/500/200, smuggling guards, concurrency, no-secret mode, and signals', async () => {
    const dir = makeTempDir('fnet-rust-webhook-sync-', {
      'fnode.yml': `name: hook-demo
features:
  s::runtime.type: rust
  s::runtime.validate_input: false
  cli:
    webhook:
      enabled: true
input:
  type: object
  required: [name]
  properties:
    name: { type: string }
`,
      'src/index.rs': SYNC_WEBHOOK_CORE_RS,
    });

    expect(runFnode(dir, ['build', '--dev']).status).toBe(0);
    const binPath = path.join(dir, '.workspace', 'rust', '.bin', `hook-demo${EXE_EXT}`);

    // Default-mode passthrough: --webhook-* and --cli-port/--cli-host reach Core unchanged
    const defRun = spawnSync(
      binPath,
      ['--name', 'Ada', '--webhook-path', '/custom', '--webhook-secret', 'sec', '--webhook-signature-header', 'X-Sig', '--stdout-format', 'json'],
      { encoding: 'utf8' }
    );
    expect(defRun.status).toBe(0);
    const defOut = JSON.parse(defRun.stdout).got;
    expect(defOut['webhook-path']).toBe('/custom');
    expect(defOut['webhook-secret']).toBe('sec');
    expect(defOut['webhook-signature-header']).toBe('X-Sig');

    // 1. Secret enabled via WEBHOOK_SECRET + custom mixed-case header + custom path
    const secret = 's3cr3t-key';
    const srv = await startWebhookAndReadLines(
      binPath,
      ['--cli-mode', 'webhook', '--cli-host', '127.0.0.1', '--cli-port', '0', '--webhook-path', '/hooks/gh', '--webhook-signature-header', 'X-Custom-Sig'],
      { env: { ...process.env, WEBHOOK_SECRET: secret } }
    );
    const base = `http://127.0.0.1:${srv.port}`;

    try {
      // Exact 3 startup lines
      expect(srv.lines[0]).toBe(`Webhook server started on port ${srv.port}`);
      expect(srv.lines[1]).toBe('Webhook endpoint: /hooks/gh');
      expect(srv.lines[2]).toBe('Signature verification: enabled (header: X-Custom-Sig)');

      // OPTIONS (any path) -> 200 empty, no CT, CORS preserves original header casing
      const rOpt = await fetch(`${base}/anything`, { method: 'OPTIONS' });
      expect(rOpt.status).toBe(200);
      expect(rOpt.headers.get('access-control-allow-origin')).toBe('*');
      expect(rOpt.headers.get('access-control-allow-methods')).toBe('POST, OPTIONS');
      expect(rOpt.headers.get('access-control-allow-headers')).toBe('Content-Type, X-Custom-Sig');
      expect(rOpt.headers.get('content-type')).toBeNull();
      expect(await rOpt.text()).toBe('');

      // Non-POST checked BEFORE path -> 405
      const rGet = await fetch(`${base}/wrong`, { method: 'GET' });
      expect(rGet.status).toBe(405);
      expect(await rGet.json()).toEqual({ error: 'Method not allowed. Use POST.' });

      // Wrong path, query string, absolute-form -> 404 with custom path
      const r404 = await fetch(`${base}/wrong`, { method: 'POST', body: '{}' });
      expect(r404.status).toBe(404);
      expect(await r404.json()).toEqual({ error: 'Not found. Use /hooks/gh' });

      const rQuery = await fetch(`${base}/hooks/gh?x=1`, { method: 'POST', body: '{}' });
      expect(rQuery.status).toBe(404);

      const absRaw = await rawHttpRequest(
        srv.port,
        'POST http://example.com/hooks/gh HTTP/1.1\r\nHost: example.com\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}'
      );
      expect(absRaw.startsWith('HTTP/1.1 404')).toBe(true);

      // Missing signature checked BEFORE JSON parse (unsigned bad JSON -> 401, NOT 400)
      const rMissing = await fetch(`${base}/hooks/gh`, { method: 'POST', body: '{bad' });
      expect(rMissing.status).toBe(401);
      expect(await rMissing.json()).toEqual({ error: 'Missing signature header: X-Custom-Sig' });

      // Bad signature -> 401
      const okBuf = Buffer.from(JSON.stringify({ msg: 'merhaba 🌍', extra: 1 }), 'utf8');
      const goodSig = signHmac(secret, okBuf);
      const rBadSig = await fetch(`${base}/hooks/gh`, {
        method: 'POST',
        headers: { 'x-custom-sig': 'sha256=' + '0'.repeat(64) },
        body: okBuf,
      });
      expect(rBadSig.status).toBe(401);
      expect(await rBadSig.json()).toEqual({ error: 'Invalid signature' });

      // Uppercase hex or SHA256= prefix rejected -> 401 (strict lowercase matching Bun)
      const rUpperHex = await fetch(`${base}/hooks/gh`, {
        method: 'POST',
        headers: { 'x-custom-sig': 'sha256=' + goodSig.slice(7).toUpperCase() },
        body: okBuf,
      });
      expect(rUpperHex.status).toBe(401);

      const rUpperPrefix = await fetch(`${base}/hooks/gh`, {
        method: 'POST',
        headers: { 'x-custom-sig': 'SHA256=' + goodSig.slice(7) },
        body: okBuf,
      });
      expect(rUpperPrefix.status).toBe(401);

      // Non-UTF-8 raw bytes signed with exact wire bytes -> signature PASSES, reaches JSON parse -> 400 (NOT 401!)
      const nonUtf8 = Buffer.from([0x80, 0xff, 0xfe, 0x7b]);
      const rNonUtf8 = await fetch(`${base}/hooks/gh`, {
        method: 'POST',
        headers: { 'x-custom-sig': signHmac(secret, nonUtf8) },
        body: nonUtf8,
      });
      expect(rNonUtf8.status).toBe(400);
      expect(await rNonUtf8.json()).toEqual({ error: 'Invalid JSON payload' });

      // Empty body signed -> 400
      const emptyBuf = Buffer.alloc(0);
      const rEmpty = await fetch(`${base}/hooks/gh`, {
        method: 'POST',
        headers: { 'x-custom-sig': signHmac(secret, emptyBuf) },
        body: emptyBuf,
      });
      expect(rEmpty.status).toBe(400);
      expect(await rEmpty.json()).toEqual({ error: 'Invalid JSON payload' });

      // Valid signed UTF-8 JSON (skips input: schema validation since `name` is omitted) -> 200
      const rOk = await fetch(`${base}/hooks/gh`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-custom-sig': goodSig },
        body: okBuf,
      });
      expect(rOk.status).toBe(200);
      expect(await rOk.json()).toEqual({ got: { msg: 'merhaba 🌍', extra: 1 } });

      // Core Err and sync panic -> 500 with type: "processing_error"
      const failBody = JSON.stringify({ fail: true });
      const rErr = await fetch(`${base}/hooks/gh`, {
        method: 'POST',
        headers: { 'x-custom-sig': signHmac(secret, failBody) },
        body: failBody,
      });
      expect(rErr.status).toBe(500);
      expect(await rErr.json()).toEqual({ error: 'webhook boom', type: 'processing_error' });

      const panicBody = JSON.stringify({ panic: true });
      const rPanic = await fetch(`${base}/hooks/gh`, {
        method: 'POST',
        headers: { 'x-custom-sig': signHmac(secret, panicBody) },
        body: panicBody,
      });
      expect(rPanic.status).toBe(500);
      const panicJson = await rPanic.json();
      expect(panicJson.type).toBe('processing_error');
      expect(panicJson.error).toContain('webhook sync boom');

      // Parallel requests run concurrently (2 x 200ms < 380ms)
      const s1 = JSON.stringify({ slow: true, id: 1 });
      const s2 = JSON.stringify({ slow: true, id: 2 });
      const t0 = Date.now();
      const [p1, p2] = await Promise.all([
        fetch(`${base}/hooks/gh`, { method: 'POST', headers: { 'x-custom-sig': signHmac(secret, s1) }, body: s1 }).then(r => r.json()),
        fetch(`${base}/hooks/gh`, { method: 'POST', headers: { 'x-custom-sig': signHmac(secret, s2) }, body: s2 }).then(r => r.json()),
      ]);
      expect(Date.now() - t0).toBeLessThan(380);
      expect(p1).toEqual({ id: 1 });
      expect(p2).toEqual({ id: 2 });

      // Inherited HTTP protocol/smuggling guards: missing Host (400), CL+TE (400), 70 KiB header + CL+TE (431 only)
      const noHost = await rawHttpRequest(srv.port, 'POST /hooks/gh HTTP/1.1\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}');
      expect(noHost.startsWith('HTTP/1.1 400')).toBe(true);

      const clTe = await rawHttpRequest(
        srv.port,
        'POST /hooks/gh HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n2\r\n{}\r\n0\r\n\r\n'
      );
      expect(clTe.startsWith('HTTP/1.1 400')).toBe(true);

      const big70k = `X-Pad: ${'a'.repeat(70 * 1024)}\r\n`;
      const oversizedThenClTe = await rawHttpRequest(
        srv.port,
        `POST /hooks/gh HTTP/1.1\r\nHost: 127.0.0.1\r\n${big70k}Content-Length: 2\r\nConnection: keep-alive\r\n\r\n{}` +
        'POST /hooks/gh HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n2\r\n{}\r\n0\r\n\r\n'
      );
      expect((oversizedThenClTe.match(/HTTP\/1\.1 \d{3}/g) || [])).toEqual(['HTTP/1.1 431']);
    } finally {
      const stopRes = await srv.stop('SIGTERM');
      if (process.platform !== 'win32') {
        expect(stopRes.code).toBeNull();
        expect(stopRes.signal).toBe('SIGTERM');
      }
    }

    // 2. No-secret mode + default /webhook path + dual-stack bind
    const cleanEnv = { ...process.env };
    delete cleanEnv.WEBHOOK_SECRET;
    const srvOpen = await startWebhookAndReadLines(
      binPath,
      ['--cli_mode', 'webhook', '--cli_port', '0'],
      { env: cleanEnv }
    );
    try {
      expect(srvOpen.lines[0]).toBe(`Webhook server started on port ${srvOpen.port}`);
      expect(srvOpen.lines[1]).toBe('Webhook endpoint: /webhook');
      expect(srvOpen.lines[2]).toBe('Signature verification: disabled (no secret provided)');

      const rOpen = await fetch(`http://127.0.0.1:${srvOpen.port}/webhook`, {
        method: 'POST',
        body: JSON.stringify({ open: true }),
      });
      expect(rOpen.status).toBe(200);
      expect(await rOpen.json()).toEqual({ got: { open: true } });
    } finally {
      const stopInt = await srvOpen.stop('SIGINT');
      if (process.platform !== 'win32') {
        expect(stopInt.code).toBeNull();
        expect(stopInt.signal).toBe('SIGINT');
      }
    }

    // 3. --no-* flags are treated as "not given" (falling back to env/defaults, never literal "false")
    const srvNoFlags = await startWebhookAndReadLines(
      binPath,
      ['--cli-mode', 'webhook', '--cli-port', '0', '--no-cli-host', '--no-webhook-path', '--no-webhook-secret', '--no-webhook-signature-header'],
      { env: { ...process.env, WEBHOOK_SECRET: 'envsec' } }
    );
    try {
      expect(srvNoFlags.lines[1]).toBe('Webhook endpoint: /webhook');
      expect(srvNoFlags.lines[2]).toBe('Signature verification: enabled (header: x-hub-signature-256)');
      const body = JSON.stringify({ fallback: true });
      const rOk = await fetch(`http://127.0.0.1:${srvNoFlags.port}/webhook`, {
        method: 'POST',
        headers: { 'x-hub-signature-256': signHmac('envsec', body) },
        body,
      });
      expect(rOk.status).toBe(200);
      expect(await rOk.json()).toEqual({ got: { fallback: true } });
    } finally {
      await srvNoFlags.stop('SIGTERM');
    }

    // 4. --webhook-secret 0 still enables verification against "0" (not treated as falsy/disabled)
    const srvZeroSec = await startWebhookAndReadLines(
      binPath,
      ['--cli-mode', 'webhook', '--cli-host', '127.0.0.1', '--cli-port', '0', '--webhook-secret', '0'],
      { env: cleanEnv }
    );
    try {
      expect(srvZeroSec.lines[2]).toBe('Signature verification: enabled (header: x-hub-signature-256)');
      const body = JSON.stringify({ zero: true });
      const rMissing = await fetch(`http://127.0.0.1:${srvZeroSec.port}/webhook`, { method: 'POST', body });
      expect(rMissing.status).toBe(401);
      const rValid = await fetch(`http://127.0.0.1:${srvZeroSec.port}/webhook`, {
        method: 'POST',
        headers: { 'x-hub-signature-256': signHmac('0', body) },
        body,
      });
      expect(rValid.status).toBe(200);
      expect(await rValid.json()).toEqual({ got: { zero: true } });
    } finally {
      await srvZeroSec.stop('SIGTERM');
    }

    // A WEBHOOK_SECRET that is not valid UTF-8 keeps verification on (it used to turn it off and
    // accept unsigned requests). The key is the lossy decoding, as in Bun: "bad-\ufffd-hook".
    // JS strings cannot carry raw env bytes, so a small Python helper starts the server.
    const pyBin = ['python3', 'python'].find((b) => spawnSync(b, ['--version'], { stdio: 'ignore' }).status === 0);
    if (pyBin && process.platform !== 'win32') {
      const helper = `
import hashlib, hmac, json, os, subprocess, sys, urllib.request, urllib.error
env = {k.encode(): v.encode() for k, v in os.environ.items()}
env[b"WEBHOOK_SECRET"] = b"bad-\\xff-hook"
p = subprocess.Popen([sys.argv[1], "--cli-mode", "webhook", "--cli-host", "127.0.0.1", "--cli-port", "0"],
                     env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
try:
    first = p.stdout.readline().decode()
    port = int(first.rsplit(" ", 1)[1])
    lines = [p.stdout.readline().decode().strip() for _ in range(2)]
    assert lines[1] == "Signature verification: enabled (header: x-hub-signature-256)", lines
    url = f"http://127.0.0.1:{port}/webhook"
    body = b'{"utf8":"lossy"}'
    try:
        urllib.request.urlopen(urllib.request.Request(url, data=body, method="POST"))
        raise SystemExit("unsigned request was accepted")
    except urllib.error.HTTPError as e:
        assert e.code == 401, e.code
        assert json.loads(e.read()) == {"error": "Missing signature header: x-hub-signature-256"}
    key = "bad-\\ufffd-hook".encode("utf-8")
    sig = "sha256=" + hmac.new(key, body, hashlib.sha256).hexdigest()
    r = urllib.request.urlopen(urllib.request.Request(url, data=body, method="POST", headers={"x-hub-signature-256": sig}))
    assert r.status == 200, r.status
    print("LOSSY_SECRET_OK")
finally:
    p.terminate()
    p.wait()
`;
      const r = spawnSync(pyBin, ['-I', '-c', helper, binPath], { encoding: 'utf8', timeout: 20_000 });
      if (r.status !== 0) throw new Error(`lossy WEBHOOK_SECRET check failed:\n${r.stdout}\n${r.stderr}`);
      expect(r.stdout.trim()).toBe('LOSSY_SECRET_OK');
    }
  }, 180_000);

  test.if(HAS_CARGO)('supports --webhook-secret precedence over WEBHOOK_SECRET, cli.port env override, and async Core panics', async () => {
    const dir = makeTempDir('fnet-rust-webhook-async-', {
      'fnode.yml': `name: async-hook
features:
  s::runtime.type: rust
  cli:
    port: 8792
    host: 127.0.0.1
    webhook:
      enabled: true
`,
      'src/index.rs': ASYNC_WEBHOOK_CORE_RS,
    });

    expect(runFnode(dir, ['build', '--dev']).status).toBe(0);
    const binPath = path.join(dir, '.workspace', 'rust', '.bin', `async-hook${EXE_EXT}`);

    // --webhook-secret overrides WEBHOOK_SECRET; ASYNC_HOOK_PORT=8791 overrides cli.port=8792
    const srv = await startWebhookAndReadLines(
      binPath,
      ['--cli-mode', 'webhook', '--webhook-secret', 'flag-secret'],
      { env: { ...process.env, WEBHOOK_SECRET: 'env-secret', ASYNC_HOOK_PORT: '8791' } }
    );
    try {
      expect(srv.port).toBe(8791);

      const body = JSON.stringify({ hello: 'async' });
      // Env secret must NOT verify when flag secret overrides it
      const rEnvSig = await fetch('http://127.0.0.1:8791/webhook', {
        method: 'POST',
        headers: { 'x-hub-signature-256': signHmac('env-secret', body) },
        body,
      });
      expect(rEnvSig.status).toBe(401);

      // Flag secret verifies -> 200
      const rFlagSig = await fetch('http://127.0.0.1:8791/webhook', {
        method: 'POST',
        headers: { 'x-hub-signature-256': signHmac('flag-secret', body) },
        body,
      });
      expect(rFlagSig.status).toBe(200);
      expect(await rFlagSig.json()).toEqual({ async: true, got: { hello: 'async' } });

      // Async Core panic -> 500 JSON (not connection reset) and server stays alive
      const panicBody = JSON.stringify({ panic: true });
      const rPanic = await fetch('http://127.0.0.1:8791/webhook', {
        method: 'POST',
        headers: { 'x-hub-signature-256': signHmac('flag-secret', panicBody) },
        body: panicBody,
      });
      expect(rPanic.status).toBe(500);
      const pJson = await rPanic.json();
      expect(pJson.type).toBe('processing_error');
      expect(pJson.error).toContain('webhook async boom');

      const aliveBody = JSON.stringify({ alive: true });
      const rAlive = await fetch('http://127.0.0.1:8791/webhook', {
        method: 'POST',
        headers: { 'x-hub-signature-256': signHmac('flag-secret', aliveBody) },
        body: aliveBody,
      });
      expect(rAlive.status).toBe(200);
      expect(await rAlive.json()).toEqual({ async: true, got: { alive: true } });
    } finally {
      await srv.stop('SIGTERM');
    }
  }, 180_000);
});
