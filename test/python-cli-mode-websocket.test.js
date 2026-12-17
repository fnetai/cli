import { describe, test, expect, afterAll } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  computePythonCliMeta,
  assertSafePythonWebsocketsPin,
  PYTHON_WEBSOCKETS_VERSION,
} from '../src/builder/api/init-features/python.js';
import { mergePythonDependencies } from '../src/builder/common/python-requirements.js';
import deployToPypi from '../src/builder/deploy/pypi/index.js';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(REPO_ROOT, 'src', 'fnode-cli', 'index.js');
const NOTICE = 'listening on all interfaces; use --cli-host 127.0.0.1 or cli.host to restrict';

function findPython() {
  for (const bin of ['python3', 'python']) {
    const r = spawnSync(bin, ['--version'], { encoding: 'utf8' });
    if (r.status === 0) return bin;
  }
  return null;
}

const PYTHON_BIN = findPython();
const HAS_WEBSOCKETS = Boolean(
  PYTHON_BIN &&
  spawnSync(PYTHON_BIN, ['-c', 'import websockets.asyncio.server'], { stdio: 'ignore' }).status === 0
);
const HAS_CONDA = spawnSync('conda', ['--version'], { stdio: 'ignore' }).status === 0;

const tempDirs = [];
function makeTempDir(prefix, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

afterAll(() => {
  for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
});

function startWsPyServer(pythonBin, cliFile, wsSrc, args, { cwd, env = {}, expectHeartbeat = true, timeoutMs = 10000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(pythonBin, [cliFile, ...args], {
      cwd,
      env: { ...process.env, PYTHONPATH: wsSrc, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let exitInfo = null;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill('SIGKILL');
        reject(new Error(`Timed out waiting for Python WS server startup. stdout=${stdout} stderr=${stderr}`));
      }
    }, timeoutMs);

    const checkReady = () => {
      const m = stdout.match(/WebSocket server started on port (\d+)/);
      if (m && (!expectHeartbeat || /Heartbeat interval: \d+ms/.test(stdout)) && !settled) {
        settled = true;
        clearTimeout(timer);
        const port = Number(m[1]);
        setTimeout(() => {
          const stop = (sig = 'SIGTERM') => new Promise((res) => {
            if (exitInfo) return res({ ...exitInfo, stdout, stderr });
            child.once('exit', (code, signal) => res({ code, signal, stdout, stderr }));
            child.kill(sig);
            setTimeout(() => {
              if (!exitInfo) child.kill('SIGKILL');
            }, 2500).unref?.();
          });
          resolve({ port, child, stop, getLogs: () => ({ stdout, stderr }) });
        }, 80);
      }
    };

    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
      checkReady();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
    });
    child.on('exit', (code, signal) => {
      exitInfo = { code, signal };
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Python WS server exited early (code=${code}, signal=${signal}): stdout=${stdout} stderr=${stderr}`));
      }
    });
  });
}

function openWs(url, protocols) {
  return new Promise((resolve, reject) => {
    const ws = protocols ? new WebSocket(url, protocols) : new WebSocket(url);
    const timer = setTimeout(() => reject(new Error(`WS open timeout: ${url}`)), 4000);
    ws.onopen = () => { clearTimeout(timer); resolve(ws); };
    ws.onerror = () => { clearTimeout(timer); reject(new Error(`WS open error: ${url}`)); };
  });
}

function sendRecv(ws, payload) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS reply timeout')), 5000);
    const onMsg = (ev) => {
      clearTimeout(timer);
      ws.removeEventListener('message', onMsg);
      resolve(String(ev.data));
    };
    ws.addEventListener('message', onMsg);
    ws.send(payload);
  });
}

function rawTcpReq(port, payload, { chunkSize = 0, timeoutMs = 2500 } = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'latin1');
      if (chunkSize > 0) {
        let offset = 0;
        const pump = () => {
          if (sock.destroyed) return;
          if (offset >= buf.length) return;
          sock.write(buf.subarray(offset, offset + chunkSize));
          offset += chunkSize;
          setTimeout(pump, 1);
        };
        pump();
      } else {
        sock.write(buf);
      }
    });
    let out = '';
    const timer = setTimeout(() => { sock.destroy(); resolve(out); }, timeoutMs);
    sock.on('data', (d) => { out += d.toString('latin1'); });
    sock.on('close', () => { clearTimeout(timer); resolve(out); });
    sock.on('error', (err) => {
      clearTimeout(timer);
      if (out) resolve(out); else reject(err);
    });
  });
}

function makeClientFrame(opcode, payloadBuf, { masked = true, fin = true } = {}) {
  const len = payloadBuf.length;
  const finBit = fin ? 0x80 : 0x00;
  const maskBit = masked ? 0x80 : 0x00;
  let header;
  if (len < 126) {
    header = Buffer.from([finBit | opcode, maskBit | len]);
  } else if (len <= 0xffff) {
    header = Buffer.from([finBit | opcode, maskBit | 126, (len >> 8) & 0xff, len & 0xff]);
  } else {
    header = Buffer.alloc(10);
    header[0] = finBit | opcode;
    header[1] = maskBit | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  if (!masked) return Buffer.concat([header, payloadBuf]);
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const body = Buffer.alloc(len);
  for (let i = 0; i < len; i++) body[i] = payloadBuf[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, body]);
}

function makeOversizedHeaderOnlyFrame(opcode, declaredLen, { fin = true } = {}) {
  const finBit = fin ? 0x80 : 0x00;
  const header = Buffer.alloc(14);
  header[0] = finBit | opcode;
  header[1] = 0x80 | 127;
  header.writeBigUInt64BE(BigInt(declaredLen), 2);
  header.set([0x12, 0x34, 0x56, 0x78], 10);
  return header;
}

function rawWsExchange(port, framesToSend, { waitMs = 250, destroyAfterUpgrade = false, extraHeaders = '' } = {}) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(
        `GET /raw HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n${extraHeaders}\r\n`
      );
    });
    let buf = Buffer.alloc(0);
    let upgraded = false;
    let handshakeResp = '';
    let bodyBuf = Buffer.alloc(0);
    let timer = null;
    const finish = () => {
      if (timer) clearTimeout(timer);
      sock.destroy();
      resolve({ handshakeResp, bodyBuf });
    };
    sock.on('data', (chunk) => {
      if (!upgraded) {
        buf = Buffer.concat([buf, chunk]);
        const idx = buf.indexOf('\r\n\r\n');
        if (idx !== -1) {
          upgraded = true;
          handshakeResp = buf.subarray(0, idx + 4).toString('latin1');
          bodyBuf = Buffer.concat([bodyBuf, buf.subarray(idx + 4)]);
          if (destroyAfterUpgrade) {
            sock.destroy();
            resolve({ handshakeResp, bodyBuf });
            return;
          }
          for (const f of framesToSend) sock.write(f);
          timer = setTimeout(finish, waitMs);
        }
      } else {
        bodyBuf = Buffer.concat([bodyBuf, chunk]);
      }
    });
    sock.on('close', () => { if (timer) clearTimeout(timer); resolve({ handshakeResp, bodyBuf }); });
    sock.on('error', () => { if (timer) clearTimeout(timer); resolve({ handshakeResp, bodyBuf }); });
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

describe('Phase 6.3: Python --cli-mode websocket (websockets==15.0.1, #253/#283)', () => {
  test('websockets==15.0.1 is strictly gated, ws-only omits h11, pin floor refuses <14.0, and to-pyip pins match', async () => {
    // 1. Plain & HTTP-only omit websockets
    const plainMeta = computePythonCliMeta({ name: 'plain', features: { runtime: { type: 'python' } } });
    expect(plainMeta.wsEnabled).toBe(false);
    expect(plainMeta.requiredPackages).toEqual([]);

    const httpOnlyMeta = computePythonCliMeta({
      name: 'http-only',
      features: { runtime: { type: 'python' }, cli: { http: { enabled: true } } },
    });
    expect(httpOnlyMeta.wsEnabled).toBe(false);
    expect(httpOnlyMeta.requiredPackages.some((p) => p.package === 'websockets')).toBe(false);

    // 2. WS-only pins websockets==15.0.1 and omits h11
    const wsOnlyDoc = {
      name: '@scope/my-ws',
      features: { runtime: { type: 'python' }, cli: { port: 8792, websocket: { enabled: true } } },
    };
    const wsMeta = computePythonCliMeta(wsOnlyDoc);
    expect(wsMeta.wsEnabled).toBe(true);
    expect(wsMeta.httpServerEnabled).toBe(false);
    expect(wsMeta.anyServerEnabled).toBe(true);
    expect(wsMeta.cliServes).toEqual({ port_env: 'MY_WS_PORT', host_env: 'MY_WS_HOST' });
    expect(wsMeta.requiredPackages).toEqual([{ package: 'websockets', version: PYTHON_WEBSOCKETS_VERSION }]);
    const merged = mergePythonDependencies([], [], wsMeta.requiredPackages);
    expect(merged.setupDependencies.map((d) => d.requirement)).toEqual([`websockets==${PYTHON_WEBSOCKETS_VERSION}`]);

    // 3. Pin floor refuses <14.0 or unpinned when websocket is enabled; accepts >=14.0
    for (const bad of [
      [{ package: 'websockets', version: '13.1' }],
      [{ package: 'websockets', version: '==12.0' }],
      [{ package: 'websockets', version: '<14.0' }],
      [{ package: 'websockets', version: '~=13.0' }],
      [{ package: 'websockets' }],
      ['websockets==13.1'],
    ]) {
      expect(() => assertSafePythonWebsocketsPin(bad)).toThrow(/websockets>=14\.0/);
      expect(() => computePythonCliMeta({
        name: 'bad-ws',
        dependencies: bad,
        features: { runtime: { type: 'python' }, cli: { websocket: { enabled: true } } },
      })).toThrow(/websockets>=14\.0/);
    }
    for (const ok of [
      [{ package: 'websockets', version: '14.0' }],
      [{ package: 'websockets', version: '15.0.1' }],
      [{ package: 'websockets', version: '>=14.0,<18' }],
      ['websockets~=15.0'],
    ]) {
      expect(() => assertSafePythonWebsocketsPin(ok)).not.toThrow();
    }
    // Non-ws projects untouched
    expect(() => computePythonCliMeta({
      name: 'plain-ws-dep',
      dependencies: [{ package: 'websockets', version: '13.1' }],
      features: { runtime: { type: 'python' } },
    })).not.toThrow();

    // 4. Generated workspace & to-pyip dryRun ship websockets==15.0.1 without h11
    const dir = makeTempDir('fnet-py63-gate-', {
      'fnode.yml': `name: ws-gate
features:
  s::runtime.type: python
  s::runtime.typed_flags: true
  cli:
    websocket:
      enabled: true
`,
      'src/index.py': 'def default(msg="ok"):\n    return {"msg": msg}\n',
    });
    const b = spawnSync('bun', [FNODE_CLI, 'build', '--mode', 'file'], { cwd: dir, encoding: 'utf8' });
    expect(b.status).toBe(0);
    const cliCode = fs.readFileSync(path.join(dir, '.workspace', 'src', 'cli', 'index.py'), 'utf8');
    expect(cliCode).toContain('_run_websocket_server');
    expect(cliCode).not.toContain('_handle_h11_connection');
    expect(cliCode).not.toContain('_run_http_server');
    expect(cliCode).not.toContain('_run_webhook_server');

    const pyipDir = makeTempDir('fnet-py63-pyip-', {
      'src/default/index.py': 'def default(msg="ok"):\n    return {"msg": msg}\n',
      'README.md': '# ws-gate\n',
    });
    const pyipRes = await deployToPypi({
      atom: { doc: { name: 'ws-gate', features: { runtime: { type: 'python', typed_flags: true }, cli: { enabled: true, websocket: { enabled: true } } } } },
      target: { name: 'pypi', type: 'pypi', enabled: true, version: '0.1.0', dryRun: true, params: { name: 'ws-gate', package_name: 'ws_gate', bin: 'ws-gate' } },
      projectDir: pyipDir,
      context: { tags: [] },
      yamlTarget: { set() {} },
      dependencies: [],
    });
    const stagedSetup = fs.readFileSync(path.join(pyipRes.deployer.outDir, 'setup.py'), 'utf8');
    expect(stagedSetup).toContain(`"websockets==${PYTHON_WEBSOCKETS_VERSION}"`);
    expect(stagedSetup).not.toContain('h11');
  });

  test.if(HAS_WEBSOCKETS || HAS_CONDA)('WebSocket parity & #283 hardening: handshake 426/405/400/431, compression=None, 100 MiB max_size (1009), frames (1007/1002/Pong), JSON/text/binary, concurrency, heartbeat, EPIPE, and signals', async () => {
    const dir = makeTempDir('fnet-py63-sync-', {
      'fnode.yml': `name: ws-demo
features:
  s::runtime.type: python
  s::runtime.typed_flags: true
  cli:
    websocket:
      enabled: true
`,
      'src/index.py': `import time

def default(fail=False, surrogate=False, surrogateOk=False, nan=False, delayMs=None, id=None, data=None, big=None, **kwargs):
    if fail:
        raise RuntimeError("ws boom")
    if surrogate:
        raise RuntimeError("bad \\ud800 ws")
    if surrogateOk:
        return {"text": "ok \\ud800 İstanbul 🚀"}
    if nan:
        return {"n": float("nan"), "inf": float("inf")}
    if delayMs is not None:
        if delayMs > 0:
            time.sleep(delayMs / 1000.0)
        return {"id": id}
    if big is not None:
        return {"len": len(big)}
    out = dict(kwargs)
    if id is not None:
        out["id"] = id
    if data is not None:
        out["data"] = data
    return {"got": out}
`,
    });

    const b = spawnSync('bun', [FNODE_CLI, 'build', ...(HAS_WEBSOCKETS ? ['--mode', 'file'] : [])], { cwd: dir, encoding: 'utf8' });
    expect(b.status).toBe(0);

    const wsSrc = path.join(dir, '.workspace', 'src');
    const cliFile = path.join(wsSrc, 'cli', 'index.py');
    const condaPy = path.join(dir, '.workspace', '.conda', 'bin', 'python');
    const pyBin = HAS_WEBSOCKETS ? PYTHON_BIN : condaPy;

    // Default-mode passthrough: --ws-heartbeat reaches Core unchanged
    const defRun = spawnSync(pyBin, [cliFile, '--ws-heartbeat', '1234', '--stdout-format', 'json'], {
      cwd: dir,
      env: { ...process.env, PYTHONPATH: wsSrc },
      encoding: 'utf8',
    });
    expect(defRun.status).toBe(0);
    expect(JSON.parse(defRun.stdout).got['ws-heartbeat']).toBe(1234);

    // Invalid --ws-heartbeat exits 1 cleanly
    for (const badArgs of [
      ['--cli-mode', 'websocket', '--ws-heartbeat', '-5'],
      ['--cli-mode', 'websocket', '--ws-heartbeat', 'abc'],
      ['--cli-mode', 'websocket', '--ws-heartbeat'],
    ]) {
      const rBad = spawnSync(pyBin, [cliFile, ...badArgs], {
        cwd: dir,
        env: { ...process.env, PYTHONPATH: wsSrc },
        encoding: 'utf8',
      });
      expect(rBad.status).toBe(1);
      expect(rBad.stderr).toContain('Error:');
    }

    // 1. --ws-heartbeat "" falls back to 30000ms + handshake & frame hardening + concurrency
    const srv = await startWsPyServer(
      pyBin,
      cliFile,
      wsSrc,
      ['--cli-mode', 'websocket', '--cli-host', '127.0.0.1', '--cli-port', '0', '--ws-heartbeat', ''],
      { cwd: dir }
    );
    try {
      expect(srv.getLogs().stdout).toContain(`WebSocket server started on port ${srv.port}`);
      expect(srv.getLogs().stdout).toContain('Heartbeat interval: 30000ms');
      expect(srv.getLogs().stderr).not.toContain(NOTICE);

      // Plain HTTP GET, POST, HEAD (without upgrade headers) -> 426 Upgrade Required (HEAD has NO body!)
      const rPlain = await fetch(`http://127.0.0.1:${srv.port}/`);
      expect(rPlain.status).toBe(426);
      expect(await rPlain.text()).toBe('Upgrade Required');

      const rPlainPost = await rawTcpReq(
        srv.port,
        'POST / HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 0\r\n\r\n'
      );
      expect(rPlainPost.startsWith('HTTP/1.1 426')).toBe(true);
      expect(rPlainPost).toContain('Upgrade Required');

      const rPlainHead = await rawTcpReq(
        srv.port,
        'HEAD / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n'
      );
      expect(rPlainHead.startsWith('HTTP/1.1 426')).toBe(true);
      expect(rPlainHead.split('\r\n\r\n')[1]).toBe('');

      // Missing Connection: Upgrade -> 426
      const noConn = await rawTcpReq(
        srv.port,
        'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
      );
      expect(noConn.startsWith('HTTP/1.1 426')).toBe(true);

      // POST / HEAD WITH upgrade headers -> 405 Method Not Allowed (HEAD has NO body!)
      const postUpgrade = await rawTcpReq(
        srv.port,
        'POST / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
      );
      expect(postUpgrade.startsWith('HTTP/1.1 405')).toBe(true);
      expect(postUpgrade).toContain('Invalid HTTP method');

      const headUpgrade = await rawTcpReq(
        srv.port,
        'HEAD / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
      );
      expect(headUpgrade.startsWith('HTTP/1.1 405')).toBe(true);
      expect(headUpgrade.split('\r\n\r\n')[1]).toBe('');

      // HTTP/1.0 upgrade -> 400
      const http10 = await rawTcpReq(
        srv.port,
        'GET / HTTP/1.0\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
      );
      expect(http10.startsWith('HTTP/1.1 400')).toBe(true);

      // Missing Host -> 400
      const noHost = await rawTcpReq(
        srv.port,
        'GET / HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
      );
      expect(noHost.startsWith('HTTP/1.1 400')).toBe(true);

      // Missing/bad Sec-WebSocket-Key & Version -> 400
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

      const missingVer = await rawTcpReq(
        srv.port,
        'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n'
      );
      expect(missingVer.startsWith('HTTP/1.1 400')).toBe(true);
      expect(missingVer).toContain('Missing or invalid Sec-WebSocket-Version header');

      // 16 KiB header cap (#283): 12 KiB valid header upgrades (101); 20 KiB single-write and drip get 431
      const pad12k = `X-Pad: ${'a'.repeat(12000)}\r\n`;
      const ok12k = await rawWsExchange(srv.port, [], { extraHeaders: pad12k, destroyAfterUpgrade: true });
      expect(ok12k.handshakeResp.startsWith('HTTP/1.1 101')).toBe(true);

      const pad20k = `X-Big: ${'b'.repeat(20000)}\r\n`;
      const req20k = `GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${pad20k}\r\n`;
      expect((await rawTcpReq(srv.port, req20k)).startsWith('HTTP/1.1 431')).toBe(true);
      expect((await rawTcpReq(srv.port, req20k, { chunkSize: 1024 })).startsWith('HTTP/1.1 431')).toBe(true);

      // compression=None: permessage-deflate offer must NOT be negotiated
      const noDeflate = await rawWsExchange(srv.port, [], {
        extraHeaders: 'Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits\r\n',
        destroyAfterUpgrade: true,
      });
      expect(noDeflate.handshakeResp.startsWith('HTTP/1.1 101')).toBe(true);
      expect(noDeflate.handshakeResp.toLowerCase()).not.toContain('sec-websocket-extensions');

      // Subprotocol negotiation: echoes first requested protocol
      const wsSub = await openWs(`ws://127.0.0.1:${srv.port}/sub`, ['chat', 'superchat']);
      expect(wsSub.protocol).toBe('chat');
      expect(JSON.parse(await sendRecv(wsSub, JSON.stringify({ sub: true })))).toEqual({ got: { sub: true } });
      wsSub.close();

      // Single Pong (no double pong) on client Ping
      const { bodyBuf: pongBytes } = await rawWsExchange(srv.port, [makeClientFrame(0x9, Buffer.from('hi'))], { waitMs: 200 });
      expect(pongBytes.equals(Buffer.from([0x8a, 0x02, 0x68, 0x69]))).toBe(true);

      // Invalid UTF-8 in Text frame -> Close 1007
      const { bodyBuf: invalidUtf8Reply } = await rawWsExchange(srv.port, [makeClientFrame(0x1, Buffer.from([0x80, 0xff]))], { waitMs: 250 });
      expect(invalidUtf8Reply.length).toBeGreaterThanOrEqual(4);
      expect(invalidUtf8Reply[0]).toBe(0x88);
      expect(invalidUtf8Reply.readUInt16BE(2)).toBe(1007);

      // Unmasked client frame -> Close 1002
      const { bodyBuf: unmaskedReply } = await rawWsExchange(srv.port, [makeClientFrame(0x1, Buffer.from('{}'), { masked: false })], { waitMs: 250 });
      expect(unmaskedReply.length).toBeGreaterThanOrEqual(4);
      expect(unmaskedReply[0]).toBe(0x88);
      expect(unmaskedReply.readUInt16BE(2)).toBe(1002);

      // 100 MiB max_size (#283): single oversized frame (>100 MiB) -> Close 1009 immediately
      const { bodyBuf: tooBigSingle } = await rawWsExchange(
        srv.port,
        [makeOversizedHeaderOnlyFrame(0x1, 100 * 1024 * 1024 + 1)],
        { waitMs: 250 }
      );
      expect(tooBigSingle.length).toBeGreaterThanOrEqual(4);
      expect(tooBigSingle[0]).toBe(0x88);
      expect(tooBigSingle.readUInt16BE(2)).toBe(1009);

      // Fragmented message exceeding 100 MiB cumulative (10 bytes + 100 MiB) -> Close 1009
      const { bodyBuf: tooBigFrag } = await rawWsExchange(
        srv.port,
        [
          makeClientFrame(0x1, Buffer.from('0123456789'), { fin: false }),
          makeOversizedHeaderOnlyFrame(0x0, 100 * 1024 * 1024, { fin: true }),
        ],
        { waitMs: 250 }
      );
      expect(tooBigFrag.length).toBeGreaterThanOrEqual(4);
      expect(tooBigFrag[0]).toBe(0x88);
      expect(tooBigFrag.readUInt16BE(2)).toBe(1009);

      // Protocol errors (1007, 1002, 1009 x2) each log one `WebSocket error:` line on stderr
      await new Promise((r) => setTimeout(r, 80));
      const errLines = srv.getLogs().stderr.split('\n').filter((l) => l.startsWith('WebSocket error: '));
      expect(errLines.length).toBe(4);
      expect(errLines.some((l) => l.includes('1007'))).toBe(true);
      expect(errLines.some((l) => l.includes('1002'))).toBe(true);
      expect(errLines.filter((l) => l.includes('1009')).length).toBe(2);

      // Abrupt disconnect without close handshake -> silent on stderr
      const stderrBeforeAbrupt = srv.getLogs().stderr;
      await rawWsExchange(srv.port, [], { destroyAfterUpgrade: true });
      await new Promise((r) => setTimeout(r, 80));
      expect(srv.getLogs().stderr).toBe(stderrBeforeAbrupt);

      const ws1 = await openWs(`ws://127.0.0.1:${srv.port}/any/custom/path`);
      const ws2 = await openWs(`ws://127.0.0.1:${srv.port}/`);

      // JSON object + 2 MiB message (> 1 MiB default websockets cap!)
      expect(JSON.parse(await sendRecv(ws1, JSON.stringify({ hello: 'ws' })))).toEqual({ got: { hello: 'ws' } });
      const big2m = 'x'.repeat(2 * 1024 * 1024);
      expect(JSON.parse(await sendRecv(ws1, JSON.stringify({ big: big2m })))).toEqual({ len: 2 * 1024 * 1024 });

      // Non-object JSON ([1], "hi", 42, null) -> processing_error keeping socket open (known Python **kwargs diff)
      for (const nonObj of ['[1]', '"hi"', '42', 'null']) {
        expect(JSON.parse(await sendRecv(ws1, nonObj))).toEqual({
          error: 'Message must be a JSON object',
          type: 'processing_error',
        });
      }

      // Plain text, empty string, & NaN literal -> { data }
      expect(JSON.parse(await sendRecv(ws1, 'plain text'))).toEqual({ got: { data: 'plain text' } });
      expect(JSON.parse(await sendRecv(ws1, ''))).toEqual({ got: { data: '' } });
      expect(JSON.parse(await sendRecv(ws1, '{"a":NaN}'))).toEqual({ got: { data: '{"a":NaN}' } });

      // Binary frame: valid UTF-8 JSON & invalid UTF-8 lossy -> { data }
      expect(JSON.parse(await sendRecv(ws1, Buffer.from(JSON.stringify({ bin: true }))))).toEqual({ got: { bin: true } });
      const badBin = JSON.parse(await sendRecv(ws1, Buffer.from([0x80, 0xff, 0x61])));
      expect(badBin.got.data).toBe('\uFFFD\uFFFDa');

      // Core error, lone surrogate error, and NaN/Inf return -> valid JSON, socket stays open
      expect(JSON.parse(await sendRecv(ws1, JSON.stringify({ fail: true })))).toEqual({
        error: 'ws boom',
        type: 'processing_error',
      });
      const surrReply = await sendRecv(ws1, JSON.stringify({ surrogate: true }));
      expect(surrReply).toContain('\\ud800');
      expect(JSON.parse(surrReply).type).toBe('processing_error');
      const surrOkReply = await sendRecv(ws1, JSON.stringify({ surrogateOk: true }));
      expect(surrOkReply).toContain('\\ud800');
      expect(surrOkReply).toContain('İstanbul 🚀');
      expect(JSON.parse(surrOkReply)).toEqual({ text: 'ok \ud800 İstanbul 🚀' });
      expect(JSON.parse(await sendRecv(ws1, JSON.stringify({ nan: true })))).toEqual({ n: null, inf: null });
      expect(JSON.parse(await sendRecv(ws1, JSON.stringify({ alive: true })))).toEqual({ got: { alive: true } });

      // Same-client concurrent in-flight messages: slow (220ms) then fast (0ms) -> fast replies FIRST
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
      expect(Date.now() - t0).toBeLessThan(450);
      expect(sameClientReplies[0]).toEqual({ id: 'fast' });
      expect(sameClientReplies[1]).toEqual({ id: 'slow' });

      // Parallel across two clients
      const t1 = Date.now();
      const [r1, r2] = await Promise.all([
        sendRecv(ws1, JSON.stringify({ id: 1, delayMs: 200 })).then(JSON.parse),
        sendRecv(ws2, JSON.stringify({ id: 2, delayMs: 200 })).then(JSON.parse),
      ]);
      expect(Date.now() - t1).toBeLessThan(450);
      expect(r1).toEqual({ id: 1 });
      expect(r2).toEqual({ id: 2 });

      ws1.close();
      ws2.close();
      expect(await waitForLog(srv.getLogs, 'WebSocket client connected')).toBe(true);
      expect(await waitForLog(srv.getLogs, 'WebSocket client disconnected')).toBe(true);
    } finally {
      const stopRes = await srv.stop('SIGTERM');
      expect(stopRes.stderr).not.toContain('Traceback');
      if (process.platform !== 'win32') {
        expect(stopRes.signal).toBe('SIGTERM');
      }
    }

    // 2. --ws-heartbeat 0 disables heartbeat + unbound #288 notice + SIGINT default disposition
    const srvZeroHb = await startWsPyServer(
      pyBin,
      cliFile,
      wsSrc,
      ['--cli_mode', 'websocket', '--cli_port', '0', '--ws_heartbeat', '0'],
      { cwd: dir, expectHeartbeat: false }
    );
    try {
      await new Promise((r) => setTimeout(r, 80));
      expect(srvZeroHb.getLogs().stdout).not.toContain('Heartbeat interval:');
      expect(srvZeroHb.getLogs().stderr).toContain(NOTICE);
      const ws = await openWs(`ws://127.0.0.1:${srvZeroHb.port}/`);
      expect(JSON.parse(await sendRecv(ws, '{"hb":0}'))).toEqual({ got: { hb: 0 } });
      ws.close();
    } finally {
      const stopInt = await srvZeroHb.stop('SIGINT');
      if (process.platform !== 'win32') {
        expect(stopInt.signal).toBe('SIGINT');
      }
    }

    // 3. Heartbeat terminates silent client that never answers Ping
    const srvHb = await startWsPyServer(
      pyBin,
      cliFile,
      wsSrc,
      ['--cli-mode', 'websocket', '--cli-host', '127.0.0.1', '--cli-port', '0', '--ws-heartbeat', '120'],
      { cwd: dir }
    );
    try {
      expect(srvHb.getLogs().stdout).toContain('Heartbeat interval: 120ms');
      const closedByServer = await new Promise((resolve) => {
        const key = crypto.randomBytes(16).toString('base64');
        const sock = net.connect(srvHb.port, '127.0.0.1', () => {
          sock.write(
            `GET /silent HTTP/1.1\r\nHost: 127.0.0.1:${srvHb.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
          );
        });
        let upgraded = false;
        sock.on('data', (d) => {
          if (!upgraded && d.toString('latin1').includes('101 Switching Protocols')) upgraded = true;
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
    const srvPipe = await startWsPyServer(
      pyBin,
      cliFile,
      wsSrc,
      ['--cli-mode', 'websocket', '--cli-host', '127.0.0.1', '--cli-port', '0', '--ws-heartbeat', '0'],
      { cwd: dir, expectHeartbeat: false }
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
      const wsPipe2 = await openWs(`ws://127.0.0.1:${srvPipe.port}/pipe2`);
      expect(JSON.parse(await sendRecv(wsPipe2, JSON.stringify({ still: 'alive' })))).toEqual({
        got: { still: 'alive' },
      });
      wsPipe2.close();
    } finally {
      await srvPipe.stop('SIGTERM');
    }
  }, 60000);

  test.if(HAS_WEBSOCKETS || HAS_CONDA)('Async Core over WebSocket and cli.port/cli.host env precedence', async () => {
    const dir = makeTempDir('fnet-py63-async-', {
      'fnode.yml': `name: async-ws
features:
  s::runtime.type: python
  s::runtime.typed_flags: true
  cli:
    port: 8799
    host: 127.0.0.1
    websocket:
      enabled: true
`,
      'src/index.py': `import asyncio

async def default(fail=False, **kwargs):
    await asyncio.sleep(0.01)
    if fail:
        raise ValueError("ws async error")
    return {"async": True, "got": kwargs}
`,
    });

    const b = spawnSync('bun', [FNODE_CLI, 'build', ...(HAS_WEBSOCKETS ? ['--mode', 'file'] : [])], { cwd: dir, encoding: 'utf8' });
    expect(b.status).toBe(0);

    const wsSrc = path.join(dir, '.workspace', 'src');
    const cliFile = path.join(wsSrc, 'cli', 'index.py');
    const condaPy = path.join(dir, '.workspace', '.conda', 'bin', 'python');
    const pyBin = HAS_WEBSOCKETS ? PYTHON_BIN : condaPy;

    const srv = await startWsPyServer(
      pyBin,
      cliFile,
      wsSrc,
      ['--cli-mode', 'websocket'],
      { cwd: dir, env: { ASYNC_WS_PORT: '0', ASYNC_WS_HOST: '127.0.0.1' } }
    );
    try {
      const ws = await openWs(`ws://127.0.0.1:${srv.port}/async`);
      expect(JSON.parse(await sendRecv(ws, JSON.stringify({ ok: 1 })))).toEqual({ async: true, got: { ok: 1 } });
      expect(JSON.parse(await sendRecv(ws, JSON.stringify({ fail: true })))).toEqual({
        error: 'ws async error',
        type: 'processing_error',
      });
      expect(JSON.parse(await sendRecv(ws, JSON.stringify({ still: 'alive' })))).toEqual({ async: true, got: { still: 'alive' } });
      ws.close();
    } finally {
      await srv.stop('SIGTERM');
    }
  }, 60000);
});
