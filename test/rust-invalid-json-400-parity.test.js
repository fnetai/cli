import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const EXE_EXT = process.platform === 'win32' ? '.exe' : '';
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore', timeout: 10_000 }).status === 0;
const BUN_INSTALL_CACHE_DIR =
  process.env.BUN_INSTALL_CACHE_DIR || path.join(os.homedir(), '.bun', 'install', 'cache');

async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitForServer(url, method = 'OPTIONS', timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(url, { method, signal: AbortSignal.timeout(1000) });
      if (resp.status >= 200 && resp.status < 500) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for server at ${url}`);
}

async function stopServer(proc) {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const closed = new Promise((r) => proc.once('close', r));
  proc.kill('SIGTERM');
  await Promise.race([closed, new Promise((r) => setTimeout(r, 3000))]);
  if (proc.exitCode === null && proc.signalCode === null) {
    try { proc.kill('SIGKILL'); } catch {}
    await closed;
  }
}

describe('Invalid JSON -> 400 parity across HTTP, webhook, and MCP /input (#426)', () => {
  const CARGO_TARGET = resolveTestCargoTargetDir('fnet-rust-426-target-');
  const TMP_DIRS = CARGO_TARGET.owned ? [CARGO_TARGET.dir] : [];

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

  test.if(HAS_CARGO)('Bun & Rust return 400 {"error":...} on invalid/empty/over-deep JSON and keep 500 on Core errors', async () => {
    const flowYaml = `main:
  params:
    - fail: false
    - ok: 0
  steps:
    - check:
        if::v::fail:
          raise: core boom
    - done:
        return:
          ok: v::ok
`;
    const commonFeatures = `  print_steps: false
  cli:
    enabled: true
    host: 127.0.0.1
    http:
      enabled: true
      path: /
    webhook:
      enabled: true
    mcp:
      enabled: true
      http: true
      tool:
        name: probe
        description: invalid json 400 probe
`;

    const bunDir = makeTempDir('fnet-426-bun-', {
      'fnet.yaml': `name: json400-twin\nfeatures:\n  runtime:\n    type: bun\n${commonFeatures}`,
      'fnet/flows.yaml': flowYaml,
    });
    const rustDir = makeTempDir('fnet-426-rust-', {
      'fnet.yaml': `name: json400-twin\nfeatures:\n  runtime:\n    type: rust\n${commonFeatures}`,
      'fnet/flows.yaml': flowYaml,
    });

    const env = { ...process.env, NO_COLOR: '1', BUN_INSTALL_CACHE_DIR, CARGO_TARGET_DIR: CARGO_TARGET.dir };
    const bBun = spawnSync('bun', [FNET_CLI, 'build'], { cwd: bunDir, env, encoding: 'utf8', timeout: 120_000 });
    expect({ status: bBun.status, stderr: bBun.stderr }).toMatchObject({ status: 0 });
    const bRust = spawnSync('bun', [FNET_CLI, 'build', '--dev'], { cwd: rustDir, env, encoding: 'utf8', timeout: 240_000 });
    expect({ status: bRust.status, stderr: bRust.stderr }).toMatchObject({ status: 0 });

    const bunEntry = path.join(bunDir, '.workspace', 'dist', 'cli', 'esm', 'index.js');
    const rustBin = path.join(rustDir, '.workspace', '.bin', `json400-twin${EXE_EXT}`);
    const deep130 = '['.repeat(130) + '1' + ']'.repeat(130);

    const runtimes = [
      { label: 'bun', cmd: 'bun', prefixArgs: [bunEntry], cwd: bunDir },
      { label: 'rust', cmd: rustBin, prefixArgs: [], cwd: rustDir },
    ];

    for (const rt of runtimes) {
      // 1. HTTP mode
      const httpPort = await getFreePort();
      const httpProc = spawn(rt.cmd, [...rt.prefixArgs, '--cli-mode', 'http', '--cli-host', '127.0.0.1', '--cli-port', String(httpPort)], {
        cwd: rt.cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      try {
        const url = `http://127.0.0.1:${httpPort}/`;
        await waitForServer(url, 'OPTIONS');

        for (const [kind, body] of [['malformed', '{bad'], ['empty', ''], ['deep130', deep130]]) {
          const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(5000) });
          expect({ rt: rt.label, mode: 'http', kind, status: r.status }).toEqual({ rt: rt.label, mode: 'http', kind, status: 400 });
          const parsed = await r.json();
          expect(typeof parsed.error).toBe('string');
          expect(parsed.error.length).toBeGreaterThan(0);
        }

        const rCore = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"fail":true}', signal: AbortSignal.timeout(5000) });
        expect({ rt: rt.label, mode: 'http', status: rCore.status }).toEqual({ rt: rt.label, mode: 'http', status: 500 });
        expect((await rCore.json()).error).toContain('core boom');

        const rOk = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"ok":1}', signal: AbortSignal.timeout(5000) });
        expect(rOk.status).toBe(200);
        expect(await rOk.json()).toEqual({ ok: 1 });
      } finally {
        await stopServer(httpProc);
      }

      // 2. Webhook mode
      const whPort = await getFreePort();
      const whProc = spawn(rt.cmd, [...rt.prefixArgs, '--cli-mode', 'webhook', '--cli-host', '127.0.0.1', '--cli-port', String(whPort)], {
        cwd: rt.cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      try {
        const url = `http://127.0.0.1:${whPort}/webhook`;
        await waitForServer(url, 'OPTIONS');

        for (const [kind, body] of [['malformed', '{bad'], ['empty', ''], ['deep130', deep130]]) {
          const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(5000) });
          expect({ rt: rt.label, mode: 'webhook', kind, status: r.status }).toEqual({ rt: rt.label, mode: 'webhook', kind, status: 400 });
          expect(await r.json()).toEqual({ error: 'Invalid JSON payload' });
        }

        const rCore = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"fail":true}', signal: AbortSignal.timeout(5000) });
        expect({ rt: rt.label, mode: 'webhook', status: rCore.status }).toEqual({ rt: rt.label, mode: 'webhook', status: 500 });
        expect((await rCore.json()).error).toContain('core boom');

        const rOk = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"ok":2}', signal: AbortSignal.timeout(5000) });
        expect(rOk.status).toBe(200);
        expect(await rOk.json()).toEqual({ ok: 2 });
      } finally {
        await stopServer(whProc);
      }

      // 3. MCP HTTP companion /mcp/input
      const mcpPort = await getFreePort();
      const mcpProc = spawn(
        rt.cmd,
        [...rt.prefixArgs, '--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '127.0.0.1', '--cli-port', String(mcpPort)],
        { cwd: rt.cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      try {
        const url = `http://127.0.0.1:${mcpPort}/mcp/input`;
        await waitForServer(url, 'GET');

        for (const [kind, body] of [['malformed', '{bad'], ['empty', ''], ['deep130', deep130]]) {
          const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(5000) });
          expect({ rt: rt.label, mode: 'mcp-input', kind, status: r.status }).toEqual({ rt: rt.label, mode: 'mcp-input', kind, status: 400 });
          const parsed = await r.json();
          expect(typeof parsed.error).toBe('string');
          expect(parsed.error.length).toBeGreaterThan(0);
        }

        const rCore = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"fail":true}', signal: AbortSignal.timeout(5000) });
        expect({ rt: rt.label, mode: 'mcp-input', status: rCore.status }).toEqual({ rt: rt.label, mode: 'mcp-input', status: 500 });
        expect((await rCore.json()).error).toContain('core boom');

        const rOk = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"ok":3}', signal: AbortSignal.timeout(5000) });
        expect(rOk.status).toBe(200);
        expect(await rOk.json()).toEqual({ ok: 3 });
      } finally {
        await stopServer(mcpProc);
      }
    }
  }, 300_000);
});
