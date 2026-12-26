import { describe, test, expect, afterAll } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import semver from 'semver';

const IS_WIN = process.platform === 'win32';
const HAS_PYTHON = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;
const FNET_CLI = path.resolve(import.meta.dir, '../src/fnet-cli/index.js');
const TMP_DIRS = [];

function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

function getFreePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

async function waitForPort(port, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1');
      s.once('connect', () => { s.destroy(); resolve(true); });
      s.once('error', () => resolve(false));
    });
    if (ok) return;
    await Bun.sleep(25);
  }
  throw new Error(`Timed out waiting for port ${port}`);
}

async function waitForCondition(fn, timeoutMs = 8_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

function buildBunFlow(name, fnetExtra, flowsYaml) {
  const dir = makeTempDir(`fnet-553-bun-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nversion: 0.1.0\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  print_steps: false\n${fnetExtra}\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  const res = spawnSync(process.execPath, [FNET_CLI, 'build'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 180_000,
  });
  if (res.status !== 0) {
    throw new Error(`bun build failed (${name}):\n${res.stdout}\n${res.stderr}`);
  }
  const ws = path.join(dir, '.workspace', 'bun');
  const sfPkgPath = path.join(ws, 'node_modules', '@fnet', 'shell-flow', 'package.json');
  const sfVersion = fs.existsSync(sfPkgPath)
    ? JSON.parse(fs.readFileSync(sfPkgPath, 'utf8')).version
    : null;
  return {
    dir,
    ws,
    sfVersion,
    defaultEntry: path.join(ws, 'dist', 'default', 'esm', 'index.js'),
    cliEntry: path.join(ws, 'dist', 'cli', 'esm', 'index.js'),
  };
}

function startJsonRpcStdio(cliEntry, extraArgs = []) {
  const proc = spawn(process.execPath, [cliEntry, ...extraArgs], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  let stderr = '';
  const messages = [];
  const waiters = [];
  proc.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
  proc.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('{')) continue;
      const msg = JSON.parse(line);
      messages.push(msg);
      while (waiters.length) {
        const w = waiters.shift();
        w();
      }
    }
  });
  const send = (obj) => proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n');
  const waitForId = async (id, timeoutMs = 6_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = messages.find((m) => m.id === id);
      if (found) return found;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, Math.min(200, Math.max(10, deadline - Date.now())));
        waiters.push(() => { clearTimeout(timer); resolve(); });
      });
    }
    throw new Error(`Timed out waiting for JSON-RPC id=${id}; msgs=${JSON.stringify(messages)}; stderr=${stderr}`);
  };
  const close = async () => {
    try { proc.stdin.end(); } catch {}
    await waitForCondition(() => proc.exitCode !== null, 5_000, 'stdio exit').catch(() => {
      try { proc.kill('SIGKILL'); } catch {}
    });
  };
  return { send, waitForId, messages, close, proc };
}

function runPtyHttpPrompt(cliEntry, mode, answer) {
  const py = `
import fcntl, json, os, pty, re, select, subprocess, sys, termios, threading, time, urllib.request
cli_entry, mode, answer = sys.argv[1], sys.argv[2], sys.argv[3]
master, slave = pty.openpty()
def setup():
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
proc = subprocess.Popen(
    [os.environ.get("BUN_BIN", "bun"), cli_entry, "--cli-mode", "http", "--cli-host", "127.0.0.1", "--cli-port", "0"],
    stdin=slave, stdout=slave, stderr=slave, preexec_fn=setup
)
os.close(slave)
buf = b""
port = None
deadline = time.time() + 10.0
while time.time() < deadline and port is None:
    r, _, _ = select.select([master], [], [], 0.05)
    if r:
        try:
            chunk = os.read(master, 4096)
            if not chunk: break
            buf += chunk
            m = re.search(rb"port\\s+(\\d+)", buf)
            if m: port = int(m.group(1))
        except OSError:
            break
assert port is not None, f"no port found in {buf!r}"
result = {}
def do_req():
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}/p553all",
        data=json.dumps({"mode": mode}).encode("utf-8"),
        headers={"content-type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=8) as resp:
            result["status"] = resp.status
            result["body"] = resp.read().decode("utf-8")
    except Exception as e:
        result["err"] = str(e)
t = threading.Thread(target=do_req, daemon=True)
t.start()
sent = False
req_deadline = time.time() + 8.0
while t.is_alive() and time.time() < req_deadline:
    r, _, _ = select.select([master], [], [], 0.05)
    if r:
        try:
            chunk = os.read(master, 4096)
            if chunk:
                buf += chunk
                if not sent and (b"Name?" in buf or b"?" in buf):
                    os.write(master, (answer + "\\r").encode("utf-8"))
                    sent = True
        except OSError:
            break
t.join(timeout=2)
proc.terminate()
try: proc.wait(timeout=3)
except subprocess.TimeoutExpired: proc.kill()
os.close(master)
print(json.dumps({"sent": sent, "result": result}))
`;
  const r = spawnSync('python3', ['-c', py, cliEntry, mode, answer], {
    env: { ...process.env, BUN_BIN: process.execPath, TERM: 'xterm-256color' },
    encoding: 'utf8',
    timeout: 20_000,
  });
  if (r.status !== 0) throw new Error(`PTY http test failed:\n${r.stdout}\n${r.stderr}`);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

const SHARED_FLOWS = `
main:
  skill: Interactive test skill
  params:
    - mode: prompt_step
  steps:
    - sw:
        switch:
          - condition: e::v.mode === 'prompt_step'
            steps:
              - q:
                  prompt: { type: input, name: a, message: "Name?" }
                  result: out
              - r: { return: v::out }
          - condition: e::v.mode === 'shell_text'
            steps:
              - s:
                  shell:
                    commands:
                      - 'prompt::text::name': 'Name?'
                  result: out
              - r: { return: v::out }
          - condition: e::v.mode === 'shell_pause'
            steps:
              - s:
                  shell:
                    commands:
                      - pause: 'Wait?'
                  result: out
              - r: { return: v::out }
          - condition: e::v.mode === 'catch_prompt'
            steps:
              - t:
                  try:
                    steps:
                      - q:
                          prompt: { type: input, name: a, message: "Name?" }
                  except:
                    return: { caught: true, code: e::error?.code ?? null }
          - condition: e::v.mode === 'catch_shell_text'
            steps:
              - t:
                  try:
                    steps:
                      - s:
                          shell:
                            commands:
                              - 'prompt::text::name': 'Name?'
                  except:
                    return: { caught: true, code: e::error?.code ?? null }
          - condition: e::v.mode === 'catch_shell_pause'
            steps:
              - t:
                  try:
                    steps:
                      - s:
                          shell:
                            commands:
                              - pause: 'Wait?'
                  except:
                    return: { caught: true, code: e::error?.code ?? null }
          - condition: e::v.mode === 'ok'
            steps:
              - r: { return: { ok: true } }
`;

describe('fnetai/cli#553: Bun non-interactive prompt:, prompt::, and pause: refusal and terminal preservation', () => {
  test('all modes enforce PROMPT_NOT_ASKED without stdin, sdk:1 and v2 stdio never swallow ping, except: catches all 3, and PTY http keeps asking', async () => {
    const allFlow = buildBunFlow(
      'p553all',
      `  cli:\n    enabled: true\n    http:\n      enabled: true\n    webhook:\n      enabled: true\n    websocket:\n      enabled: true\n    pipeline:\n      enabled: true\n    mcp:\n      enabled: true\n    a2a:\n      enabled: true`,
      SHARED_FLOWS
    );
    const sdk1Flow = buildBunFlow(
      'p553sdk1',
      `  cli:\n    enabled: true\n    mcp:\n      enabled: true\n      sdk: 1`,
      SHARED_FLOWS
    );

    // Confirm generated workspace actually got @fnet/shell-flow >= 0.12.0
    expect(allFlow.sfVersion).not.toBeNull();
    expect(semver.gte(allFlow.sfVersion, '0.12.0'), `got @fnet/shell-flow@${allFlow.sfVersion}`).toBe(true);

    // 1. Direct Engine() (no interactive option) still behaves unchanged with piped stdin
    const directRes = spawnSync(
      process.execPath,
      ['-e', `import Engine from ${JSON.stringify(allFlow.defaultEntry)}; const out = await new Engine().run({ mode: 'shell_text' }); console.log('__JSON__:' + JSON.stringify(out));`],
      { input: 'Ada\n', encoding: 'utf8', timeout: 10_000 }
    );
    expect(directRes.status, directRes.stderr).toBe(0);
    expect(JSON.parse(directRes.stdout.split('__JSON__:').pop().trim())).toEqual({ exitCode: 0, $: { name: 'Ada' } });

    // 2. default CLI mode with piped stdin still asks unchanged
    const defRes = spawnSync(process.execPath, [allFlow.cliEntry, '--mode', 'shell_text', '--stdout-format', 'json'], {
      input: 'Grace\n',
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect(defRes.status, defRes.stderr).toBe(0);
    expect(JSON.parse(defRes.stdout.slice(defRes.stdout.indexOf('{')))).toEqual({ exitCode: 0, $: { name: 'Grace' } });

    // 3. call & pipeline ALWAYS refuse immediately (even with input waiting on stdin)
    for (const mode of ['prompt_step', 'shell_text', 'shell_pause']) {
      const rCall = spawnSync(process.execPath, [allFlow.cliEntry, '--cli-mode', 'call'], {
        input: JSON.stringify({ protocol: 'call/1', input: { mode } }) + '\n',
        encoding: 'utf8',
        timeout: 10_000,
      });
      const env = JSON.parse(rCall.stdout.trim().split('\n').pop());
      expect(rCall.status, `call ${mode}`).toBe(1);
      expect(env.error?.code, `call ${mode}`).toBe('PROMPT_NOT_ASKED');

      const rPipe = spawnSync(process.execPath, [allFlow.cliEntry, '--cli-mode', 'pipeline'], {
        input: JSON.stringify({ mode }) + '\n' + JSON.stringify({ mode: 'ok' }) + '\n',
        encoding: 'utf8',
        timeout: 10_000,
      });
      expect(rPipe.status, `pipeline ${mode}: ${rPipe.stderr}`).toBe(0);
      expect(rPipe.stderr, `pipeline ${mode}`).toContain('in a non-interactive mode');
      expect(rPipe.stdout, `pipeline ${mode}`).toContain('"ok":true');
    }

    // 4. MCP sdk: 1 stdio prompt: MUST refuse with PROMPT_NOT_ASKED and MUST NOT swallow following ping
    const cSdk1 = startJsonRpcStdio(sdk1Flow.cliEntry, ['--cli-mode', 'mcp', '--mcp-transport', 'stdio']);
    try {
      cSdk1.send({ id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
      await cSdk1.waitForId(1);
      cSdk1.send({ method: 'notifications/initialized' });
      cSdk1.send({ id: 2, method: 'tools/call', params: { name: 'p553sdk1', arguments: { mode: 'prompt_step' } } });
      cSdk1.send({ id: 3, method: 'ping', params: {} });
      const r2 = await cSdk1.waitForId(2);
      const r3 = await cSdk1.waitForId(3);
      expect(r2.result?.isError, 'sdk1 prompt_step isError').toBe(true);
      expect(r2.result?._meta?.['ai.flownet/error']?.code, 'sdk1 prompt_step code').toBe('PROMPT_NOT_ASKED');
      expect(r3.result, 'sdk1 ping answered').toEqual({});
    } finally {
      await cSdk1.close();
    }

    // 5. MCP v2 stdio shell_text and shell_pause MUST refuse immediately and MUST NOT hang or swallow ping
    const cV2 = startJsonRpcStdio(allFlow.cliEntry, ['--cli-mode', 'mcp', '--mcp-transport', 'stdio']);
    try {
      cV2.send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: { elicitation: {} }, clientInfo: { name: 't', version: '1' } } });
      await cV2.waitForId(1);
      cV2.send({ method: 'notifications/initialized' });
      cV2.send({ id: 2, method: 'tools/call', params: { name: 'p553all', arguments: { mode: 'shell_text' } } });
      cV2.send({ id: 3, method: 'ping', params: {} });
      const r2 = await cV2.waitForId(2);
      const r3 = await cV2.waitForId(3);
      expect(r2.result?.isError, 'v2 stdio shell_text isError').toBe(true);
      expect(r2.result?._meta?.['ai.flownet/error']?.code, 'v2 stdio shell_text code').toBe('PROMPT_NOT_ASKED');
      expect(r3.result, 'v2 stdio ping after shell_text').toEqual({});

      cV2.send({ id: 4, method: 'tools/call', params: { name: 'p553all', arguments: { mode: 'shell_pause' } } });
      cV2.send({ id: 5, method: 'ping', params: {} });
      const r4 = await cV2.waitForId(4);
      const r5 = await cV2.waitForId(5);
      expect(r4.result?.isError, 'v2 stdio shell_pause isError').toBe(true);
      expect(r4.result?._meta?.['ai.flownet/error']?.code, 'v2 stdio shell_pause code').toBe('PROMPT_NOT_ASKED');
      expect(r5.result, 'v2 stdio ping after shell_pause').toEqual({});

      // prompt: over MCP v2 still asks client via engine.ask
      cV2.send({ id: 6, method: 'tools/call', params: { name: 'p553all', arguments: { mode: 'prompt_step' } } });
      await waitForCondition(() => cV2.messages.some((m) => m.method === 'elicitation/create'), 5_000, 'mcp v2 elicitation');
      const eq = cV2.messages.find((m) => m.method === 'elicitation/create');
      cV2.send({ id: eq.id, result: { action: 'accept', content: { a: 'McpAda' } } });
      const r6 = await cV2.waitForId(6);
      expect(r6.result?.content?.[0]?.text).toBe('{"a":"McpAda"}');
    } finally {
      await cV2.close();
    }

    // 6. Non-TTY HTTP: refuses all 3, except: catches error.code === 'PROMPT_NOT_ASKED' for all 3, next request ok
    const httpPort = await getFreePort();
    const httpProc = spawn(process.execPath, [allFlow.cliEntry, '--cli-mode', 'http', '--cli-host', '127.0.0.1', '--cli-port', String(httpPort)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      await waitForPort(httpPort);
      const url = `http://127.0.0.1:${httpPort}/p553all`;
      for (const mode of ['prompt_step', 'shell_text', 'shell_pause']) {
        const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode }) });
        expect(res.status, `http ${mode}`).toBe(500);
        expect(await res.text(), `http ${mode}`).toContain('in a non-interactive mode');
      }
      for (const mode of ['catch_prompt', 'catch_shell_text', 'catch_shell_pause']) {
        const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode }) });
        expect(res.status, `http ${mode}`).toBe(200);
        expect(await res.json(), `http ${mode}`).toEqual({ caught: true, code: 'PROMPT_NOT_ASKED' });
      }
      const okRes = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'ok' }) });
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toEqual({ ok: true });
    } finally {
      httpProc.kill('SIGTERM');
      await waitForCondition(() => httpProc.exitCode !== null, 5_000, 'http exit').catch(() => {});
    }

    // 7. Non-TTY webhook refuses shell_text / shell_pause / prompt_step
    const whPort = await getFreePort();
    const whProc = spawn(process.execPath, [allFlow.cliEntry, '--cli-mode', 'webhook', '--cli-host', '127.0.0.1', '--cli-port', String(whPort)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      await waitForPort(whPort);
      const res = await fetch(`http://127.0.0.1:${whPort}/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'shell_text' }),
      });
      expect(res.status).toBe(500);
      expect(await res.text()).toContain('in a non-interactive mode');
    } finally {
      whProc.kill('SIGTERM');
      await waitForCondition(() => whProc.exitCode !== null, 5_000, 'webhook exit').catch(() => {});
    }

    // 8. Non-TTY websocket refuses shell_text
    const wsPort = await getFreePort();
    const wsProc = spawn(process.execPath, [allFlow.cliEntry, '--cli-mode', 'websocket', '--cli-host', '127.0.0.1', '--cli-port', String(wsPort)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      await waitForPort(wsPort);
      const wsMsg = await new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${wsPort}/ws`);
        ws.addEventListener('open', () => ws.send(JSON.stringify({ mode: 'shell_text' })));
        ws.addEventListener('message', (ev) => { ws.close(); resolve(String(ev.data)); });
        ws.addEventListener('error', (ev) => reject(new Error(`ws error: ${ev}`)));
      });
      expect(wsMsg).toContain('in a non-interactive mode');
    } finally {
      wsProc.kill('SIGTERM');
      await waitForCondition(() => wsProc.exitCode !== null, 5_000, 'ws exit').catch(() => {});
    }

    // 9. Non-TTY MCP HTTP refuses shell_text & shell_pause
    const mcpHttpPort = await getFreePort();
    const mcpHttpProc = spawn(process.execPath, [allFlow.cliEntry, '--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '127.0.0.1', '--cli-port', String(mcpHttpPort)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      await waitForPort(mcpHttpPort);
      const url = `http://127.0.0.1:${mcpHttpPort}/mcp`;
      const hdrs = (extra = {}) => ({ 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...extra });
      const init = await fetch(url, {
        method: 'POST',
        headers: hdrs(),
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: { elicitation: {} }, clientInfo: { name: 't', version: '1' } } }),
      });
      const sid = init.headers.get('mcp-session-id');
      await init.text();
      await fetch(url, { method: 'POST', headers: hdrs({ 'mcp-session-id': sid }), body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
      for (const mode of ['shell_text', 'shell_pause']) {
        const res = await fetch(url, {
          method: 'POST',
          headers: hdrs({ 'mcp-session-id': sid }),
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'p553all', arguments: { mode } } }),
        });
        const body = await res.text();
        expect(body, `mcp http ${mode}`).toContain('PROMPT_NOT_ASKED');
      }
    } finally {
      mcpHttpProc.kill('SIGTERM');
      await waitForCondition(() => mcpHttpProc.exitCode !== null, 5_000, 'mcp http exit').catch(() => {});
    }

    // 10. Non-TTY A2A refuses shell_text & shell_pause immediately with TASK_STATE_FAILED / PROMPT_NOT_ASKED
    const a2aPort = await getFreePort();
    const a2aProc = spawn(process.execPath, [allFlow.cliEntry, '--cli-mode', 'a2a', '--cli-host', '127.0.0.1', '--cli-port', String(a2aPort)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      await waitForPort(a2aPort);
      const url = `http://127.0.0.1:${a2aPort}/a2a`;
      for (const mode of ['shell_text', 'shell_pause']) {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'SendMessage',
            params: { message: { messageId: `m-${mode}`, role: 'ROLE_USER', parts: [{ data: { mode } }] } },
          }),
        });
        const body = await res.text();
        expect(body, `a2a ${mode}`).toContain('TASK_STATE_FAILED');
        expect(body, `a2a ${mode}`).toContain('PROMPT_NOT_ASKED');
      }
      // prompt: on A2A still asks the client via input-required (engine.ask)
      const askRes = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'SendMessage',
          params: { message: { messageId: 'm-ask', role: 'ROLE_USER', parts: [{ data: { mode: 'prompt_step' } }] } },
        }),
      });
      const askBody = await askRes.text();
      expect(askBody, 'a2a prompt_step asks').toContain('TASK_STATE_INPUT_REQUIRED');
    } finally {
      a2aProc.kill('SIGTERM');
      await waitForCondition(() => a2aProc.exitCode !== null, 5_000, 'a2a exit').catch(() => {});
    }

    // 11. Real PTY HTTP server keeps asking for BOTH prompt: and prompt::text
    if (!IS_WIN && HAS_PYTHON) {
      const p1 = runPtyHttpPrompt(allFlow.cliEntry, 'prompt_step', 'PtyAda');
      expect(p1.sent, 'pty prompt_step sent').toBe(true);
      expect(p1.result.status, 'pty prompt_step status').toBe(200);
      expect(JSON.parse(p1.result.body)).toEqual({ a: 'PtyAda' });

      const p2 = runPtyHttpPrompt(allFlow.cliEntry, 'shell_text', 'PtyGrace');
      expect(p2.sent, 'pty shell_text sent').toBe(true);
      expect(p2.result.status, 'pty shell_text status').toBe(200);
      expect(JSON.parse(p2.result.body)).toEqual({ exitCode: 0, $: { name: 'PtyGrace' } });
    }

    // 12. --cli-port 0 prints the real bound port in a2a and mcp HTTP (sdk: 1)
    for (const [label, entry, args] of [
      ['a2a', allFlow.cliEntry, ['--cli-mode', 'a2a', '--cli-host', '127.0.0.1', '--cli-port', '0']],
      ['mcp sdk:1 http', sdk1Flow.cliEntry, ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0']],
    ]) {
      const p0 = spawn(process.execPath, [entry, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      p0.stdout.on('data', (d) => { out += d.toString('utf8'); });
      p0.stderr.on('data', (d) => { out += d.toString('utf8'); });
      try {
        await waitForCondition(() => /127\.0\.0\.1:(\d+)/.test(out), 5_000, `${label} port line (${out})`);
        const bound = Number(/127\.0\.0\.1:(\d+)/.exec(out)[1]);
        expect(bound, `${label} bound port > 0`).toBeGreaterThan(0);
      } finally {
        p0.kill('SIGTERM');
        await waitForCondition(() => p0.exitCode !== null, 5_000, `${label} exit`).catch(() => {});
      }
    }
  }, 180_000);
});
