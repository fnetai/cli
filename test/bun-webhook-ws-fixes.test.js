import { describe, test, expect, afterAll } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');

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

async function startServer(entry, args, pattern, { env = process.env } = {}) {
  const child = spawn(process.execPath, [entry, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout waiting for startup line: stdout=${stdout} stderr=${stderr}`)), 6000);
    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
      const m = stdout.match(pattern);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Exited early (${code}): ${stderr || stdout}`));
    });
  });
  const stop = async () => {
    child.kill('SIGTERM');
    await new Promise((r) => child.once('exit', r));
  };
  return { port, stop, getStdout: () => stdout };
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Bun webhook raw-bytes HMAC and websocket --ws-heartbeat 0 fixes', () => {
  test('verifies webhook HMAC over exact raw bytes (including non-UTF-8) and disables websocket heartbeat on --ws-heartbeat 0', async () => {
    const dir = makeTempDir('fnet-bun-wh-ws-', {
      'fnode.yml': `name: bun-wh-ws
features:
  s::runtime.type: bun
  app: false
  cli:
    webhook: { enabled: true }
    websocket: { enabled: true }
`,
      'src/index.js': 'export default async (args) => ({ ok: true, got: args });\n',
    });

    const b = spawnSync(process.execPath, [FNODE_CLI, 'build', '--dev'], { cwd: dir, encoding: 'utf8', timeout: 120_000 });
    expect(b.status).toBe(0);
    const cli = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');

    // 1. Webhook raw-bytes HMAC-SHA256
    const secret = 's3cr3t-key';
    const whSrv = await startServer(
      cli,
      ['--cli-mode', 'webhook', '--cli-port', '0', '--cli-host', '127.0.0.1'],
      /Webhook server started on port (\d+)/,
      { env: { ...process.env, WEBHOOK_SECRET: secret } }
    );
    try {
      // Non-UTF-8 raw body signed over raw bytes: signature MUST pass and reach JSON parse -> 400 (not 401)
      const nonUtf8 = Buffer.from([0x80, 0xff, 0xfe, 0x7b]);
      const nonUtf8Sig = 'sha256=' + crypto.createHmac('sha256', secret).update(nonUtf8).digest('hex');
      const rNonUtf8 = await fetch(`http://127.0.0.1:${whSrv.port}/webhook`, {
        method: 'POST',
        headers: { 'x-hub-signature-256': nonUtf8Sig },
        body: nonUtf8,
      });
      expect(rNonUtf8.status).toBe(400);
      expect(await rNonUtf8.json()).toEqual({ error: 'Invalid JSON payload' });

      // Multi-byte UTF-8 JSON signed over raw bytes -> 200
      const utf8Buf = Buffer.from(JSON.stringify({ msg: 'merhaba 🌍' }), 'utf8');
      const utf8Sig = 'sha256=' + crypto.createHmac('sha256', secret).update(utf8Buf).digest('hex');
      const rUtf8 = await fetch(`http://127.0.0.1:${whSrv.port}/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': utf8Sig },
        body: utf8Buf,
      });
      expect(rUtf8.status).toBe(200);
      expect(await rUtf8.json()).toEqual({ ok: true, got: { msg: 'merhaba 🌍' } });

      // Wrong signature still fails with 401
      const rBadSig = await fetch(`http://127.0.0.1:${whSrv.port}/webhook`, {
        method: 'POST',
        headers: { 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) },
        body: utf8Buf,
      });
      expect(rBadSig.status).toBe(401);
      expect(await rBadSig.json()).toEqual({ error: 'Invalid signature' });
    } finally {
      await whSrv.stop();
    }

    // 2. WebSocket --ws-heartbeat 0 disables heartbeat (does not fall back to 30000ms)
    const wsZero = await startServer(
      cli,
      ['--cli-mode', 'websocket', '--cli-port', '0', '--cli-host', '127.0.0.1', '--ws-heartbeat', '0'],
      /WebSocket server started on port (\d+)/
    );
    try {
      await new Promise((r) => setTimeout(r, 80));
      expect(wsZero.getStdout()).not.toContain('Heartbeat interval:');

      // Round-trip a message to confirm server works normally with heartbeat disabled
      const reply = await new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${wsZero.port}/any`);
        ws.addEventListener('open', () => ws.send(JSON.stringify({ ping: 1 })));
        ws.addEventListener('message', (ev) => { ws.close(); resolve(JSON.parse(String(ev.data))); });
        ws.addEventListener('error', (err) => reject(err));
      });
      expect(reply).toEqual({ ok: true, got: { ping: 1 } });
    } finally {
      await wsZero.stop();
    }

    // 3. Omitting --ws-heartbeat keeps the 30000ms default; bare --ws-heartbeat exits 1 instead of 1ms loop
    const bareHbRes = spawnSync(
      process.execPath,
      [cli, '--cli-mode', 'websocket', '--cli-port', '0', '--cli-host', '127.0.0.1', '--ws-heartbeat'],
      { encoding: 'utf8', timeout: 10_000 }
    );
    expect(bareHbRes.status).toBe(1);
    expect(bareHbRes.stderr).toContain('Missing value for --ws-heartbeat');

    const wsDefault = await startServer(
      cli,
      ['--cli-mode', 'websocket', '--cli-port', '0', '--cli-host', '127.0.0.1'],
      /Heartbeat interval: 30000ms/
    );
    try {
      expect(wsDefault.getStdout()).toContain('Heartbeat interval: 30000ms');
    } finally {
      await wsDefault.stop();
    }

    // 4. Security: --webhook-secret 0 must still verify (not disable verification), numeric/repeated secrets coerce to string (last wins), bare flag exits 1
    const cleanEnv = { ...process.env };
    delete cleanEnv.WEBHOOK_SECRET;

    const bareRes = spawnSync(
      process.execPath,
      [cli, '--cli-mode', 'webhook', '--cli-port', '0', '--cli-host', '127.0.0.1', '--webhook-secret'],
      { env: cleanEnv, encoding: 'utf8', timeout: 10_000 }
    );
    expect(bareRes.status).toBe(1);
    expect(bareRes.stderr).toContain('Missing value for --webhook-secret');

    const whZero = await startServer(
      cli,
      ['--cli-mode', 'webhook', '--cli-port', '0', '--cli-host', '127.0.0.1', '--webhook-secret', '0'],
      /Webhook server started on port (\d+)/,
      { env: cleanEnv }
    );
    try {
      const body = JSON.stringify({ zero: true });
      const rMissing = await fetch(`http://127.0.0.1:${whZero.port}/webhook`, { method: 'POST', body });
      expect(rMissing.status).toBe(401);
      const sig0 = 'sha256=' + crypto.createHmac('sha256', '0').update(body).digest('hex');
      const rOk = await fetch(`http://127.0.0.1:${whZero.port}/webhook`, {
        method: 'POST',
        headers: { 'x-hub-signature-256': sig0 },
        body,
      });
      expect(rOk.status).toBe(200);
      expect(await rOk.json()).toEqual({ ok: true, got: { zero: true } });
    } finally {
      await whZero.stop();
    }

    const whNumRepeat = await startServer(
      cli,
      ['--cli-mode', 'webhook', '--cli-port', '0', '--cli-host', '127.0.0.1', '--webhook-secret', '123', '--webhook-secret', '456'],
      /Webhook server started on port (\d+)/,
      { env: cleanEnv }
    );
    try {
      const body = JSON.stringify({ rep: true });
      const sigFirst = 'sha256=' + crypto.createHmac('sha256', '123').update(body).digest('hex');
      const sigLast = 'sha256=' + crypto.createHmac('sha256', '456').update(body).digest('hex');
      expect((await fetch(`http://127.0.0.1:${whNumRepeat.port}/webhook`, { method: 'POST', headers: { 'x-hub-signature-256': sigFirst }, body })).status).toBe(401);
      const rOk = await fetch(`http://127.0.0.1:${whNumRepeat.port}/webhook`, { method: 'POST', headers: { 'x-hub-signature-256': sigLast }, body });
      expect(rOk.status).toBe(200);
      expect(await rOk.json()).toEqual({ ok: true, got: { rep: true } });
    } finally {
      await whNumRepeat.stop();
    }
  }, 120_000);
});
