import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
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

async function waitForHttpReady(port, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/`, {
        method: 'OPTIONS',
        signal: AbortSignal.timeout(1000),
      });
      if (resp.status >= 200 && resp.status < 500) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for HTTP server on port ${port}`);
}

function runPipeEpipeProducer(cmd, args, { cwd, env, linesCount = 500 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`Timed out waiting for EPIPE exit on ${cmd}`));
    }, 15_000);

    let firstLine = '';
    let gotFirstLine = false;
    let stderr = '';

    child.stdout.on('data', (chunk) => {
      if (gotFirstLine) return;
      firstLine += chunk.toString('utf8');
      const nl = firstLine.indexOf('\n');
      if (nl !== -1) {
        gotFirstLine = true;
        firstLine = firstLine.slice(0, nl);
        // Simulate `| head -1`: close the read end of stdout immediately after the first line.
        child.stdout.destroy();
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, firstLine, stderr });
    });

    // Ignore EPIPE on child.stdin if the child exits early after line 1.
    child.stdin.on('error', () => {});
    const payload = Array.from({ length: linesCount }, (_, i) => JSON.stringify({ n: i + 1 })).join('\n') + '\n';
    child.stdin.end(payload);
  });
}

describe('print: stream parity & pipeline stdout diversion (fnetai/cli#423 P1 #9)', () => {
  const CARGO_TARGET = resolveTestCargoTargetDir('fnet-rust-print-stream-target-');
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

  test('Bun fnode pipeline mode diverts Core console.log to stderr and exits 0 on EPIPE', async () => {
    const dir = makeTempDir('fnet-print-bun-node-', {
      'fnode.yml': `name: pipe-divert-node
features:
  s::runtime.type: bun
  s::cli.pipeline.enabled: true
`,
      'src/index.js': `export default async function (input) {
  console.log('CORE_STDOUT_NOISE');
  if (input?.data === 'nested') {
    return { a: { b: { c: { d: 1 } } } };
  }
  return { got: input?.n ?? input?.data ?? null };
}
`,
    });
    const env = { ...process.env, NO_COLOR: '1', BUN_INSTALL_CACHE_DIR };
    const build = spawnSync('bun', [FNODE_CLI, 'build'], { cwd: dir, env, encoding: 'utf8', timeout: 120_000 });
    expect({ status: build.status, stderr: build.stderr }).toMatchObject({ status: 0 });
    const entry = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');

    const lines = spawnSync('bun', [entry, '--cli-mode', 'pipeline'], {
      cwd: dir,
      env,
      input: '{"n":1}\n{"n":2}\n',
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(lines.status).toBe(0);
    const parsedLines = lines.stdout.trim().split('\n').map((l) => JSON.parse(l));
    expect(parsedLines.sort((a, b) => a.got - b.got)).toEqual([{ got: 1 }, { got: 2 }]);
    expect(lines.stderr).toContain('CORE_STDOUT_NOISE');

    const full = spawnSync('bun', [entry, '--cli-mode', 'pipeline', '--pipeline-mode', 'full'], {
      cwd: dir,
      env,
      input: '{"n":7}',
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(full.status).toBe(0);
    expect(JSON.parse(full.stdout)).toEqual({ got: 7 });
    expect(full.stderr).toContain('CORE_STDOUT_NOISE');

    // Nested object in --pipeline-format text matches console.log depth-2 truncation (Bun.inspect(..., { depth: 2 }))
    const nestedText = spawnSync('bun', [entry, '--cli-mode', 'pipeline', '--pipeline-format', 'text'], {
      cwd: dir,
      env,
      input: 'nested\n',
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(nestedText.status).toBe(0);
    expect(nestedText.stdout).toBe(`${Bun.inspect({ a: { b: { c: { d: 1 } } } }, { depth: 2 })}\n`);
    expect(nestedText.stdout).toContain('[Object ...]');
    expect(nestedText.stderr).toContain('CORE_STDOUT_NOISE');

    const epipe = await runPipeEpipeProducer('bun', [entry, '--cli-mode', 'pipeline'], { cwd: dir, env });
    expect(epipe.code).toBe(0);
    expect(JSON.parse(epipe.firstLine)).toEqual({ got: expect.any(Number) });
    expect(epipe.stderr).not.toContain('Error processing line');
  }, 120_000);

  test.if(HAS_CARGO)('Bun & Rust flow twins match on print: stream across default, call/1, pipeline, MCP stdio, HTTP, and EPIPE', async () => {
    const flowYaml = `main:
  params:
    - n: 1
  steps:
    - say:
        print: MARKER_PRINT
        return:
          n: v::n
`;
    const commonFeatures = `  print_steps: false
  cli:
    enabled: true
    pipeline:
      enabled: true
    http:
      enabled: true
      path: /
    mcp:
      enabled: true
      tool:
        name: probe
        description: print stream parity probe
`;

    const bunDir = makeTempDir('fnet-print-twin-bun-', {
      'fnet.yaml': `name: print-twin\nfeatures:\n  runtime:\n    type: bun\n${commonFeatures}`,
      'fnet/flows.yaml': flowYaml,
    });
    const rustDir = makeTempDir('fnet-print-twin-rust-', {
      'fnet.yaml': `name: print-twin\nfeatures:\n  runtime:\n    type: rust\n${commonFeatures}`,
      'fnet/flows.yaml': flowYaml,
    });

    const env = { ...process.env, NO_COLOR: '1', BUN_INSTALL_CACHE_DIR, CARGO_TARGET_DIR: CARGO_TARGET.dir };
    const bBun = spawnSync('bun', [FNET_CLI, 'build'], { cwd: bunDir, env, encoding: 'utf8', timeout: 120_000 });
    expect({ status: bBun.status, stderr: bBun.stderr }).toMatchObject({ status: 0 });
    const bRust = spawnSync('bun', [FNET_CLI, 'build', '--dev'], { cwd: rustDir, env, encoding: 'utf8', timeout: 240_000 });
    expect({ status: bRust.status, stderr: bRust.stderr }).toMatchObject({ status: 0 });

    const bunEntry = path.join(bunDir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');
    const rustBin = path.join(rustDir, '.workspace', 'rust', '.bin', `print-twin${EXE_EXT}`);

    const runBun = (args, input) =>
      spawnSync('bun', [bunEntry, ...args], { cwd: bunDir, env, input, encoding: 'utf8', timeout: 15_000 });
    const runRust = (args, input) =>
      spawnSync(rustBin, args, { cwd: rustDir, env, input, encoding: 'utf8', timeout: 15_000 });

    // 1. Default CLI mode -> print: goes to stdout on BOTH runtimes (byte-identical with --stdout-format json)
    const defBun = runBun(['--stdout-format', 'json']);
    const defRust = runRust(['--stdout-format', 'json']);
    expect(defBun.status).toBe(0);
    expect(defRust.status).toBe(0);
    expect(defRust.stdout).toBe('MARKER_PRINT\n{\n  "n": 1\n}\n');
    expect(defBun.stdout).toBe(defRust.stdout);
    expect(defBun.stderr).toBe('');
    expect(defRust.stderr).toBe('');

    // 2. call/1 mode -> print: diverted to stderr, stdout is pure JSON envelope (byte-identical)
    const callBun = runBun(['--cli-mode', 'call'], '{"n":2}\n');
    const callRust = runRust(['--cli-mode', 'call'], '{"n":2}\n');
    expect(callBun.status).toBe(0);
    expect(callRust.status).toBe(0);
    expect(callRust.stdout).toBe('{"n":2}\n');
    expect(callBun.stdout).toBe(callRust.stdout);
    expect(callRust.stderr).toBe('MARKER_PRINT\n');
    expect(callBun.stderr).toBe(callRust.stderr);

    // 3. pipeline lines JSON -> print: diverted to stderr, stdout is pure NDJSON (byte-identical)
    const plBun = runBun(['--cli-mode', 'pipeline', '--pipeline-mode', 'lines', '--pipeline-format', 'json'], '{"n":3}\n');
    const plRust = runRust(['--cli-mode', 'pipeline', '--pipeline-mode', 'lines', '--pipeline-format', 'json'], '{"n":3}\n');
    expect(plBun.status).toBe(0);
    expect(plRust.status).toBe(0);
    expect(plRust.stdout).toBe('{"n":3}\n');
    expect(plBun.stdout).toBe(plRust.stdout);
    expect(plRust.stderr).toBe('MARKER_PRINT\n');
    expect(plBun.stderr).toBe(plRust.stderr);

    // 4. pipeline full JSON -> print: diverted to stderr, stdout is pure pretty JSON (byte-identical)
    const pfBun = runBun(['--cli-mode', 'pipeline', '--pipeline-mode', 'full', '--pipeline-format', 'json'], '{"n":4}');
    const pfRust = runRust(['--cli-mode', 'pipeline', '--pipeline-mode', 'full', '--pipeline-format', 'json'], '{"n":4}');
    expect(pfBun.status).toBe(0);
    expect(pfRust.status).toBe(0);
    expect(pfRust.stdout).toBe('{\n  "n": 4\n}\n');
    expect(pfBun.stdout).toBe(pfRust.stdout);
    expect(pfRust.stderr).toBe('MARKER_PRINT\n');
    expect(pfBun.stderr).toBe(pfRust.stderr);

    // 5. pipeline lines text -> print: diverted to stderr, stdout has no MARKER_PRINT
    const ptBun = runBun(['--cli-mode', 'pipeline', '--pipeline-mode', 'lines', '--pipeline-format', 'text'], 'hello\n');
    const ptRust = runRust(['--cli-mode', 'pipeline', '--pipeline-mode', 'lines', '--pipeline-format', 'text'], 'hello\n');
    expect(ptBun.status).toBe(0);
    expect(ptRust.status).toBe(0);
    expect(ptBun.stdout).not.toContain('MARKER_PRINT');
    expect(ptRust.stdout).not.toContain('MARKER_PRINT');
    expect(ptBun.stderr).toBe('MARKER_PRINT\n');
    expect(ptRust.stderr).toBe('MARKER_PRINT\n');

    // 6. MCP stdio -> print: diverted to stderr, stdout is pure JSON-RPC on both
    const mcpInput = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'probe', arguments: { n: 5 } } }),
    ].join('\n') + '\n';
    const mcpBun = runBun(['--cli-mode', 'mcp', '--mcp-transport', 'stdio'], mcpInput);
    const mcpRust = runRust(['--cli-mode', 'mcp', '--mcp-transport', 'stdio'], mcpInput);
    expect(mcpBun.status).toBe(0);
    expect(mcpRust.status).toBe(0);
    expect(mcpBun.stdout).not.toContain('MARKER_PRINT');
    expect(mcpRust.stdout).not.toContain('MARKER_PRINT');
    for (const raw of [mcpBun.stdout, mcpRust.stdout]) {
      const msgs = raw.trim().split('\n').map((l) => JSON.parse(l));
      const toolResp = msgs.find((m) => m.id === 2);
      expect(toolResp?.error).toBeUndefined();
      expect(JSON.parse(toolResp.result.content[0].text)).toEqual({ n: 5 });
    }
    expect(mcpBun.stderr).toBe('MARKER_PRINT\n');
    expect(mcpRust.stderr).toBe('MARKER_PRINT\n');

    // 7. HTTP server mode -> print: goes to server stdout on BOTH runtimes
    for (const [label, cmd, args, cwd] of [
      ['bun', 'bun', [bunEntry, '--cli-mode', 'http', '--cli-host', '127.0.0.1'], bunDir],
      ['rust', rustBin, ['--cli-mode', 'http', '--cli-host', '127.0.0.1'], rustDir],
    ]) {
      const port = await getFreePort();
      const srv = spawn(cmd, [...args, '--cli-port', String(port)], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let srvOut = '';
      let srvErr = '';
      srv.stdout.on('data', (c) => { srvOut += c.toString('utf8'); });
      srv.stderr.on('data', (c) => { srvErr += c.toString('utf8'); });
      try {
        await waitForHttpReady(port);
        const resp = await fetch(`http://127.0.0.1:${port}/`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{"n":6}',
          signal: AbortSignal.timeout(5000),
        });
        expect({ label, status: resp.status }).toEqual({ label, status: 200 });
        expect(await resp.text()).toBe('{"n":6}');
        await new Promise((r) => setTimeout(r, 100));
        expect({ label, hasMarkerOnStdout: srvOut.includes('MARKER_PRINT') }).toEqual({ label, hasMarkerOnStdout: true });
        expect({ label, hasMarkerOnStderr: srvErr.includes('MARKER_PRINT') }).toEqual({ label, hasMarkerOnStderr: false });
      } finally {
        srv.kill('SIGTERM');
        await new Promise((r) => srv.once('close', r));
      }
    }

    // 8. Pipeline EPIPE (`| head -1` equivalent): BOTH Bun and Rust exit 0 cleanly without error
    const epipeBun = await runPipeEpipeProducer('bun', [bunEntry, '--cli-mode', 'pipeline'], { cwd: bunDir, env });
    expect({ runtime: 'bun', code: epipeBun.code }).toEqual({ runtime: 'bun', code: 0 });
    expect(JSON.parse(epipeBun.firstLine)).toEqual({ n: expect.any(Number) });
    expect(epipeBun.stderr).not.toContain('Error processing line');

    const epipeRust = await runPipeEpipeProducer(rustBin, ['--cli-mode', 'pipeline'], { cwd: rustDir, env });
    expect({ runtime: 'rust', code: epipeRust.code }).toEqual({ runtime: 'rust', code: 0 });
    expect(JSON.parse(epipeRust.firstLine)).toEqual({ n: 1 });
    expect(epipeRust.stderr).not.toContain('Error writing stdout');

    // Also exercise real shell `| head -n 1` on POSIX
    if (process.platform !== 'win32') {
      const shInput = Array.from({ length: 200 }, (_, i) => JSON.stringify({ n: i + 1 })).join('\n') + '\n';
      for (const [label, cmdStr, cwd] of [
        ['bun', `bun "${bunEntry}" --cli-mode pipeline | head -n 1`, bunDir],
        ['rust', `"${rustBin}" --cli-mode pipeline | head -n 1`, rustDir],
      ]) {
        const sh = spawnSync('bash', ['-c', `set -o pipefail; ${cmdStr}`], {
          cwd,
          env,
          input: shInput,
          encoding: 'utf8',
          timeout: 15_000,
        });
        expect({ label, status: sh.status }).toEqual({ label, status: 0 });
        expect(JSON.parse(sh.stdout.trim())).toEqual({ n: expect.any(Number) });
      }
    }
  }, 300_000);
});
