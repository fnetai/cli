import { describe, test, expect, afterAll } from 'bun:test';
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

async function startAndReadBoundPort(entry, args, pattern) {
  const child = spawn(process.execPath, [entry, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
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
  return { port, stop };
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Bun --cli-port 0 binds an ephemeral port and prints the bound port', () => {
  test('http, webhook, and websocket modes bind port 0 instead of falling back to cli.port / 3000', async () => {
    const dir = makeTempDir('fnet-bun-port0-', {
      'fnode.yml': `name: bun-port0
features:
  s::runtime.type: bun
  app: false
  cli:
    port: 8792
    host: 127.0.0.1
    http: { enabled: true }
    webhook: { enabled: true }
    websocket: { enabled: true }
`,
      'src/index.js': 'export default async (args) => ({ ok: true, got: args });\n',
    });

    const b = spawnSync(process.execPath, [FNODE_CLI, 'build', '--dev'], { cwd: dir, encoding: 'utf8', timeout: 120_000 });
    expect(b.status).toBe(0);
    const cli = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');

    // 1. HTTP mode with --cli-port 0
    const httpSrv = await startAndReadBoundPort(
      cli,
      ['--cli-mode', 'http', '--cli-port', '0', '--cli-host', '127.0.0.1'],
      /HTTP server started on port (\d+)/
    );
    try {
      expect(httpSrv.port).toBeGreaterThan(0);
      expect(httpSrv.port).not.toBe(8792);
      const res = await fetch(`http://127.0.0.1:${httpSrv.port}/bun-port0`, {
        method: 'POST',
        body: JSON.stringify({ n: 1 }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, got: { n: 1 } });
    } finally {
      await httpSrv.stop();
    }

    // 2. Webhook mode with --cli-port 0
    const whSrv = await startAndReadBoundPort(
      cli,
      ['--cli-mode', 'webhook', '--cli-port', '0', '--cli-host', '127.0.0.1'],
      /Webhook server started on port (\d+)/
    );
    try {
      expect(whSrv.port).toBeGreaterThan(0);
      expect(whSrv.port).not.toBe(8792);
      const res = await fetch(`http://127.0.0.1:${whSrv.port}/webhook`, {
        method: 'POST',
        body: JSON.stringify({ n: 2 }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, got: { n: 2 } });
    } finally {
      await whSrv.stop();
    }

    // 3. WebSocket mode with --cli_port 0
    const wsSrv = await startAndReadBoundPort(
      cli,
      ['--cli-mode', 'websocket', '--cli_port', '0', '--cli_host', '127.0.0.1'],
      /WebSocket server started on port (\d+)/
    );
    try {
      expect(wsSrv.port).toBeGreaterThan(0);
      expect(wsSrv.port).not.toBe(8792);
    } finally {
      await wsSrv.stop();
    }
  }, 120_000);
});
