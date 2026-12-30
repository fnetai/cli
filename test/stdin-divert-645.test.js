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

  test.skipIf(process.platform === 'win32')('unix pipe, non-blocking pipe, socket, and non-blocking socket inputs read all 2000 lines and answer MCP calls', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-bun-nb-645-'));
    try {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'fnet.yml'), `name: nb-in-645
features:
  runtime:
    type: bun
  cli:
    pipeline:
      enabled: true
    mcp:
      enabled: true
`);
      fs.writeFileSync(path.join(dir, 'src', 'index.yml'), `main:
  params:
    - n
  steps:
    - read:
        shell: head -c 5
    - done:
        return: v::n
talk:
  tool:
    description: reads stdin via shell
  steps:
    - read:
        shell: cat
    - done:
        return: said
plain:
  tool:
    description: returns plain
  steps:
    - done:
        return: plain
`);
      const built = runFnet(['build', '--no-open'], dir);
      expect(built.status, built.stderr).toBe(0);
      const wsDir = findWorkspaceDir(dir);
      const entry = path.join(wsDir, 'dist', 'cli', 'esm', 'index.js');

      const pyCheck = `
import json, os, socket, subprocess, sys, threading, time
entry = sys.argv[1]
cmd = [sys.argv[2], entry, '--cli-mode', 'pipeline']
lines = b''.join(b'{"n":%d}\\n' % i for i in range(1, 2001))
want = b''.join(b'%d\\n' % i for i in range(1, 2001))
def slow(w, close):
    def f():
        for i in range(0, len(lines), 4000):
            w(lines[i:i+4000])
            time.sleep(0.01)
        close()
    return f
def run_pipe_case(name, stdin_fd, feed, after):
    p = subprocess.Popen(cmd, stdin=stdin_fd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    after()
    threading.Thread(target=feed, daemon=True).start()
    o, e = p.communicate(timeout=15)
    assert p.returncode == 0 and o == want, f'{name}: rc={p.returncode} lines={o.count(b"\\n")} err={e[:160]!r}'
r, w = os.pipe(); run_pipe_case('pipe', r, slow(lambda b: os.write(w, b), lambda: os.close(w)), lambda: os.close(r))
r, w = os.pipe(); os.set_blocking(r, False); run_pipe_case('nb-pipe', r, slow(lambda b: os.write(w, b), lambda: os.close(w)), lambda: os.close(r))
a, b = socket.socketpair(); run_pipe_case('socket', b.fileno(), slow(a.sendall, lambda: a.shutdown(socket.SHUT_WR)), lambda: b.close())
a2, b2 = socket.socketpair(); b2.setblocking(False); run_pipe_case('nb-socket', b2.fileno(), slow(a2.sendall, lambda: a2.shutdown(socket.SHUT_WR)), lambda: b2.close())
mcp_cmd = [sys.argv[2], entry, '--cli-mode', 'mcp']
for kind in ('nb-pipe', 'nb-socket'):
    if kind == 'nb-pipe':
        r, w = os.pipe(); os.set_blocking(r, False)
        send = lambda data: os.write(w, data)
        close_r = lambda: os.close(r)
        close_w = lambda: os.close(w)
        in_fd = r
    else:
        a, b = socket.socketpair(); b.setblocking(False)
        send = lambda data: a.sendall(data)
        close_r = lambda: b.close()
        close_w = lambda: (a.shutdown(socket.SHUT_WR), a.close())
        in_fd = b.fileno()
    p = subprocess.Popen(mcp_cmd, stdin=in_fd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    close_r()
    got = {}
    def reader():
        while True:
            chunk = p.stdout.readline()
            if not chunk:
                break
            m = json.loads(chunk.decode('utf-8'))
            if 'id' in m:
                got[m['id']] = m
    threading.Thread(target=reader, daemon=True).start()
    say = lambda obj: send((json.dumps({'jsonrpc': '2.0', **obj}) + '\\n').encode('utf-8'))
    say({'id': 0, 'method': 'initialize', 'params': {'protocolVersion': '2025-06-18', 'capabilities': {}, 'clientInfo': {'name': 't', 'version': '1'}}})
    deadline = time.time() + 5
    while 0 not in got and time.time() < deadline: time.sleep(0.01)
    assert 0 in got, f'mcp {kind}: initialize timeout'
    say({'method': 'notifications/initialized'})
    say({'id': 1, 'method': 'tools/call', 'params': {'name': 'talk', 'arguments': {}}})
    for i in range(2, 8):
        say({'id': i, 'method': 'tools/call', 'params': {'name': 'plain', 'arguments': {}}})
    deadline = time.time() + 8
    while sum(1 for i in range(1, 8) if i in got) < 7 and time.time() < deadline: time.sleep(0.01)
    close_w()
    p.wait(timeout=5)
    assert sum(1 for i in range(1, 8) if i in got) == 7, f'mcp {kind}: got={sorted(got.keys())}'
    assert p.returncode == 0, f'mcp {kind}: rc={p.returncode}'
print('ALL_UNIX_NB_OK')
`;
      const out = execFileSync('python3', ['-c', pyCheck, entry, process.execPath], {
        encoding: 'utf8',
        timeout: 60_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      expect(out.trim()).toBe('ALL_UNIX_NB_OK');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test('mcp stdio drains in-flight tool on all 4 client-disconnect orders without truncating work', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-bun-drain-645-'));
    try {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'fnet.yml'), `name: mcp-drain-645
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
        return: ok
save:
  params:
    - file
  tool:
    description: writes half then whole after 1.5s
  steps:
    - run:
        call: save-later
        args:
          file: v::file
        result: out
    - done:
        return: v::out
`);
      fs.writeFileSync(path.join(dir, 'src', 'save-later.js'), `import fs from 'node:fs';
export default async function ({ file }) {
  fs.writeFileSync(file, 'half', 'utf8');
  await new Promise((r) => setTimeout(r, 1500));
  fs.writeFileSync(file, 'whole', 'utf8');
  return 'saved';
}
`);
      const built = runFnet(['build', '--no-open'], dir);
      expect(built.status, built.stderr).toBe(0);
      const wsDir = findWorkspaceDir(dir);
      const entry = path.join(wsDir, 'dist', 'cli', 'esm', 'index.js');
      const rpc = (m) => `${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`;

      const cases = [
        'output closed, input open',
        'input closed, then output',
        'output closed, then input',
        'input closed only',
      ];
      for (const how of cases) {
        const marker = path.join(dir, `left-${how.replace(/[^a-z]+/g, '-')}.txt`);
        fs.rmSync(marker, { force: true });
        const child = spawn(process.execPath, [entry, '--cli-mode', 'mcp'], {
          stdio: ['pipe', 'pipe', 'ignore'],
          timeout: 10_000,
        });
        child.stdin.on('error', () => {});
        let out = '';
        const gotInit = new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error(`${how}: init timeout`)), 5_000);
          child.stdout.on('data', (d) => {
            out += d.toString('utf8');
            if (out.includes('\n')) {
              clearTimeout(t);
              resolve();
            }
          });
        });
        const exited = new Promise((resolve) => {
          const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(-1); }, 6_000);
          child.once('exit', (code, sig) => { clearTimeout(t); resolve(sig || code); });
        });
        try {
          child.stdin.write(rpc({
            id: 0,
            method: 'initialize',
            params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
          }));
          await gotInit;
          child.stdin.write(rpc({ method: 'notifications/initialized' }));
          child.stdin.write(rpc({ id: 1, method: 'tools/call', params: { name: 'save', arguments: { file: marker } } }));

          await new Promise((resolve, reject) => {
            const started = Date.now();
            const tick = setInterval(() => {
              if (fs.existsSync(marker)) {
                clearInterval(tick);
                resolve();
              } else if (Date.now() - started > 5_000) {
                clearInterval(tick);
                reject(new Error(`${how}: tool did not write half marker`));
              }
            }, 15);
          });

          const closeOut = async () => {
            const closed = new Promise((r) => child.stdout.once('close', r));
            child.stdout.destroy();
            await closed;
          };
          const t0 = Date.now();
          if (how === 'input closed, then output') {
            child.stdin.write(rpc({ id: 2, method: 'ping' }));
            child.stdin.end();
            await closeOut();
          } else if (how === 'input closed only') {
            child.stdin.end();
          } else {
            await closeOut();
            child.stdin.write(rpc({ id: 2, method: 'ping' }));
            if (how !== 'output closed, input open') {
              const endAfterPing = new Promise((resolve) => {
                const tm = setTimeout(resolve, 50);
                child.once('exit', () => { clearTimeout(tm); resolve(); });
              });
              await endAfterPing;
              child.stdin.end();
            }
          }
          const exitCode = await exited;
          const elapsed = Date.now() - t0;
          expect(exitCode, how).toBe(0);
          expect(fs.readFileSync(marker, 'utf8'), how).toBe('whole');
          expect(elapsed, `${how} should finish promptly after tool completes`).toBeLessThan(4_000);
        } finally {
          try { child.kill('SIGKILL'); } catch {}
          fs.rmSync(marker, { force: true });
        }
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
