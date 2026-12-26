import { expect } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';

export const ROOT = path.resolve(import.meta.dir, '..', '..');
export const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
export const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
export const FRUN_CLI = path.join(ROOT, 'src', 'frun-cli', 'index.js');

export const SHARED_KEY = 'shared-mcp-state-key-0123456789abcdef-alpha';
export const OTHER_KEY = 'other-mcp-state-key-0123456789abcdef-bravo!!';
export const SHORT_ASCII = 'short-secret-value-31-bytes-123'; // 31 bytes
export const SHORT_UTF8 = 'é'.repeat(15) + 'a'; // 15*2 + 1 = 31 UTF-8 bytes
export const ENV_TEST_KEY = 'child-env-leak-check-key-0123456789abcdef';

export function createDirTracker() {
  const dirs = [];
  const makeDir = (prefix) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    dirs.push(dir);
    return dir;
  };
  const cleanup = () => {
    for (const d of dirs) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
    }
  };
  return { makeDir, cleanup };
}

export function makeEnv(extra = {}, { dropStateKey = false } = {}) {
  const env = { ...process.env };
  if (process.platform === 'win32') delete env.Path;
  if (dropStateKey) {
    for (const k of Object.keys(env)) {
      if (k.toLowerCase() === 'fnet_mcp_state_key') delete env[k];
    }
  }
  return {
    ...env,
    PATH: [path.dirname(process.execPath), env.PATH || ''].filter(Boolean).join(path.delimiter),
    ...extra,
  };
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
    s.on('error', reject);
  });
}

export async function waitForReady(url, proc, getLogs, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`Server exited early (${proc.exitCode}): ${getLogs()}`);
    }
    try {
      await fetch(url);
      return;
    } catch {}
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out waiting for ${url}: ${getLogs()}`);
}

export async function startHttpServer(cmd, args, extraEnv = {}, { dropStateKey = false } = {}) {
  const port = await freePort();
  let logs = '';
  const proc = spawn(cmd, [...args, '--cli-host', '127.0.0.1', '--cli-port', String(port)], {
    env: makeEnv(extraEnv, { dropStateKey }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (d) => { logs += d.toString('utf8'); });
  proc.stderr.on('data', (d) => { logs += d.toString('utf8'); });
  await waitForReady(`http://127.0.0.1:${port}/`, proc, () => logs);
  const stop = async () => {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    try { proc.kill('SIGTERM'); } catch {}
    await Promise.race([
      new Promise((resolve) => proc.once('exit', resolve)),
      new Promise((resolve) => setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch {}
        resolve();
      }, 3_000)),
    ]);
  };
  return { port, url: `http://127.0.0.1:${port}/mcp`, stop, getLogs: () => logs };
}

export async function parseHttpResponse(res) {
  const ct = res.headers.get('content-type') || '';
  const text = await res.text();
  if (ct.includes('text/event-stream')) {
    const events = [];
    for (const chunk of text.split(/\r?\n\r?\n/)) {
      const data = chunk
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trim())
        .join('\n');
      if (data) events.push(JSON.parse(data));
    }
    return { status: res.status, events, raw: events.at(-1) };
  }
  if (!text.trim()) return { status: res.status, raw: null };
  return { status: res.status, raw: JSON.parse(text) };
}

export async function mcpPost2026(url, body) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'Mcp-Protocol-Version': '2026-07-28',
  };
  if (body?.method) headers['Mcp-Method'] = body.method;
  if ((body?.method === 'tools/call' || body?.method === 'prompts/get') && body?.params?.name) {
    headers['Mcp-Name'] = body.params.name;
  } else if (body?.method === 'resources/read' && body?.params?.uri) {
    headers['Mcp-Name'] = body.params.uri;
  }
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  return { res, parsed: await parseHttpResponse(res) };
}

export function makeCall2026(id, name, args, { requestState, inputResponses } = {}) {
  const params = {
    name,
    arguments: args,
    _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
    },
    ...(requestState !== undefined ? { requestState } : {}),
    ...(inputResponses !== undefined ? { inputResponses } : {}),
  };
  return { jsonrpc: '2.0', id, method: 'tools/call', params };
}

export function makePrompt2026(id, name, args, { requestState, inputResponses } = {}) {
  const params = {
    name,
    arguments: args,
    _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
    },
    ...(requestState !== undefined ? { requestState } : {}),
    ...(inputResponses !== undefined ? { inputResponses } : {}),
  };
  return { jsonrpc: '2.0', id, method: 'prompts/get', params };
}

export function makeResource2026(id, uri, { requestState, inputResponses } = {}) {
  const params = {
    uri,
    _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
    },
    ...(requestState !== undefined ? { requestState } : {}),
    ...(inputResponses !== undefined ? { inputResponses } : {}),
  };
  return { jsonrpc: '2.0', id, method: 'resources/read', params };
}

export function tamperB64UrlByte(b64url) {
  const buf = Buffer.from(b64url, 'base64url');
  buf[buf.length - 1] ^= 0xff;
  return buf.toString('base64url');
}

export function buildProject(cliEntry, dir, files, extraArgs = [], extraEnv = {}) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  const r = spawnSync(process.execPath, [cliEntry, 'build', ...extraArgs], {
    cwd: dir,
    encoding: 'utf8',
    env: makeEnv(extraEnv),
    timeout: 240_000,
  });
  if (r.status !== 0) {
    throw new Error(`Build failed (${r.status}) in ${dir}:\nSTDOUT:\n${r.stdout}\nSTDERR:\n${r.stderr}`);
  }
  return r;
}

export function findBuiltBinary(dir, runtime, name, cargoTargetDir = null) {
  const exe = process.platform === 'win32' ? '.exe' : '';
  if (runtime === 'rust') {
    const wsBin = path.join(dir, '.workspace', 'rust', '.bin', `${name}${exe}`);
    if (fs.existsSync(wsBin)) return wsBin;
    if (cargoTargetDir) {
      const releaseBin = path.join(cargoTargetDir, 'release', `${name}${exe}`);
      if (fs.existsSync(releaseBin)) return releaseBin;
      const debugBin = path.join(cargoTargetDir, 'debug', `${name}${exe}`);
      if (fs.existsSync(debugBin)) return debugBin;
    }
    const localRelease = path.join(dir, '.workspace', 'rust', 'target', 'release', `${name}${exe}`);
    if (fs.existsSync(localRelease)) return localRelease;
  }
  const out = path.join(dir, 'dist', 'cli', 'index.js');
  if (fs.existsSync(out)) return out;
  const ws = path.join(dir, '.workspace', 'bun', 'src', 'cli', 'index.js');
  if (fs.existsSync(ws)) return ws;
  throw new Error(`Built output not found for ${runtime} ${name} in ${dir}`);
}

export function bunFlowSigningYml() {
  return `name: state-sign-bun
input:
  type: object
features:
  runtime:
    type: bun
  cli:
    enabled: true
    mcp:
      enabled: true
      sdk: 2
      http: true
flows:
  main:
    steps:
      - done:
          return: "ok"
  ask_a:
    tool: true
    params:
      - a: 0
      - b: 0
    steps:
      - q1:
          prompt:
            type: input
            name: first
            message: "First?"
          result: r1
      - q2:
          prompt:
            type: input
            name: second
            message: "Second?"
          result: r2
      - done:
          return: "e::({ first: v.r1.first, second: v.r2.second, a: v.a, b: v.b })"
  ask_b:
    tool: true
    steps:
      - q1:
          prompt:
            type: input
            name: first
            message: "Other?"
          result: r1
      - done:
          return: "e::({ other: v.r1.first })"
  ask_until:
    tool: true
    steps:
      - wait_q:
          receive:
            ask:
              of: reviewer
              say: "Confirm?"
              form:
                type: object
                properties:
                  ok:
                    type: boolean
                required: [ok]
              answers:
                - { name: yes, label: Yes }
            until: "e::new Date(Date.now() + 30 * 60 * 1000)"
            as: ans
      - done:
          return: "e::({ ans: v.ans })"
  ask_prompt:
    prompt-template: true
    steps:
      - q1:
          prompt:
            type: input
            name: topic
            message: "Topic?"
          result: r1
      - done:
          return: "e::[{ role: 'user', content: { type: 'text', text: v.r1.topic } }]"
  ask_resource:
    resource: "demo://notes/{id}"
    params:
      - id: ""
    steps:
      - q1:
          prompt:
            type: input
            name: note
            message: "Note?"
          result: r1
      - done:
          return: "e::('note:' + (v.id || '') + ':' + v.r1.note)"
  leak_key:
    tool: true
    params:
      - msg: ""
    steps:
      - boom:
          raise:
            message: "e::'leaked=' + v.msg"
`;
}

export function bunNodeNoSecretsYml() {
  return `name: state-key-bun-node
features:
  runtime:
    type: bun
  cli:
    enabled: true
    mcp:
      enabled: true
      sdk: 2
      http: true
`;
}

export function rustFlowSigningYml() {
  return `name: state-sign-rust
features:
  runtime:
    type: rust
  cli:
    enabled: true
    mcp:
      enabled: true
      http: true
flows:
  main:
    steps:
      - done:
          return: "ok"
  ask_a:
    tool: true
    params:
      - a: 0
      - b: 0
    steps:
      - q1:
          prompt:
            type: input
            name: first
            message: "First?"
          result: r1
      - q2:
          prompt:
            type: input
            name: second
            message: "Second?"
          result: r2
      - done:
          return:
            first: 'e::v::r1.get("first").cloned().unwrap_or(serde_json::Value::Null)'
            second: 'e::v::r2.get("second").cloned().unwrap_or(serde_json::Value::Null)'
  leak_key:
    tool: true
    params:
      - msg: ""
    steps:
      - boom:
          raise:
            message: 'e::format!("leaked={}", v::msg.as_str().unwrap_or(""))'
`;
}

export function rustFlowNoElicitYml() {
  return `name: state-key-rust-noelicit
features:
  runtime:
    type: rust
  cli:
    enabled: true
    mcp:
      enabled: true
      http: true
flows:
  main:
    steps:
      - done:
          return: "ok"
  leak_key:
    tool: true
    params:
      - msg: ""
    steps:
      - boom:
          raise:
            message: 'e::format!("leaked={}", v::msg.as_str().unwrap_or(""))'
`;
}

export function rustSyncNodeNoSecretsYml() {
  return `name: state-key-rust-sync-node
features:
  runtime:
    type: rust
  cli:
    enabled: true
    mcp:
      enabled: true
      http: true
`;
}

export function makeFakeCallBin(dir, name = 'envprobe') {
  const binPath = path.join(dir, name);
  const script = `#!/usr/bin/env bun
const fs = require('node:fs');
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  const envCopy = {};
  for (const k of Object.keys(process.env)) {
    if (k.toLowerCase() === 'fnet_mcp_state_key') envCopy[k] = process.env[k];
  }
  const hasKey = Object.keys(envCopy).length > 0;
  process.stdout.write(JSON.stringify({ hasKey, keys: Object.keys(envCopy) }) + '\\n');
});
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(binPath)).digest('hex');
  const homeDir = path.join(dir, 'fake-home');
  const regDir = path.join(homeDir, '.fnet', 'metadata');
  fs.mkdirSync(regDir, { recursive: true });
  fs.writeFileSync(
    path.join(regDir, 'binaries.json'),
    JSON.stringify({
      binaries: {
        [name]: {
          path: binPath,
          sha256,
          protocols: ['call/1'],
          isSymlink: false,
        },
      },
    }),
    'utf8'
  );
  return { homeDir, binPath, name };
}

export function assertInvalidStateError(parsed, forbiddenToken) {
  expect(parsed.raw?.error?.code).toBe(-32602);
  expect(parsed.raw?.result).toBeUndefined();
  const body = JSON.stringify(parsed.raw);
  if (forbiddenToken && forbiddenToken.length >= 6) {
    expect(body).not.toContain(forbiddenToken);
  }
}
