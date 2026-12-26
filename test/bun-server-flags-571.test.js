import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE = path.join(ROOT, 'bin', 'fnode');
const FNET = path.join(ROOT, 'bin', 'fnet');
const TMP_DIRS = [];

function makeTemp(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function buildBunNode() {
  const dir = makeTemp('bun-flags-571-node-');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnode.yml'),
    `name: flags571\nfeatures:\n  runtime:\n    type: bun\n  cli:\n    enabled: true\n    port: 4321\n    http: { enabled: true }\n    webhook: { enabled: true }\n    websocket: { enabled: true }\n    mcp: { enabled: true, transport: both }\n`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'src', 'index.js'),
    'export default async function (x) { return { ok: true, x: x ?? null }; }\n',
    'utf8'
  );
  const res = spawnSync(FNODE, ['build'], { cwd: dir, encoding: 'utf8', timeout: 60_000 });
  expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
  return path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');
}

function runExpectExit(entry, args, env = {}) {
  return spawnSync('bun', [entry, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 5_000,
  });
}

// The last line a WebSocket server without a host writes when it starts, after the heartbeat line.
const WS_STARTED = /listening on all interfaces/;

// Stops the server once `pattern` is seen and resolves when its pipes are closed, so `out` and
// `err` hold every line it wrote: two lines can arrive as two chunks.
function startAndReadPort(entry, args, pattern = /port (\d+)/i, env = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn('bun', [entry, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      p.kill();
      reject(new Error(`timeout starting ${args.join(' ')}\nout=${out}\nerr=${err}`));
    }, 8_000);
    const seen = () => out.match(pattern) ?? err.match(pattern);
    const stopWhenSeen = () => {
      if (seen()) p.kill();
    };
    p.stdout.on('data', (d) => {
      out += d.toString();
      stopWhenSeen();
    });
    p.stderr.on('data', (d) => {
      err += d.toString();
      stopWhenSeen();
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      const m = seen();
      if (m) resolve({ port: Number(m[1]), out, err });
      else reject(new Error(`exited ${code}\nout=${out}\nerr=${err}`));
    });
  });
}

describe('Bun server flag strictness (#571)', () => {
  test('validates --cli-port, env port, and --ws-heartbeat strictly across server modes', async () => {
    const entry = buildBunNode();

    for (const badPort of ['abc', '-1', '99999', '0x50', '1e3', '1.0']) {
      for (const mode of [
        ['--cli-mode', 'http'],
        ['--cli-mode', 'webhook'],
        ['--cli-mode', 'websocket'],
        ['--cli-mode', 'mcp', '--mcp-transport', 'http'],
      ]) {
        const r = runExpectExit(entry, [...mode, '--cli-port', badPort]);
        expect(r.status, `${mode.join(' ')} ${badPort}: ${r.stdout}${r.stderr}`).toBe(1);
        expect(r.stderr).toContain(`Invalid value for --cli-port: ${badPort}`);
      }
    }

    const badEnv = runExpectExit(entry, ['--cli-mode', 'http'], { FLAGS571_PORT: 'nope' });
    expect(badEnv.status).toBe(1);
    expect(badEnv.stderr).toContain('Invalid port in FLAGS571_PORT: nope');

    // Valid trimmed env and CLI values keep working, including port 0.
    const okTrim = await startAndReadPort(entry, ['--cli-mode', 'http', '--cli-port', ' 0 ']);
    expect(okTrim.port).toBeGreaterThan(0);

    const okEnv = await startAndReadPort(entry, ['--cli-mode', 'http'], /port (\d+)/i, { FLAGS571_PORT: ' 0 ' });
    expect(okEnv.port).toBeGreaterThan(0);

    const okMcp = await startAndReadPort(
      entry,
      ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-port', '0'],
      /Listening on [^\s]+:(\d+)/i
    );
    expect(okMcp.port).toBeGreaterThan(0);

    // WebSocket heartbeat validation.
    for (const badHb of ['-1', 'abc', '1.5', '1e3']) {
      const r = runExpectExit(entry, ['--cli-mode', 'websocket', '--cli-port', '0', '--ws-heartbeat', badHb]);
      expect(r.status, `hb=${badHb}: ${r.stdout}${r.stderr}`).toBe(1);
      expect(r.stderr).toContain(`Invalid value for --ws-heartbeat: ${badHb}`);
    }

    const okHbZero = await startAndReadPort(entry, ['--cli-mode', 'websocket', '--cli-port', '0', '--ws-heartbeat', '0'], WS_STARTED);
    expect(okHbZero.out).toContain('WebSocket server started on port');
    expect(okHbZero.out).not.toContain('Heartbeat interval:');

    const okHbTrim = await startAndReadPort(entry, ['--cli-mode', 'websocket', '--cli-port', '0', '--ws-heartbeat', ' 5000 '], WS_STARTED);
    expect(okHbTrim.out).toContain('Heartbeat interval: 5000ms');

    // Invalid --cli-port= syntax and missing value.
    const rEq = runExpectExit(entry, ['--cli-mode', 'http', '--cli-port=bad']);
    expect(rEq.status).toBe(1);
    expect(rEq.stderr).toContain('Invalid value for --cli-port: bad');

    const rMiss = runExpectExit(entry, ['--cli-mode', 'http', '--cli-port']);
    expect(rMiss.status).toBe(1);
    expect(rMiss.stderr).toContain('Missing value for --cli-port');
  }, 90_000);

  test('validates --cli-port in Bun A2A flow mode', async () => {
    const dir = makeTemp('bun-flags-571-a2a-');
    fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'fnet.yml'),
      `name: a2a571\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    a2a:\n      enabled: true\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'fnet', 'flows.yaml'),
      `greet:\n  skill:\n    description: greet\n  steps:\n    - done:\n        return: hi\nmain:\n  steps:\n    - done:\n        return: ok\n`,
      'utf8'
    );
    const b = spawnSync(FNET, ['build', '--mode', 'file'], { cwd: dir, encoding: 'utf8', timeout: 60_000 });
    expect(b.status, `${b.stdout}\n${b.stderr}`).toBe(0);
    const ws = path.join(dir, '.workspace', 'bun');
    expect(spawnSync('bun', ['install', '--ignore-scripts'], { cwd: ws, encoding: 'utf8', timeout: 60_000 }).status).toBe(0);
    expect(spawnSync('bun', ['run', 'build'], { cwd: ws, encoding: 'utf8', timeout: 60_000 }).status).toBe(0);
    const entry = path.join(ws, 'dist', 'cli', 'esm', 'index.js');

    const bad = runExpectExit(entry, ['--cli-mode', 'a2a', '--cli-port', 'abc']);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('Invalid value for --cli-port: abc');

    const ok = await startAndReadPort(entry, ['--cli-mode', 'a2a', '--cli-port', ' 0 '], /A2A endpoint \(JSON-RPC\):/i);
    expect(ok.out).toContain('A2A agent started');
    expect(ok.out).toContain('A2A endpoint (JSON-RPC):');
  }, 120_000);
});
