import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const FRUN_CLI = path.join(ROOT, 'src', 'frun-cli', 'index.js');
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-557-pr2-target-');
const TMP_DIRS = CARGO_TARGET.owned ? [CARGO_TARGET.dir] : [];

const SHARED_KEY = 'shared-mcp-state-key-0123456789abcdef-alpha';
const OTHER_KEY = 'other-mcp-state-key-0123456789abcdef-bravo!!';
const SHORT_ASCII = 'short-secret-value-31-bytes-123'; // 31 bytes
const SHORT_UTF8 = 'é'.repeat(15) + 'a'; // 15*2 + 1 = 31 UTF-8 bytes
const ENV_TEST_KEY = 'child-env-leak-check-key-0123456789abcdef';

function makeDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

function makeEnv(extra = {}, { dropStateKey = false } = {}) {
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

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
    s.on('error', reject);
  });
}

async function waitForReady(url, proc, getLogs, timeoutMs = 15_000) {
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

async function startHttpServer(cmd, args, extraEnv = {}, { dropStateKey = false } = {}) {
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

async function parseHttpResponse(res) {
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

async function mcpPost2026(url, body) {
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

function makeCall2026(id, name, args, { requestState, inputResponses } = {}) {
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

function makePrompt2026(id, name, args, { requestState, inputResponses } = {}) {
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

function makeResource2026(id, uri, { requestState, inputResponses } = {}) {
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

function tamperB64UrlByte(b64url) {
  const buf = Buffer.from(b64url, 'base64url');
  buf[buf.length - 1] ^= 0xff;
  return buf.toString('base64url');
}

function buildProject(cliEntry, dir, files, extraArgs = [], extraEnv = {}) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  const r = spawnSync(process.execPath, [cliEntry, 'build', ...extraArgs], {
    cwd: dir,
    encoding: 'utf8',
    env: makeEnv({
      CARGO_TARGET_DIR: CARGO_TARGET.dir,
      ...extraEnv,
    }),
    timeout: 240_000,
  });
  if (r.status !== 0) {
    throw new Error(`Build failed (${r.status}) in ${dir}:\nSTDOUT:\n${r.stdout}\nSTDERR:\n${r.stderr}`);
  }
  return r;
}

function findBuiltBinary(dir, runtime, name) {
  const exe = process.platform === 'win32' ? '.exe' : '';
  if (runtime === 'rust') {
    const wsBin = path.join(dir, '.workspace', 'rust', '.bin', `${name}${exe}`);
    if (fs.existsSync(wsBin)) return wsBin;
    const releaseBin = path.join(CARGO_TARGET.dir, 'release', `${name}${exe}`);
    if (fs.existsSync(releaseBin)) return releaseBin;
    const debugBin = path.join(CARGO_TARGET.dir, 'debug', `${name}${exe}`);
    if (fs.existsSync(debugBin)) return debugBin;
    const localRelease = path.join(dir, '.workspace', 'rust', 'target', 'release', `${name}${exe}`);
    if (fs.existsSync(localRelease)) return localRelease;
  }
  const out = path.join(dir, 'dist', 'cli', 'index.js');
  if (fs.existsSync(out)) return out;
  const ws = path.join(dir, '.workspace', 'bun', 'src', 'cli', 'index.js');
  if (fs.existsSync(ws)) return ws;
  throw new Error(`Built output not found for ${runtime} ${name} in ${dir}`);
}

function bunFlowSigningYml() {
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

function bunNodeNoSecretsYml() {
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

function rustFlowSigningYml() {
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

function rustFlowNoElicitYml() {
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

function rustSyncNodeNoSecretsYml() {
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

function makeFakeCallBin(dir, name = 'envprobe') {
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

function assertInvalidStateError(parsed, forbiddenToken) {
  expect(parsed.raw?.error?.code).toBe(-32602);
  expect(parsed.raw?.result).toBeUndefined();
  const body = JSON.stringify(parsed.raw);
  if (forbiddenToken && forbiddenToken.length >= 6) {
    expect(body).not.toContain(forbiddenToken);
  }
}

describe('MCP 2026-07-28 requestState signing, FNET_MCP_STATE_KEY, and child env isolation', () => {
  let bunFlowDir;
  let bunFlowCli;
  let bunNodeDir;
  let bunNodeCli;
  let rustFlowDir;
  let rustFlowBin;
  let rustNoElicitDir;
  let rustNoElicitBin;
  let rustSyncNodeDir;
  let rustSyncNodeBin;

  beforeAll(() => {
    bunFlowDir = makeDir('fnet-557-pr2-bun-flow-');
    buildProject(FNET_CLI, bunFlowDir, { 'fnet.yml': bunFlowSigningYml() }, ['--mode', 'build']);
    bunFlowCli = findBuiltBinary(bunFlowDir, 'bun', 'state-sign-bun');

    bunNodeDir = makeDir('fnet-557-pr2-bun-node-');
    buildProject(
      FNODE_CLI,
      bunNodeDir,
      {
        'fnode.yml': bunNodeNoSecretsYml(),
        'src/index.js': `export default async function (input) { throw new Error('node-leak=' + (input?.msg || '')); }\n`,
      },
      []
    );
    bunNodeCli = findBuiltBinary(bunNodeDir, 'bun', 'state-key-bun-node');

    if (HAS_CARGO) {
      const warnEnv = { RUSTFLAGS: '-D warnings' };

      rustFlowDir = makeDir('fnet-557-pr2-rust-flow-');
      buildProject(FNET_CLI, rustFlowDir, { 'fnet.yml': rustFlowSigningYml() }, ['--mode', 'build'], warnEnv);
      rustFlowBin = findBuiltBinary(rustFlowDir, 'rust', 'state-sign-rust');

      rustNoElicitDir = makeDir('fnet-557-pr2-rust-noelicit-');
      buildProject(FNET_CLI, rustNoElicitDir, { 'fnet.yml': rustFlowNoElicitYml() }, ['--mode', 'build'], warnEnv);
      rustNoElicitBin = findBuiltBinary(rustNoElicitDir, 'rust', 'state-key-rust-noelicit');

      rustSyncNodeDir = makeDir('fnet-557-pr2-rust-syncnode-');
      buildProject(
        FNODE_CLI,
        rustSyncNodeDir,
        {
          'fnode.yml': rustSyncNodeNoSecretsYml(),
          'src/index.rs': `pub fn default(input: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> { let m = input.get("msg").and_then(|v| v.as_str()).unwrap_or(""); Err(format!("sync-leak={m}").into()) }\n`,
        },
        ['--dev'],
        warnEnv
      );
      rustSyncNodeBin = findBuiltBinary(rustSyncNodeDir, 'rust', 'state-key-rust-sync-node');
    }
  }, 300_000);

  afterAll(() => {
    for (const d of TMP_DIRS) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
    }
  });

  test('Bun builds flow and node MCP v2 servers without secrets:', () => {
    expect(fs.existsSync(bunFlowCli)).toBe(true);
    expect(fs.existsSync(bunNodeCli)).toBe(true);
  }, 60_000);

  test('Bun signs 2026-07-28 requestState across tools, prompts, resources, and receive: ask until: and rejects tampered/mismatched tokens with -32602', async () => {
    const serverA = await startHttpServer(process.execPath, [bunFlowCli, '--cli-mode', 'mcp', '--mcp-transport', 'http'], {
      FNET_MCP_STATE_KEY: SHARED_KEY,
    });
    const serverB = await startHttpServer(process.execPath, [bunFlowCli, '--cli-mode', 'mcp', '--mcp-transport', 'http'], {
      FNET_MCP_STATE_KEY: OTHER_KEY,
    });
    try {
      // 1. Happy path tools/call + canonical key order ({a:1,b:2} -> {b:2,a:1})
      const r1 = await mcpPost2026(serverA.url, makeCall2026(1, 'ask_a', { a: 1, b: 2 }));
      const token1 = r1.parsed.raw?.result?.requestState;
      expect(typeof token1).toBe('string');
      expect(token1.startsWith('fn1.')).toBe(true);

      const r2 = await mcpPost2026(serverA.url, makeCall2026(2, 'ask_a', { b: 2, a: 1 }, {
        requestState: token1,
        inputResponses: { q0: { action: 'accept', content: { first: 'hello' } } },
      }));
      const token2 = r2.parsed.raw?.result?.requestState;
      expect(typeof token2).toBe('string');
      expect(token2.startsWith('fn1.')).toBe(true);

      const r3 = await mcpPost2026(serverA.url, makeCall2026(3, 'ask_a', { a: 1, b: 2 }, {
        requestState: token2,
        inputResponses: { q1: { action: 'accept', content: { second: 'world' } } },
      }));
      expect(r3.parsed.raw?.result?.isError).toBeUndefined();
      const body3 = JSON.parse(r3.parsed.raw?.result?.content?.[0]?.text || '{}');
      expect(body3).toEqual({ first: 'hello', second: 'world', a: 1, b: 2 });

      // 2. Reject empty, corrupt, unsigned base64url JSON, tampered payload, tampered MAC
      const unsignedLegacy = Buffer.from(JSON.stringify({ answers: [], asking: 'First?', progressed: 0 }), 'utf8').toString('base64url');
      const [, payloadB64, macB64] = token1.split('.');
      const forgedPayload = Buffer.from(JSON.stringify({ answers: [{ action: 'accept', content: { first: 'evil' }, message: 'First?' }], asking: 'Second?', progressed: 0 }), 'utf8').toString('base64url');
      const badMac = tamperB64UrlByte(macB64);

      for (const badToken of ['', 'not-a-token', unsignedLegacy, `fn1.${forgedPayload}.${macB64}`, `fn1.${payloadB64}.${badMac}`]) {
        const res = await mcpPost2026(serverA.url, makeCall2026(10, 'ask_a', { a: 1, b: 2 }, {
          requestState: badToken,
          inputResponses: { q0: { action: 'accept', content: { first: 'x' } } },
        }));
        assertInvalidStateError(res.parsed, badToken);
      }

      // 3. Wrong key (serverB)
      const wrongKeyRes = await mcpPost2026(serverB.url, makeCall2026(11, 'ask_a', { a: 1, b: 2 }, {
        requestState: token1,
        inputResponses: { q0: { action: 'accept', content: { first: 'x' } } },
      }));
      assertInvalidStateError(wrongKeyRes.parsed, token1);

      // 4. Wrong target (ask_a token replayed on ask_b)
      const wrongTargetRes = await mcpPost2026(serverA.url, makeCall2026(12, 'ask_b', { a: 1, b: 2 }, {
        requestState: token1,
        inputResponses: { q0: { action: 'accept', content: { first: 'x' } } },
      }));
      assertInvalidStateError(wrongTargetRes.parsed, token1);

      // 5. Wrong args ({a:1,b:2} token replayed with {a:99,b:2})
      const wrongArgsRes = await mcpPost2026(serverA.url, makeCall2026(13, 'ask_a', { a: 99, b: 2 }, {
        requestState: token1,
        inputResponses: { q0: { action: 'accept', content: { first: 'x' } } },
      }));
      assertInvalidStateError(wrongArgsRes.parsed, token1);

      // 6. __proto__ args distinction (unit-tested directly on codec; MCP SDK's Zod request schema strips __proto__ before dispatch)
      const rsSrc = fs.readFileSync(path.join(ROOT, 'template/fnet/bun/src/cli/v2/modes/mcp/v2/tools/request-state.njk'), 'utf8')
        .replace(/^\{#[\s\S]*?#\}\s*/, '');
      const makeCodec = new Function('crypto', 'ProtocolError', 'ProtocolErrorCode', `${rsSrc}\nreturn createMcpRequestStateCodec;`);
      class FakeProtocolError extends Error { constructor(code, message) { super(message); this.code = code; } }
      const unitCodec = makeCodec(crypto, FakeProtocolError, { InvalidParams: -32602 })(Buffer.from(SHARED_KEY, 'utf8'));
      const pArg1 = JSON.parse('{"__proto__":{"x":1}}');
      const pArg2 = JSON.parse('{"__proto__":{"x":2}}');
      const pUnitTok = unitCodec.seal('tools/call', 'ask_a', pArg1, { answers: [], asking: 'First?' });
      expect(unitCodec.open('tools/call', 'ask_a', JSON.parse('{"__proto__":{"x":1}}'), pUnitTok)).toEqual({ answers: [], asking: 'First?' });
      expect(() => unitCodec.open('tools/call', 'ask_a', pArg2, pUnitTok)).toThrow();
      // Nested object canonical key order also matches
      const nestedTok = unitCodec.seal('tools/call', 'ask_a', { outer: { z: 1, a: [2, 3] }, k: true }, { ok: 1 });
      expect(unitCodec.open('tools/call', 'ask_a', { k: true, outer: { a: [2, 3], z: 1 } }, nestedTok)).toEqual({ ok: 1 });

      // 7. Wrong method (tools/call token replayed on prompts/get and resources/read)
      const wrongMethodPrompt = await mcpPost2026(serverA.url, makePrompt2026(16, 'ask_prompt', {}, {
        requestState: token1,
        inputResponses: { q0: { action: 'accept', content: { topic: 'x' } } },
      }));
      assertInvalidStateError(wrongMethodPrompt.parsed, token1);

      const wrongMethodResource = await mcpPost2026(serverA.url, makeResource2026(17, 'demo://notes/1', {
        requestState: token1,
        inputResponses: { q0: { action: 'accept', content: { note: 'x' } } },
      }));
      assertInvalidStateError(wrongMethodResource.parsed, token1);

      // 8. prompts/get happy path + mismatch
      const p1 = await mcpPost2026(serverA.url, makePrompt2026(18, 'ask_prompt', {}));
      const pTok = p1.parsed.raw?.result?.requestState;
      expect(pTok?.startsWith('fn1.')).toBe(true);
      const p2 = await mcpPost2026(serverA.url, makePrompt2026(19, 'ask_prompt', {}, {
        requestState: pTok,
        inputResponses: { q0: { action: 'accept', content: { topic: 'cats' } } },
      }));
      expect(p2.parsed.raw?.result?.messages?.[0]?.content?.text).toBe('cats');

      // 9. resources/read happy path + wrong URI target
      const res1 = await mcpPost2026(serverA.url, makeResource2026(20, 'demo://notes/42'));
      const resTok = res1.parsed.raw?.result?.requestState;
      expect(resTok?.startsWith('fn1.')).toBe(true);
      const resBadUri = await mcpPost2026(serverA.url, makeResource2026(21, 'demo://notes/99', {
        requestState: resTok,
        inputResponses: { q0: { action: 'accept', content: { note: 'hi' } } },
      }));
      assertInvalidStateError(resBadUri.parsed, resTok);
      const res2 = await mcpPost2026(serverA.url, makeResource2026(22, 'demo://notes/42', {
        requestState: resTok,
        inputResponses: { q0: { action: 'accept', content: { note: 'hi' } } },
      }));
      expect(res2.parsed.raw?.result?.contents?.[0]?.text).toBe('note:42:hi');

      // 10. receive: { ask } with until: tampered askingUntil
      const u1 = await mcpPost2026(serverA.url, makeCall2026(23, 'ask_until', {}));
      const uTok = u1.parsed.raw?.result?.requestState;
      expect(uTok?.startsWith('fn1.')).toBe(true);
      const [, uPayloadB64, uMacB64] = uTok.split('.');
      const uParsed = JSON.parse(Buffer.from(uPayloadB64, 'base64url').toString('utf8'));
      expect(typeof uParsed.askingUntil).toBe('string');
      const uTampered = Buffer.from(JSON.stringify({ ...uParsed, askingUntil: '2099-01-01T00:00:00.000Z' }), 'utf8').toString('base64url');
      const uBadRes = await mcpPost2026(serverA.url, makeCall2026(24, 'ask_until', {}, {
        requestState: `fn1.${uTampered}.${uMacB64}`,
        inputResponses: { q0: { action: 'accept', content: { ok: true } } },
      }));
      assertInvalidStateError(uBadRes.parsed, uTampered);
      const u2 = await mcpPost2026(serverA.url, makeCall2026(25, 'ask_until', {}, {
        requestState: uTok,
        inputResponses: { q0: { action: 'accept', content: { ok: true } } },
      }));
      const uBody = JSON.parse(u2.parsed.raw?.result?.content?.[0]?.text || '{}');
      expect(uBody.ans?.asked).toBe(true);
      expect(uBody.ans?.data?.ok).toBe(true);

      // 11. Shared key across restart (serverA2 with same SHARED_KEY completes token1)
      const serverA2 = await startHttpServer(process.execPath, [bunFlowCli, '--cli-mode', 'mcp', '--mcp-transport', 'http'], {
        FNET_MCP_STATE_KEY: SHARED_KEY,
      });
      try {
        const restarted = await mcpPost2026(serverA2.url, makeCall2026(26, 'ask_a', { a: 1, b: 2 }, {
          requestState: token1,
          inputResponses: { q0: { action: 'accept', content: { first: 'restarted' } } },
        }));
        expect(typeof restarted.parsed.raw?.result?.requestState).toBe('string');
      } finally {
        await serverA2.stop();
      }
    } finally {
      await serverA.stop();
      await serverB.stop();
    }
  }, 60_000);

  test('Bun short FNET_MCP_STATE_KEY fails fast without echoing value, and unconditional redaction works without secrets:', async () => {
    for (const bad of ['', SHORT_ASCII, SHORT_UTF8]) {
      const r = spawnSync(process.execPath, [bunFlowCli, '--cli-mode', 'mcp', '--mcp-transport', 'stdio'], {
        env: makeEnv({ FNET_MCP_STATE_KEY: bad }),
        encoding: 'utf8',
        input: '',
        timeout: 15_000,
      });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('FNET_MCP_STATE_KEY');
      expect(r.stderr).toContain('32 bytes');
      if (bad.length > 0) expect(r.stderr).not.toContain(bad);
    }

    // Flow MCP error redaction without secrets:
    const flowSrv = await startHttpServer(process.execPath, [bunFlowCli, '--cli-mode', 'mcp', '--mcp-transport', 'http'], {
      FNET_MCP_STATE_KEY: SHARED_KEY,
    });
    const nodeSrv = await startHttpServer(process.execPath, [bunNodeCli, '--cli-mode', 'mcp', '--mcp-transport', 'http'], {
      FNET_MCP_STATE_KEY: SHARED_KEY,
    });
    try {
      const fLeak = await mcpPost2026(flowSrv.url, makeCall2026(1, 'leak_key', { msg: SHARED_KEY }));
      const fText = fLeak.parsed.raw?.result?.content?.[0]?.text || '';
      expect(fText).not.toContain(SHARED_KEY);
      expect(fText).toContain('[secret FNET_MCP_STATE_KEY]');

      const nLeak = await mcpPost2026(nodeSrv.url, makeCall2026(2, 'state-key-bun-node', { msg: SHARED_KEY }));
      const nText = nLeak.parsed.raw?.result?.content?.[0]?.text || '';
      expect(nText).not.toContain(SHARED_KEY);
      expect(nText).toContain('[secret FNET_MCP_STATE_KEY]');
    } finally {
      await flowSrv.stop();
      await nodeSrv.stop();
    }

    // MCP startup removes FNET_MCP_STATE_KEY from process.env while two independent processes share the key.
    const inProcScript = `
      process.env.FNET_MCP_STATE_KEY = ${JSON.stringify(SHARED_KEY)};
      process.argv = [process.execPath, 'single', '--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0'];
      await import(${JSON.stringify(bunFlowCli)});
      console.log('STILL_SET=' + Object.prototype.hasOwnProperty.call(process.env, 'FNET_MCP_STATE_KEY'));
    `;
    const proc = spawn(process.execPath, ['-e', inProcScript], {
      env: makeEnv({ FNET_MCP_STATE_KEY: SHARED_KEY }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    proc.stdout.on('data', (d) => { out += d.toString('utf8'); });
    proc.stderr.on('data', (d) => { out += d.toString('utf8'); });
    try {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        if (out.includes('STILL_SET=') && out.includes('MCP endpoint:')) break;
        if (proc.exitCode !== null) throw new Error(`Env-check server exited early (${proc.exitCode}): ${out}`);
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(out).toContain('STILL_SET=false');
    } finally {
      try { proc.kill('SIGTERM'); } catch {}
      await Promise.race([
        new Promise((resolve) => proc.once('exit', resolve)),
        new Promise((resolve) => setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} resolve(); }, 3_000)),
      ]);
    }
  }, 60_000);

  test.if(HAS_CARGO)('Rust builds MCP flow (with & without elicitation) and sync fnode with -D warnings and no secrets:', () => {
    expect(fs.existsSync(rustFlowBin)).toBe(true);
    expect(fs.existsSync(rustNoElicitBin)).toBe(true);
    expect(fs.existsSync(rustSyncNodeBin)).toBe(true);
  }, 60_000);

  test.if(HAS_CARGO)('Rust FNET_MCP_STATE_KEY: shared across restart, short-key fail-fast (with & without elicitation), unconditional redaction, and cross-runtime -32602', async () => {
    // 1. Short-key fail-fast on both eliciting and non-eliciting Rust MCP servers
    for (const bin of [rustFlowBin, rustNoElicitBin]) {
      for (const bad of ['', SHORT_ASCII, SHORT_UTF8]) {
        const r = spawnSync(bin, ['--cli-mode', 'mcp', '--mcp-transport', 'stdio'], {
          env: makeEnv({ FNET_MCP_STATE_KEY: bad }),
          encoding: 'utf8',
          input: '',
          timeout: 15_000,
        });
        expect(r.status).toBe(1);
        expect(r.stderr).toContain('FNET_MCP_STATE_KEY');
        expect(r.stderr).toContain('32 bytes');
        if (bad.length > 0) expect(r.stderr).not.toContain(bad);
      }
    }

    const rustA1 = await startHttpServer(rustFlowBin, ['--cli-mode', 'mcp', '--mcp-transport', 'http'], { FNET_MCP_STATE_KEY: SHARED_KEY });
    const rustA2 = await startHttpServer(rustFlowBin, ['--cli-mode', 'mcp', '--mcp-transport', 'http'], { FNET_MCP_STATE_KEY: SHARED_KEY });
    const rustSync = await startHttpServer(rustSyncNodeBin, ['--cli-mode', 'mcp', '--mcp-transport', 'http'], { FNET_MCP_STATE_KEY: SHARED_KEY });
    const bunA = await startHttpServer(process.execPath, [bunFlowCli, '--cli-mode', 'mcp', '--mcp-transport', 'http'], { FNET_MCP_STATE_KEY: SHARED_KEY });
    try {
      // 2. Shared key across two Rust instances
      const rr1 = await mcpPost2026(rustA1.url, makeCall2026(1, 'ask_a', {}));
      const rustToken = rr1.parsed.raw?.result?.requestState;
      expect(typeof rustToken).toBe('string');
      expect(rustToken.startsWith('rs1.')).toBe(true);

      const rr2 = await mcpPost2026(rustA2.url, makeCall2026(2, 'ask_a', {}, {
        requestState: rustToken,
        inputResponses: { q0: { action: 'accept', content: { first: 'rust-cross' } } },
      }));
      expect(typeof rr2.parsed.raw?.result?.requestState).toBe('string');

      // 3. Cross-runtime rejection (same FNET_MCP_STATE_KEY, no crash)
      const br1 = await mcpPost2026(bunA.url, makeCall2026(3, 'ask_a', {}));
      const bunToken = br1.parsed.raw?.result?.requestState;
      expect(typeof bunToken).toBe('string');
      expect(bunToken.startsWith('fn1.')).toBe(true);

      const bunToRust = await mcpPost2026(rustA1.url, makeCall2026(4, 'ask_a', {}, {
        requestState: bunToken,
        inputResponses: { q0: { action: 'accept', content: { first: 'x' } } },
      }));
      assertInvalidStateError(bunToRust.parsed, bunToken);

      const rustToBun = await mcpPost2026(bunA.url, makeCall2026(5, 'ask_a', {}, {
        requestState: rustToken,
        inputResponses: { q0: { action: 'accept', content: { first: 'x' } } },
      }));
      assertInvalidStateError(rustToBun.parsed, rustToken);

      // 4. Both servers still healthy after cross-runtime -32602
      const rustOk = await mcpPost2026(rustA1.url, makeCall2026(6, 'ask_a', {}));
      expect(typeof rustOk.parsed.raw?.result?.requestState).toBe('string');
      const bunOk = await mcpPost2026(bunA.url, makeCall2026(7, 'ask_a', {}));
      expect(typeof bunOk.parsed.raw?.result?.requestState).toBe('string');

      // 5. Unconditional redaction on Rust flow and sync Rust node (no secrets:)
      const rLeak = await mcpPost2026(rustA1.url, makeCall2026(8, 'leak_key', { msg: SHARED_KEY }));
      const rText = rLeak.parsed.raw?.result?.content?.[0]?.text || '';
      expect(rText).not.toContain(SHARED_KEY);
      expect(rText).toContain('[secret FNET_MCP_STATE_KEY]');

      const sLeak = await mcpPost2026(rustSync.url, makeCall2026(9, 'state-key-rust-sync-node', { msg: SHARED_KEY }));
      const sText = sLeak.parsed.raw?.result?.content?.[0]?.text || '';
      expect(sText).not.toContain(SHARED_KEY);
      expect(sText).toContain('[secret FNET_MCP_STATE_KEY]');
    } finally {
      await rustA1.stop();
      await rustA2.stop();
      await rustSync.stop();
      await bunA.stop();
    }
  }, 60_000);

  test('Bun removes FNET_MCP_STATE_KEY in MCP mode (shell:, call: bin:, pipeline:, project fn) while default mode and frun pass it through', async () => {
    const dir = makeDir('fnet-557-pr2-env-bun-');
    const fakeBin = makeFakeCallBin(dir, 'envprobe557b');
    const shellOutFile = path.join(dir, 'shell-has.txt');
    const shellProbe = path.join(dir, 'shell-probe.js');
    fs.writeFileSync(
      shellProbe,
      `require('node:fs').writeFileSync(${JSON.stringify(shellOutFile)}, String(Object.prototype.hasOwnProperty.call(process.env, 'FNET_MCP_STATE_KEY')));\n`,
      'utf8'
    );
    const shellCmd = JSON.stringify(`bun ${shellProbe}`);
    const yml = `name: env-strip-bun
features:
  runtime:
    type: bun
  cli:
    enabled: true
    mcp:
      enabled: true
      sdk: 2
      http: true
commands:
  check:
    - "bun -e \\"console.log('FRUN_HAS=' + Object.prototype.hasOwnProperty.call(process.env, 'FNET_MCP_STATE_KEY'))\\""
flows:
  main:
    steps:
      - sh:
          shell: ${shellCmd}
      - cb:
          call: "bin:envprobe557b"
          result: cbRes
      - pl:
          pipeline: ${JSON.stringify(process.execPath)}
          format: json
          args:
            - "-e"
            - "console.log(JSON.stringify({ hasKey: Object.prototype.hasOwnProperty.call(process.env, 'FNET_MCP_STATE_KEY') }))"
          result: plRes
      - own:
          call: "src:own"
          result: ownRes
      - done:
          return: 'e::({ parentHas: Object.prototype.hasOwnProperty.call(process.env, "FNET_MCP_STATE_KEY"), cbHas: v.cbRes?.hasKey, plHas: v.plRes?.hasKey, ownHas: v.ownRes?.hasKey })'
  probe:
    tool: true
    steps:
      - sh:
          shell: ${shellCmd}
      - cb:
          call: "bin:envprobe557b"
          result: cbRes
      - pl:
          pipeline: ${JSON.stringify(process.execPath)}
          format: json
          args:
            - "-e"
            - "console.log(JSON.stringify({ hasKey: Object.prototype.hasOwnProperty.call(process.env, 'FNET_MCP_STATE_KEY') }))"
          result: plRes
      - own:
          call: "src:own"
          result: ownRes
      - done:
          return: 'e::({ parentHas: Object.prototype.hasOwnProperty.call(process.env, "FNET_MCP_STATE_KEY"), cbHas: v.cbRes?.hasKey, plHas: v.plRes?.hasKey, ownHas: v.ownRes?.hasKey })'
`;
    const ownJs = `import { spawnSync } from 'node:child_process';
export default function () {
  const r = spawnSync(process.execPath, ['-e', "console.log(Object.prototype.hasOwnProperty.call(process.env, 'FNET_MCP_STATE_KEY'))"], { encoding: 'utf8' });
  return { hasKey: r.stdout.trim() === 'true' };
}
`;
    buildProject(FNET_CLI, dir, { 'fnet.yml': yml, 'src/own.js': ownJs }, ['--mode', 'build']);
    const cliPath = findBuiltBinary(dir, 'bun', 'env-strip-bun');

    // 1. Default mode PASSES FNET_MCP_STATE_KEY through to all children (parent flow is NOT the MCP server)
    const defRun = spawnSync(process.execPath, [cliPath, '--cli-mode', 'default', '--stdout-format', 'json'], {
      env: makeEnv({ FNET_MCP_STATE_KEY: ENV_TEST_KEY, HOME: fakeBin.homeDir }),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(defRun.status).toBe(0);
    expect(fs.readFileSync(shellOutFile, 'utf8')).toBe('true');
    const defParsed = JSON.parse(defRun.stdout.slice(defRun.stdout.lastIndexOf('{')));
    expect(defParsed).toEqual({ parentHas: true, cbHas: true, plHas: true, ownHas: true });

    // 2. frun PASSES FNET_MCP_STATE_KEY through so `FNET_MCP_STATE_KEY=... frun serve` works
    const frun = spawnSync(process.execPath, [FRUN_CLI, 'check'], {
      cwd: dir,
      env: makeEnv({ FNET_MCP_STATE_KEY: ENV_TEST_KEY, HOME: fakeBin.homeDir }),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(frun.status).toBe(0);
    const frunCombined = frun.stdout + frun.stderr;
    expect(frunCombined).toContain('FRUN_HAS=true');
    expect(frunCombined).not.toContain('FRUN_HAS=false');

    // 3. MCP mode REMOVES FNET_MCP_STATE_KEY from process.env so NO child (shell:, call: bin:, pipeline:, own spawnSync) sees it
    fs.rmSync(shellOutFile, { force: true });
    const mcpSrv = await startHttpServer(process.execPath, [cliPath, '--cli-mode', 'mcp', '--mcp-transport', 'http'], {
      FNET_MCP_STATE_KEY: ENV_TEST_KEY,
      HOME: fakeBin.homeDir,
    });
    try {
      const mcpRes = await mcpPost2026(mcpSrv.url, makeCall2026(1, 'probe', {}));
      const mcpParsed = JSON.parse(mcpRes.parsed.raw?.result?.content?.[0]?.text || '{}');
      expect(fs.readFileSync(shellOutFile, 'utf8')).toBe('false');
      expect(mcpParsed).toEqual({ parentHas: false, cbHas: false, plHas: false, ownHas: false });
    } finally {
      await mcpSrv.stop();
    }
  }, 120_000);

  test.if(HAS_CARGO)('Rust removes FNET_MCP_STATE_KEY before threads in MCP mode (shell:, call: bin:, pipeline:, Command) while default mode passes it through', async () => {
    const dir = makeDir('fnet-557-pr2-env-rust-');
    const fakeBin = makeFakeCallBin(dir, 'envprobe557r');
    const shellOutFile = path.join(dir, 'rshell-has.txt');
    const shellProbe = path.join(dir, 'rshell-probe.js');
    fs.writeFileSync(
      shellProbe,
      `require('node:fs').writeFileSync(${JSON.stringify(shellOutFile)}, String(Object.prototype.hasOwnProperty.call(process.env, 'FNET_MCP_STATE_KEY')));\n`,
      'utf8'
    );
    const shellCmd = JSON.stringify(`bun ${shellProbe}`);
    const yml = `name: env-strip-rust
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
      - sh:
          shell: ${shellCmd}
      - cb:
          call: "bin:envprobe557r"
          result: cbRes
      - pl:
          pipeline: ${JSON.stringify(process.execPath)}
          format: json
          args:
            - "-e"
            - "console.log(JSON.stringify({ hasKey: Object.prototype.hasOwnProperty.call(process.env, 'FNET_MCP_STATE_KEY') }))"
          result: plRes
      - own:
          call: "src:own"
          result: ownRes
      - done:
          return:
            parentHas: 'e::std::env::var_os("FNET_MCP_STATE_KEY").is_some()'
            cbHas: 'e::v::cbRes.get("hasKey").cloned().unwrap_or(serde_json::Value::Null)'
            plHas: 'e::v::plRes.get("hasKey").cloned().unwrap_or(serde_json::Value::Null)'
            ownHas: 'e::v::ownRes.get("hasKey").cloned().unwrap_or(serde_json::Value::Null)'
  probe:
    tool: true
    steps:
      - sh:
          shell: ${shellCmd}
      - cb:
          call: "bin:envprobe557r"
          result: cbRes
      - pl:
          pipeline: ${JSON.stringify(process.execPath)}
          format: json
          args:
            - "-e"
            - "console.log(JSON.stringify({ hasKey: Object.prototype.hasOwnProperty.call(process.env, 'FNET_MCP_STATE_KEY') }))"
          result: plRes
      - own:
          call: "src:own"
          result: ownRes
      - done:
          return:
            parentHas: 'e::std::env::var_os("FNET_MCP_STATE_KEY").is_some()'
            cbHas: 'e::v::cbRes.get("hasKey").cloned().unwrap_or(serde_json::Value::Null)'
            plHas: 'e::v::plRes.get("hasKey").cloned().unwrap_or(serde_json::Value::Null)'
            ownHas: 'e::v::ownRes.get("hasKey").cloned().unwrap_or(serde_json::Value::Null)'
`;
    const ownRs = `pub fn default(_input: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    let out = std::process::Command::new(${JSON.stringify(process.execPath)})
        .args(["-e", "console.log(Object.prototype.hasOwnProperty.call(process.env, 'FNET_MCP_STATE_KEY'))"])
        .output()?;
    let has_key = String::from_utf8_lossy(&out.stdout).trim() == "true";
    Ok(serde_json::json!({ "hasKey": has_key }))
}
`;
    buildProject(FNET_CLI, dir, { 'fnet.yml': yml, 'src/own.rs': ownRs }, ['--mode', 'build'], { RUSTFLAGS: '-D warnings' });
    const binPath = findBuiltBinary(dir, 'rust', 'env-strip-rust');

    // 1. Default mode PASSES FNET_MCP_STATE_KEY through
    const defRun = spawnSync(binPath, ['--cli-mode', 'default', '--stdout-format', 'json'], {
      env: makeEnv({ FNET_MCP_STATE_KEY: ENV_TEST_KEY, HOME: fakeBin.homeDir }),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(defRun.status).toBe(0);
    expect(fs.readFileSync(shellOutFile, 'utf8')).toBe('true');
    const defParsed = JSON.parse(defRun.stdout.slice(defRun.stdout.lastIndexOf('{')));
    expect(defParsed).toEqual({ parentHas: true, cbHas: true, plHas: true, ownHas: true });

    // 2. MCP mode REMOVES FNET_MCP_STATE_KEY before threads so NO child (shell:, call: bin:, pipeline:, Command) sees it
    fs.rmSync(shellOutFile, { force: true });
    const mcpSrv = await startHttpServer(binPath, ['--cli-mode', 'mcp', '--mcp-transport', 'http'], {
      FNET_MCP_STATE_KEY: ENV_TEST_KEY,
      HOME: fakeBin.homeDir,
    });
    try {
      const mcpRes = await mcpPost2026(mcpSrv.url, makeCall2026(1, 'probe', {}));
      const mcpParsed = JSON.parse(mcpRes.parsed.raw?.result?.content?.[0]?.text || '{}');
      expect(fs.readFileSync(shellOutFile, 'utf8')).toBe('false');
      expect(mcpParsed).toEqual({ parentHas: false, cbHas: false, plHas: false, ownHas: false });
    } finally {
      await mcpSrv.stop();
    }
  }, 240_000);
});
