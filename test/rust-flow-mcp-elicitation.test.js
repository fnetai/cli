import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const IS_WIN = process.platform === 'win32';
const CLI_ENTRY = path.resolve(import.meta.dir, '../src/fnet-cli/index.js');
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-mcp-elicit-test-target-');
const SHARED_TARGET_DIR = CARGO_TARGET.dir;
const TMP_DIRS = CARGO_TARGET.owned ? [SHARED_TARGET_DIR] : [];

function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

function makeEnv(extra = {}) {
  const env = { ...process.env };
  const pathVal = env.PATH || env.Path || '';
  if (IS_WIN) delete env.Path;
  return {
    ...env,
    PATH: [path.dirname(process.execPath), pathVal].filter(Boolean).join(path.delimiter),
    ...extra,
  };
}

function pidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitPidDead(pid, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !pidAlive(pid);
}

async function waitFileNonEmpty(filePath, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath) && fs.readFileSync(filePath, 'utf8').trim().length > 0) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  return fs.existsSync(filePath) && fs.readFileSync(filePath, 'utf8').trim().length > 0;
}

function createStdioClient(cmd, args, { cwd, env }) {
  const proc = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const inbox = [];
  const waiters = [];
  let buf = '';
  let stderr = '';
  proc.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { msg = { raw: line }; }
      const w = waiters.shift();
      if (w) w(msg); else inbox.push(msg);
    }
  });
  proc.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  const send = (obj) => {
    if (!proc.stdin.destroyed) proc.stdin.write(JSON.stringify(obj) + '\n');
  };
  const recv = (ms = 5000) => {
    if (inbox.length) return Promise.resolve(inbox.shift());
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(fn);
        if (idx >= 0) waiters.splice(idx, 1);
        resolve(null);
      }, ms);
      const fn = (m) => { clearTimeout(timer); resolve(m); };
      waiters.push(fn);
    });
  };
  const close = async () => {
    try { proc.stdin.end(); } catch {}
    await new Promise((resolve) => {
      if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
      const t = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} resolve(); }, 3000);
      proc.once('exit', () => { clearTimeout(t); resolve(); });
    });
  };
  return { proc, send, recv, close, getStderr: () => stderr };
}

async function startHttpServer(cmd, args, { cwd, env }) {
  const proc = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`MCP HTTP startup timeout: ${logs}`)), 10_000);
    const onData = (chunk) => {
      logs += chunk.toString('utf8');
      const m = logs.match(/Listening on [^:\s]+:(\d+)/) || logs.match(/Listening on \[[^\]]+\]:(\d+)/);
      if (m) { clearTimeout(timer); resolve(Number(m[1])); }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Exited early (${code}): ${logs}`)); });
  });
  const stop = async () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill('SIGTERM');
      await new Promise((resolve) => {
        const t = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} resolve(); }, 3000);
        proc.once('exit', () => { clearTimeout(t); resolve(); });
      });
    }
  };
  return { proc, port, url: `http://127.0.0.1:${port}/mcp`, stop, getLogs: () => logs };
}

function parseSseFrames(text) {
  const events = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    let id = null;
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('id:')) id = line.slice(3).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length > 0) {
      const raw = dataLines.join('\n');
      try { events.push({ id, data: JSON.parse(raw) }); } catch {}
    } else if (id !== null) {
      events.push({ id, data: null });
    }
  }
  return events;
}

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

const META_2026 = (caps = { elicitation: { form: {} } }) => ({
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'parity-test', version: '1.0' },
  'io.modelcontextprotocol/clientCapabilities': caps,
});

function buildPost2026(url) {
  return async (body) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': body.method,
        ...(body.params?.name ? { 'mcp-name': body.params.name } : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };
}

async function openSession2025(url, version, caps = { elicitation: { form: {} } }) {
  const initRes = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: version, capabilities: caps, clientInfo: { name: 'parity-test', version: '1.0' } },
    }),
  });
  const sid = initRes.headers.get('mcp-session-id');
  await initRes.text();
  await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': sid },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  return sid;
}

function buildSseReader(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const readNextEvent = async (timeoutMs = 5000) => {
    while (true) {
      const idx = buf.search(/\r?\n\r?\n/);
      if (idx >= 0) {
        const sepLen = buf.slice(idx).startsWith('\r\n\r\n') ? 4 : 2;
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + sepLen);
        const parsed = parseSseFrames(block);
        if (parsed.length > 0 && parsed[0].data !== null) return parsed[0];
        if (parsed.length > 0) return parsed[0];
        continue;
      }
      const next = await Promise.race([
        reader.read(),
        new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), timeoutMs)),
      ]);
      if (next.timeout) return null;
      if (next.done) return null;
      buf += decoder.decode(next.value, { stream: true });
    }
  };
  const cancel = async () => { try { await reader.cancel(); } catch {} };
  return { readNextEvent, cancel };
}

function normalizeResult(res) {
  if (!res) return null;
  const copy = JSON.parse(JSON.stringify(res));
  if (copy.result?._meta) {
    delete copy.result._meta['io.modelcontextprotocol/serverInfo'];
    if (Object.keys(copy.result._meta).length === 0) delete copy.result._meta;
  }
  if (copy.result?.requestState) copy.result.requestState = '<RS>';
  if (copy.result?.inputRequests) {
    for (const req of Object.values(copy.result.inputRequests)) {
      if (req?.params?._meta) delete req.params._meta;
    }
  }
  if (copy.params?._meta) delete copy.params._meta;
  return copy;
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 180_000);

describe('Rust MCP prompt: elicitation parity & edge cases (#460)', () => {
  test('refuses Rust prompt-template: and resource: flows with prompt: step at build time', () => {
    const cases = [
      {
        name: 'prompt-template-direct',
        flows: `  main:
    steps:
      - r: { return: "ok" }
  tmpl:
    prompt-template: Greeting prompt with question.
    steps:
      - ask:
          prompt:
            type: input
            name: x
            message: "Hello?"
          result: x
      - done: { return: "v::x" }`,
        expected: [
          "MCP prompt-template: 'tmpl' (flow 'tmpl') uses a 'prompt:' step",
          'prompts/get',
        ],
      },
      {
        name: 'resource-direct',
        flows: `  main:
    steps:
      - r: { return: "ok" }
  res:
    resource:
      uri: demo://ask
      description: Resource with question.
    steps:
      - ask:
          prompt:
            type: input
            name: x
            message: "Hello?"
          result: x
      - done: { return: "v::x" }`,
        expected: [
          "MCP resource: 'demo://ask' (flow 'res') uses a 'prompt:' step",
          'resources/read',
        ],
      },
      {
        name: 'resource-transitive',
        flows: `  main:
    steps:
      - r: { return: "ok" }
  ask_helper:
    steps:
      - ask:
          prompt:
            type: input
            name: x
            message: "Via helper?"
          result: x
      - done: { return: "v::x" }
  res:
    resource:
      uri: demo://via
      description: Resource calling helper with question.
    steps:
      - sub:
          call: ask_helper
          result: ans
      - done: { return: "v::ans" }`,
        expected: [
          "MCP resource: 'demo://via' (flow 'res') uses a 'prompt:' step",
          'resources/read',
        ],
      },
      {
        name: 'dual-tool-and-resource',
        flows: `  main:
    steps:
      - r: { return: "ok" }
  both:
    tool: Dual tool and resource.
    resource:
      uri: demo://both
      description: Dual tool and resource.
    steps:
      - ask:
          prompt:
            type: input
            name: x
            message: "Both?"
          result: x
      - done: { return: "v::x" }`,
        expected: [
          "MCP resource: 'demo://both' (flow 'both') uses a 'prompt:' step",
          'resources/read',
        ],
      },
    ];

    for (const c of cases) {
      const dir = makeTempDir(`fnet-mcp-elicit-refuse-${c.name}-`);
      fs.writeFileSync(
        path.join(dir, 'fnet.yml'),
        `name: mcp-refuse-${c.name}
features:
  s::runtime.type: rust
  cli:
    mcp:
      enabled: true
flows:
${c.flows}
`,
        'utf8'
      );
      const res = spawnSync(process.execPath, [CLI_ENTRY, 'build', '--mode', 'file'], {
        cwd: dir,
        encoding: 'utf8',
        env: makeEnv(),
        timeout: 60_000,
      });
      expect(res.status, c.name).not.toBe(0);
      for (const snippet of c.expected) {
        expect(res.stderr, `${c.name}: missing ${snippet}`).toContain(snippet);
      }
    }
  }, 60_000);

  if (HAS_CARGO) {
    test('stdio + HTTP parity (2025-06-18, 2025-11-25, 2026-07-28), redaction, signed requestState, batch, reconnect, cancel & disconnect', async () => {
      const secretVal = 'madeup-mcp-secret-999';
      const secretEnv = makeEnv({ TOK: secretVal, tok: secretVal });

      const buildProj = (runtime, name, { sessionIdle } = {}) => {
        const dir = makeTempDir(`fnet-mcp-elicit-${runtime}-${name}-`);
        const isRust = runtime === 'rust';
        const valExpr = isRust
          ? 'e::|v: &serde_json::Value| if v.as_str() == Some("ok") { Ok(()) } else { Err("must be ok".to_string()) }'
          : "e::(v) => v === 'ok' ? true : 'must be ok'";
        const secretMsg = isRust
          ? 'e::format!("Repeat {}?", ctx.secret("tok")?)'
          : "e::'Repeat ' + (await engine.secret('tok')) + '?'";
        const secretReturn = isRust
          ? 'e::{ let ans_v = flow.get_var("ans"); let got = ans_v.get("ans").and_then(|x| x.as_str()).unwrap_or(""); let sec = ctx.secret("tok")?; serde_json::json!({ "same": got == sec.as_str(), "len": got.len() }) }'
          : "e::{ same: v.ans?.ans === (await engine.secret('tok')), len: String(v.ans?.ans ?? '').length }";
        const idleLine = sessionIdle !== undefined ? `      session_idle: ${sessionIdle}\n` : '';
        const rustProfile = isRust ? '    profile: debug\n' : '';
        fs.writeFileSync(
          path.join(dir, 'fnet.yml'),
          `name: ${name}
secrets:
  tok:
    description: Test secret (made-up value)
features:
  runtime:
    type: ${runtime}
${rustProfile}  cli:
    mcp:
      enabled: true
${idleLine}flows:
  main:
    steps:
      - r: { return: "ok" }
  ping_tool:
    tool: true
    steps:
      - r: { return: "pong" }
  pick:
    tool: true
    steps:
      - q:
          prompt:
            type: select
            name: size
            message: "Pick size?"
            choices: [small, large]
          result: out
      - r: { return: "v::out" }
  multi:
    tool: true
    steps:
      - q:
          prompt:
            type: multiselect
            name: tags
            message: "Tags?"
            choices:
              - { name: a, message: "Alpha" }
              - { name: b, message: "Beta" }
          result: out
      - r: { return: "v::out" }
  two:
    tool: true
    steps:
      - a:
          prompt:
            type: input
            name: x
            message: "First?"
          result: x
      - b:
          prompt:
            type: input
            name: y
            message: "Second?"
          result: y
      - r: { return: { x: "v::x", y: "v::y" } }
  val_tool:
    tool: true
    steps:
      - q:
          prompt:
            type: input
            name: code
            message: "Enter code?"
            validate: ${JSON.stringify(valExpr)}
          result: out
      - r: { return: "v::out" }
  pw_tool:
    tool: true
    steps:
      - q:
          prompt:
            type: password
            name: pw
            message: "Password?"
          result: out
      - r: { return: "v::out" }
  sec_tool:
    tool: true
    steps:
      - q:
          prompt:
            type: input
            name: ans
            message: ${JSON.stringify(secretMsg)}
          result: ans
      - r:
          return: ${JSON.stringify(secretReturn)}
  par_shell:
    tool: true
    params:
      - pid_file: ""
    steps:
      - par:
          parallel:
            - bg:
                shell:
                  env:
                    PID_FILE: v::pid_file
                  commands:
                    - 'echo $$ > "$PID_FILE"; exec sleep 47'
            - ask:
                prompt:
                  type: input
                  name: v
                  message: "Hold?"
                result: out
      - r: { return: "v::out" }
  tryer:
    tool: true
    steps:
      - t:
          try:
            steps:
              - qx:
                  prompt:
                    type: select
                    name: sx
                    message: "First try?"
                    choices: [a, b]
                  result: rx
              - ok: { return: { caught: false, x: "v::rx" } }
          except:
            steps:
              - qy:
                  prompt:
                    type: input
                    name: sy
                    message: "Fallback?"
                  result: ry
              - qn:
                  prompt:
                    type: input
                    name: sn
                    message: "After fallback?"
                  result: rn
              - done: { return: { caught: true, y: "v::ry", n: "v::rn" } }
  trap_only:
    tool: true
    params:
      - pid_file: ""
      - trap_file: ""
      - go_file: ""
      - done_file: ""
    steps:
      - sh:
          shell:
            env:
              PID_FILE: v::pid_file
              TRAP_FILE: v::trap_file
              GO_FILE: v::go_file
              DONE_FILE: v::done_file
            commands:
              - ${JSON.stringify('trap \'echo TERM >> "$TRAP_FILE"; while [ ! -f "$GO_FILE" ]; do sleep 0.05; done; echo DONE > "$DONE_FILE"; kill "$BG" 2>/dev/null || true; exit 0\' TERM; sleep 47 & BG=$!; echo $$ > "$PID_FILE"; wait "$BG"')}
      - done: { return: "done" }
  par_trap:
    tool: true
    params:
      - pid_file: ""
      - trap_file: ""
      - go_file: ""
      - done_file: ""
    steps:
      - par:
          parallel:
            - bg:
                shell:
                  env:
                    PID_FILE: v::pid_file
                    TRAP_FILE: v::trap_file
                    GO_FILE: v::go_file
                    DONE_FILE: v::done_file
                  commands:
                    - ${JSON.stringify('trap \'echo TERM >> "$TRAP_FILE"; while [ ! -f "$GO_FILE" ]; do sleep 0.05; done; echo DONE > "$DONE_FILE"; kill "$BG" 2>/dev/null || true; exit 0\' TERM; sleep 47 & BG=$!; echo $$ > "$PID_FILE"; wait "$BG"')}
            - waiter:
                steps:
                  - ready:
                      shell:
                        env:
                          PID_FILE: v::pid_file
                        commands:
                          - ${JSON.stringify('until [ -s "$PID_FILE" ]; do sleep 0.02; done')}
                  - ask:
                      prompt:
                        type: input
                        name: v
                        message: "Hold?"
                      result: out
      - r: { return: "v::out" }
  try_side_effect:
    tool: true
    params:
      - catch_file: ""
    steps:
      - t:
          try:
            steps:
              - q:
                  prompt:
                    type: input
                    name: x
                    message: "Try side effect?"
                  result: out
              - ok: { return: "v::out" }
          except:
            steps:
              - mark:
                  shell:
                    env:
                      CATCH_FILE: v::catch_file
                    commands:
                      - ${JSON.stringify('echo caught > "$CATCH_FILE"')}
              - done: { return: "caught" }
`,
          'utf8'
        );

        const env = makeEnv({ CARGO_TARGET_DIR: SHARED_TARGET_DIR });
        const gen = spawnSync(process.execPath, [CLI_ENTRY, 'build', '--mode', 'file'], {
          cwd: dir,
          encoding: 'utf8',
          env,
          timeout: 60_000,
        });
        if (gen.status !== 0) {
          throw new Error(`fnet build --mode file failed (${runtime}/${name}):\n${gen.stdout}\n${gen.stderr}`);
        }
        if (isRust) {
          const cargo = spawnSync('cargo', ['build', '--bin', name], {
            cwd: path.join(dir, '.workspace', 'rust'),
            encoding: 'utf8',
            env: { ...env, RUSTFLAGS: '-Dwarnings' },
            timeout: 240_000,
          });
          if (cargo.status !== 0) {
            throw new Error(`cargo build failed (${name}):\n${cargo.stdout}\n${cargo.stderr}`);
          }
          const ext = IS_WIN ? '.exe' : '';
          return { dir, cmd: path.join(SHARED_TARGET_DIR, 'debug', `${name}${ext}`), prefixArgs: [] };
        }
        return { dir, cmd: process.execPath, prefixArgs: [path.join(dir, '.workspace', 'bun', 'src', 'cli', 'index.js')] };
      };

      const bunProj = buildProj('bun', 'mcp-elicit-bun');
      const rustProj = buildProj('rust', 'mcp-elicit-rs', { sessionIdle: 2 });

      // 1. Stdio parity across 2025-06-18, 2025-11-25, 2026-07-28 + seeded dialogues
      for (const ver of ['2025-06-18', '2025-11-25']) {
        const b = createStdioClient(bunProj.cmd, [...bunProj.prefixArgs, '--cli-mode', 'mcp', '--mcp-transport', 'stdio'], { cwd: bunProj.dir, env: secretEnv });
        const r = createStdioClient(rustProj.cmd, [...rustProj.prefixArgs, '--cli-mode', 'mcp', '--mcp-transport', 'stdio'], { cwd: rustProj.dir, env: secretEnv });
        try {
          for (const c of [b, r]) {
            c.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: ver, capabilities: { elicitation: { form: {} } }, clientInfo: { name: 't', version: '1.0' } } });
            await c.recv();
            c.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
          }

          // Seeded dialogues: accept, decline, cancel, misfit, validate refusal, multiselect
          const rng = makeRng(4602025);
          for (let i = 0; i < 8; i++) {
            const id = 100 + i;
            const kind = ['accept', 'decline', 'cancel', 'misfit', 'validate', 'multi'][Math.floor(rng() * 6)];
            const toolName = kind === 'validate' ? 'val_tool' : kind === 'multi' ? 'multi' : 'pick';
            b.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: toolName, arguments: {} } });
            r.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: toolName, arguments: {} } });
            let bMsg = await b.recv();
            let rMsg = await r.recv();
            expect(normalizeResult(rMsg.params)).toEqual(normalizeResult(bMsg.params));
            if (kind === 'validate') {
              b.send({ jsonrpc: '2.0', id: bMsg.id, result: { action: 'accept', content: { code: 'bad' } } });
              r.send({ jsonrpc: '2.0', id: rMsg.id, result: { action: 'accept', content: { code: 'bad' } } });
              bMsg = await b.recv();
              rMsg = await r.recv();
              expect(rMsg.params.message).toBe(bMsg.params.message);
              b.send({ jsonrpc: '2.0', id: bMsg.id, result: { action: 'accept', content: { code: 'ok' } } });
              r.send({ jsonrpc: '2.0', id: rMsg.id, result: { action: 'accept', content: { code: 'ok' } } });
            } else if (kind === 'accept') {
              b.send({ jsonrpc: '2.0', id: bMsg.id, result: { action: 'accept', content: { size: 'small' } } });
              r.send({ jsonrpc: '2.0', id: rMsg.id, result: { action: 'accept', content: { size: 'small' } } });
            } else if (kind === 'multi') {
              b.send({ jsonrpc: '2.0', id: bMsg.id, result: { action: 'accept', content: { tags: ['a', 'b'] } } });
              r.send({ jsonrpc: '2.0', id: rMsg.id, result: { action: 'accept', content: { tags: ['a', 'b'] } } });
            } else if (kind === 'misfit') {
              b.send({ jsonrpc: '2.0', id: bMsg.id, result: { action: 'accept', content: { size: 'huge' } } });
              r.send({ jsonrpc: '2.0', id: rMsg.id, result: { action: 'accept', content: { size: 'huge' } } });
            } else {
              b.send({ jsonrpc: '2.0', id: bMsg.id, result: { action: kind } });
              r.send({ jsonrpc: '2.0', id: rMsg.id, result: { action: kind } });
            }
            const bDone = await b.recv();
            const rDone = await r.recv();
            expect(rDone.result?.isError).toBe(bDone.result?.isError);
            if (kind === 'misfit') {
              expect(rDone.result?._meta?.['ai.flownet/error']?.code).toBe('PROMPT_INVALID');
              expect(rDone.result?.content?.[0]?.text).toBe(bDone.result?.content?.[0]?.text);
            } else {
              expect(normalizeResult(rDone)).toEqual(normalizeResult(bDone));
            }
          }

          // Cancel with custom reason (repeated to exercise on_cancelled / ct.cancelled() ordering) + omitted reason
          for (const reason of ['custom-stop-42', 'custom-stop-43', 'custom-stop-44', 'custom-stop-45', 'custom-stop-46', undefined]) {
            const id = reason ? 200 + Number(reason.slice(-2)) : 202;
            r.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'pick', arguments: {} } });
            const q = await r.recv();
            const cParams = { requestId: id };
            if (reason !== undefined) cParams.reason = reason;
            r.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: cParams });
            const cancelledNotif = await r.recv(2000);
            expect(cancelledNotif?.method).toBe('notifications/cancelled');
            expect(cancelledNotif?.params?.requestId).toBe(q.id);
            if (reason !== undefined) {
              expect(cancelledNotif?.params?.reason).toBe(reason);
            } else {
              expect(cancelledNotif?.params?.reason).toBeUndefined();
            }
            // No response emitted for the cancelled tools/call
            expect(await r.recv(300)).toBeNull();
          }

          // Concurrent asking calls (distinct tools so pairing is deterministic regardless of scheduling order)
          r.send({ jsonrpc: '2.0', id: 301, method: 'tools/call', params: { name: 'pick', arguments: {} } });
          r.send({ jsonrpc: '2.0', id: 302, method: 'tools/call', params: { name: 'multi', arguments: {} } });
          const cq1 = await r.recv();
          const cq2 = await r.recv();
          expect(cq1?.method).toBe('elicitation/create');
          expect(cq2?.method).toBe('elicitation/create');
          expect(cq1.id).not.toBe(cq2.id);
          const pickQ = cq1.params.message === 'Pick size?' ? cq1 : cq2;
          const multiQ = cq1.params.message === 'Tags?' ? cq1 : cq2;
          r.send({ jsonrpc: '2.0', id: multiQ.id, result: { action: 'accept', content: { tags: ['b'] } } });
          r.send({ jsonrpc: '2.0', id: pickQ.id, result: { action: 'accept', content: { size: 'small' } } });
          const cd1 = await r.recv();
          const cd2 = await r.recv();
          const byId = new Map([[cd1.id, cd1], [cd2.id, cd2]]);
          expect(JSON.parse(byId.get(301).result.content[0].text)).toEqual({ size: 'small' });
          expect(JSON.parse(byId.get(302).result.content[0].text)).toEqual({ tags: ['b'] });

          // Secret prompt type refused (PROMPT_NOT_ASKED) & interpolated secret redacted
          r.send({ jsonrpc: '2.0', id: 401, method: 'tools/call', params: { name: 'pw_tool', arguments: {} } });
          const pwRes = await r.recv();
          expect(pwRes.result?.isError).toBe(true);
          expect(pwRes.result?._meta?.['ai.flownet/error']?.code).toBe('PROMPT_NOT_ASKED');

          r.send({ jsonrpc: '2.0', id: 402, method: 'tools/call', params: { name: 'sec_tool', arguments: {} } });
          const sq = await r.recv();
          expect(JSON.stringify(sq)).not.toContain(secretVal);
          expect(sq.params.message).toContain('[secret tok]');
          r.send({ jsonrpc: '2.0', id: sq.id, result: { action: 'accept', content: { ans: secretVal } } });
          const sDone = await r.recv();
          expect(JSON.parse(sDone.result.content[0].text)).toEqual({ same: true, len: secretVal.length });

          // try:/catch: catching decline, cancel, and misfit must advance from Fallback? to After fallback? (not loop!)
          for (const firstReply of [{ action: 'decline' }, { action: 'cancel' }, { action: 'accept', content: { sx: 'bad' } }]) {
            const tid = 450;
            r.send({ jsonrpc: '2.0', id: tid, method: 'tools/call', params: { name: 'tryer', arguments: {} } });
            const qx = await r.recv();
            expect(qx?.params?.message).toBe('First try?');
            r.send({ jsonrpc: '2.0', id: qx.id, result: firstReply });
            const qy = await r.recv();
            expect(qy?.params?.message).toBe('Fallback?');
            r.send({ jsonrpc: '2.0', id: qy.id, result: { action: 'accept', content: { sy: 'fb' } } });
            const qn = await r.recv();
            expect(qn?.params?.message).toBe('After fallback?');
            r.send({ jsonrpc: '2.0', id: qn.id, result: { action: 'accept', content: { sn: 'done' } } });
            const td = await r.recv();
            expect(JSON.parse(td.result.content[0].text)).toEqual({ caught: true, y: { sy: 'fb' }, n: { sn: 'done' } });
          }

          // 2025 client JSON-RPC error and invalid action return isError tool results (not -32603)
          r.send({ jsonrpc: '2.0', id: 460, method: 'tools/call', params: { name: 'pick', arguments: {} } });
          const eq = await r.recv();
          r.send({ jsonrpc: '2.0', id: eq.id, error: { code: -32603, message: 'client broke' } });
          const eDone = await r.recv();
          expect(eDone.result?.isError).toBe(true);
          expect(eDone.result?.content?.[0]?.text).toBe("Fulfilling input required by 'tools/call' failed: client broke");

          r.send({ jsonrpc: '2.0', id: 461, method: 'tools/call', params: { name: 'pick', arguments: {} } });
          const aq = await r.recv();
          r.send({ jsonrpc: '2.0', id: aq.id, result: { action: 'maybe' } });
          const aDone = await r.recv();
          expect(aDone.result?.isError).toBe(true);
          expect(aDone.result?.content?.[0]?.text).toContain('Fulfilling input required');
        } finally {
          await b.close();
          await r.close();
        }
      }

      // 2. 2025 no_cap ({} and { elicitation: { url: {} } }) stdio parity
      for (const caps of [{}, { elicitation: { url: {} } }]) {
        const b = createStdioClient(bunProj.cmd, [...bunProj.prefixArgs, '--cli-mode', 'mcp', '--mcp-transport', 'stdio'], { cwd: bunProj.dir, env: secretEnv });
        const r = createStdioClient(rustProj.cmd, [...rustProj.prefixArgs, '--cli-mode', 'mcp', '--mcp-transport', 'stdio'], { cwd: rustProj.dir, env: secretEnv });
        try {
          for (const c of [b, r]) {
            c.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: caps, clientInfo: { name: 't', version: '1.0' } } });
            await c.recv();
            c.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
            c.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'pick', arguments: {} } });
          }
          expect(normalizeResult(await r.recv())).toEqual(normalizeResult(await b.recv()));
        } finally {
          await b.close();
          await r.close();
        }
      }

      // 3. 2026-07-28 stdio parity
      {
        const b = createStdioClient(bunProj.cmd, [...bunProj.prefixArgs, '--cli-mode', 'mcp', '--mcp-transport', 'stdio'], { cwd: bunProj.dir, env: secretEnv });
        const r = createStdioClient(rustProj.cmd, [...rustProj.prefixArgs, '--cli-mode', 'mcp', '--mcp-transport', 'stdio'], { cwd: rustProj.dir, env: secretEnv });
        try {
          const meta = META_2026();
          b.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { _meta: meta, name: 'pick', arguments: {} } });
          r.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { _meta: meta, name: 'pick', arguments: {} } });
          const b1 = await b.recv();
          const r1 = await r.recv();
          expect(normalizeResult(r1)).toEqual(normalizeResult(b1));
          b.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { _meta: meta, name: 'pick', arguments: {}, requestState: b1.result.requestState, inputResponses: { q0: { action: 'accept', content: { size: 'large' } } } } });
          r.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { _meta: meta, name: 'pick', arguments: {}, requestState: r1.result.requestState, inputResponses: { q0: { action: 'accept', content: { size: 'large' } } } } });
          expect(normalizeResult(await r.recv())).toEqual(normalizeResult(await b.recv()));
        } finally {
          await b.close();
          await r.close();
        }
      }

      // 4. Parallel shell child cleanup on question & stdio close (Unix)
      if (!IS_WIN) {
        const pidFile1 = path.join(rustProj.dir, 'pid-ask.txt');
        const r1 = createStdioClient(rustProj.cmd, [...rustProj.prefixArgs, '--cli-mode', 'mcp', '--mcp-transport', 'stdio'], { cwd: rustProj.dir, env: secretEnv });
        try {
          r1.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: { elicitation: { form: {} } }, clientInfo: { name: 't', version: '1.0' } } });
          await r1.recv();
          r1.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
          r1.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'par_shell', arguments: { pid_file: pidFile1 } } });
          const q = await r1.recv();
          expect(q?.method).toBe('elicitation/create');
          if (fs.existsSync(pidFile1)) {
            const childPid = Number(fs.readFileSync(pidFile1, 'utf8').trim());
            expect(await waitPidDead(childPid, 5000)).toBe(true);
          }
        } finally {
          await r1.close();
        }

        // 4b. Zero-clock TERM-trap barrier checks (exact TERM count = 1, no double TERM, no 250ms cut)
        // Check A: question + TERM trap barrier
        {
          const pidFile = path.join(rustProj.dir, 'trap-a-pid.txt');
          const trapFile = path.join(rustProj.dir, 'trap-a.log');
          const goFile = path.join(rustProj.dir, 'trap-a.go');
          const doneFile = path.join(rustProj.dir, 'trap-a.done');
          const rA = createStdioClient(rustProj.cmd, [...rustProj.prefixArgs, '--cli-mode', 'mcp', '--mcp-transport', 'stdio'], { cwd: rustProj.dir, env: secretEnv });
          try {
            rA.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: { elicitation: { form: {} } }, clientInfo: { name: 't', version: '1.0' } } });
            await rA.recv();
            rA.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
            rA.send({ jsonrpc: '2.0', id: 901, method: 'tools/call', params: { name: 'par_trap', arguments: { pid_file: pidFile, trap_file: trapFile, go_file: goFile, done_file: doneFile } } });
            const q = await rA.recv();
            expect(q?.method).toBe('elicitation/create');
            expect(q?.params?.message).toBe('Hold?');
            expect(fs.existsSync(pidFile)).toBe(true);
            expect(fs.existsSync(doneFile)).toBe(false);
            expect(await waitFileNonEmpty(trapFile, 5000)).toBe(true);
            expect(fs.existsSync(doneFile)).toBe(false);
            fs.writeFileSync(goFile, 'go\n', 'utf8');
            expect(await waitFileNonEmpty(doneFile, 5000)).toBe(true);
            const lines = fs.readFileSync(trapFile, 'utf8').split(/\r?\n/).filter(Boolean);
            expect(lines).toEqual(['TERM']);
            const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
            expect(await waitPidDead(pid, 5000)).toBe(true);
          } finally {
            await rA.close();
          }
        }

        // Check B: client notifications/cancelled + TERM trap barrier
        {
          const pidFile = path.join(rustProj.dir, 'trap-b-pid.txt');
          const trapFile = path.join(rustProj.dir, 'trap-b.log');
          const goFile = path.join(rustProj.dir, 'trap-b.go');
          const doneFile = path.join(rustProj.dir, 'trap-b.done');
          const rB = createStdioClient(rustProj.cmd, [...rustProj.prefixArgs, '--cli-mode', 'mcp', '--mcp-transport', 'stdio'], { cwd: rustProj.dir, env: secretEnv });
          try {
            rB.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: { elicitation: { form: {} } }, clientInfo: { name: 't', version: '1.0' } } });
            await rB.recv();
            rB.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
            rB.send({ jsonrpc: '2.0', id: 902, method: 'tools/call', params: { name: 'trap_only', arguments: { pid_file: pidFile, trap_file: trapFile, go_file: goFile, done_file: doneFile } } });
            expect(await waitFileNonEmpty(pidFile, 5000)).toBe(true);
            rB.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 902, reason: 'stop trap' } });
            expect(await waitFileNonEmpty(trapFile, 5000)).toBe(true);
            expect(fs.existsSync(doneFile)).toBe(false);
            fs.writeFileSync(goFile, 'go\n', 'utf8');
            expect(await waitFileNonEmpty(doneFile, 5000)).toBe(true);
            const lines = fs.readFileSync(trapFile, 'utf8').split(/\r?\n/).filter(Boolean);
            expect(lines).toEqual(['TERM']);
            const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
            expect(await waitPidDead(pid, 5000)).toBe(true);
          } finally {
            await rB.close();
          }
        }

        // Check C: client closes stdin right after question + TERM trap barrier
        {
          const pidFile = path.join(rustProj.dir, 'trap-c-pid.txt');
          const trapFile = path.join(rustProj.dir, 'trap-c.log');
          const goFile = path.join(rustProj.dir, 'trap-c.go');
          const doneFile = path.join(rustProj.dir, 'trap-c.done');
          const rC = createStdioClient(rustProj.cmd, [...rustProj.prefixArgs, '--cli-mode', 'mcp', '--mcp-transport', 'stdio'], { cwd: rustProj.dir, env: secretEnv });
          try {
            rC.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: { elicitation: { form: {} } }, clientInfo: { name: 't', version: '1.0' } } });
            await rC.recv();
            rC.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
            rC.send({ jsonrpc: '2.0', id: 903, method: 'tools/call', params: { name: 'par_trap', arguments: { pid_file: pidFile, trap_file: trapFile, go_file: goFile, done_file: doneFile } } });
            const q = await rC.recv();
            expect(q?.method).toBe('elicitation/create');
            expect(q?.params?.message).toBe('Hold?');
            expect(fs.existsSync(pidFile)).toBe(true);
            expect(fs.existsSync(doneFile)).toBe(false);
            rC.proc.stdin.end();
            expect(await waitFileNonEmpty(trapFile, 5000)).toBe(true);
            expect(fs.existsSync(doneFile)).toBe(false);
            fs.writeFileSync(goFile, 'go\n', 'utf8');
            await rC.close();
            expect(await waitFileNonEmpty(doneFile, 5000)).toBe(true);
            const lines = fs.readFileSync(trapFile, 'utf8').split(/\r?\n/).filter(Boolean);
            expect(lines).toEqual(['TERM']);
            const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
            expect(await waitPidDead(pid, 5000)).toBe(true);
          } finally {
            await rC.close();
          }
        }

        // Check D: try:/except: around question does NOT execute except: when parked/aborted
        {
          const catchFile = path.join(rustProj.dir, 'try-side-effect.caught');
          const rTry = createStdioClient(rustProj.cmd, [...rustProj.prefixArgs, '--cli-mode', 'mcp', '--mcp-transport', 'stdio'], { cwd: rustProj.dir, env: secretEnv });
          try {
            rTry.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: { elicitation: { form: {} } }, clientInfo: { name: 't', version: '1.0' } } });
            await rTry.recv();
            rTry.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
            rTry.send({ jsonrpc: '2.0', id: 904, method: 'tools/call', params: { name: 'try_side_effect', arguments: { catch_file: catchFile } } });
            const q = await rTry.recv();
            expect(q?.method).toBe('elicitation/create');
            expect(q?.params?.message).toBe('Try side effect?');
          } finally {
            await rTry.close();
          }
          expect(fs.existsSync(catchFile)).toBe(false);
        }
      }

      // 5. HTTP parity (2026-07-28 + 2025 batch + SSE drop resume + DELETE + idle timeout)
      const bunSrv = await startHttpServer(bunProj.cmd, [...bunProj.prefixArgs, '--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0'], { cwd: bunProj.dir, env: secretEnv });
      const rustSrv = await startHttpServer(rustProj.cmd, [...rustProj.prefixArgs, '--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0'], { cwd: rustProj.dir, env: secretEnv });
      try {
        const bPost = buildPost2026(bunSrv.url);
        const rPost = buildPost2026(rustSrv.url);
        const meta = META_2026();

        // 2026-07-28 round-trip, no_cap (-32021), corrupt/foreign/mismatched-args requestState (-32602), missing/extra keys
        const b1 = await bPost({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { _meta: meta, name: 'pick', arguments: { a: 1, b: 2 } } });
        const r1 = await rPost({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { _meta: meta, name: 'pick', arguments: { a: 1, b: 2 } } });
        expect(r1.status).toBe(200);
        expect(normalizeResult(r1.json)).toEqual(normalizeResult(b1.json));

        // Same args with reordered keys -> OK!
        const rOk = await rPost({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { _meta: meta, name: 'pick', arguments: { b: 2, a: 1 }, requestState: r1.json.result.requestState, inputResponses: { q0: { action: 'accept', content: { size: 'small' } }, q9: { action: 'accept', content: {} } } } });
        expect(rOk.json.result?.resultType).toBe('complete');
        expect(JSON.parse(rOk.json.result.content[0].text)).toEqual({ size: 'small' });

        // Corrupt state -> -32602 without echoing state
        const badTok = 'tampered-secret-state-token';
        const rCorrupt = await rPost({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { _meta: meta, name: 'pick', arguments: { a: 1, b: 2 }, requestState: badTok, inputResponses: { q0: { action: 'accept', content: { size: 'small' } } } } });
        expect(rCorrupt.json.error?.code).toBe(-32602);
        expect(JSON.stringify(rCorrupt.json)).not.toContain(badTok);

        // Foreign tool state -> -32602
        const rForeign = await rPost({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { _meta: meta, name: 'two', arguments: { a: 1, b: 2 }, requestState: r1.json.result.requestState, inputResponses: { q0: { action: 'accept', content: { size: 'small' } } } } });
        expect(rForeign.json.error?.code).toBe(-32602);

        // Mismatched args -> -32602
        const rMismatch = await rPost({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { _meta: meta, name: 'pick', arguments: { a: 99, b: 2 }, requestState: r1.json.result.requestState, inputResponses: { q0: { action: 'accept', content: { size: 'small' } } } } });
        expect(rMismatch.json.error?.code).toBe(-32602);

        // Missing / wrong key / omitted -> re-asks input_required
        for (const extra of [{ inputResponses: { q5: { action: 'accept', content: { size: 'small' } } } }, { inputResponses: {} }, {}]) {
          const rr = await rPost({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { _meta: meta, name: 'pick', arguments: { a: 1, b: 2 }, requestState: r1.json.result.requestState, ...extra } });
          expect(rr.json.result?.resultType).toBe('input_required');
          expect(Object.keys(rr.json.result.inputRequests)).toEqual(['q0']);
        }

        // 2026 no_cap ({} and { elicitation: { url: {} } }) -> 400 -32021
        for (const caps of [{}, { elicitation: { url: {} } }]) {
          const rNoCap = await rPost({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { _meta: META_2026(caps), name: 'pick', arguments: {} } });
          expect(rNoCap.status).toBe(400);
          expect(rNoCap.json.error?.code).toBe(-32021);
          expect(rNoCap.json.error?.data?.requiredCapabilities).toEqual({ elicitation: { form: {} } });
        }

        // 2026 non-object inputResponses ("str", null) re-ask input_required
        for (const nonObj of ['str', null]) {
          const rr = await rPost({ jsonrpc: '2.0', id: 71, method: 'tools/call', params: { _meta: meta, name: 'pick', arguments: { a: 1, b: 2 }, requestState: r1.json.result.requestState, inputResponses: { q0: nonObj } } });
          expect(rr.json.result?.resultType).toBe('input_required');
          expect(Object.keys(rr.json.result.inputRequests)).toEqual(['q0']);
        }

        // 2026 try:/catch: catching decline, cancel, and misfit must advance cleanly (no loop!)
        for (const firstReply of [{ action: 'decline' }, { action: 'cancel' }, { action: 'accept', content: { sx: 'bad' } }]) {
          const t0 = await rPost({ jsonrpc: '2.0', id: 72, method: 'tools/call', params: { _meta: meta, name: 'tryer', arguments: {} } });
          expect(t0.json.result?.inputRequests?.q0?.params?.message).toBe('First try?');
          const t1 = await rPost({ jsonrpc: '2.0', id: 73, method: 'tools/call', params: { _meta: meta, name: 'tryer', arguments: {}, requestState: t0.json.result.requestState, inputResponses: { q0: firstReply } } });
          expect(t1.json.result?.inputRequests?.q1?.params?.message).toBe('Fallback?');
          const t2 = await rPost({ jsonrpc: '2.0', id: 74, method: 'tools/call', params: { _meta: meta, name: 'tryer', arguments: {}, requestState: t1.json.result.requestState, inputResponses: { q1: { action: 'accept', content: { sy: 'fb' } } } } });
          expect(t2.json.result?.inputRequests?.q2?.params?.message).toBe('After fallback?');
          const t3 = await rPost({ jsonrpc: '2.0', id: 75, method: 'tools/call', params: { _meta: meta, name: 'tryer', arguments: {}, requestState: t2.json.result.requestState, inputResponses: { q2: { action: 'accept', content: { sn: 'done' } } } } });
          expect(JSON.parse(t3.json.result.content[0].text)).toEqual({ caught: true, y: { sy: 'fb' }, n: { sn: 'done' } });
        }

        // 2026 secret redaction in BOTH message AND requestState
        const rSec = await rPost({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { _meta: meta, name: 'sec_tool', arguments: {} } });
        expect(JSON.stringify(rSec.json)).not.toContain(secretVal);
        const rsPayload = rSec.json.result.requestState;
        expect(Buffer.from(rsPayload, 'base64url').toString('utf8')).not.toContain(secretVal);

        // 2025 HTTP batch containing an asking call must NOT hang and returns isError for that item
        const bSid = await openSession2025(rustSrv.url, '2025-11-25');
        const batchRes = await fetch(rustSrv.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': bSid },
          body: JSON.stringify([
            { jsonrpc: '2.0', id: 50, method: 'tools/call', params: { name: 'pick', arguments: {} } },
            { jsonrpc: '2.0', id: 51, method: 'tools/call', params: { name: 'ping_tool', arguments: {} } },
          ]),
        });
        expect(batchRes.status).toBe(200);
        const batchEvents = parseSseFrames(await batchRes.text()).map((e) => e.data).filter(Boolean);
        const askItem = batchEvents.find((m) => m.id === 50);
        const pingItem = batchEvents.find((m) => m.id === 51);
        expect(askItem?.result?.isError).toBe(true);
        expect(askItem?.result?.content?.[0]?.text).toContain('batch');
        expect(JSON.parse(pingItem?.result?.content?.[0]?.text)).toBe('pong');
        await fetch(rustSrv.url, { method: 'DELETE', headers: { 'mcp-session-id': bSid } });

        // 2025-11-25 HTTP SSE drop while question is open -> resume with GET + Last-Event-ID -> answer -> get result!
        const rSid = await openSession2025(rustSrv.url, '2025-11-25');
        const callCtrl = new AbortController();
        const callRes = await fetch(rustSrv.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': rSid },
          body: JSON.stringify({ jsonrpc: '2.0', id: 60, method: 'tools/call', params: { name: 'pick', arguments: {} } }),
          signal: callCtrl.signal,
        });
        const sse1 = buildSseReader(callRes);
        const ev1 = await sse1.readNextEvent(5000);
        // Either priming event (data === null, id set) or elicitation/create with id set
        const lastId = ev1?.id;
        expect(lastId).toBeTruthy();
        callCtrl.abort();
        await sse1.cancel();
        // Resume with GET + Last-Event-ID
        const getRes = await fetch(rustSrv.url, {
          method: 'GET',
          headers: { accept: 'text/event-stream', 'mcp-session-id': rSid, 'last-event-id': lastId },
        });
        expect(getRes.status).toBe(200);
        const sse2 = buildSseReader(getRes);
        let elicitEv = ev1?.data?.method === 'elicitation/create' ? ev1 : null;
        if (!elicitEv) {
          for (let tries = 0; tries < 5 && !elicitEv; tries++) {
            const ev = await sse2.readNextEvent(5000);
            if (ev?.data?.method === 'elicitation/create') elicitEv = ev;
          }
        }
        expect(elicitEv?.data?.method).toBe('elicitation/create');
        const replyRes = await fetch(rustSrv.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': rSid },
          body: JSON.stringify({ jsonrpc: '2.0', id: elicitEv.data.id, result: { action: 'accept', content: { size: 'large' } } }),
        });
        expect(replyRes.status).toBe(202);
        let finalEv = null;
        for (let tries = 0; tries < 5 && !finalEv; tries++) {
          const ev = await sse2.readNextEvent(5000);
          if (ev?.data?.id === 60) finalEv = ev;
        }
        expect(JSON.parse(finalEv.data.result.content[0].text)).toEqual({ size: 'large' });
        await sse2.cancel();
        await fetch(rustSrv.url, { method: 'DELETE', headers: { 'mcp-session-id': rSid } });

        // Verify Bun 2025-11-25 HTTP does not emit an SSE event id on the elicitation frame
        // (Rust supports full GET + Last-Event-ID resume out of the box via LocalSessionManager).
        const bunSid = await openSession2025(bunSrv.url, '2025-11-25');
        const bCallCtrl = new AbortController();
        const bCallRes = await fetch(bunSrv.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': bunSid },
          body: JSON.stringify({ jsonrpc: '2.0', id: 61, method: 'tools/call', params: { name: 'pick', arguments: {} } }),
          signal: bCallCtrl.signal,
        });
        const bSse1 = buildSseReader(bCallRes);
        const bEv1 = await bSse1.readNextEvent(5000);
        bCallCtrl.abort();
        await bSse1.cancel();
        expect(Boolean(bEv1?.id)).toBe(false);
        await fetch(bunSrv.url, { method: 'DELETE', headers: { 'mcp-session-id': bunSid } });

        // Open a separate 2025 session early so its 2s idle timer elapses while running the checks below
        const idleSid = await openSession2025(rustSrv.url, '2025-11-25');
        const idleStart = Date.now();

        // 2025 HTTP DELETE ends open session (with an active elicitation) and leaves no leaked child programs
        if (!IS_WIN) {
          const delSid = await openSession2025(rustSrv.url, '2025-11-25');
          const pidFileDel = path.join(rustProj.dir, 'pid-del.txt');
          const delRes = await fetch(rustSrv.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': delSid },
            body: JSON.stringify({ jsonrpc: '2.0', id: 65, method: 'tools/call', params: { name: 'par_shell', arguments: { pid_file: pidFileDel } } }),
          });
          const delSse = buildSseReader(delRes);
          let delElicit = null;
          for (let tries = 0; tries < 5 && !delElicit; tries++) {
            const ev = await delSse.readNextEvent(5000);
            if (ev?.data?.method === 'elicitation/create') delElicit = ev;
          }
          expect(delElicit?.data?.method).toBe('elicitation/create');
          const delResp = await fetch(rustSrv.url, { method: 'DELETE', headers: { 'mcp-session-id': delSid } });
          expect([200, 202]).toContain(delResp.status);
          await delSse.cancel();
          const afterDel = await fetch(rustSrv.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': delSid },
            body: JSON.stringify({ jsonrpc: '2.0', id: 66, method: 'ping' }),
          });
          expect(afterDel.status).toBe(404);
          if (fs.existsSync(pidFileDel)) {
            const delPid = Number(fs.readFileSync(pidFileDel, 'utf8').trim());
            expect(await waitPidDead(delPid, 5000)).toBe(true);
          }
        }

        // 2026-07-28 HTTP seeded dialogue parity (accept, decline, cancel, misfit, validate, multi-round, multiselect)
        const rng26 = makeRng(4602026);
        for (let i = 0; i < 20; i++) {
          const id = 800 + i;
          const kind = ['accept', 'decline', 'cancel', 'misfit', 'validate', 'two', 'multi'][Math.floor(rng26() * 7)];
          const toolName = kind === 'validate' ? 'val_tool' : kind === 'two' ? 'two' : kind === 'multi' ? 'multi' : 'pick';
          const bStart = await bPost({ jsonrpc: '2.0', id, method: 'tools/call', params: { _meta: meta, name: toolName, arguments: {} } });
          const rStart = await rPost({ jsonrpc: '2.0', id, method: 'tools/call', params: { _meta: meta, name: toolName, arguments: {} } });
          expect(normalizeResult(rStart.json)).toEqual(normalizeResult(bStart.json));
          let bRs = bStart.json.result.requestState;
          let rRs = rStart.json.result.requestState;
          if (kind === 'validate') {
            const bBad = await bPost({ jsonrpc: '2.0', id, method: 'tools/call', params: { _meta: meta, name: toolName, arguments: {}, requestState: bRs, inputResponses: { q0: { action: 'accept', content: { code: 'nope' } } } } });
            const rBad = await rPost({ jsonrpc: '2.0', id, method: 'tools/call', params: { _meta: meta, name: toolName, arguments: {}, requestState: rRs, inputResponses: { q0: { action: 'accept', content: { code: 'nope' } } } } });
            expect(normalizeResult(rBad.json)).toEqual(normalizeResult(bBad.json));
            const bOk = await bPost({ jsonrpc: '2.0', id, method: 'tools/call', params: { _meta: meta, name: toolName, arguments: {}, requestState: bBad.json.result.requestState, inputResponses: { q0: { action: 'accept', content: { code: 'ok' } } } } });
            const rOk2 = await rPost({ jsonrpc: '2.0', id, method: 'tools/call', params: { _meta: meta, name: toolName, arguments: {}, requestState: rBad.json.result.requestState, inputResponses: { q0: { action: 'accept', content: { code: 'ok' } } } } });
            expect(normalizeResult(rOk2.json)).toEqual(normalizeResult(bOk.json));
          } else if (kind === 'two') {
            const bMid = await bPost({ jsonrpc: '2.0', id, method: 'tools/call', params: { _meta: meta, name: toolName, arguments: {}, requestState: bRs, inputResponses: { q0: { action: 'accept', content: { x: 'alpha' } } } } });
            const rMid = await rPost({ jsonrpc: '2.0', id, method: 'tools/call', params: { _meta: meta, name: toolName, arguments: {}, requestState: rRs, inputResponses: { q0: { action: 'accept', content: { x: 'alpha' } } } } });
            expect(normalizeResult(rMid.json)).toEqual(normalizeResult(bMid.json));
            const bEnd = await bPost({ jsonrpc: '2.0', id, method: 'tools/call', params: { _meta: meta, name: toolName, arguments: {}, requestState: bMid.json.result.requestState, inputResponses: { q1: { action: 'accept', content: { y: 'beta' } } } } });
            const rEnd = await rPost({ jsonrpc: '2.0', id, method: 'tools/call', params: { _meta: meta, name: toolName, arguments: {}, requestState: rMid.json.result.requestState, inputResponses: { q1: { action: 'accept', content: { y: 'beta' } } } } });
            expect(normalizeResult(rEnd.json)).toEqual(normalizeResult(bEnd.json));
          } else {
            const resp = kind === 'accept'
              ? { action: 'accept', content: { size: 'small' } }
              : kind === 'multi'
                ? { action: 'accept', content: { tags: ['a'] } }
                : kind === 'misfit'
                  ? { action: 'accept', content: { size: 'huge' } }
                  : { action: kind };
            const bEnd = await bPost({ jsonrpc: '2.0', id, method: 'tools/call', params: { _meta: meta, name: toolName, arguments: {}, requestState: bRs, inputResponses: { q0: resp } } });
            const rEnd = await rPost({ jsonrpc: '2.0', id, method: 'tools/call', params: { _meta: meta, name: toolName, arguments: {}, requestState: rRs, inputResponses: { q0: resp } } });
            if (kind === 'misfit') {
              expect(rEnd.json.result?.isError).toBe(true);
              expect(rEnd.json.result?._meta?.['ai.flownet/error']?.code).toBe('PROMPT_INVALID');
              expect(rEnd.json.result?.content?.[0]?.text).toBe(bEnd.json.result?.content?.[0]?.text);
            } else {
              expect(normalizeResult(rEnd.json)).toEqual(normalizeResult(bEnd.json));
            }
          }
        }

        // 2025 HTTP session idle timeout (session_idle: 2s) ends disconnected session
        const idleTarget = idleStart + 3200;
        while (Date.now() < idleTarget) {
          await new Promise((r) => setTimeout(r, Math.min(200, idleTarget - Date.now())));
        }
        const afterIdle = await fetch(rustSrv.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': idleSid },
          body: JSON.stringify({ jsonrpc: '2.0', id: 70, method: 'ping' }),
        });
        expect(afterIdle.status).toBe(404);
      } finally {
        await bunSrv.stop();
        await rustSrv.stop();
      }
    }, 300_000);

    test('single project tool (including alongside resource:) elicits on 2025-11-25 and 2026-07-28 (accept & decline)', async () => {
      const env = makeEnv({ CARGO_TARGET_DIR: SHARED_TARGET_DIR });

      // 1. Pure single-tool project (no tool:, no input:/output: schema, no resource:) compiles cleanly with -Dwarnings
      const pureDir = makeTempDir('fnet-mcp-elicit-pure-single-');
      fs.writeFileSync(
        path.join(pureDir, 'fnet.yml'),
        `name: mcp-elicit-pure-single
features:
  s::runtime.type: rust
  cli:
    mcp:
      enabled: true
flows:
  main:
    steps:
      - q:
          prompt:
            type: input
            name: x
            message: "X?"
          result: out
      - r: { return: "v::out" }
`,
        'utf8'
      );
      const pureGen = spawnSync(process.execPath, [CLI_ENTRY, 'build', '--mode', 'file'], {
        cwd: pureDir,
        encoding: 'utf8',
        env,
        timeout: 60_000,
      });
      if (pureGen.status !== 0) {
        throw new Error(`fnet build --mode file failed (pure-single):\n${pureGen.stdout}\n${pureGen.stderr}`);
      }
      const pureCheck = spawnSync('cargo', ['check', '--bin', 'mcp-elicit-pure-single'], {
        cwd: path.join(pureDir, '.workspace', 'rust'),
        encoding: 'utf8',
        env: { ...env, RUSTFLAGS: '-Dwarnings' },
        timeout: 240_000,
      });
      if (pureCheck.status !== 0) {
        throw new Error(`cargo check failed (pure-single):\n${pureCheck.stdout}\n${pureCheck.stderr}`);
      }

      // 2. Twin Bun + Rust single-tool projects WITH a resource: flow (no tool: trigger)
      const buildSingleWithRes = (runtime, name) => {
        const dir = makeTempDir(`fnet-mcp-elicit-single-${runtime}-${name}-`);
        const isRust = runtime === 'rust';
        const rustProfile = isRust ? '  profile: debug\n' : '';
        fs.writeFileSync(
          path.join(dir, 'fnet.yml'),
          `name: ${name}
features:
  s::runtime.type: ${runtime}
${rustProfile}  cli:
    mcp:
      enabled: true
flows:
  main:
    steps:
      - q:
          prompt:
            type: input
            name: x
            message: "X?"
          result: out
      - r: { return: "v::out" }
  info:
    resource:
      uri: demo://info
      description: Static info resource.
    steps:
      - r: { return: "static-info" }
`,
          'utf8'
        );
        const gen = spawnSync(process.execPath, [CLI_ENTRY, 'build', '--mode', 'file'], {
          cwd: dir,
          encoding: 'utf8',
          env,
          timeout: 60_000,
        });
        if (gen.status !== 0) {
          throw new Error(`fnet build --mode file failed (${runtime}/${name}):\n${gen.stdout}\n${gen.stderr}`);
        }
        if (isRust) {
          const cargo = spawnSync('cargo', ['build', '--bin', name], {
            cwd: path.join(dir, '.workspace', 'rust'),
            encoding: 'utf8',
            env: { ...env, RUSTFLAGS: '-Dwarnings' },
            timeout: 240_000,
          });
          if (cargo.status !== 0) {
            throw new Error(`cargo build failed (${name}):\n${cargo.stdout}\n${cargo.stderr}`);
          }
          const ext = IS_WIN ? '.exe' : '';
          return { dir, cmd: path.join(SHARED_TARGET_DIR, 'debug', `${name}${ext}`), prefixArgs: [] };
        }
        return { dir, cmd: process.execPath, prefixArgs: [path.join(dir, '.workspace', 'bun', 'src', 'cli', 'index.js')] };
      };

      const toolName = 'mcp-elicit-single-res';
      const bunSingle = buildSingleWithRes('bun', toolName);
      const rustSingle = buildSingleWithRes('rust', toolName);

      // 2025-11-25 stdio: single tool card matches, accept & decline match, resource reads cleanly
      const bStdio = createStdioClient(bunSingle.cmd, [...bunSingle.prefixArgs, '--cli-mode', 'mcp', '--mcp-transport', 'stdio'], { cwd: bunSingle.dir, env });
      const rStdio = createStdioClient(rustSingle.cmd, [...rustSingle.prefixArgs, '--cli-mode', 'mcp', '--mcp-transport', 'stdio'], { cwd: rustSingle.dir, env });
      try {
        for (const c of [bStdio, rStdio]) {
          c.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: { elicitation: { form: {} } }, clientInfo: { name: 't', version: '1.0' } } });
          await c.recv();
          c.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        }
        bStdio.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
        rStdio.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
        const bTools = (await bStdio.recv()).result.tools;
        const rTools = (await rStdio.recv()).result.tools;
        expect(rTools.map((t) => ({ name: t.name, inputSchema: t.inputSchema }))).toEqual(
          bTools.map((t) => ({ name: t.name, inputSchema: t.inputSchema }))
        );
        expect(rTools).toHaveLength(1);
        expect(rTools[0].name).toBe(toolName);

        // accept
        bStdio.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: toolName, arguments: {} } });
        rStdio.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: toolName, arguments: {} } });
        const bq1 = await bStdio.recv();
        const rq1 = await rStdio.recv();
        expect(normalizeResult(rq1.params)).toEqual(normalizeResult(bq1.params));
        bStdio.send({ jsonrpc: '2.0', id: bq1.id, result: { action: 'accept', content: { x: 'hello' } } });
        rStdio.send({ jsonrpc: '2.0', id: rq1.id, result: { action: 'accept', content: { x: 'hello' } } });
        expect(normalizeResult(await rStdio.recv())).toEqual(normalizeResult(await bStdio.recv()));

        // decline
        bStdio.send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: toolName, arguments: {} } });
        rStdio.send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: toolName, arguments: {} } });
        const bq2 = await bStdio.recv();
        const rq2 = await rStdio.recv();
        bStdio.send({ jsonrpc: '2.0', id: bq2.id, result: { action: 'decline' } });
        rStdio.send({ jsonrpc: '2.0', id: rq2.id, result: { action: 'decline' } });
        const bDec = await bStdio.recv();
        const rDec = await rStdio.recv();
        expect(normalizeResult(rDec)).toEqual(normalizeResult(bDec));
        expect(rDec.result?.isError).toBe(true);
        expect(rDec.result?._meta?.['ai.flownet/error']?.code).toBe('PROMPT_CANCELLED');

        // resource read works alongside single eliciting tool
        bStdio.send({ jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'demo://info' } });
        rStdio.send({ jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'demo://info' } });
        const bRes = await bStdio.recv();
        const rRes = await rStdio.recv();
        expect(rRes.result?.contents?.[0]?.text).toBe('static-info');
        expect(rRes.result?.contents?.[0]?.text).toBe(bRes.result?.contents?.[0]?.text);
      } finally {
        await bStdio.close();
        await rStdio.close();
      }

      // HTTP: 2025-11-25 (accept & decline) + 2026-07-28 (accept & decline)
      const bunSrv = await startHttpServer(bunSingle.cmd, [...bunSingle.prefixArgs, '--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0'], { cwd: bunSingle.dir, env });
      const rustSrv = await startHttpServer(rustSingle.cmd, [...rustSingle.prefixArgs, '--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0'], { cwd: rustSingle.dir, env });
      try {
        // 2025-11-25 HTTP
        const bSid = await openSession2025(bunSrv.url, '2025-11-25');
        const rSid = await openSession2025(rustSrv.url, '2025-11-25');
        for (const [id, reply, expectedCode] of [
          [10, { action: 'accept', content: { x: 'http-25' } }, null],
          [11, { action: 'decline' }, 'PROMPT_CANCELLED'],
        ]) {
          const bCall = await fetch(bunSrv.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': bSid },
            body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: toolName, arguments: {} } }),
          });
          const rCall = await fetch(rustSrv.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': rSid },
            body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: toolName, arguments: {} } }),
          });
          const bSse = buildSseReader(bCall);
          const rSse = buildSseReader(rCall);
          const bEv = await bSse.readNextEvent(5000);
          let rEv = await rSse.readNextEvent(5000);
          for (let tries = 0; tries < 5 && rEv?.data?.method !== 'elicitation/create'; tries++) {
            rEv = await rSse.readNextEvent(5000);
          }
          expect(rEv?.data?.method).toBe('elicitation/create');
          await fetch(bunSrv.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': bSid },
            body: JSON.stringify({ jsonrpc: '2.0', id: bEv.data.id, result: reply }),
          });
          await fetch(rustSrv.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': rSid },
            body: JSON.stringify({ jsonrpc: '2.0', id: rEv.data.id, result: reply }),
          });
          const bDone = await bSse.readNextEvent(5000);
          const rDone = await rSse.readNextEvent(5000);
          expect(normalizeResult(rDone.data)).toEqual(normalizeResult(bDone.data));
          if (expectedCode) {
            expect(rDone.data.result?.isError).toBe(true);
            expect(rDone.data.result?._meta?.['ai.flownet/error']?.code).toBe(expectedCode);
          } else {
            expect(JSON.parse(rDone.data.result.content[0].text)).toEqual({ x: 'http-25' });
          }
          await bSse.cancel();
          await rSse.cancel();
        }
        await fetch(bunSrv.url, { method: 'DELETE', headers: { 'mcp-session-id': bSid } });
        await fetch(rustSrv.url, { method: 'DELETE', headers: { 'mcp-session-id': rSid } });

        // 2026-07-28 HTTP
        const bPost = buildPost2026(bunSrv.url);
        const rPost = buildPost2026(rustSrv.url);
        const meta = META_2026();
        for (const [id, reply, expectedCode] of [
          [20, { action: 'accept', content: { x: 'world' } }, null],
          [21, { action: 'decline' }, 'PROMPT_CANCELLED'],
        ]) {
          const bStart = await bPost({ jsonrpc: '2.0', id, method: 'tools/call', params: { _meta: meta, name: toolName, arguments: {} } });
          const rStart = await rPost({ jsonrpc: '2.0', id, method: 'tools/call', params: { _meta: meta, name: toolName, arguments: {} } });
          expect(normalizeResult(rStart.json)).toEqual(normalizeResult(bStart.json));
          const bEnd = await bPost({ jsonrpc: '2.0', id, method: 'tools/call', params: { _meta: meta, name: toolName, arguments: {}, requestState: bStart.json.result.requestState, inputResponses: { q0: reply } } });
          const rEnd = await rPost({ jsonrpc: '2.0', id, method: 'tools/call', params: { _meta: meta, name: toolName, arguments: {}, requestState: rStart.json.result.requestState, inputResponses: { q0: reply } } });
          expect(normalizeResult(rEnd.json)).toEqual(normalizeResult(bEnd.json));
          if (expectedCode) {
            expect(rEnd.json.result?.isError).toBe(true);
            expect(rEnd.json.result?._meta?.['ai.flownet/error']?.code).toBe(expectedCode);
          } else {
            expect(JSON.parse(rEnd.json.result.content[0].text)).toEqual({ x: 'world' });
          }
        }
      } finally {
        await bunSrv.stop();
        await rustSrv.stop();
      }
    }, 300_000);
  }
});
