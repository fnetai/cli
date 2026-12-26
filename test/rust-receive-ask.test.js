import { describe, test, expect, afterAll } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

// Hostless receive: { ask } on Rust (terminal PTY, MCP 2025/2026, A2A 1.0).
// Covers build-time refusals of host-only forms, hostless runtime refusals,
// secrets guard (refusal before prompting/sending), computed until: pinned across
// replays, signed requestState until/timeout (2026-07-28), live until: timers
// (including > 24.8d), PTY raw-mode/cursor teardown + Ctrl+C arbitration, and
// prior shell: fork: child lifetime.

const REPO = path.resolve(import.meta.dir, '..');
const CLI = path.join(REPO, 'src', 'fnet-cli', 'index.js');
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rust-rcv-ask-')));
const HOME = path.join(ROOT, 'home');
fs.mkdirSync(HOME, { recursive: true });
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-rust-rcv-ask-target-');
const SHARED_TARGET = CARGO_TARGET.dir;

afterAll(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  if (CARGO_TARGET.owned) fs.rmSync(SHARED_TARGET, { recursive: true, force: true });
});

const IS_WIN = process.platform === 'win32';
const EXE = IS_WIN ? '.exe' : '';
const WAIT = (ms) => new Promise((r) => setTimeout(r, ms));
const MACHINE_USER = (() => {
  try {
    const u = os.userInfo()?.username;
    if (u && u.trim()) return u.trim();
  } catch {}
  return process.env.USER?.trim() || process.env.LOGNAME?.trim() || process.env.USERNAME?.trim() || 'local';
})();

function makeEnv(extra = {}) {
  return {
    ...process.env,
    HOME,
    RUSTUP_HOME: process.env.RUSTUP_HOME || path.join(os.homedir(), '.rustup'),
    CARGO_HOME: process.env.CARGO_HOME || path.join(os.homedir(), '.cargo'),
    CARGO_TARGET_DIR: SHARED_TARGET,
    ...extra,
  };
}

function makeProject(name, { fnetYml, flowsYml }) {
  const dir = path.join(ROOT, name);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'fnet.yml'), fnetYml, 'utf8');
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYml, 'utf8');
  return dir;
}

function generateRust(dir) {
  const res = spawnSync(process.execPath, [CLI, 'build', '--mode', 'file'], {
    cwd: dir,
    env: makeEnv(),
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { code: res.status, out: res.stdout, err: res.stderr };
}

function buildRustBin(name, { fnetYml, flowsYml, extraFiles = {} }) {
  const dir = makeProject(name, { fnetYml, flowsYml });
  for (const [rel, content] of Object.entries(extraFiles)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  const gen = generateRust(dir);
  if (gen.code !== 0) {
    throw new Error(`fnet build --mode file failed (${name}):\n${gen.out}\n${gen.err}`);
  }
  const rsDir = path.join(dir, '.workspace', 'rust');
  const cargo = spawnSync('cargo', ['build'], {
    cwd: rsDir,
    env: makeEnv(),
    encoding: 'utf8',
    timeout: 240_000,
  });
  if (cargo.status !== 0) {
    throw new Error(`cargo build failed (${name}):\n${cargo.stdout}\n${cargo.stderr}`);
  }
  const pkgName = (fnetYml.match(/^name:\s*(.+)$/m)?.[1] || name).trim();
  return {
    dir,
    rsDir,
    bin: path.join(SHARED_TARGET, 'debug', `${pkgName}${EXE}`),
  };
}

function runBin(bin, args, { env = {}, input = '', timeout = 15_000 } = {}) {
  const res = spawnSync(bin, args, {
    env: makeEnv(env),
    input,
    encoding: 'utf8',
    timeout,
  });
  return { code: res.status, out: res.stdout, err: res.stderr };
}

function runPtyScript(script, { bin, args, env = {}, timeout = 30_000 }) {
  const py = spawnSync('python3', ['-c', script, bin, JSON.stringify(args)], {
    env: makeEnv(env),
    encoding: 'utf8',
    timeout,
  });
  if (py.status !== 0) {
    throw new Error(`pty helper failed (${py.status}):\nstdout=${py.stdout}\nstderr=${py.stderr}`);
  }
  return JSON.parse(py.stdout.trim());
}

function createMcpStdio(bin, env = {}) {
  const proc = spawn(bin, ['--cli-mode', 'mcp', '--mcp-transport', 'stdio'], {
    env: makeEnv(env),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  let stderr = '';
  const pending = new Map();
  const notifications = [];
  let onServerReq = () => {};
  proc.stderr.on('data', (d) => { stderr += d.toString(); });
  proc.stdout.on('data', (d) => {
    buf += d.toString();
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.method && msg.id !== undefined) onServerReq(msg);
      else if (msg.method) notifications.push(msg);
      else if (msg.id !== undefined && pending.has(msg.id)) {
        const res = pending.get(msg.id);
        pending.delete(msg.id);
        res(msg);
      }
    }
  });
  let seq = 0;
  const send = (obj) => proc.stdin.write(JSON.stringify(obj) + '\n');
  const req = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq;
    const t = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`MCP stdio timeout: ${method} stderr=${stderr}`));
    }, 10_000);
    pending.set(id, (msg) => { clearTimeout(t); resolve(msg); });
    send({ jsonrpc: '2.0', id, method, params });
  });
  const init = async (version, caps = { elicitation: { form: {} } }) => {
    const r = await req('initialize', {
      protocolVersion: version,
      capabilities: caps,
      clientInfo: { name: 'test', version: '1.0' },
    });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return r;
  };
  return {
    req,
    send,
    init,
    notifications,
    setOnServerReq: (fn) => { onServerReq = fn; },
    stderr: () => stderr,
    close: () => { try { proc.kill('SIGTERM'); } catch {} },
  };
}

async function startMcpHttp(bin, env = {}) {
  let stderr = '';
  let stdout = '';
  const proc = spawn(bin, ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0'], {
    env: makeEnv(env),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let resolveUrl;
  const urlPromise = new Promise((r) => { resolveUrl = r; });
  const checkLine = (chunk) => {
    const s = chunk.toString();
    stdout += s;
    const m = /http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout + stderr);
    if (m) resolveUrl(`http://127.0.0.1:${m[1]}/mcp`);
  };
  proc.stdout.on('data', checkLine);
  proc.stderr.on('data', (d) => { stderr += d.toString(); checkLine(d); });
  const url = await Promise.race([
    urlPromise,
    WAIT(10_000).then(() => { throw new Error(`MCP HTTP server failed to start:\n${stdout}\n${stderr}`); }),
  ]);
  let seq = 0;
  const baseMeta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
  };
  const callTool = async (name, args, extraParams = {}) => {
    const r = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/call',
        'mcp-name': name,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: ++seq,
        method: 'tools/call',
        params: { name, arguments: args, ...extraParams, _meta: baseMeta },
      }),
    });
    const text = await r.text();
    const ct = r.headers.get('content-type') || '';
    if (ct.includes('event-stream')) {
      const dataLines = text.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6));
      return JSON.parse(dataLines.at(-1));
    }
    return JSON.parse(text);
  };
  return { url, callTool, stderr: () => stderr, close: () => { try { proc.kill('SIGTERM'); } catch {} } };
}

async function startA2aHttp(bin, env = {}) {
  let stdout = '';
  let stderr = '';
  const proc = spawn(bin, ['--cli-mode', 'a2a', '--cli-host', '127.0.0.1', '--cli-port', '0'], {
    env: makeEnv(env),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let resolveBase;
  const basePromise = new Promise((r) => { resolveBase = r; });
  const check = () => {
    const m = /http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout + stderr);
    if (m) resolveBase(`http://127.0.0.1:${m[1]}`);
  };
  proc.stdout.on('data', (d) => { stdout += d.toString(); check(); });
  proc.stderr.on('data', (d) => { stderr += d.toString(); check(); });
  const base = await Promise.race([
    basePromise,
    WAIT(10_000).then(() => { throw new Error(`A2A server failed to start:\n${stdout}\n${stderr}`); }),
  ]);
  const card = await (await fetch(`${base}/.well-known/agent-card.json`)).json();
  const endpoint = card.supportedInterfaces?.[0]?.url?.replace(/^https?:\/\/[^/]+/, base) || `${base}/a2a`;
  let seq = 0;
  const rpc = async (method, params) => {
    const r = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }),
    });
    return r.json();
  };
  return { card, rpc, stderr: () => stderr, close: () => { try { proc.kill('SIGTERM'); } catch {} } };
}

const stateOf = (task) => String(task?.status?.state ?? '').replace(/^TASK_STATE_/, '').toLowerCase().replace(/_/g, '-');
const textOf = (msg) => (msg?.parts || []).filter((p) => typeof p.text === 'string').map((p) => p.text).join('\n');
const artifactOf = (task) => {
  const parts = task?.artifacts?.[0]?.parts || [];
  const vals = parts.map((p) => (p.data !== undefined ? p.data : p.text));
  return vals.length === 1 ? vals[0] : vals;
};

describe('receive: { ask } build-time refusals and gating', () => {
  test('refuses message: without ask: and until: alone at build time', () => {
    const msgDir = makeProject('refuse-msg', {
      fnetYml: `name: rcv-refuse-msg\nfeatures:\n  s::runtime.type: rust\n`,
      flowsYml: `order:\n  steps:\n    - paid:\n        receive:\n          message: paid\n          as: p\n`,
    });
    const r1 = generateRust(msgDir);
    expect(r1.code).toBe(1);
    expect(`${r1.out}\n${r1.err}`).toContain('/order/paid');
    expect(`${r1.out}\n${r1.err}`).toContain('order');
    expect(`${r1.out}\n${r1.err}`).toContain('host that keeps runs');
    expect(`${r1.out}\n${r1.err}`).toContain('Bun');

    const untilDir = makeProject('refuse-until', {
      fnetYml: `name: rcv-refuse-until\nfeatures:\n  s::runtime.type: rust\n`,
      flowsYml: `timer:\n  steps:\n    - wait_one:\n        receive:\n          until: "2099-01-01T00:00:00.000Z"\n          as: p\n`,
    });
    const r2 = generateRust(untilDir);
    expect(r2.code).toBe(1);
    expect(`${r2.out}\n${r2.err}`).toContain('/timer/wait_one');
    expect(`${r2.out}\n${r2.err}`).toContain('timer');
    expect(`${r2.out}\n${r2.err}`).toContain('host that keeps runs');
  }, 60_000);

  test('allows receive: { ask } inside MCP prompt-template: and resource: flows at build time', () => {
    const cases = [
      {
        name: 'allow-mcp-prompt',
        flowsYml: `main:\n  steps:\n    - r:\n        return: "ok"\nask_tpl:\n  prompt-template:\n    description: ok\n  steps:\n    - a:\n        receive:\n          ask:\n            of: finance\n            say: "Approve?"\n            answers:\n              - { name: ok, label: OK }\n          as: d\n    - r:\n        return: v::d\n`,
      },
      {
        name: 'allow-mcp-resource',
        flowsYml: `main:\n  steps:\n    - r:\n        return: "ok"\nask_res:\n  resource:\n    uri: demo://ask\n    description: ok\n  steps:\n    - a:\n        receive:\n          ask:\n            of: finance\n            say: "Approve?"\n            answers:\n              - { name: ok, label: OK }\n          as: d\n    - r:\n        return: v::d\n`,
      },
      {
        name: 'allow-mcp-dual-tool-resource',
        flowsYml: `main:\n  steps:\n    - r:\n        return: "ok"\nboth:\n  tool: Dual tool and resource\n  resource:\n    uri: demo://both\n    description: ok\n  steps:\n    - a:\n        receive:\n          ask:\n            of: finance\n            say: "Approve?"\n            answers:\n              - { name: ok, label: OK }\n          as: d\n    - r:\n        return: v::d\n`,
      },
    ];
    for (const c of cases) {
      const dir = makeProject(c.name, {
        fnetYml: `name: rcv-${c.name}\nfeatures:\n  s::runtime.type: rust\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n`,
        flowsYml: c.flowsYml,
      });
      const res = generateRust(dir);
      expect(res.code, `${c.name}: ${res.out}\n${res.err}`).toBe(0);
    }
    const viaDir = makeProject('refuse-mcp-resource-via-call', {
      fnetYml: `name: rcv-refuse-mcp-resource-via-call\nfeatures:\n  s::runtime.type: rust\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n`,
      flowsYml: `main:\n  steps:\n    - r:\n        return: "ok"\nhelper:\n  steps:\n    - a:\n        receive:\n          ask:\n            of: finance\n            say: "Approve?"\n            answers:\n              - { name: ok, label: OK }\n          as: d\n    - r:\n        return: v::d\nask_res:\n  resource:\n    uri: demo://via\n    description: bad\n  steps:\n    - sub:\n        call: helper\n        result: ans\n    - r:\n        return: v::ans\n`,
    });
    const viaRes = generateRust(viaDir);
    expect(viaRes.code).toBe(1);
    expect(`${viaRes.out}\n${viaRes.err}`).toContain('never called by another flow');
    expect(`${viaRes.out}\n${viaRes.err}`).toContain('helper');
  }, 60_000);

  test('non-receive flow emits zero receive code and zero extra crates', () => {
    const dir = makeProject('no-receive-zero', {
      fnetYml: `name: rcv-zero\nfeatures:\n  s::runtime.type: rust\n`,
      flowsYml: `main:\n  steps:\n    - r:\n        return: "ok"\n`,
    });
    const gen = generateRust(dir);
    expect(gen.code).toBe(0);
    const engineRs = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'src', 'flow_engine.rs'), 'utf8');
    const cargoToml = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'Cargo.toml'), 'utf8');
    expect(engineRs).not.toContain('run_receive_ask_step');
    expect(cargoToml).not.toContain('crossterm');
    expect(cargoToml).not.toContain('libc');
  }, 60_000);
});

describe('receive: { ask } end-to-end (terminal PTY, MCP 2025/2026, A2A 1.0)', () => {
  const shared = buildRustBin('rcv-e2e', {
    fnetYml: `name: rcv-e2e
secrets:
  payment_key:
    description: Payment key
features:
  s::runtime.type: rust
  app: false
  cli:
    enabled: true
    http:
      enabled: true
    mcp:
      enabled: true
    a2a:
      enabled: true
`,
    extraFiles: {
      'src/ts.rs': `
pub fn plus_ms_iso(ms: i64) -> String {
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let total = now_ms + ms;
    let secs = total.div_euclid(1000);
    let rem_ms = total.rem_euclid(1000);
    let days = secs.div_euclid(86_400);
    let day_secs = secs.rem_euclid(86_400);
    let hh = day_secs / 3600;
    let mm = (day_secs % 3600) / 60;
    let ss = day_secs % 60;
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    format!("{year:04}-{m:02}-{d:02}T{hh:02}:{mm:02}:{ss:02}.{rem_ms:03}Z")
}
`,
    },
    flowsYml: `main:
  tool:
    description: Approve or reject an expense
  skill:
    description: Approve or reject an expense
  params:
    - ttl_ms: 0
    - expired: false
    - long_until: false
    - with_fork: false
    - fork_pid_file: ""
  steps:
    - start_bg:
        if::e::v::with_fork.as_bool().unwrap_or(false):
          shell:
            env:
              FORK_PID_FILE: v::fork_pid_file
            commands:
              - ${JSON.stringify('sh -c \'echo $$ > "$FORK_PID_FILE"; exec sleep 30\' </dev/null >/dev/null 2>&1 &')}
    - calc_until:
        if::e::v::ttl_ms.as_i64().unwrap_or(0) > 0:
          import: src:ts
          call: plus_ms_iso
          args:
            - "e::v::ttl_ms.as_i64().unwrap_or(0)"
          result: dyn_until
    - approval:
        receive:
          ask:
            of: finance
            say: "Approve this expense?"
            form:
              type: object
              properties:
                category:
                  type: string
                  title: Category
                  enum: [travel, meals]
                  enumNames: [Travel, Meals]
                refund:
                  type: number
                  title: Refund
                  minimum: 0
                email:
                  type: string
                  title: Email
                  format: email
              required: [category, refund]
            answers:
              - { name: approve, label: Approve }
              - { name: reject, label: Reject, form: false }
          until: "e::if v::expired.as_bool().unwrap_or(false) { serde_json::json!(\\"2020-01-01T00:00:00.000Z\\") } else if v::long_until.as_bool().unwrap_or(false) { serde_json::json!(\\"2099-01-01T00:00:00.000Z\\") } else { v::dyn_until.clone() }"
          as: decision
    - done:
        return: v::decision

single_form:
  tool:
    description: Single answer with form
  skill:
    description: Single answer with form
  steps:
    - ask_one:
        receive:
          ask:
            of: finance
            say: "Enter note"
            form:
              type: object
              properties:
                note:
                  type: string
                  title: Note
              required: [note]
            answers:
              - { name: submit, label: Submit }
          as: decision
    - done:
        return: v::decision

secret_say:
  tool:
    description: Secret in ask.say
  skill:
    description: Secret in ask.say
  steps:
    - read:
        assign:
          - key: "e::ctx.secret(\\"payment_key\\")?"
    - leak:
        receive:
          ask:
            of: finance
            say: "e::format!(\\"Use {}?\\", v::key.as_str().unwrap_or(\\"\\"))"
            answers:
              - { name: ok, label: OK }
          as: reply
    - done:
        return: v::reply

secret_default:
  tool:
    description: Secret in form default
  skill:
    description: Secret in form default
  steps:
    - read:
        assign:
          - key: "e::ctx.secret(\\"payment_key\\")?"
    - leak:
        receive:
          ask:
            of: finance
            say: "Confirm?"
            form:
              type: object
              properties:
                token:
                  type: string
                  title: Token
                  default: "v::key"
            answers:
              - { name: ok, label: OK }
          as: reply
    - done:
        return: v::reply
`,
  });

  // Note: placeholder above is replaced cleanly below when finalizing ISO helper.
  const secTerm = buildRustBin('rcv-sec-term', {
    fnetYml: `name: rcv-sec-term
secrets:
  payment_key:
    description: Payment key
features:
  s::runtime.type: rust
  app: false
  cli:
    enabled: true
`,
    flowsYml: `main:
  steps:
    - read:
        assign:
          - key: "e::ctx.secret(\\"payment_key\\")?"
    - leak:
        receive:
          ask:
            of: finance
            say: "e::format!(\\"Use {}?\\", v::key.as_str().unwrap_or(\\"\\"))"
            answers:
              - { name: ok, label: OK }
          as: reply
    - done:
        return: v::reply
`,
  });

  const singleTerm = buildRustBin('rcv-single-term', {
    fnetYml: `name: rcv-single-term
features:
  s::runtime.type: rust
  app: false
  cli:
    enabled: true
`,
    flowsYml: `main:
  steps:
    - ask_one:
        receive:
          ask:
            of: finance
            say: "Enter note"
            form:
              type: object
              properties:
                note:
                  type: string
                  title: Note
              required: [note]
            answers:
              - { name: submit, label: Submit }
          as: decision
    - done:
        return: v::decision
`,
  });

  test('security: generated Rust sources contain no env/fd approval backdoors', () => {
    const engine = fs.readFileSync(path.join(shared.rsDir, 'src', 'flow_engine.rs'), 'utf8');
    expect(engine).not.toContain('FNET_PLAY_ASK_FD');
    expect(engine).not.toContain('FNET_PLAY_ASK_ANSWERS');
    expect(engine).not.toContain('fnet.play.askAnswers');
  });

  test('non-TTY stdin refuses cleanly and hostless modes refuse clearly', () => {
    const nonTty = runBin(shared.bin, ['--stdout-format', 'json']);
    expect(nonTty.code).toBe(1);
    expect(nonTty.err).toContain('A prompt needs a terminal.');

    const pipeRes = runBin(shared.bin, ['--cli-mode', 'pipeline'], { input: '{}\n' });
    expect(pipeRes.code).toBe(0);
    expect(pipeRes.err).toContain('run it in an Atom, in a terminal, as an MCP tool, or as an A2A skill.');

    const callRes = runBin(shared.bin, ['--cli-mode', 'call'], {
      input: JSON.stringify({ protocol: 'call/1', input: {} }) + '\n',
    });
    expect(callRes.code).not.toBe(0);
    expect(`${callRes.out}\n${callRes.err}`).toContain('run it in an Atom, in a terminal, as an MCP tool, or as an A2A skill.');
  }, 60_000);

  if (!IS_WIN) {
    test('terminal PTY: 2-step approve, form:false reject, already-expired until, live until cleanup, Ctrl+C, and fork lifetime', async () => {
      const py2Step = `
import json, os, pty, select, subprocess, sys, termios, time
bin_path, args = sys.argv[1], json.loads(sys.argv[2])
master, slave = pty.openpty()
proc = subprocess.Popen([bin_path] + args, stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
out = b""
def drain(dur):
    global out
    end = time.time() + dur
    while time.time() < end:
        r, _, _ = select.select([master], [], [], 0.05)
        if r:
            try:
                d = os.read(master, 4096)
                if not d: break
                out += d
            except OSError:
                break
drain(0.35)
os.write(master, b"\\r")        # approve
drain(0.25)
os.write(master, b"\\r")        # category: travel
drain(0.25)
os.write(master, b"120\\r")     # refund: 120
drain(0.25)
os.write(master, b"\\r")        # optional email skip
drain(0.5)
code = proc.wait(timeout=10)
drain(0.2)
os.close(master)
print(json.dumps({"code": code, "out": out.decode("utf-8", "replace")}))
`;
      const ok = runPtyScript(py2Step, { bin: shared.bin, args: ['--stdout-format', 'json'] });
      expect(ok.code).toBe(0);
      expect(ok.out).toContain('"name": "approve"');
      expect(ok.out).toContain('"category": "travel"');
      expect(ok.out).toContain('"refund": 120');
      expect(ok.out).toContain(`"by": "${MACHINE_USER}"`);
      expect(ok.out).toContain('"asked": true');

      // Already-expired until -> null
      const exp = runBin(shared.bin, ['--json', JSON.stringify({ expired: true }), '--stdout-format', 'json']);
      expect(exp.code).toBe(0);
      expect(exp.out.trim()).toBe('null');

      // Live until: timer restores raw mode (ICANON|ECHO), emits cursor-show, returns null,
      // and keeps prior shell: fork: child alive while open then ends it when run exits.
      const pidFile = path.join(ROOT, 'fork-test.pid');
      const pyUntil = `
import fcntl, json, os, pty, select, struct, subprocess, sys, termios, time
bin_path, args, pid_file = sys.argv[1], json.loads(sys.argv[2]), sys.argv[3]
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 80, 0, 0))
proc = subprocess.Popen([bin_path] + args, stdin=slave, stdout=slave, stderr=slave, close_fds=True)
out = b""
fork_alive_during = False
end = time.time() + 4.0
while proc.poll() is None and time.time() < end:
    if not fork_alive_during and os.path.exists(pid_file):
        try:
            bg = int(open(pid_file).read().strip())
            if bg > 0:
                os.kill(bg, 0)
                fork_alive_during = True
        except Exception:
            pass
    r, _, _ = select.select([master], [], [], 0.05)
    if r:
        try:
            d = os.read(master, 4096)
            if not d: break
            out += d
        except OSError:
            break
code = proc.wait(timeout=5)
attrs = termios.tcgetattr(slave)
lflag = attrs[3]
os.close(slave)
os.close(master)
print(json.dumps({"code": code, "icanon": bool(lflag & termios.ICANON), "echo": bool(lflag & termios.ECHO), "fork_alive_during": fork_alive_during, "out": out.decode("utf-8", "replace")}))
`;
      const pyUntilRes = spawnSync('python3', ['-c', pyUntil, shared.bin, JSON.stringify(['--json', JSON.stringify({ ttl_ms: 600, with_fork: true, fork_pid_file: pidFile }), '--stdout-format', 'json']), pidFile], {
        env: makeEnv(),
        encoding: 'utf8',
        timeout: 30_000,
      });
      if (pyUntilRes.status !== 0) {
        throw new Error(`pty until helper failed:\n${pyUntilRes.stdout}\n${pyUntilRes.stderr}`);
      }
      const timed = JSON.parse(pyUntilRes.stdout.trim());
      expect(timed.code).toBe(0);
      expect(timed.icanon).toBe(true);
      expect(timed.echo).toBe(true);
      expect(timed.fork_alive_during).toBe(true);
      expect(timed.out).toContain('\x1b[2A\r\x1b[0J\x1b[?25h');
      expect(timed.out).toContain('null');

      // Unsized PTY (0 cols reported on Linux/macOS before TIOCSWINSZ): must fall back to 80x24, never wrap to 33 rows
      const pyUnsized = `
import json, os, pty, select, subprocess, sys, termios, time
bin_path, args = sys.argv[1], json.loads(sys.argv[2])
master, slave = pty.openpty()
proc = subprocess.Popen([bin_path] + args, stdin=slave, stdout=slave, stderr=slave, close_fds=True)
out = b""
end = time.time() + 4.0
while proc.poll() is None and time.time() < end:
    r, _, _ = select.select([master], [], [], 0.05)
    if r:
        try:
            d = os.read(master, 4096)
            if not d: break
            out += d
        except OSError:
            break
code = proc.wait(timeout=5)
os.close(slave)
os.close(master)
print(json.dumps({"code": code, "out": out.decode("utf-8", "replace")}))
`;
      const pyUnsizedRes = spawnSync('python3', ['-c', pyUnsized, shared.bin, JSON.stringify(['--json', JSON.stringify({ ttl_ms: 400 }), '--stdout-format', 'json'])], {
        env: makeEnv(),
        encoding: 'utf8',
        timeout: 30_000,
      });
      if (pyUnsizedRes.status !== 0) {
        throw new Error(`pty unsized helper failed:\n${pyUnsizedRes.stdout}\n${pyUnsizedRes.stderr}`);
      }
      const unsized = JSON.parse(pyUnsizedRes.stdout.trim());
      expect(unsized.code).toBe(0);
      expect(unsized.out).not.toContain('\x1b[33A');
      expect(unsized.out).toContain('\x1b[2A\r\x1b[0J\x1b[?25h');
      expect(unsized.out).toContain('null');

      // fork: background child must be gone shortly after run exits
      if (fs.existsSync(pidFile)) {
        const bgPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
        if (bgPid > 0) {
          let alive = true;
          for (let i = 0; i < 10; i++) {
            try { process.kill(bgPid, 0); } catch { alive = false; break; }
            await WAIT(100);
          }
          expect(alive).toBe(false);
        }
      }

      // Ctrl+C cancels cleanly (exit 130)
      const pyCtrlC = `
import json, os, pty, select, subprocess, sys, termios, time
bin_path, args = sys.argv[1], json.loads(sys.argv[2])
master, slave = pty.openpty()
proc = subprocess.Popen([bin_path] + args, stdin=slave, stdout=slave, stderr=slave, close_fds=True)
time.sleep(0.35)
os.write(master, b"\\x03")
code = proc.wait(timeout=5)
attrs = termios.tcgetattr(slave)
lflag = attrs[3]
os.close(slave)
os.close(master)
print(json.dumps({"code": code, "icanon": bool(lflag & termios.ICANON), "echo": bool(lflag & termios.ECHO)}))
`;
      const cc = runPtyScript(pyCtrlC, { bin: shared.bin, args: ['--stdout-format', 'json'] });
      expect(cc.code).toBe(130);
      expect(cc.icanon).toBe(true);
      expect(cc.echo).toBe(true);

      // Simultaneous Ctrl+C + until: exits cleanly with raw mode restored
      const sim = runPtyScript(pyCtrlC, { bin: shared.bin, args: ['--ttl_ms', '350', '--stdout-format', 'json'] });
      expect([0, 130]).toContain(sim.code);
      expect(sim.icanon).toBe(true);
      expect(sim.echo).toBe(true);

      // 1-step form: false reject skips form
      const pyReject = `
import json, os, pty, select, subprocess, sys, time
bin_path, args = sys.argv[1], json.loads(sys.argv[2])
master, slave = pty.openpty()
proc = subprocess.Popen([bin_path] + args, stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
out = b""
def drain(dur):
    global out
    end = time.time() + dur
    while time.time() < end:
        r, _, _ = select.select([master], [], [], 0.05)
        if r:
            try:
                d = os.read(master, 4096)
                if not d: break
                out += d
            except OSError:
                break
drain(0.35)
os.write(master, b"\\x1b[B")   # Down -> Reject
drain(0.15)
os.write(master, b"\\r")
drain(0.4)
code = proc.wait(timeout=5)
drain(0.2)
os.close(master)
print(json.dumps({"code": code, "out": out.decode("utf-8", "replace")}))
`;
      const rej = runPtyScript(pyReject, { bin: shared.bin, args: ['--stdout-format', 'json'] });
      expect(rej.code).toBe(0);
      expect(rej.out).toContain('"name": "reject"');
      expect(rej.out).not.toContain('"data"');
      expect(rej.out).toContain('"asked": true');

      // Secret in ask.say refused BEFORE prompting
      const secSay = runBin(secTerm.bin, ['--stdout-format', 'json'], { env: { PAYMENT_KEY: 'sk-term-secret-5555' } });
      expect(secSay.code).toBe(1);
      expect(secSay.err).toContain('would show the value of the secret payment_key to a person (at ask.say)');
      expect(`${secSay.out}\n${secSay.err}`).not.toContain('sk-term-secret-5555');

      // 1-step single-answer + form prints ask.say on stderr, clean JSON on stdout
      const pySingle = `
import json, os, pty, select, subprocess, sys, time
bin_path, args = sys.argv[1], json.loads(sys.argv[2])
master, slave = pty.openpty()
err_r, err_w = os.pipe()
proc = subprocess.Popen([bin_path] + args, stdin=slave, stdout=slave, stderr=err_w, close_fds=True)
os.close(slave)
os.close(err_w)
out = b""
def drain(dur):
    global out
    end = time.time() + dur
    while time.time() < end:
        r, _, _ = select.select([master], [], [], 0.05)
        if r:
            try:
                d = os.read(master, 4096)
                if not d: break
                out += d
            except OSError:
                break
drain(0.35)
os.write(master, b"hi\\r")
drain(0.4)
code = proc.wait(timeout=5)
drain(0.1)
err = os.read(err_r, 8192)
os.close(err_r)
os.close(master)
print(json.dumps({"code": code, "out": out.decode("utf-8", "replace"), "err": err.decode("utf-8", "replace")}))
`;
      const s1 = runPtyScript(pySingle, { bin: singleTerm.bin, args: ['--stdout-format', 'json'] });
      expect(s1.code).toBe(0);
      expect(s1.err).toContain('Enter note');
      expect(s1.out).toContain('"name": "submit"');
      expect(s1.out).toContain('"note": "hi"');
      expect(s1.out).toContain(`"by": "${MACHINE_USER}"`);
      expect(s1.out).toContain('"asked": true');
    }, 60_000);
  }

  test('MCP 2025-06-18, 2025-11-25, and 2026-07-28 (HTTP + direct stdio)', async () => {
    const m25 = createMcpStdio(shared.bin, { PAYMENT_KEY: 'sk-rcv-mcp-secret-9999' });
    try {
      await m25.init('2025-06-18');
      let step = 0;
      m25.setOnServerReq((msg) => {
        step++;
        if (step === 1) m25.send({ jsonrpc: '2.0', id: msg.id, result: { action: 'accept', content: { answer: 'approve' } } });
        else m25.send({ jsonrpc: '2.0', id: msg.id, result: { action: 'accept', content: { category: 'travel', refund: 42 } } });
      });
      const rOk = await m25.req('tools/call', { name: 'main', arguments: {} });
      expect(JSON.parse(rOk.result.content[0].text)).toEqual({
        name: 'approve',
        data: { category: 'travel', refund: 42 },
        by: 'mcp',
        asked: true,
      });

      // decline -> PROMPT_CANCELLED
      m25.setOnServerReq((msg) => {
        m25.send({ jsonrpc: '2.0', id: msg.id, result: { action: 'decline' } });
      });
      const rDecl = await m25.req('tools/call', { name: 'main', arguments: {} });
      expect(rDecl.result.isError).toBe(true);
      expect(rDecl.result._meta['ai.flownet/error'].code).toBe('PROMPT_CANCELLED');

      // live until -> notifications/cancelled (no AbortError reason) + null
      m25.notifications.length = 0;
      m25.setOnServerReq(() => {});
      const rUntil = await m25.req('tools/call', { name: 'main', arguments: { ttl_ms: 300 } });
      expect(rUntil.result.content[0].text).toBe('null');
      const cancelNotif = m25.notifications.find((n) => n.method === 'notifications/cancelled');
      expect(cancelNotif).toBeTruthy();
      expect(cancelNotif.params.reason).toBeUndefined();

      // misfit -> PROMPT_INVALID with exact Ajv wording (', ')
      let misfitStep = 0;
      m25.setOnServerReq((msg) => {
        misfitStep++;
        if (misfitStep === 1) m25.send({ jsonrpc: '2.0', id: msg.id, result: { action: 'accept', content: { answer: 'approve' } } });
        else m25.send({ jsonrpc: '2.0', id: msg.id, result: { action: 'accept', content: { category: 'meals', refund: -1, extra: 1 } } });
      });
      const rMisfit = await m25.req('tools/call', { name: 'main', arguments: {} });
      expect(rMisfit.result.isError).toBe(true);
      expect(rMisfit.result._meta['ai.flownet/error'].code).toBe('PROMPT_INVALID');
      expect(rMisfit.result.content[0].text).toContain('data must NOT have additional properties');
      expect(rMisfit.result.content[0].text).toContain('data/refund must be >= 0');

      // secret guard refuses BEFORE eliciting (both ask.say and form default)
      let secretElicited = false;
      m25.setOnServerReq(() => { secretElicited = true; });
      const rSec = await m25.req('tools/call', { name: 'secret_say', arguments: {} });
      expect(secretElicited).toBe(false);
      expect(rSec.result.isError).toBe(true);
      expect(rSec.result.content[0].text).toContain('would show the value of the secret payment_key to a person (at ask.say)');
      expect(JSON.stringify(rSec)).not.toContain('sk-rcv-mcp-secret-9999');

      const rSecDef = await m25.req('tools/call', { name: 'secret_default', arguments: {} });
      expect(secretElicited).toBe(false);
      expect(rSecDef.result.isError).toBe(true);
      expect(rSecDef.result.content[0].text).toContain('would show the value of the secret payment_key to a person (at ask.form.properties.token.default)');
      expect(JSON.stringify(rSecDef)).not.toContain('sk-rcv-mcp-secret-9999');
    } finally {
      m25.close();
    }

    // Direct 2026-07-28 stdio WITHOUT initialize -> returns input_required
    const m26Stdio = createMcpStdio(shared.bin, { PAYMENT_KEY: 'sk-rcv-stdio26-secret' });
    try {
      const direct26 = await m26Stdio.req('tools/call', {
        name: 'main',
        arguments: {},
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
        },
      });
      expect(direct26.result?.resultType).toBe('input_required');
    } finally {
      m26Stdio.close();
    }

    // 2026-07-28 HTTP: signed requestState, pinned computed until, tamper -> -32602, misfit Ajv
    const srv = await startMcpHttp(shared.bin, { PAYMENT_KEY: 'sk-rcv-http-secret-8888' });
    try {
      const r1 = await srv.callTool('main', { ttl_ms: 500 });
      expect(r1.result.resultType).toBe('input_required');
      const rs1 = r1.result.requestState;
      const rTamper = await srv.callTool('main', { ttl_ms: 500 }, {
        requestState: rs1.slice(0, -2) + (rs1.endsWith('AA') ? 'BB' : 'AA'),
        inputResponses: { q0: { action: 'accept', content: { answer: 'approve' } } },
      });
      expect(rTamper.error?.code).toBe(-32602);
      // Accept step 1 at t≈200ms: recomputing now+500 would push deadline to t+700ms,
      // but pinned until expires at t+500ms.
      const r1Target = Date.now() + 200;
      while (Date.now() < r1Target) await WAIT(Math.min(25, r1Target - Date.now()));
      const r2 = await srv.callTool('main', { ttl_ms: 500 }, {
        requestState: rs1,
        inputResponses: { q0: { action: 'accept', content: { answer: 'approve' } } },
      });
      expect(r2.result.resultType).toBe('input_required');
      const rs2 = r2.result.requestState;
      const r2Target = Date.now() + 380;
      while (Date.now() < r2Target) await WAIT(Math.min(25, r2Target - Date.now()));
      const rExp = await srv.callTool('main', { ttl_ms: 500 }, {
        requestState: rs2,
        inputResponses: { q1: { action: 'accept', content: { category: 'travel', refund: 5 } } },
      });
      expect(rExp.result.content[0].text).toBe('null');

      // Exact Ajv misfit message on 2026-07-28
      const mf1 = await srv.callTool('main', {});
      const mf2 = await srv.callTool('main', {}, {
        requestState: mf1.result.requestState,
        inputResponses: { q0: { action: 'accept', content: { answer: 'approve' } } },
      });
      const mfErr = await srv.callTool('main', {}, {
        requestState: mf2.result.requestState,
        inputResponses: { q1: { action: 'accept', content: { category: 'meals', refund: -1, extra: 1 } } },
      });
      expect(mfErr.result.isError).toBe(true);
      expect(mfErr.result._meta['ai.flownet/error'].code).toBe('PROMPT_INVALID');
      expect(mfErr.result.content[0].text).toContain('data must NOT have additional properties');
      expect(mfErr.result.content[0].text).toContain('data/refund must be >= 0');
    } finally {
      srv.close();
    }
  }, 60_000);

  test('A2A 1.0: 2-step, AS8 re-ask, live until, >24.8d until, CancelTask, and secret guard', async () => {
    const a2a = await startA2aHttp(shared.bin, { PAYMENT_KEY: 'sk-rcv-a2a-secret-7777' });
    try {
      // 2-step approve + AS8 re-ask + valid data
      const m1 = await a2a.rpc('SendMessage', {
        message: { messageId: 'a1', role: 'ROLE_USER', parts: [{ data: {} }], metadata: { skill: 'main' } },
      });
      const tid = m1.result.task.id;
      const cid = m1.result.task.contextId;
      expect(stateOf(m1.result.task)).toBe('input-required');

      const m2 = await a2a.rpc('SendMessage', {
        message: { messageId: 'a2', role: 'ROLE_USER', taskId: tid, contextId: cid, parts: [{ data: { answer: 'approve' } }] },
      });
      expect(stateOf(m2.result.task)).toBe('input-required');

      const mBad = await a2a.rpc('SendMessage', {
        message: { messageId: 'a3', role: 'ROLE_USER', taskId: tid, contextId: cid, parts: [{ data: { category: 'meals', refund: -5 } }] },
      });
      expect(stateOf(mBad.result.task)).toBe('input-required');

      const mOk = await a2a.rpc('SendMessage', {
        message: { messageId: 'a4', role: 'ROLE_USER', taskId: tid, contextId: cid, parts: [{ data: { category: 'meals', refund: 15 } }] },
      });
      expect(stateOf(mOk.result.task)).toBe('completed');
      expect(artifactOf(mOk.result.task)).toEqual({
        name: 'approve',
        data: { category: 'meals', refund: 15 },
        by: 'a2a',
        asked: true,
      });

      // Live until: timer completes cleanly, late SendMessage -> -32004
      const t1 = await a2a.rpc('SendMessage', {
        message: { messageId: 't1', role: 'ROLE_USER', parts: [{ data: { ttl_ms: 350 } }], metadata: { skill: 'main' } },
      });
      expect(stateOf(t1.result.task)).toBe('input-required');
      let tGet = null;
      const tDeadline = Date.now() + 5000;
      while (Date.now() < tDeadline) {
        tGet = await a2a.rpc('GetTask', { id: t1.result.task.id });
        if (stateOf(tGet.result) === 'completed') break;
        await WAIT(50);
      }
      expect(stateOf(tGet?.result)).toBe('completed');
      const tLate = await a2a.rpc('SendMessage', {
        message: { messageId: 't2', role: 'ROLE_USER', taskId: t1.result.task.id, contextId: t1.result.task.contextId, parts: [{ data: { answer: 'approve' } }] },
      });
      expect(tLate.error?.code).toBe(-32004);

      // Computed until: pinned across rounds (step 1 at t≈200ms must NOT extend t+500 deadline)
      const p1 = await a2a.rpc('SendMessage', {
        message: { messageId: 'p1', role: 'ROLE_USER', parts: [{ data: { ttl_ms: 500 } }], metadata: { skill: 'main' } },
      });
      const p1Start = Date.now();
      expect(stateOf(p1.result.task)).toBe('input-required');
      const p1Target = p1Start + 200;
      while (Date.now() < p1Target) await WAIT(Math.min(25, p1Target - Date.now()));
      const p2 = await a2a.rpc('SendMessage', {
        message: { messageId: 'p2', role: 'ROLE_USER', taskId: p1.result.task.id, contextId: p1.result.task.contextId, parts: [{ data: { answer: 'approve' } }] },
      });
      expect(stateOf(p2.result.task)).toBe('input-required');
      let pGet = null;
      const pDeadline = p1Start + 5000;
      while (Date.now() < pDeadline) {
        pGet = await a2a.rpc('GetTask', { id: p1.result.task.id });
        if (stateOf(pGet.result) === 'completed') break;
        await WAIT(50);
      }
      expect(stateOf(pGet?.result)).toBe('completed');
      const pLate = await a2a.rpc('SendMessage', {
        message: { messageId: 'p3', role: 'ROLE_USER', taskId: p1.result.task.id, contextId: p1.result.task.contextId, parts: [{ data: { category: 'meals', refund: 5 } }] },
      });
      expect(pLate.error?.code).toBe(-32004);

      // Long until (> 24.8 days) stays input-required
      const l1 = await a2a.rpc('SendMessage', {
        message: { messageId: 'l1', role: 'ROLE_USER', parts: [{ data: { long_until: true } }], metadata: { skill: 'main' } },
      });
      expect(stateOf(l1.result.task)).toBe('input-required');
      const lTarget = Date.now() + 200;
      while (Date.now() < lTarget) await WAIT(Math.min(25, lTarget - Date.now()));
      expect(stateOf((await a2a.rpc('GetTask', { id: l1.result.task.id })).result)).toBe('input-required');
      const lCancel = await a2a.rpc('CancelTask', { id: l1.result.task.id });
      expect(stateOf(lCancel.result)).toBe('canceled');

      // Secret guard refuses BEFORE entering input-required (ask.say + form default)
      const s1 = await a2a.rpc('SendMessage', {
        message: { messageId: 's1', role: 'ROLE_USER', parts: [{ data: {} }], metadata: { skill: 'secret_say' } },
      });
      expect(stateOf(s1.result.task)).toBe('failed');
      expect(textOf(s1.result.task.status.message)).toContain('would show the value of the secret payment_key to a person (at ask.say)');
      expect(JSON.stringify(s1)).not.toContain('sk-rcv-a2a-secret-7777');

      const s2 = await a2a.rpc('SendMessage', {
        message: { messageId: 's2', role: 'ROLE_USER', parts: [{ data: {} }], metadata: { skill: 'secret_default' } },
      });
      expect(stateOf(s2.result.task)).toBe('failed');
      expect(textOf(s2.result.task.status.message)).toContain('would show the value of the secret payment_key to a person (at ask.form.properties.token.default)');
      expect(JSON.stringify(s2)).not.toContain('sk-rcv-a2a-secret-7777');
    } finally {
      a2a.close();
    }
  }, 60_000);

  test('single project tool (no tool:, no extra settings) asks via MCP 2025-11-25 and 2026-07-28 and refuses non-TTY pipe', async () => {
    const simple = buildRustBin('rcv-simple', {
      fnetYml: `name: rcv-simple\nfeatures:\n  s::runtime.type: rust\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n`,
      flowsYml: `main:\n  steps:\n    - a:\n        receive:\n          ask:\n            of: finance\n            say: "Approve?"\n            answers:\n              - { name: approve, label: Approve }\n              - { name: reject, label: Reject }\n          as: decision\n    - r:\n        return: v::decision\n`,
    });

    const pipedAnswer = runBin(simple.bin, ['--stdout-format', 'json'], { input: 'approve\n' });
    expect(pipedAnswer.code).toBe(0);
    expect(JSON.parse(pipedAnswer.out.slice(pipedAnswer.out.indexOf('{')))).toEqual({ name: 'approve', by: MACHINE_USER, asked: true });

    const pipe = runBin(simple.bin, ['--stdout-format', 'json'], { input: '' });
    expect(pipe.code).toBe(1);
    expect(pipe.err).toContain('A prompt needs a terminal.');

    // MCP 2025-11-25 stdio
    const mcp = createMcpStdio(simple.bin);
    try {
      await mcp.init('2025-11-25');
      let seenMsg = null;
      mcp.setOnServerReq((m) => {
        if (m.method === 'elicitation/create') {
          seenMsg = m.params.message;
          mcp.send({ jsonrpc: '2.0', id: m.id, result: { action: 'accept', content: { answer: 'approve' } } });
        }
      });
      const done = await mcp.req('tools/call', { name: 'rcv-simple', arguments: {} });
      expect(seenMsg).toBe('Approve?');
      expect(JSON.parse(done.result.content[0].text)).toEqual({ name: 'approve', by: 'mcp', asked: true });
    } finally {
      mcp.close();
    }

    // MCP 2026-07-28 HTTP
    const srv = await startMcpHttp(simple.bin);
    try {
      const s1 = await srv.callTool('rcv-simple', {});
      expect(s1.result.resultType).toBe('input_required');
      const s2 = await srv.callTool('rcv-simple', {}, {
        requestState: s1.result.requestState,
        inputResponses: { q0: { action: 'accept', content: { answer: 'reject' } } },
      });
      expect(JSON.parse(s2.result.content[0].text)).toEqual({ name: 'reject', by: 'mcp', asked: true });
    } finally {
      srv.close();
    }
  }, 120_000);

  test('regression: expired-until+prompt, non-ASCII formats, WHATWG uri, PTY prefill, validation order/quoting, and A2A metadata', async () => {
    const reg = buildRustBin('rcv-regress', {
      fnetYml: `name: rcv-regress
secrets:
  tok:
    description: Token
features:
  s::runtime.type: rust
  app: false
  cli:
    enabled: true
    mcp:
      enabled: true
    a2a:
      enabled: true
`,
      extraFiles: {
        'src/flip.rs': `
use std::sync::atomic::{AtomicUsize, Ordering};
static CALLS: AtomicUsize = AtomicUsize::new(0);
pub fn next_label() -> String {
    if CALLS.fetch_add(1, Ordering::SeqCst) == 0 {
        "Q1-first".to_string()
    } else {
        "Q1-second".to_string()
    }
}
`,
      },
      flowsYml: `main:
  params:
    - which: ""
  steps:
    - ask_prompt:
        if::e::v::which.as_str() == Some("prompt_retry_pty"):
          prompt:
            type: input
            name: word
            message: "Word?"
            validate: "e::|v| { let s = v.as_str().unwrap_or(\\"\\"); if s.len() >= 2 { Ok(()) } else { Err(\\"too short\\".to_string()) } }"
          result: out
    - ret_prompt:
        if::e::v::which.as_str() == Some("prompt_retry_pty"):
          return: v::out
    - ask_dyn:
        receive:
          ask: "e::match v::which.as_str().unwrap_or(\\"\\") { \\"fmt_uri\\" => serde_json::json!({ \\"of\\": \\"finance\\", \\"say\\": \\"Link?\\", \\"form\\": { \\"type\\": \\"object\\", \\"properties\\": { \\"u\\": { \\"type\\": \\"string\\", \\"title\\": \\"U\\", \\"format\\": \\"uri\\" } }, \\"required\\": [\\"u\\"] }, \\"answers\\": [{ \\"name\\": \\"submit\\", \\"label\\": \\"Submit\\" }] }), \\"fmt_dt\\" => serde_json::json!({ \\"of\\": \\"finance\\", \\"say\\": \\"When?\\", \\"form\\": { \\"type\\": \\"object\\", \\"properties\\": { \\"dt\\": { \\"type\\": \\"string\\", \\"title\\": \\"DT\\", \\"format\\": \\"date-time\\" } }, \\"required\\": [\\"dt\\"] }, \\"answers\\": [{ \\"name\\": \\"submit\\", \\"label\\": \\"Submit\\" }] }), _ => serde_json::json!({ \\"of\\": \\"finance\\", \\"say\\": \\"Word?\\", \\"form\\": { \\"type\\": \\"object\\", \\"properties\\": { \\"word\\": { \\"type\\": \\"string\\", \\"title\\": \\"Word\\", \\"minLength\\": 2 } }, \\"required\\": [\\"word\\"] }, \\"answers\\": [{ \\"name\\": \\"submit\\", \\"label\\": \\"Submit\\" }] }) }"
          as: r
    - ret_dyn:
        return: v::r

expired_then_prompt:
  tool:
    description: Expired ask followed by prompt
  skill:
    description: Expired ask followed by prompt
  steps:
    - ask_old:
        receive:
          ask:
            of: finance
            say: "Approve?"
            answers:
              - { name: ok, label: OK }
          until: "2020-01-01T00:00:00.000Z"
          as: decision
    - follow:
        prompt:
          type: input
          name: note
          message: "Note?"
        result: note
    - done:
        return:
          decision: v::decision
          note: v::note

fmt_uri:
  tool:
    description: URI format check
  steps:
    - ask_uri:
        receive:
          ask:
            of: finance
            say: "Link?"
            form:
              type: object
              properties:
                u:
                  type: string
                  title: U
                  format: uri
              required: [u]
            answers:
              - { name: submit, label: Submit }
          as: r
    - done:
        return: v::r

fmt_dt:
  tool:
    description: Date-time format check
  steps:
    - ask_dt:
        receive:
          ask:
            of: finance
            say: "When?"
            form:
              type: object
              properties:
                dt:
                  type: string
                  title: DT
                  format: date-time
              required: [dt]
            answers:
              - { name: submit, label: Submit }
          as: r
    - done:
        return: v::r

until_before_secret:
  tool:
    description: Invalid until checked before secret guard
  steps:
    - read:
        assign:
          - k: "e::ctx.secret(\\"tok\\")?"
    - ask_bad:
        receive:
          ask:
            of: finance
            say: "e::format!(\\"Use {}?\\", v::k.as_str().unwrap_or(\\"\\"))"
            answers:
              - { name: ok, label: OK }
          until: "e::serde_json::json!(\\"not-a-date\\")"
          as: r
    - done:
        return: v::r

ctrl_name:
  tool:
    description: Control char JSON quoting
  steps:
    - ask_bad:
        receive:
          ask: "e::serde_json::json!({ \\"of\\": \\"finance\\", \\"say\\": \\"Pick?\\", \\"answers\\": [{ \\"name\\": \\"a\\\\u{1}b\\", \\"label\\": \\"Bad\\" }] })"
          as: r
    - done:
        return: v::r

dup_after_invalid:
  tool:
    description: Duplicate answer reported after invalid label
  steps:
    - ask_bad:
        receive:
          ask: "e::serde_json::json!({ \\"of\\": \\"finance\\", \\"say\\": \\"Pick?\\", \\"answers\\": [{ \\"name\\": \\"ok\\", \\"label\\": \\"OK\\" }, { \\"name\\": \\"ok\\", \\"label\\": \\"\\" }] })"
          as: r
    - done:
        return: v::r

prompt_changed_a2a:
  skill:
    description: Question changes on second call
  steps:
    - label:
        import: src:flip
        call: next_label
        result: qlabel
    - first:
        receive:
          ask:
            of: finance
            say: v::qlabel
            answers:
              - { name: ok, label: OK }
          as: a1
    - done:
        return: v::a1

prompt_retry_pty:
  steps:
    - ask_val:
        prompt:
          type: input
          name: word
          message: "Word?"
          validate: "e::|v| { let s = v.as_str().unwrap_or(\\"\\"); if s.len() >= 2 { Ok(()) } else { Err(\\"too short\\".to_string()) } }"
        result: word
    - done:
        return: v::word

rcv_retry_pty:
  steps:
    - ask_form:
        receive:
          ask:
            of: finance
            say: "Word?"
            form:
              type: object
              properties:
                word:
                  type: string
                  title: Word
                  minLength: 2
              required: [word]
            answers:
              - { name: submit, label: Submit }
          as: r
    - done:
        return: v::r
`,
    });

    // 1. Expired until: + follow-up prompt: on MCP 2025, MCP 2026, and A2A
    const m25 = createMcpStdio(reg.bin, { TOK: 'sk-reg-secret-1234' });
    try {
      await m25.init('2025-11-25');
      let prompts = 0;
      m25.setOnServerReq((msg) => {
        prompts++;
        m25.send({ jsonrpc: '2.0', id: msg.id, result: { action: 'accept', content: { note: 'hello' } } });
      });
      const rExp = await m25.req('tools/call', { name: 'expired_then_prompt', arguments: {} });
      expect(prompts).toBe(1);
      expect(JSON.parse(rExp.result.content[0].text)).toEqual({ decision: null, note: { note: 'hello' } });

      // 4. Non-ASCII date-time must refuse cleanly (no panic)
      m25.setOnServerReq((msg) => {
        m25.send({ jsonrpc: '2.0', id: msg.id, result: { action: 'accept', content: { dt: '2026-01-01T10:00:0éZ' } } });
      });
      const rDt = await m25.req('tools/call', { name: 'fmt_dt', arguments: {} });
      expect(rDt.result.isError).toBe(true);
      expect(rDt.result._meta['ai.flownet/error'].code).toBe('PROMPT_INVALID');
      expect(rDt.result.content[0].text).not.toContain('byte index');

      // 5. format: uri matches WHATWG URL rules + refuses javascript/data/vbscript
      const badUris = [
        'http://', 'ftp://', 'http://a:99999', 'http://a:65536', 'http://1.2.3.999',
        'http://xn--', 'http://a%2fb', 'foo://h:99999', 'http://a<b', 'http://[::1',
        'javascript:alert(1)', 'data:text/plain,x', 'vbscript:msgbox(1)',
      ];
      for (const u of badUris) {
        let tries = 0;
        let seenMsg = '';
        m25.setOnServerReq((msg) => {
          tries++;
          if (tries === 1) {
            m25.send({ jsonrpc: '2.0', id: msg.id, result: { action: 'accept', content: { u } } });
          } else {
            seenMsg = msg.params.message || '';
            m25.send({ jsonrpc: '2.0', id: msg.id, result: { action: 'accept', content: { u: 'https://ok.example/a' } } });
          }
        });
        const ru = await m25.req('tools/call', { name: 'fmt_uri', arguments: {} });
        if (tries === 1) {
          expect(ru.result.isError).toBe(true);
          expect(ru.result._meta['ai.flownet/error'].code).toBe('PROMPT_INVALID');
          expect(ru.result.content[0].text).toMatch(/uri/i);
        } else {
          expect(ru.result.isError).not.toBe(true);
          expect(tries).toBe(2);
          expect(seenMsg).toContain('U must be a valid uri');
        }
      }
      for (const u of ['https://example.com/a']) {
        m25.setOnServerReq((msg) => {
          m25.send({ jsonrpc: '2.0', id: msg.id, result: { action: 'accept', content: { u } } });
        });
        const ru = await m25.req('tools/call', { name: 'fmt_uri', arguments: {} });
        expect(ru.result.isError).not.toBe(true);
        expect(JSON.parse(ru.result.content[0].text).data).toEqual({ u });
      }

      // 7. until: checked before secret guard/ask, JSON quoting for \u0001, dup-answer after validation
      const rOrd = await m25.req('tools/call', { name: 'until_before_secret', arguments: {} });
      expect(rOrd.result.isError).toBe(true);
      expect(rOrd.result.content[0].text).toMatch(/until/i);
      expect(rOrd.result.content[0].text).not.toContain('would show the value of the secret');

      const rCtrl = await m25.req('tools/call', { name: 'ctrl_name', arguments: {} });
      expect(rCtrl.result.isError).toBe(true);
      expect(rCtrl.result.content[0].text).toContain('"a\\u0001b"');
      expect(rCtrl.result.content[0].text).not.toContain('\\u{1}');

      const rDup = await m25.req('tools/call', { name: 'dup_after_invalid', arguments: {} });
      expect(rDup.result.isError).toBe(true);
      expect(rDup.result.content[0].text).toContain('the label of ok');
      expect(rDup.result.content[0].text).not.toContain('names each answer once');
    } finally {
      m25.close();
    }

    // 4 & 5. Piped terminal directly exercises rcv_format_uri ("foo:") and rcv_format_date_time (non-ASCII without panic)
    const pipeFoo = runBin(reg.bin, ['--which', 'fmt_uri', '--stdout-format', 'json'], { input: 'foo:\n' });
    expect(pipeFoo.code).toBe(0);
    expect(JSON.parse(pipeFoo.out.slice(pipeFoo.out.indexOf('{'))).data).toEqual({ u: 'foo:' });

    const pipeDt = runBin(reg.bin, ['--which', 'fmt_dt', '--stdout-format', 'json'], { input: '2026-01-01T10:00:0éZ\n2026-01-01T10:00:00Z\n' });
    expect(pipeDt.code).toBe(0);
    expect(pipeDt.err).not.toContain('byte index');
    expect(JSON.parse(pipeDt.out.slice(pipeDt.out.indexOf('{'))).data).toEqual({ dt: '2026-01-01T10:00:00Z' });

    // 1. MCP 2026-07-28 HTTP expired until: + follow-up prompt:
    const srv = await startMcpHttp(reg.bin, { TOK: 'sk-reg-secret-1234' });
    try {
      const s1 = await srv.callTool('expired_then_prompt', {});
      expect(s1.result.resultType).toBe('input_required');
      const reqKey = Object.keys(s1.result.inputRequests)[0];
      expect(reqKey).toBe('q1');
      const s2 = await srv.callTool('expired_then_prompt', {}, {
        requestState: s1.result.requestState,
        inputResponses: { [reqKey]: { action: 'accept', content: { note: 'hello-26' } } },
      });
      expect(JSON.parse(s2.result.content[0].text)).toEqual({ decision: null, note: { note: 'hello-26' } });
    } finally {
      srv.close();
    }

    // 1 & 8. A2A: expired until: omits "answer" key + follow-up prompt works; PROMPT_CHANGED drops "asking" and keeps answers
    const a2a = await startA2aHttp(reg.bin, { TOK: 'sk-reg-secret-1234' });
    try {
      const e1 = await a2a.rpc('SendMessage', {
        message: { messageId: 're1', role: 'ROLE_USER', parts: [{ data: {} }], metadata: { skill: 'expired_then_prompt' } },
      });
      expect(stateOf(e1.result.task)).toBe('input-required');
      const firstAns = e1.result.task.metadata?.answers?.[0];
      expect(firstAns?.timeout).toBe(true);
      expect('answer' in firstAns).toBe(false);

      const e2 = await a2a.rpc('SendMessage', {
        message: {
          messageId: 're2',
          role: 'ROLE_USER',
          taskId: e1.result.task.id,
          contextId: e1.result.task.contextId,
          parts: [{ text: 'hello-a2a' }],
        },
      });
      expect(stateOf(e2.result.task)).toBe('completed');
      expect(artifactOf(e2.result.task)).toEqual({ decision: null, note: { note: 'hello-a2a' } });

      // PROMPT_CHANGED drops "asking" and keeps the recorded answer(s)
      const pc1 = await a2a.rpc('SendMessage', {
        message: { messageId: 'pc1', role: 'ROLE_USER', parts: [{ data: {} }], metadata: { skill: 'prompt_changed_a2a' } },
      });
      expect(stateOf(pc1.result.task)).toBe('input-required');
      expect(pc1.result.task.metadata?.asking).toBe('Q1-first');
      const pc2 = await a2a.rpc('SendMessage', {
        message: {
          messageId: 'pc2',
          role: 'ROLE_USER',
          taskId: pc1.result.task.id,
          contextId: pc1.result.task.contextId,
          parts: [{ data: { answer: 'ok' } }],
        },
      });
      expect(stateOf(pc2.result.task)).toBe('failed');
      expect(textOf(pc2.result.task.status.message)).toContain('Q1-second');
      expect('asking' in (pc2.result.task.metadata || {})).toBe(false);
      expect(pc2.result.task.metadata?.answers?.length).toBe(1);
    } finally {
      a2a.close();
    }

    // 6. Real PTY keeps typed text on validation refusal ("a" -> Enter -> "nn" -> Enter => "ann")
    if (!IS_WIN) {
      const pyRetry = `
import json, os, pty, select, subprocess, sys, time
exe, args_json = sys.argv[1], sys.argv[2]
args = json.loads(args_json)
master, slave = pty.openpty()
err_r, err_w = os.pipe()
proc = subprocess.Popen([exe, *args], stdin=slave, stdout=slave, stderr=err_w, close_fds=True)
os.close(slave)
os.close(err_w)
out = b""
def drain(dur):
    global out
    end = time.time() + dur
    while time.time() < end:
        r, _, _ = select.select([master], [], [], 0.05)
        if r:
            try:
                d = os.read(master, 4096)
                if not d: break
                out += d
            except OSError:
                break
drain(0.35)
os.write(master, b"a\\r")
drain(0.25)
os.write(master, b"nn\\r")
drain(0.4)
code = proc.wait(timeout=5)
drain(0.1)
err = os.read(err_r, 8192)
os.close(err_r)
os.close(master)
print(json.dumps({"code": code, "out": out.decode("utf-8", "replace"), "err": err.decode("utf-8", "replace")}))
`;
      const pPrompt = runPtyScript(pyRetry, { bin: reg.bin, args: ['--which', 'prompt_retry_pty', '--stdout-format', 'json'] });
      expect(pPrompt.code).toBe(0);
      expect(pPrompt.out).toContain('"word": "ann"');

      const pRcv = runPtyScript(pyRetry, { bin: reg.bin, args: ['--which', 'rcv_retry_pty', '--stdout-format', 'json'] });
      expect(pRcv.code).toBe(0);
      expect(pRcv.out).toContain('"word": "ann"');
    }
  }, 180_000);
});
