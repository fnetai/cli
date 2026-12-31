import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const TEST_TIMEOUT = 180_000;

async function startServer(cmd, args, pattern) {
  const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`Timeout waiting for startup (${cmd}): stdout=${stdout} stderr=${stderr}`));
    }, 20_000);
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

describe('Bun–Rust flow twin parity: no-return value sends null in server & pipeline modes (#423)', () => {
  const cargoTarget = resolveTestCargoTargetDir('fnet-noreturn-twin-target-');
  const tmpDirs = cargoTarget.owned ? [cargoTarget.dir] : [];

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
    'Bun and Rust flows without return: produce byte-identical null responses across HTTP, webhook, WebSocket, and pipeline',
    async () => {
      const flowYaml = `main:
  steps:
    - noop:
        assign:
          - x: 1
`;
      const bunDir = makeTempDir('fnet-noreturn-twin-bun-', {
        'fnet.yml': `name: twin-noreturn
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
        'src/index.yml': flowYaml,
      });
      const rustDir = makeTempDir('fnet-noreturn-twin-rust-', {
        'fnet.yml': `name: twin-noreturn
features:
  print_steps: false
  s::runtime.type: rust
  runtime:
    profile: dev
  app: false
  cli:
    host: 127.0.0.1
    pipeline: { enabled: true }
    http: { enabled: true }
    webhook: { enabled: true }
    websocket: { enabled: true }
`,
        'src/index.yml': flowYaml,
      });

      const bunBuild = spawnSync(process.execPath, [FNET_CLI, 'build', '--dev'], {
        cwd: bunDir,
        encoding: 'utf8',
        timeout: 120_000,
      });
      expect(bunBuild.status, bunBuild.stderr).toBe(0);
      const bunCli = path.join(bunDir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');

      const cargoEnv = { ...process.env, CARGO_TARGET_DIR: cargoTarget.dir };
      const rustGen = spawnSync(process.execPath, [FNET_CLI, 'build', '--mode', 'file'], {
        cwd: rustDir,
        encoding: 'utf8',
        env: cargoEnv,
        timeout: 60_000,
      });
      expect(rustGen.status, rustGen.stderr).toBe(0);
      const cargoBuild = spawnSync('cargo', ['build', '--bin', 'twin-noreturn'], {
        cwd: path.join(rustDir, '.workspace', 'rust'),
        encoding: 'utf8',
        env: cargoEnv,
        timeout: 180_000,
      });
      expect(cargoBuild.status, cargoBuild.stderr).toBe(0);
      const ext = process.platform === 'win32' ? '.exe' : '';
      const rustBin = path.join(cargoTarget.dir, 'debug', `twin-noreturn${ext}`);

      // HTTP
      let bunHttp;
      let rustHttp;
      try {
        bunHttp = await startServer(process.execPath, [bunCli, '--cli-mode', 'http', '--cli-port', '0', '--cli-host', '127.0.0.1'], /HTTP server started on port (\d+)/);
        rustHttp = await startServer(rustBin, ['--cli-mode', 'http', '--cli-port', '0', '--cli-host', '127.0.0.1'], /HTTP server started on port (\d+)/);
        const bBody = await (await fetch(`http://127.0.0.1:${bunHttp.port}/twin-noreturn`, { method: 'POST', body: '{}' })).text();
        const rBody = await (await fetch(`http://127.0.0.1:${rustHttp.port}/twin-noreturn`, { method: 'POST', body: '{}' })).text();
        expect(bBody).toBe('null');
        expect(rBody).toBe(bBody);
      } finally {
        await bunHttp?.stop();
        await rustHttp?.stop();
      }

      // Webhook
      let bunWh;
      let rustWh;
      try {
        bunWh = await startServer(process.execPath, [bunCli, '--cli-mode', 'webhook', '--cli-port', '0', '--cli-host', '127.0.0.1'], /Webhook server started on port (\d+)/);
        rustWh = await startServer(rustBin, ['--cli-mode', 'webhook', '--cli-port', '0', '--cli-host', '127.0.0.1'], /Webhook server started on port (\d+)/);
        const bBody = await (await fetch(`http://127.0.0.1:${bunWh.port}/webhook`, { method: 'POST', body: '{}' })).text();
        const rBody = await (await fetch(`http://127.0.0.1:${rustWh.port}/webhook`, { method: 'POST', body: '{}' })).text();
        expect(bBody).toBe('null');
        expect(rBody).toBe(bBody);
      } finally {
        await bunWh?.stop();
        await rustWh?.stop();
      }

      // WebSocket
      let bunWs;
      let rustWs;
      try {
        bunWs = await startServer(process.execPath, [bunCli, '--cli-mode', 'websocket', '--cli-port', '0', '--cli-host', '127.0.0.1'], /WebSocket server started on port (\d+)/);
        rustWs = await startServer(rustBin, ['--cli-mode', 'websocket', '--cli-port', '0', '--cli-host', '127.0.0.1'], /WebSocket server started on port (\d+)/);
        const bReply = await wsSingleRoundTrip(`ws://127.0.0.1:${bunWs.port}`, '{}');
        const rReply = await wsSingleRoundTrip(`ws://127.0.0.1:${rustWs.port}`, '{}');
        expect(bReply).toBe('null');
        expect(rReply).toBe(bReply);
      } finally {
        await bunWs?.stop();
        await rustWs?.stop();
      }

      // Pipeline (lines & full, json & text)
      for (const mode of ['lines', 'full']) {
        for (const fmt of ['json', 'text']) {
          const input = fmt === 'json' ? '{}\n' : 'hello\n';
          const b = spawnSync(process.execPath, [bunCli, '--cli-mode', 'pipeline', '--pipeline-mode', mode, '--pipeline-format', fmt], {
            input,
            encoding: 'utf8',
            timeout: 15_000,
          });
          const r = spawnSync(rustBin, ['--cli-mode', 'pipeline', '--pipeline-mode', mode, '--pipeline-format', fmt], {
            input,
            encoding: 'utf8',
            timeout: 15_000,
          });
          expect(b.status).toBe(0);
          expect(r.status).toBe(0);
          expect(b.stdout).toBe('null\n');
          expect(r.stdout).toBe(b.stdout);
        }
      }
    },
    TEST_TIMEOUT
  );
});
