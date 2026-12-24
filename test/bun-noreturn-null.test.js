import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const TEST_TIMEOUT = 120_000;

async function startServer(cmd, args, pattern) {
  const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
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

async function wsSingleRoundTrip(url, message) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error('WS timeout'));
    }, 10_000);
    ws.onopen = () => ws.send(message);
    ws.onmessage = (ev) => {
      clearTimeout(timer);
      const text = typeof ev.data === 'string' ? ev.data : new TextDecoder().decode(ev.data);
      ws.close();
      resolve(text);
    };
    ws.onerror = (err) => {
      clearTimeout(timer);
      reject(err);
    };
  });
}

describe('Bun no-return (undefined) serializes as null in HTTP, webhook, WebSocket, and pipeline (#423)', () => {
  const tmpDirs = [];

  function makeTempDir(prefix, files = {}) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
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
    'Bun fnode returning undefined sends null in HTTP/webhook/WS/pipeline without clobbering falsy values (0, false, "")',
    async () => {
      const dir = makeTempDir('fnet-noreturn-bun-node-', {
        'fnode.yml': `name: noreturn-node
features:
  s::runtime.type: bun
  app: false
  cli:
    host: 127.0.0.1
    pipeline: { enabled: true }
    http: { enabled: true }
    webhook: { enabled: true }
    websocket: { enabled: true }
`,
        'src/index.js': `export default async (input) => {
  if (input?.val === 'zero') return 0;
  if (input?.val === 'false') return false;
  if (input?.val === 'empty') return '';
  return undefined;
};
`,
      });

      const built = spawnSync(process.execPath, [FNODE_CLI, 'build', '--dev'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 120_000,
      });
      expect(built.status, built.stderr).toBe(0);
      const cli = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');

      // HTTP
      const httpSrv = await startServer(process.execPath, [cli, '--cli-mode', 'http', '--cli-port', '0', '--cli-host', '127.0.0.1'], /HTTP server started on port (\d+)/);
      try {
        const url = `http://127.0.0.1:${httpSrv.port}/noreturn-node`;
        const rUndef = await fetch(url, { method: 'POST', body: '{}' });
        expect(rUndef.status).toBe(200);
        expect(await rUndef.text()).toBe('null');
        expect(await (await fetch(url, { method: 'POST', body: '{"val":"zero"}' })).text()).toBe('0');
        expect(await (await fetch(url, { method: 'POST', body: '{"val":"false"}' })).text()).toBe('false');
        expect(await (await fetch(url, { method: 'POST', body: '{"val":"empty"}' })).text()).toBe('""');
      } finally {
        await httpSrv.stop();
      }

      // Webhook
      const whSrv = await startServer(process.execPath, [cli, '--cli-mode', 'webhook', '--cli-port', '0', '--cli-host', '127.0.0.1'], /Webhook server started on port (\d+)/);
      try {
        const r = await fetch(`http://127.0.0.1:${whSrv.port}/webhook`, { method: 'POST', body: '{}' });
        expect(r.status).toBe(200);
        expect(await r.text()).toBe('null');
      } finally {
        await whSrv.stop();
      }

      // WebSocket
      const wsSrv = await startServer(process.execPath, [cli, '--cli-mode', 'websocket', '--cli-port', '0', '--cli-host', '127.0.0.1'], /WebSocket server started on port (\d+)/);
      try {
        expect(await wsSingleRoundTrip(`ws://127.0.0.1:${wsSrv.port}`, '{}')).toBe('null');
        expect(await wsSingleRoundTrip(`ws://127.0.0.1:${wsSrv.port}`, '{"val":"zero"}')).toBe('0');
      } finally {
        await wsSrv.stop();
      }

      // Pipeline (lines & full, json & text)
      for (const mode of ['lines', 'full']) {
        for (const fmt of ['json', 'text']) {
          const r = spawnSync(process.execPath, [cli, '--cli-mode', 'pipeline', '--pipeline-mode', mode, '--pipeline-format', fmt], {
            input: fmt === 'json' ? '{}\n' : 'hello\n',
            encoding: 'utf8',
            timeout: 15_000,
          });
          expect(r.status, `${mode}/${fmt}: ${r.stderr}`).toBe(0);
          expect(r.stdout, `${mode}/${fmt}`).toBe('null\n');
        }
      }
    },
    TEST_TIMEOUT
  );

  test(
    'Bun fnet flow without return sends null in HTTP/webhook/WS/pipeline',
    async () => {
      const dir = makeTempDir('fnet-noreturn-bun-flow-', {
        'fnet.yml': `name: noreturn-flow
features:
  print_steps: false
  s::runtime.type: bun
  app: false
  cli:
    host: 127.0.0.1
    pipeline: { enabled: true }
    http: { enabled: true }
    webhook: { enabled: true }
    websocket: { enabled: true }
`,
        'src/index.yml': `main:
  steps:
    - noop:
        assign:
          - x: 1
`,
      });

      const built = spawnSync(process.execPath, [FNET_CLI, 'build', '--dev'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 120_000,
      });
      expect(built.status, built.stderr).toBe(0);
      const cli = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');

      const httpSrv = await startServer(process.execPath, [cli, '--cli-mode', 'http', '--cli-port', '0', '--cli-host', '127.0.0.1'], /HTTP server started on port (\d+)/);
      try {
        expect(await (await fetch(`http://127.0.0.1:${httpSrv.port}/noreturn-flow`, { method: 'POST', body: '{}' })).text()).toBe('null');
      } finally {
        await httpSrv.stop();
      }

      const whSrv = await startServer(process.execPath, [cli, '--cli-mode', 'webhook', '--cli-port', '0', '--cli-host', '127.0.0.1'], /Webhook server started on port (\d+)/);
      try {
        expect(await (await fetch(`http://127.0.0.1:${whSrv.port}/webhook`, { method: 'POST', body: '{}' })).text()).toBe('null');
      } finally {
        await whSrv.stop();
      }

      const wsSrv = await startServer(process.execPath, [cli, '--cli-mode', 'websocket', '--cli-port', '0', '--cli-host', '127.0.0.1'], /WebSocket server started on port (\d+)/);
      try {
        expect(await wsSingleRoundTrip(`ws://127.0.0.1:${wsSrv.port}`, '{}')).toBe('null');
      } finally {
        await wsSrv.stop();
      }

      for (const mode of ['lines', 'full']) {
        for (const fmt of ['json', 'text']) {
          const r = spawnSync(process.execPath, [cli, '--cli-mode', 'pipeline', '--pipeline-mode', mode, '--pipeline-format', fmt], {
            input: fmt === 'json' ? '{}\n' : 'hello\n',
            encoding: 'utf8',
            timeout: 15_000,
          });
          expect(r.status).toBe(0);
          expect(r.stdout).toBe('null\n');
        }
      }
    },
    TEST_TIMEOUT
  );
});
