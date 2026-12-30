import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

const CLI_BIN = path.resolve(import.meta.dir, '..', 'dist', 'fnet', 'index.js');
const STDIN_READER_CMD = process.platform === 'win32' ? 'sort' : 'cat';
const STDIN_PEEK_CMD = process.platform === 'win32' ? 'sort' : 'head -c 5';

function runFnet(args, cwd, timeout = 120_000) {
  try {
    const stdout = execFileSync(process.execPath, [CLI_BIN, ...args], {
      cwd,
      encoding: 'utf8',
      timeout,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NO_COLOR: '1' },
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return { status: err.status ?? 1, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') };
  }
}

function findWorkspaceDir(projectDir) {
  const wsRoot = path.join(projectDir, '.workspace');
  const entries = fs.readdirSync(wsRoot).filter((n) => !n.startsWith('.'));
  return path.join(wsRoot, entries[0]);
}

function runPipelineCase(cmd, args, { mode = 'lines', inputFile = null, lines = null, timeoutMs = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    const fd = inputFile ? fs.openSync(inputFile, 'r') : null;
    const fullArgs = [...args, '--cli-mode', 'pipeline', ...(mode === 'full' ? ['--pipeline-mode', 'full'] : [])];
    const child = spawn(cmd, fullArgs, {
      stdio: [inputFile ? fd : 'pipe', 'pipe', 'pipe'],
      timeout: timeoutMs,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => {
      if (fd !== null) { try { fs.closeSync(fd); } catch {} }
      reject(err);
    });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, timeoutMs);
    if (!inputFile) {
      let idx = 0;
      const writeNext = () => {
        if (!lines || idx >= lines.length) {
          child.stdin.end();
          return;
        }
        child.stdin.write(lines[idx] + '\n', () => {
          idx += 1;
          setImmediate(writeNext);
        });
      };
      writeNext();
    }
    child.on('close', (code) => {
      clearTimeout(timer);
      if (fd !== null) { try { fs.closeSync(fd); } catch {} }
      resolve({ code, stdout, stderr });
    });
  });
}

function waitForResponseId(got, id, timeoutMs = 10_000) {
  if (got.has(id)) return Promise.resolve(got.get(id));
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = setInterval(() => {
      if (got.has(id)) {
        clearInterval(tick);
        resolve(got.get(id));
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(tick);
        reject(new Error(`Timed out waiting for JSON-RPC response id=${id}`));
      }
    }, 15);
  });
}

async function runMcpStdinCheck(cmd, args, toolName, timeoutMs = 15_000) {
  const child = spawn(cmd, [...args, '--cli-mode', 'mcp'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: timeoutMs,
  });
  const got = new Map();
  let buf = '';
  let stderr = '';
  child.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined) got.set(msg.id, msg);
    }
  });
  child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
  const say = (m) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  const killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, timeoutMs);
  try {
    say({
      id: 0,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    });
    await waitForResponseId(got, 0, 10_000);
    say({ method: 'notifications/initialized' });
    say({ id: 1, method: 'tools/call', params: { name: toolName, arguments: {} } });
    for (let i = 2; i < 8; i++) {
      say({ id: i, method: 'tools/call', params: { name: 'plain', arguments: {} } });
    }
    const target = await waitForResponseId(got, 1, 10_000);
    for (let i = 2; i < 8; i++) {
      await waitForResponseId(got, i, 10_000);
    }
    return {
      targetText: target.result?.content?.[0]?.text ?? JSON.stringify(target.error ?? target.result),
      answeredAfter: [2, 3, 4, 5, 6, 7].filter((i) => got.has(i)).length,
      stderr,
    };
  } finally {
    clearTimeout(killTimer);
    try { child.stdin.end(); } catch {}
    try { child.kill('SIGKILL'); } catch {}
  }
}

describe('#645: Bun stdin diversion in pipeline and mcp stdio', () => {
  test('pipeline lines, full, and file input are never stolen by shell children', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-bun-pipe-645-'));
    try {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'fnet.yml'), `name: pipe-in-645
features:
  runtime:
    type: bun
  cli:
    pipeline:
      enabled: true
`);
      fs.writeFileSync(path.join(dir, 'src', 'index.yml'), `main:
  params:
    - n
  steps:
    - read:
        shell: ${STDIN_PEEK_CMD}
    - done:
        return: v::n
`);
      const built = runFnet(['build', '--no-open'], dir);
      expect(built.status, built.stderr).toBe(0);
      const wsDir = findWorkspaceDir(dir);
      const entry = path.join(wsDir, 'dist', 'cli', 'esm', 'index.js');

      const linesRes = await runPipelineCase(process.execPath, [entry], {
        mode: 'lines',
        lines: ['{"n":1}', '{"n":2}', '{"n":3}', '{"n":4}', '{"n":5}', '{"n":6}'],
      });
      expect(linesRes.code, linesRes.stderr).toBe(0);
      expect(linesRes.stdout).toBe('1\n2\n3\n4\n5\n6\n');
      expect(linesRes.stderr).not.toMatch(/handle is invalid/i);

      const fullRes = await runPipelineCase(process.execPath, [entry], {
        mode: 'full',
        lines: ['{"n":42}'],
      });
      expect(fullRes.code, fullRes.stderr).toBe(0);
      expect(fullRes.stdout).toBe('42\n');

      const inputFile = path.join(dir, 'input.jsonl');
      fs.writeFileSync(inputFile, '{"n":1}\n{"n":2}\n{"n":3}\n{"n":4}\n{"n":5}\n{"n":6}\n');
      const fileRes = await runPipelineCase(process.execPath, [entry], {
        mode: 'lines',
        inputFile,
      });
      expect(fileRes.code, fileRes.stderr).toBe(0);
      expect(fileRes.stdout).toBe('1\n2\n3\n4\n5\n6\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test('mcp stdio shell tool and inherited-stdin child never steal subsequent JSON-RPC frames', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-bun-mcp-645-'));
    try {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'fnet.yml'), `name: mcp-in-645
features:
  runtime:
    type: bun
  cli:
    mcp:
      enabled: true
`);
      fs.writeFileSync(path.join(dir, 'src', 'index.yml'), `main:
  steps:
    - done:
        return: x
talk:
  tool:
    description: reads stdin via shell
  steps:
    - read:
        shell: ${STDIN_READER_CMD}
    - done:
        return: said
own:
  tool:
    description: spawns child inheriting stdin
  steps:
    - read:
        call: child
        result: r
    - done:
        return: v::r
plain:
  tool:
    description: returns plain
  steps:
    - done:
        return: plain
`);
      fs.writeFileSync(path.join(dir, 'src', 'child.js'), `import { spawnSync } from 'node:child_process';
export default function () {
  const r = spawnSync(${JSON.stringify(STDIN_READER_CMD)}, [], {
    stdio: ['inherit', 'pipe', 'pipe'],
    timeout: 3000,
  });
  return 'child status=' + r.status + ' bytes=' + (r.stdout ? r.stdout.length : -1);
}
`);
      const built = runFnet(['build', '--no-open'], dir);
      expect(built.status, built.stderr).toBe(0);
      const wsDir = findWorkspaceDir(dir);
      const entry = path.join(wsDir, 'dist', 'cli', 'esm', 'index.js');

      const talk = await runMcpStdinCheck(process.execPath, [entry], 'talk');
      expect(talk.targetText).toBe('"said"');
      expect(talk.answeredAfter).toBe(6);
      expect(talk.stderr).not.toMatch(/handle is invalid/i);

      const own = await runMcpStdinCheck(process.execPath, [entry], 'own');
      expect(own.targetText).toBe('"child status=0 bytes=0"');
      expect(own.answeredAfter).toBe(6);
      expect(own.stderr).not.toMatch(/handle is invalid/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
