import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const FNET_CLI = path.resolve(import.meta.dir, '..', 'dist', 'fnet', 'index.js');

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function waitForHttp(url, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fetch(url);
      return true;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  return false;
}

function findWorkspaceDir(projectDir) {
  const wsRoot = path.join(projectDir, '.workspace');
  const entries = fs.readdirSync(wsRoot).filter((n) => !n.startsWith('.'));
  return path.join(wsRoot, entries[0]);
}

function findProgramCmd(wsDir, runtime, name) {
  if (runtime === 'bun') {
    return [process.execPath, path.join(wsDir, 'dist', 'cli', 'esm', 'index.js')];
  }
  const exeExt = process.platform === 'win32' ? '.exe' : '';
  return [path.join(wsDir, '.bin', `${name}${exeExt}`)];
}

function runProgram(cmd, args, { stdin = '', timeout = 15_000 } = {}) {
  const res = Bun.spawnSync([...cmd, ...args], {
    stdin: Buffer.from(stdin, 'utf8'),
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, NO_COLOR: '1' },
  });
  return {
    status: res.exitCode,
    stdout: res.stdout.toString('utf8').trim(),
    stderr: res.stderr.toString('utf8').trim(),
  };
}

function extractLabel(text) {
  const trimmed = text.trim();
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed === 'string') return parsed;
    if (parsed && typeof parsed === 'object') return parsed.result ?? parsed.value ?? parsed.data ?? parsed;
  } catch {}
  return trimmed.replace(/^["']|["']$/g, '');
}

async function runServerMode(cmd, mode, port, extraArgs = [], fn) {
  const proc = Bun.spawn([...cmd, '--cli-mode', mode, '--cli-port', String(port), '--cli-host', '127.0.0.1', ...extraArgs], {
    stdout: 'ignore',
    stderr: 'pipe',
    env: { ...process.env, NO_COLOR: '1' },
  });
  try {
    const ok = await waitForHttp(`http://127.0.0.1:${port}/`, 10_000);
    if (!ok) {
      const err = await new Response(proc.stderr).text().catch(() => '');
      throw new Error(`Server --cli-mode ${mode} did not listen on ${port}: ${err}`);
    }
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    try { proc.kill(); } catch {}
    await proc.exited.catch(() => {});
  }
}

describe('cli: entry flow parity on Bun and Rust (#639)', () => {
  for (const runtime of ['bun', 'rust']) {
    test(`${runtime}: CLI modes route to cli: while library entry stays on main:`, async () => {
      const name = `cli-flow-${runtime}`;
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `fnet-cli-flow-${runtime}-`));
      try {
        fs.writeFileSync(
          path.join(dir, 'fnet.yml'),
          [
            `name: ${name}`,
            'features:',
            '  runtime:',
            `    type: ${runtime}`,
            '  print_steps: false',
            '  app: false',
            '  cli:',
            '    enabled: true',
            '    pipeline:',
            '      enabled: true',
            '    http:',
            '      enabled: true',
            '      path: /run',
            '    webhook:',
            '      enabled: true',
            '    websocket:',
            '      enabled: true',
            '    mcp:',
            '      enabled: true',
            '      tool:',
            '        name: entry_tool',
            '        description: Runs the CLI entry flow',
            '',
          ].join('\n'),
          'utf8'
        );
        fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
        fs.writeFileSync(
          path.join(dir, 'fnet', 'flows.yaml'),
          [
            'main:',
            '  steps:',
            '    - r:',
            '        return: main',
            'cli:',
            '  steps:',
            '    - r:',
            '        return: cli',
            '',
          ].join('\n'),
          'utf8'
        );

        const build = Bun.spawnSync([process.execPath, FNET_CLI, 'build'], {
          cwd: dir,
          stdout: 'pipe',
          stderr: 'pipe',
          env: { ...process.env, NO_COLOR: '1' },
        });
        expect({ status: build.exitCode, stderr: build.stderr.toString('utf8') }).toMatchObject({ status: 0 });

        const wsDir = findWorkspaceDir(dir);
        const cmd = findProgramCmd(wsDir, runtime, name);

        // 1. default
        const def = runProgram(cmd, []);
        expect({ status: def.status, stderr: def.stderr }).toMatchObject({ status: 0 });
        expect(extractLabel(def.stdout)).toBe('cli');

        // 2. call
        const call = runProgram(cmd, ['--cli-mode', 'call'], { stdin: '{}\n' });
        expect({ status: call.status, stderr: call.stderr }).toMatchObject({ status: 0 });
        expect(extractLabel(call.stdout)).toBe('cli');

        // 3. pipeline
        const pipe = runProgram(cmd, ['--cli-mode', 'pipeline'], { stdin: '{}\n' });
        expect({ status: pipe.status, stderr: pipe.stderr }).toMatchObject({ status: 0 });
        expect(extractLabel(pipe.stdout)).toBe('cli');

        // 4. http
        const httpPort = await freePort();
        const httpVal = await runServerMode(cmd, 'http', httpPort, [], async (base) => {
          const resp = await fetch(`${base}/run`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          });
          expect(resp.status).toBe(200);
          return extractLabel(await resp.text());
        });
        expect(httpVal).toBe('cli');

        // 5. webhook
        const whPort = await freePort();
        const whVal = await runServerMode(cmd, 'webhook', whPort, [], async (base) => {
          const resp = await fetch(`${base}/webhook`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          });
          expect(resp.status).toBe(200);
          return extractLabel(await resp.text());
        });
        expect(whVal).toBe('cli');

        // 6. websocket
        const wsPort = await freePort();
        const wsVal = await runServerMode(cmd, 'websocket', wsPort, [], async () => {
          return await new Promise((resolve, reject) => {
            const ws = new WebSocket(`ws://127.0.0.1:${wsPort}`);
            const timer = setTimeout(() => { ws.close(); reject(new Error('ws timeout')); }, 5000);
            ws.onopen = () => ws.send('{}');
            ws.onmessage = (ev) => {
              clearTimeout(timer);
              ws.close();
              resolve(extractLabel(String(ev.data)));
            };
            ws.onerror = (e) => {
              clearTimeout(timer);
              reject(new Error(`ws error: ${e}`));
            };
          });
        });
        expect(wsVal).toBe('cli');

        // 7. MCP project-level single tool (stdio)
        const mcpInput = [
          JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0.1' } } }),
          JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
          JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'entry_tool', arguments: {} } }),
        ].join('\n') + '\n';
        const mcpRes = runProgram(cmd, ['--cli-mode', 'mcp', '--mcp-transport', 'stdio'], { stdin: mcpInput });
        expect(mcpRes.status).toBe(0);
        const callLine = mcpRes.stdout.split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((m) => m?.id === 2);
        expect(extractLabel(callLine?.result?.content?.[0]?.text || '')).toBe('cli');

        // 8. Library entry stays on main:
        if (runtime === 'bun') {
          const mod = await import(pathToFileURL(path.join(wsDir, 'dist', 'default', 'esm', 'index.js')).href);
          const Engine = mod.default;
          const out = await new Engine().run({});
          expect(out).toBe('main');
        } else {
          const flowCoreRs = fs.readFileSync(path.join(wsDir, 'src', 'flow_core.rs'), 'utf8');
          expect(flowCoreRs).toContain('flows::run_main(');
          expect(flowCoreRs).toContain('flows::run_cli(');
          const modRs = fs.readFileSync(path.join(wsDir, 'src', 'flows', 'mod.rs'), 'utf8');
          expect(modRs).toContain('pub async fn run_main(');
          expect(modRs).toContain('pub async fn run_cli(');
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }, 240_000);
  }
});
