import { describe, test, expect, afterAll } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-rust-8c-target-');
const SHARED_TARGET_DIR = CARGO_TARGET.dir;
const TMP_DIRS = CARGO_TARGET.owned ? [SHARED_TARGET_DIR] : [];
const SPAWNED = [];

function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForPort(port, proc, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc && proc.exitCode !== null) {
      throw new Error(`Server process exited early with code ${proc.exitCode}`);
    }
    const ok = await new Promise((resolve) => {
      const s = net.connect({ host: '127.0.0.1', port }, () => {
        s.destroy();
        resolve(true);
      });
      s.on('error', () => resolve(false));
    });
    if (ok) return;
    await Bun.sleep(50);
  }
  throw new Error(`Timed out waiting for 127.0.0.1:${port}`);
}

async function stopProcess(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  try { proc.kill('SIGTERM'); } catch {}
  const deadline = Date.now() + 1500;
  while (proc.exitCode === null && proc.signalCode === null && Date.now() < deadline) {
    await Bun.sleep(25);
  }
  if (proc.exitCode === null && proc.signalCode === null) {
    try { proc.kill('SIGKILL'); } catch {}
  }
}

function buildRustFlow(name, flowsYaml, { files = {}, featuresExtra = '', topExtra = '' } = {}) {
  const dir = makeTempDir(`fnet-rs8c-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  app: false\n  print_steps: false\n  s::runtime.type: rust\n${featuresExtra}${topExtra}`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }

  const gen = spawnSync(process.execPath, [FNET_CLI, 'build', '--mode', 'file'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (gen.status !== 0) {
    throw new Error(`fnet build --mode file failed (${gen.status}):\n${gen.stdout}\n${gen.stderr}`);
  }

  const wsDir = path.join(dir, '.workspace', 'rust');
  const cargo = spawnSync('cargo', ['build', '--message-format=json', '--bin', name], {
    cwd: wsDir,
    encoding: 'utf8',
    timeout: 240_000,
    env: { ...process.env, CARGO_TARGET_DIR: SHARED_TARGET_DIR },
  });
  if (cargo.status !== 0) {
    throw new Error(`cargo build failed (${cargo.status}):\n${cargo.stdout}\n${cargo.stderr}`);
  }
  const crateWarnings = [];
  for (const line of (cargo.stdout || '').split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.reason === 'compiler-message' && msg.message?.level === 'warning') {
        crateWarnings.push(msg.message.rendered || msg.message.message);
      }
    } catch {}
  }
  expect(crateWarnings).toEqual([]);

  const ext = process.platform === 'win32' ? '.exe' : '';
  const binPath = path.join(SHARED_TARGET_DIR, 'debug', `${name}${ext}`);
  return { dir, binPath };
}

function buildBunFlow(name, flowsYaml, { files = {}, featuresExtra = '', topExtra = '' } = {}) {
  const dir = makeTempDir(`fnet-bn8c-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  app: false\n  print_steps: false\n  s::runtime.type: bun\n${featuresExtra}${topExtra}`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }

  const res = spawnSync(process.execPath, [FNET_CLI, 'build'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (res.status !== 0) {
    throw new Error(`bun fnet build failed (${res.status}):\n${res.stdout}\n${res.stderr}`);
  }
  const entry = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');
  return { dir, entry };
}

function runRustBin(binPath, cliArgs = [], { env = process.env, input, cwd } = {}) {
  const res = spawnSync(binPath, cliArgs, {
    cwd,
    env,
    input,
    encoding: 'utf8',
    timeout: 30_000,
  });
  let json;
  try { json = JSON.parse((res.stdout || '').trim()); } catch {}
  return { ...res, json };
}

function runBunEntry(entry, cliArgs = [], { env = process.env, input, cwd } = {}) {
  const res = spawnSync(process.execPath, [entry, ...cliArgs], {
    cwd,
    env,
    input,
    encoding: 'utf8',
    timeout: 30_000,
  });
  let json;
  try { json = JSON.parse((res.stdout || '').trim()); } catch {}
  return { ...res, json };
}

// Strip Bun's #321 CLI-internal keys from $params while preserving exact insertion key order.
function stripCliInternalKeys(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'stdout-format' || k === 'stdoutFormat' || k === 'cli-mode' || k === 'cliMode') continue;
    out[k] = v;
  }
  return out;
}

// Compare JSON text at the raw-byte level (preserving exact object key insertion order).
function expectRawJsonBytesEqual(rustRaw, bunRaw) {
  expect(rustRaw).toBe(bunRaw);
}

// Compare two JS values serialized as compact JSON (preserving exact insertion order via JSON.stringify).
function expectOrderedJsonEqual(rustVal, bunVal) {
  expect(JSON.stringify(rustVal)).toBe(JSON.stringify(bunVal));
}

function runMcpStdioSession(cmd, args, messages, { env = process.env, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    SPAWNED.push(proc);
    let stdout = '';
    let stderr = '';
    const responses = new Map();
    const expectedIds = messages.filter((m) => m.id !== undefined).map((m) => m.id);
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch {}
      reject(new Error(`MCP stdio timeout. Got ${responses.size}/${expectedIds.length}. stdout=${stdout}\nstderr=${stderr}`));
    }, 20_000);

    proc.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      const lines = stdout.split('\n');
      stdout = lines.pop() || '';
      for (const line of lines) {
        const t = line.trim();
        if (!t) continue;
        try {
          const parsed = JSON.parse(t);
          if (parsed.id !== undefined) responses.set(parsed.id, parsed);
        } catch {}
      }
      if (expectedIds.every((id) => responses.has(id))) {
        clearTimeout(timer);
        try { proc.stdin.end(); } catch {}
        stopProcess(proc).then(() => resolve({ responses, stderr }));
      }
    });
    proc.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    proc.on('error', (err) => { clearTimeout(timer); reject(err); });
    proc.on('exit', () => {
      if (expectedIds.every((id) => responses.has(id))) {
        clearTimeout(timer);
        resolve({ responses, stderr });
      }
    });

    for (const msg of messages) {
      proc.stdin.write(JSON.stringify(msg) + '\n');
    }
  });
}

async function parseMcpHttpBody(res) {
  const ct = res.headers.get('content-type') || '';
  const raw = await res.text();
  if (ct.includes('text/event-stream')) {
    const dataLines = raw.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean);
    return JSON.parse(dataLines[dataLines.length - 1]);
  }
  return JSON.parse(raw);
}

afterAll(async () => {
  for (const proc of SPAWNED) {
    await stopProcess(proc);
  }
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 8c: Rust flow CLI, untyped params, MCP tool: triggers, server modes & fnet create e2e (#253)', () => {
  test('H1: params/01.yml (NO input:) CLI, untyped flags, --help, MCP stdio & HTTP, params/02.yml, explicit input:, and --cli-mode call drain', async () => {
    // 1. params/01.yml twin WITHOUT explicit input: (with MCP enabled + resources: true)
    const params01Yaml = fs.readFileSync(path.join(ROOT, 'fnet-reference', 'fnet', 'params', '01.yml'), 'utf8');
    const mcpFeatures = `  s::runtime.validate_input: true\n  cli:\n    host: 127.0.0.1\n    mcp:\n      enabled: true\n      resources: true\n`;
    const rsP1 = buildRustFlow('params-01', params01Yaml, { featuresExtra: mcpFeatures });
    const bnP1 = buildBunFlow('params-01', params01Yaml, { featuresExtra: `  cli:\n    host: 127.0.0.1\n    mcp:\n      enabled: true\n      resources: true\n` });

    // 1a. No args: exact key order (name absent, greeting -> times -> tags -> all)
    const rsNoArgs = runRustBin(rsP1.binPath, ['--stdout-format', 'json']);
    const bnNoArgs = runBunEntry(bnP1.entry, ['--stdout-format', 'json']);
    expect(rsNoArgs.status).toBe(0);
    expect(bnNoArgs.status).toBe(0);
    expectOrderedJsonEqual(
      { ...rsNoArgs.json, all: stripCliInternalKeys(rsNoArgs.json.all) },
      { ...bnNoArgs.json, all: stripCliInternalKeys(bnNoArgs.json.all) }
    );
    expect(rsNoArgs.json.all).toEqual({});
    expect('name' in rsNoArgs.json).toBe(false);

    // 1b. Untyped CLI flags (including Bun's exact rule: non-numeric values stay strings!)
    const untypedArgs = [
      '--name', 'Ada',
      '--times', 'x',
      '--b', 'false',
      '--bt', 'true',
      '--nl', 'null',
      '--arr', '[3]',
      '--obj', '{"k":1}',
      '--i', 'abc',
      '--num', '42',
      '--neg', '-7',
      '--flt', '2.5',
      '--lead', '01',
      '--hex', '0x10',
      '--bare',
      '--no-flag',
      '--tags', 'x', '--tags', 'y',
      '--stdout-format', 'json',
    ];
    const rsFlags = runRustBin(rsP1.binPath, untypedArgs);
    const bnFlags = runBunEntry(bnP1.entry, untypedArgs);
    expect(rsFlags.status).toBe(0);
    expect(bnFlags.status).toBe(0);
    expectOrderedJsonEqual(
      { ...rsFlags.json, all: stripCliInternalKeys(rsFlags.json.all) },
      { ...bnFlags.json, all: stripCliInternalKeys(bnFlags.json.all) }
    );
    // Explicitly verify the exact H1 values
    expect(rsFlags.json.times).toBe('x');
    expect(rsFlags.json.all.b).toBe('false');
    expect(rsFlags.json.all.bt).toBe('true');
    expect(rsFlags.json.all.nl).toBe('null');
    expect(rsFlags.json.all.arr).toBe('[3]');
    expect(rsFlags.json.all.obj).toBe('{"k":1}');
    expect(rsFlags.json.all.i).toBe('abc');
    expect(rsFlags.json.all.num).toBe(42);
    expect(rsFlags.json.all.neg).toBe(-7);
    expect(rsFlags.json.all.flt).toBe(2.5);
    expect(rsFlags.json.all.lead).toBe('01');
    expect(rsFlags.json.all.hex).toBe(16);
    expect(rsFlags.json.all.bare).toBe(true);
    expect(rsFlags.json.all.flag).toBe(false);

    // 1c. --json object + flag override precedence (--json < CLI flag)
    const jsonOverrideArgs = ['--json', '{"name":"Grace","times":5}', '--times', '9', '--stdout-format', 'json'];
    const rsJson = runRustBin(rsP1.binPath, jsonOverrideArgs);
    const bnJson = runBunEntry(bnP1.entry, jsonOverrideArgs);
    expect(rsJson.status).toBe(0);
    expect(bnJson.status).toBe(0);
    expectOrderedJsonEqual(
      { ...rsJson.json, all: stripCliInternalKeys(rsJson.json.all) },
      { ...bnJson.json, all: stripCliInternalKeys(bnJson.json.all) }
    );

    // 1d. --help without explicit input: omits Input: section and says (Flownet Rust flow)
    const rsHelp = runRustBin(rsP1.binPath, ['--help']);
    expect(rsHelp.status).toBe(0);
    expect(rsHelp.stdout).toContain('(Flownet Rust flow)');
    expect(rsHelp.stdout).not.toContain('(Flownet Rust node)');
    expect(rsHelp.stdout).not.toContain('Input:\n');

    // 1e. MCP stdio on params/01 WITHOUT input: accepts `{ times: "notnum" }` & empty inputSchema/input resource
    const p1McpMsgs = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'params-01', arguments: { times: 'notnum' } } },
      { jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'flownet://params-01/input' } },
    ];
    const [rsP1Mcp, bnP1Mcp] = await Promise.all([
      runMcpStdioSession(rsP1.binPath, ['--cli-mode', 'mcp'], p1McpMsgs),
      runMcpStdioSession(process.execPath, [bnP1.entry, '--cli-mode', 'mcp'], p1McpMsgs),
    ]);
    expectOrderedJsonEqual(rsP1Mcp.responses.get(2).result.tools[0].inputSchema, bnP1Mcp.responses.get(2).result.tools[0].inputSchema);
    expect(rsP1Mcp.responses.get(3).result.isError).toBeFalsy();
    expect(bnP1Mcp.responses.get(3).result.isError).toBeFalsy();
    expectRawJsonBytesEqual(
      rsP1Mcp.responses.get(3).result.content[0].text,
      bnP1Mcp.responses.get(3).result.content[0].text
    );
    expect(rsP1Mcp.responses.get(4).result.contents[0].text).toBe(bnP1Mcp.responses.get(4).result.contents[0].text);

    // 1f. MCP Streamable HTTP on params/01 WITHOUT input: accepts `{ times: "notnum" }`
    const p1Port = await getFreePort();
    const p1Http = spawn(rsP1.binPath, ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '127.0.0.1', '--cli-port', String(p1Port)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    SPAWNED.push(p1Http);
    try {
      await waitForPort(p1Port, p1Http);
      const url = `http://127.0.0.1:${p1Port}/mcp`;
      const hdrs = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
      const initR = await fetch(url, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
      });
      const sid = initR.headers.get('mcp-session-id');
      expect(sid).toBeTruthy();
      await fetch(url, { method: 'POST', headers: { ...hdrs, 'mcp-session-id': sid }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
      const callR = await fetch(url, {
        method: 'POST',
        headers: { ...hdrs, 'mcp-session-id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'params-01', arguments: { times: 'notnum' } } }),
      });
      const callJ = await parseMcpHttpBody(callR);
      expect(callJ.result.isError).toBeFalsy();
      expectRawJsonBytesEqual(callJ.result.content[0].text, bnP1Mcp.responses.get(3).result.content[0].text);
    } finally {
      await stopProcess(p1Http);
    }

    // 2. Explicit input: schema with validate_input: true (matches Bun Ajv validation + defaults)
    const explicitSchema = `input:
  type: object
  required: [who]
  properties:
    who: { type: string }
    count: { type: integer, minimum: 1, default: 2 }
`;
    const explicitFlow = `main:
  params:
    - who
    - count
  steps:
    - ok:
        return:
          who: v::who
          count: v::count
          all: v::$params
`;
    const rsExp = buildRustFlow('rs-explicit-in', explicitFlow, {
      featuresExtra: '  s::runtime.validate_input: true\n',
      topExtra: explicitSchema,
    });
    const bnExp = buildBunFlow('bn-explicit-in', explicitFlow, { topExtra: explicitSchema });
    expect(runRustBin(rsExp.binPath, ['--stdout-format', 'json']).status).toBe(1);
    expect(runBunEntry(bnExp.entry, ['--stdout-format', 'json']).status).toBe(1);
    expect(runRustBin(rsExp.binPath, ['--who', 'Ada', '--count', '0']).status).toBe(1);
    expect(runBunEntry(bnExp.entry, ['--who', 'Ada', '--count', '0']).status).toBe(1);
    const rsExpOk = runRustBin(rsExp.binPath, ['--who', 'Ada', '--stdout-format', 'json']);
    const bnExpOk = runBunEntry(bnExp.entry, ['--who', 'Ada', '--stdout-format', 'json']);
    expect(rsExpOk.status).toBe(0);
    expect(bnExpOk.status).toBe(0);
    expectOrderedJsonEqual(
      { ...rsExpOk.json, all: stripCliInternalKeys(rsExpOk.json.all) },
      { ...bnExpOk.json, all: stripCliInternalKeys(bnExpOk.json.all) }
    );

    // 3. params/02.yml twin (special chars, multiline default, and param named `json`) — raw JSON byte match!
    const rsParams02Yaml = `main:
  params:
    - greeting: It's "me" & <you>
    - folder: C:\\temp\\new
    - json: '{"a": 1}'
    - lines: |
        first
        second
  steps:
    - finish:
        return:
          greeting: v::greeting
          folder: v::folder
          parsed: 'e::serde_json::from_str::<serde_json::Value>(v::json.as_str().unwrap_or("")).map(|v| v["a"].clone()).unwrap_or(serde_json::Value::Null)'
          lines: 'e::v::lines.as_str().unwrap_or("").split("\\n").filter(|s| !s.is_empty()).count() as i64'
`;
    const bnParams02Yaml = fs.readFileSync(path.join(ROOT, 'fnet-reference', 'fnet', 'params', '02.yml'), 'utf8');
    const rsP2 = buildRustFlow('rs-params-02', rsParams02Yaml);
    const bnP2 = buildBunFlow('bn-params-02', bnParams02Yaml);

    for (const args of [
      ['--stdout-format', 'json'],
      ['--json', '{"a":42}', '--stdout-format', 'json'],
      ['--json={"a":99}', '--stdout-format', 'json'],
    ]) {
      const r = runRustBin(rsP2.binPath, args);
      const b = runBunEntry(bnP2.entry, args);
      expect(r.status).toBe(0);
      expect(b.status).toBe(0);
      expectRawJsonBytesEqual(r.stdout, b.stdout);
    }
    const rBadJsonStr = runRustBin(rsP2.binPath, ['--json', 'not-json', '--stdout-format', 'json']);
    expect(rBadJsonStr.status).toBe(0);
    expect(rBadJsonStr.stderr).not.toContain('Invalid JSON for --json');
    expect(rBadJsonStr.json.parsed).toBeNull();

    // 4. Bare `params: [json]` (no default) twin: bare `--json` sets `json: true`
    const bareJsonYaml = `main:\n  params:\n    - json\n  steps:\n    - done:\n        return:\n          raw: v::json\n`;
    const rsBare = buildRustFlow('rs-bare-json', bareJsonYaml);
    const bnBare = buildBunFlow('bn-bare-json', bareJsonYaml);
    const rBare = runRustBin(rsBare.binPath, ['--json', '--stdout-format', 'json']);
    const bBare = runBunEntry(bnBare.entry, ['--json', '--stdout-format', 'json']);
    expect(rBare.status).toBe(0);
    expect(bBare.status).toBe(0);
    expectRawJsonBytesEqual(rBare.stdout, bBare.stdout);

    // 5. `--cli-mode call` drains detached tasks (parallel race loser) before exiting
    const markerFile = path.join(makeTempDir('fnet-8c-call-marker-'), 'detached-done.txt');
    const callDrainYaml = `main:
  params:
    - marker
  steps:
    - race_step:
        type: race
        parallel:
          - fast:
              return:
                winner: fast
          - slow_bg:
              sleep: 150ms
              return: 'e::{ std::fs::write(v::marker.as_str().unwrap(), "drained").unwrap(); "slow" }'
        result: r
    - done:
        return:
          started: true
`;
    const rsCall = buildRustFlow('rs-call-drain', callDrainYaml);
    const rCall = runRustBin(rsCall.binPath, ['--cli-mode', 'call'], {
      input: JSON.stringify({ marker: markerFile }) + '\n',
    });
    expect(rCall.status).toBe(0);
    expect(rCall.stdout.trim()).toBe('{"started":true}');
    expect(fs.existsSync(markerFile)).toBe(true);
    expect(fs.readFileSync(markerFile, 'utf8')).toBe('drained');
  }, 240_000);

  test('--cli-mode pipeline (lines & full, json & text, multibyte UTF-8) raw-byte Bun-vs-Rust twin', () => {
    const flowYaml = `main:
  params:
    - msg
    - data
  steps:
    - text_mode:
        if::v::data:
          return: v::data
    - out:
        return:
          z_second: 2
          a_first: v::msg
`;
    const pipeFeatures = `  cli:\n    pipeline:\n      enabled: true\n`;
    const rs = buildRustFlow('rs-pipe-mode', flowYaml, { featuresExtra: pipeFeatures });
    const bn = buildBunFlow('bn-pipe-mode', flowYaml, { featuresExtra: pipeFeatures });

    // 1. lines + json (raw byte-for-byte line match, preserving z_second before a_first!)
    const linesInput = '{"msg":"hello"}\n\n{bad-json\n{"msg":"ğüşİöç🚀"}\n';
    const rsLines = runRustBin(rs.binPath, ['--cli-mode', 'pipeline', '--pipeline-mode', 'lines', '--pipeline-format', 'json'], { input: linesInput });
    const bnLines = runBunEntry(bn.entry, ['--cli-mode', 'pipeline', '--pipeline-mode', 'lines', '--pipeline-format', 'json'], { input: linesInput });
    expect(rsLines.status).toBe(0);
    expect(bnLines.status).toBe(0);
    expectRawJsonBytesEqual(rsLines.stdout.trim(), bnLines.stdout.trim());
    expect(rsLines.stdout.trim()).toBe('{"z_second":2,"a_first":"hello"}\n{"z_second":2,"a_first":"ğüşİöç🚀"}');
    expect(rsLines.stderr).toContain('Error processing line');

    // 2. full + json (raw byte-for-byte match)
    const fullJsonIn = '{"msg":"whole-doc"}';
    const rsFullJ = runRustBin(rs.binPath, ['--cli-mode', 'pipeline', '--pipeline-mode', 'full', '--pipeline-format', 'json'], { input: fullJsonIn });
    const bnFullJ = runBunEntry(bn.entry, ['--cli-mode', 'pipeline', '--pipeline-mode', 'full', '--pipeline-format', 'json'], { input: fullJsonIn });
    expect(rsFullJ.status).toBe(0);
    expect(bnFullJ.status).toBe(0);
    expectRawJsonBytesEqual(rsFullJ.stdout.trim(), bnFullJ.stdout.trim());

    // 3. full + text
    const fullTextIn = 'line1\nğüşİöç🚀';
    const rsFullT = runRustBin(rs.binPath, ['--cli-mode', 'pipeline', '--pipeline-mode', 'full', '--pipeline-format', 'text'], { input: fullTextIn });
    const bnFullT = runBunEntry(bn.entry, ['--cli-mode', 'pipeline', '--pipeline-mode', 'full', '--pipeline-format', 'text'], { input: fullTextIn });
    expect(rsFullT.status).toBe(0);
    expect(bnFullT.status).toBe(0);
    expect(rsFullT.stdout.trim()).toBe(bnFullT.stdout.trim());
  }, 180_000);

  test('--cli-mode http & --cli-mode webhook (call: bin: sha2_callbin + secrets redaction + key order) raw-byte Bun-vs-Rust twin', async () => {
    const fakeHome = makeTempDir('fnet-8c-http-home-');
    const binsDir = path.join(fakeHome, '.fnet', 'bin');
    const metaDir = path.join(fakeHome, '.fnet', 'metadata');
    fs.mkdirSync(binsDir, { recursive: true });
    fs.mkdirSync(metaDir, { recursive: true });
    const calleePath = path.join(binsDir, 'echo-callee');
    fs.writeFileSync(
      calleePath,
      `#!${process.execPath}
const raw = await new Response(Bun.stdin.stream()).text();
const input = JSON.parse(raw || '{}');
process.stdout.write(JSON.stringify({ echoed: input.text ?? null }) + '\\n');
`,
      'utf8'
    );
    fs.chmodSync(calleePath, 0o755);
    fs.writeFileSync(
      path.join(metaDir, 'binaries.json'),
      JSON.stringify({
        binaries: {
          'echo-callee': {
            name: 'echo-callee',
            path: calleePath,
            protocols: ['call/1'],
            sha256: sha256File(calleePath),
            isSymlink: false,
          },
        },
      }),
      'utf8'
    );

    const secretVal = 'TOP-SECRET-TOKEN-8C-999';
    const sharedEnv = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      API_SECRET: secretVal,
    };

    // Intentionally place `z_fromBin` before `a_ok` to prove raw-byte insertion key order!
    const makeFlowsYaml = (isRust) => `main:
  params:
    - text: hi
    - fail: false
  steps:
    - maybe_fail:
        if::v::fail:
          raise: ${isRust ? '\'e::format!("boom leaked {}", ctx.secret("api_secret")?)\'' : '\'e::`boom leaked ${engine.secret("api_secret")}`\''}
    - sub:
        call: bin:echo-callee
        args:
          text: v::text
        result: res
    - done:
        return:
          z_fromBin: v::res.echoed
          a_ok: true
`;
    const featuresExtra = `  cli:
    host: 127.0.0.1
    http:
      enabled: true
    webhook:
      enabled: true
`;
    const topExtra = `secrets:\n  api_secret:\n    description: test secret for redaction\n`;

    const rs = buildRustFlow('rs-http-wh', makeFlowsYaml(true), { featuresExtra, topExtra });
    const bn = buildBunFlow('bn-http-wh', makeFlowsYaml(false), { featuresExtra, topExtra });

    // --- Part A: HTTP mode ---
    const rsHttpPort = await getFreePort();
    const bnHttpPort = await getFreePort();
    let rsHttpStderr = '';
    const rsHttp = spawn(rs.binPath, ['--cli-mode', 'http', '--cli-host', '127.0.0.1', '--cli-port', String(rsHttpPort)], {
      env: sharedEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    rsHttp.stderr.on('data', (c) => { rsHttpStderr += c.toString('utf8'); });
    const bnHttp = spawn(process.execPath, [bn.entry, '--cli-mode', 'http', '--cli-host', '127.0.0.1', '--cli-port', String(bnHttpPort)], {
      env: sharedEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    SPAWNED.push(rsHttp, bnHttp);

    try {
      await Promise.all([waitForPort(rsHttpPort, rsHttp), waitForPort(bnHttpPort, bnHttp)]);

      const [rsP1, rsP2, bnP1] = await Promise.all([
        fetch(`http://127.0.0.1:${rsHttpPort}/rs-http-wh`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'alpha' }) }),
        fetch(`http://127.0.0.1:${rsHttpPort}/rs-http-wh`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'beta' }) }),
        fetch(`http://127.0.0.1:${bnHttpPort}/bn-http-wh`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'alpha' }) }),
      ]);
      expect(rsP1.status).toBe(200);
      expect(rsP2.status).toBe(200);
      expect(bnP1.status).toBe(200);
      const rsBody1 = await rsP1.text();
      const rsBody2 = await rsP2.text();
      const bnBody1 = await bnP1.text();
      expectRawJsonBytesEqual(rsBody1, bnBody1);
      expect(rsBody1).toBe('{"z_fromBin":"alpha","a_ok":true}');
      expect(rsBody2).toBe('{"z_fromBin":"beta","a_ok":true}');

      const [rsOpt, bnOpt] = await Promise.all([
        fetch(`http://127.0.0.1:${rsHttpPort}/rs-http-wh`, { method: 'OPTIONS' }),
        fetch(`http://127.0.0.1:${bnHttpPort}/bn-http-wh`, { method: 'OPTIONS' }),
      ]);
      expect(rsOpt.status).toBe(bnOpt.status);
      expect(rsOpt.headers.get('access-control-allow-origin')).toBe(bnOpt.headers.get('access-control-allow-origin'));

      expect((await fetch(`http://127.0.0.1:${rsHttpPort}/nope`, { method: 'POST', body: '{}' })).status).toBe(404);
      expect((await fetch(`http://127.0.0.1:${rsHttpPort}/rs-http-wh`, { method: 'GET' })).status).toBe(405);

      const rsErr = await fetch(`http://127.0.0.1:${rsHttpPort}/rs-http-wh`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ fail: true }),
      });
      expect(rsErr.status).toBe(500);
      const rsErrBody = await rsErr.text();
      expect(rsErrBody).not.toContain(secretVal);
      expect(rsErrBody).toContain('[secret api_secret]');
      expect(rsHttpStderr).not.toContain(secretVal);
    } finally {
      await Promise.all([stopProcess(rsHttp), stopProcess(bnHttp)]);
    }

    // --- Part B: Webhook mode ---
    const whSecret = 'wh-hmac-secret-8c';
    const rsWhPort = await getFreePort();
    const bnWhPort = await getFreePort();
    const whEnv = { ...sharedEnv, WEBHOOK_SECRET: whSecret };
    const rsWh = spawn(rs.binPath, ['--cli-mode', 'webhook', '--cli-host', '127.0.0.1', '--cli-port', String(rsWhPort)], {
      env: whEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const bnWh = spawn(process.execPath, [bn.entry, '--cli-mode', 'webhook', '--cli-host', '127.0.0.1', '--cli-port', String(bnWhPort)], {
      env: whEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    SPAWNED.push(rsWh, bnWh);

    try {
      await Promise.all([waitForPort(rsWhPort, rsWh), waitForPort(bnWhPort, bnWh)]);

      const payload = JSON.stringify({ text: 'from-webhook' });
      const validSig = 'sha256=' + crypto.createHmac('sha256', whSecret).update(payload).digest('hex');

      const [rsOk, bnOk] = await Promise.all([
        fetch(`http://127.0.0.1:${rsWhPort}/webhook`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-hub-signature-256': validSig },
          body: payload,
        }),
        fetch(`http://127.0.0.1:${bnWhPort}/webhook`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-hub-signature-256': validSig },
          body: payload,
        }),
      ]);
      expect(rsOk.status).toBe(200);
      expect(bnOk.status).toBe(200);
      expectRawJsonBytesEqual(await rsOk.text(), await bnOk.text());

      const rsBad = await fetch(`http://127.0.0.1:${rsWhPort}/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=0000' },
        body: payload,
      });
      const bnBad = await fetch(`http://127.0.0.1:${bnWhPort}/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=0000' },
        body: payload,
      });
      expect(rsBad.status).toBe(401);
      expect(bnBad.status).toBe(401);

      const rsMiss = await fetch(`http://127.0.0.1:${rsWhPort}/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: payload,
      });
      expect(rsMiss.status).toBe(401);
    } finally {
      await Promise.all([stopProcess(rsWh), stopProcess(bnWh)]);
    }
  }, 240_000);

  test('--cli-mode websocket (JSON/text frames, key order, error keeps socket open) raw-byte Bun-vs-Rust twin', async () => {
    const flowYaml = `main:
  params:
    - val
    - data
    - boom: false
  steps:
    - check_boom:
        if::v::boom:
          raise: ws-boom
    - done:
        return:
          z_val: v::val
          a_data: v::data
`;
    const featuresExtra = `  cli:\n    host: 127.0.0.1\n    websocket:\n      enabled: true\n`;
    const rs = buildRustFlow('rs-ws-flow', flowYaml, { featuresExtra });
    const bn = buildBunFlow('bn-ws-flow', flowYaml, { featuresExtra });

    const runWsTwin = async (cmd, args) => {
      const port = await getFreePort();
      const proc = spawn(cmd, [...args, '--cli-mode', 'websocket', '--cli-host', '127.0.0.1', '--cli-port', String(port)], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      SPAWNED.push(proc);
      try {
        await waitForPort(port, proc);
        const ws = new WebSocket(`ws://127.0.0.1:${port}`);
        const queue = [];
        let waiter = null;
        ws.onmessage = (ev) => {
          const raw = String(ev.data);
          if (waiter) {
            const r = waiter;
            waiter = null;
            r(raw);
          } else {
            queue.push(raw);
          }
        };
        await new Promise((resolve, reject) => {
          ws.onopen = resolve;
          ws.onerror = reject;
        });
        const recv = () => queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise((r) => { waiter = r; });

        ws.send(JSON.stringify({ val: 'hello' }));
        const r1 = await recv();

        ws.send('raw-text');
        const r2 = await recv();

        ws.send(JSON.stringify({ boom: true }));
        const r3 = await recv();

        ws.send(JSON.stringify({ val: 'after-err' }));
        const r4 = await recv();

        ws.close();
        return { r1, r2, r3, r4 };
      } finally {
        await stopProcess(proc);
      }
    };

    const rsRes = await runWsTwin(rs.binPath, []);
    const bnRes = await runWsTwin(process.execPath, [bn.entry]);
    expectRawJsonBytesEqual(rsRes.r1, bnRes.r1);
    expect(rsRes.r1).toBe('{"z_val":"hello"}');
    expectRawJsonBytesEqual(rsRes.r2, bnRes.r2);
    expect(rsRes.r2).toBe('{"a_data":"raw-text"}');
    expect(JSON.parse(rsRes.r3).error).toContain('ws-boom');
    expect(JSON.parse(bnRes.r3).error).toContain('ws-boom');
    expectRawJsonBytesEqual(rsRes.r4, bnRes.r4);
  }, 180_000);

  test('--cli-mode mcp (single-tool stdio & Streamable HTTP) with ALL 4 flow resources byte-identical to Bun (incl. readme!)', async () => {
    const flowsYaml = `main:
  params:
    - name
    - greeting: Hello
    - fail: false
  steps:
    - maybe_fail:
        if::v::fail:
          raise:
            message: mcp-flow-failed
            name: CustomFlowError
            code: E_CUSTOM
            status: 422
    - greet:
        return:
          greeting: v::greeting
          name: v::name
          all: v::$params
`;
    const readmeMd = '# MCP Flow Twin\n\nTests all 4 flow project resources.\n';
    const topExtra = `input:
  type: object
  properties:
    name: { type: string }
    greeting: { type: string }
    fail: { type: boolean }
output:
  type: object
  properties:
    greeting: { type: string }
    name: { type: string }
    all: { type: object }
  required: [greeting, all]
`;
    const featuresExtra = `  cli:
    host: 127.0.0.1
    mcp:
      enabled: true
      resources: true
      tool:
        output: true
`;
    const rs = buildRustFlow('mcp-twin', flowsYaml, { files: { 'readme.md': readmeMd }, featuresExtra, topExtra });
    const bn = buildBunFlow('mcp-twin', flowsYaml, { files: { 'readme.md': readmeMd }, featuresExtra, topExtra });

    const stdioMsgs = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'mcp-twin', arguments: {} } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'mcp-twin', arguments: { name: 'Ada' } } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'mcp-twin', arguments: { fail: true } } },
      { jsonrpc: '2.0', id: 6, method: 'resources/list' },
      { jsonrpc: '2.0', id: 7, method: 'resources/read', params: { uri: 'flownet://mcp-twin/readme' } },
      { jsonrpc: '2.0', id: 8, method: 'resources/read', params: { uri: 'flownet://mcp-twin/input' } },
      { jsonrpc: '2.0', id: 9, method: 'resources/read', params: { uri: 'flownet://mcp-twin/flows' } },
      { jsonrpc: '2.0', id: 10, method: 'resources/read', params: { uri: 'flownet://mcp-twin/bpmn' } },
    ];

    const [rsStdio, bnStdio] = await Promise.all([
      runMcpStdioSession(rs.binPath, ['--cli-mode', 'mcp'], stdioMsgs),
      runMcpStdioSession(process.execPath, [bn.entry, '--cli-mode', 'mcp'], stdioMsgs),
    ]);

    // Raw JSON byte comparison on content[0].text + structuredContent!
    expectRawJsonBytesEqual(rsStdio.responses.get(3).result.content[0].text, bnStdio.responses.get(3).result.content[0].text);
    expectOrderedJsonEqual(rsStdio.responses.get(3).result.structuredContent, bnStdio.responses.get(3).result.structuredContent);

    expectRawJsonBytesEqual(rsStdio.responses.get(4).result.content[0].text, bnStdio.responses.get(4).result.content[0].text);
    expectOrderedJsonEqual(rsStdio.responses.get(4).result.structuredContent, bnStdio.responses.get(4).result.structuredContent);

    const rsErrRes = rsStdio.responses.get(5).result;
    const bnErrRes = bnStdio.responses.get(5).result;
    expect(rsErrRes.isError).toBe(true);
    expect(bnErrRes.isError).toBe(true);
    expect(rsErrRes.content[0].text).toBe(bnErrRes.content[0].text);
    expect(rsErrRes._meta?.['ai.flownet/error']).toEqual(bnErrRes._meta?.['ai.flownet/error']);

    // resources/list + EXACT BYTE-FOR-BYTE equality for ALL 4 resources (M1: readme too — NO .trim()!)
    expect(rsStdio.responses.get(6).result.resources.map((r) => r.uri)).toEqual(
      bnStdio.responses.get(6).result.resources.map((r) => r.uri)
    );
    expect(rsStdio.responses.get(7).result.contents[0].text).toBe(bnStdio.responses.get(7).result.contents[0].text);
    expect(rsStdio.responses.get(8).result.contents[0].text).toBe(bnStdio.responses.get(8).result.contents[0].text);
    expect(rsStdio.responses.get(9).result.contents[0].text).toBe(bnStdio.responses.get(9).result.contents[0].text);
    expect(rsStdio.responses.get(10).result.contents[0].text).toBe(bnStdio.responses.get(10).result.contents[0].text);

    // Streamable HTTP transport
    const mcpPort = await getFreePort();
    const rsMcpHttp = spawn(
      rs.binPath,
      ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '127.0.0.1', '--cli-port', String(mcpPort)],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    SPAWNED.push(rsMcpHttp);

    try {
      await waitForPort(mcpPort, rsMcpHttp);
      const mcpUrl = `http://127.0.0.1:${mcpPort}/mcp`;
      const commonHeaders = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

      const initRes = await fetch(mcpUrl, {
        method: 'POST',
        headers: commonHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'http-test', version: '1.0' } },
        }),
      });
      expect(initRes.status).toBe(200);
      const sessionId = initRes.headers.get('mcp-session-id');
      expect(sessionId).toBeTruthy();

      const sessHeaders = { ...commonHeaders, 'mcp-session-id': sessionId };
      await fetch(mcpUrl, { method: 'POST', headers: sessHeaders, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });

      const callRes = await fetch(mcpUrl, {
        method: 'POST',
        headers: sessHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mcp-twin', arguments: { name: 'Ada' } } }),
      });
      const callJson = await parseMcpHttpBody(callRes);
      expectRawJsonBytesEqual(callJson.result.content[0].text, bnStdio.responses.get(4).result.content[0].text);

      for (const [id, kind, bnId] of [[3, 'readme', 7], [4, 'input', 8], [5, 'flows', 9], [6, 'bpmn', 10]]) {
        const res = await fetch(mcpUrl, {
          method: 'POST',
          headers: sessHeaders,
          body: JSON.stringify({ jsonrpc: '2.0', id, method: 'resources/read', params: { uri: `flownet://mcp-twin/${kind}` } }),
        });
        expect((await parseMcpHttpBody(res)).result.contents[0].text).toBe(bnStdio.responses.get(bnId).result.contents[0].text);
      }

      const delRes = await fetch(mcpUrl, { method: 'DELETE', headers: { 'mcp-session-id': sessionId } });
      expect([200, 202, 204]).toContain(delRes.status);
    } finally {
      await stopProcess(rsMcpHttp);
    }
  }, 240_000);

  test('H2: flows declaring tool: (mcp/12 + multi-tool mcp/02,03,04) Bun-vs-Rust twins over stdio AND Streamable HTTP', async () => {
    // --- Twin A: fnet-reference/fnet/mcp/12.yml (exact YAML, no explicit input:, menu tool + 4 project resources!) ---
    const mcp12RsYaml = `main:
  params:
    - open: true
  steps:
    - hello:
        if::v::open:
          return: Ask the counter through its MCP server (fnet cli --cli-mode mcp).
    - closed:
        return: The counter is closed.

menu:
  tool: The menu, with prices.
  steps:
    - list:
        return: { latte: 4.5, tea: 3 }

draft:
  enabled: false
  steps:
    - idea:
        return: A flow that is not built is not served.
`;
    const mcp12Readme = '# Cafe MCP 12\n\nMenu tool + project resources.\n';
    const mcp12Features = `  cli:\n    host: 127.0.0.1\n    mcp:\n      resources: true\n`;
    const rs12 = buildRustFlow('mcp-12-twin', mcp12RsYaml, { files: { 'readme.md': mcp12Readme }, featuresExtra: mcp12Features });
    const bn12 = buildBunFlow('mcp-12-twin', mcp12RsYaml, { files: { 'readme.md': mcp12Readme }, featuresExtra: mcp12Features });

    const mcp12Msgs = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'menu', arguments: {} } },
      { jsonrpc: '2.0', id: 4, method: 'resources/list' },
      { jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'flownet://mcp-12-twin/readme' } },
      { jsonrpc: '2.0', id: 6, method: 'resources/read', params: { uri: 'flownet://mcp-12-twin/input' } },
      { jsonrpc: '2.0', id: 7, method: 'resources/read', params: { uri: 'flownet://mcp-12-twin/flows' } },
      { jsonrpc: '2.0', id: 8, method: 'resources/read', params: { uri: 'flownet://mcp-12-twin/bpmn' } },
    ];
    const [rs12Stdio, bn12Stdio] = await Promise.all([
      runMcpStdioSession(rs12.binPath, ['--cli-mode', 'mcp'], mcp12Msgs),
      runMcpStdioSession(process.execPath, [bn12.entry, '--cli-mode', 'mcp'], mcp12Msgs),
    ]);

    // tools/list returns ONLY [menu] matching Bun!
    expect(rs12Stdio.responses.get(2).result.tools.map((t) => t.name)).toEqual(['menu']);
    expect(bn12Stdio.responses.get(2).result.tools.map((t) => t.name)).toEqual(['menu']);
    expect(rs12Stdio.responses.get(2).result.tools[0].description).toBe(bn12Stdio.responses.get(2).result.tools[0].description);
    expectOrderedJsonEqual(rs12Stdio.responses.get(2).result.tools[0].inputSchema, bn12Stdio.responses.get(2).result.tools[0].inputSchema);

    // tools/call menu raw-byte JSON match (`{"latte":4.5,"tea":3}` — key order preserved!)
    expectRawJsonBytesEqual(rs12Stdio.responses.get(3).result.content[0].text, bn12Stdio.responses.get(3).result.content[0].text);
    expect(rs12Stdio.responses.get(3).result.content[0].text).toBe('{"latte":4.5,"tea":3}');

    // ALL 4 resources byte-identical (readme, input, flows, bpmn)
    for (const id of [5, 6, 7, 8]) {
      expect(rs12Stdio.responses.get(id).result.contents[0].text).toBe(bn12Stdio.responses.get(id).result.contents[0].text);
    }

    // --- Twin B: Multi-tool flow (mcp/02 + mcp/03 + mcp/04 semantics: custom name, title, annotations, input/output schemas, non-object error) ---
    const multiToolYaml = (isRust) => `main:
  steps:
    - hello:
        return: cafe open

menu:
  tool: Lists what the counter sells, with the price of each.
  steps:
    - prices:
        return: { latte: 4.5, cappuccino: 4, tea: 2.5, croissant: 3, cookie: 2 }

order:
  tool:
    name: place_order
    title: Place an order
    description: Takes an order for one drink and gives it a ticket.
    input:
      type: object
      properties:
        drink: { type: string, enum: [latte, cappuccino, tea], description: The drink }
        size: { type: string, enum: [small, medium, large], default: medium }
        name: { type: string, description: The name called out when the drink is ready }
      required: [drink, name]
    annotations:
      readOnlyHint: false
      idempotentHint: false
  params:
    - drink
    - size: medium
    - name
  steps:
    - ticket:
        return:
          ticket: ${isRust ? 'e::format!("{}-{}-{}", v::drink.as_str().unwrap().to_uppercase(), v::size.as_str().unwrap().chars().next().unwrap().to_uppercase(), v::name.as_str().unwrap().to_uppercase())' : 'e::[v.drink, v.size[0], v.name].join("-").toUpperCase()'}
          drink: v::drink
          size: v::size
          name: v::name

split:
  tool:
    description: Splits a bill between the guests.
    output:
      type: object
      properties:
        each: { type: number }
      required: [each]
  params:
    - total
    - guests: 1
  steps:
    - check:
        if::e::${isRust ? 'v::guests.as_f64().unwrap_or(0.0) < 1.0' : 'v.guests < 1'}:
          return: nobody to split for
    - each:
        return:
          each: ${isRust ? 'e::v::total.as_f64().unwrap() / v::guests.as_f64().unwrap()' : 'e::v.total / v.guests'}
`;
    // Notice: NO `cli.mcp.enabled: true` in fnet.yml — `tool:` automatically switches MCP on!
    const rsMulti = buildRustFlow('mcp-multi', multiToolYaml(true), { featuresExtra: '  s::cli.host: 127.0.0.1\n' });
    const bnMulti = buildBunFlow('mcp-multi', multiToolYaml(false), { featuresExtra: '  s::cli.host: 127.0.0.1\n' });

    const multiMsgs = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'menu', arguments: {} } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'place_order', arguments: { drink: 'latte', name: 'Ada' } } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'place_order', arguments: { drink: 'water', name: 'Ada' } } },
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'split', arguments: { total: 13, guests: 2 } } },
      { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'split', arguments: { total: 13, guests: 0 } } },
      { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'no_such_tool', arguments: {} } },
    ];

    const [rsMultiStdio, bnMultiStdio] = await Promise.all([
      runMcpStdioSession(rsMulti.binPath, ['--cli-mode', 'mcp'], multiMsgs),
      runMcpStdioSession(process.execPath, [bnMulti.entry, '--cli-mode', 'mcp'], multiMsgs),
    ]);

    // tools/list matches Bun (names, titles, descriptions, inputSchema, outputSchema, annotations)
    const rsTools = rsMultiStdio.responses.get(2).result.tools;
    const bnTools = bnMultiStdio.responses.get(2).result.tools;
    expect(rsTools.map((t) => t.name)).toEqual(bnTools.map((t) => t.name));
    expect(rsTools.map((t) => t.name)).toEqual(['menu', 'place_order', 'split']);
    expect(rsTools[1].title).toBe('Place an order');
    expect(rsTools[1].annotations).toEqual(bnTools[1].annotations);
    expectOrderedJsonEqual(rsTools[1].inputSchema, bnTools[1].inputSchema);
    expectOrderedJsonEqual(rsTools[2].inputSchema, bnTools[2].inputSchema);
    expectOrderedJsonEqual(rsTools[2].outputSchema, bnTools[2].outputSchema);

    // menu call: raw-byte JSON match
    expectRawJsonBytesEqual(rsMultiStdio.responses.get(3).result.content[0].text, bnMultiStdio.responses.get(3).result.content[0].text);

    // place_order valid call: raw-byte JSON match
    expectRawJsonBytesEqual(rsMultiStdio.responses.get(4).result.content[0].text, bnMultiStdio.responses.get(4).result.content[0].text);
    expect(rsMultiStdio.responses.get(4).result.content[0].text).toBe('{"ticket":"LATTE-M-ADA","drink":"latte","size":"medium","name":"Ada"}');

    // place_order invalid enum: Input validation error on both
    expect(rsMultiStdio.responses.get(5).result.isError).toBe(true);
    expect(bnMultiStdio.responses.get(5).result.isError).toBe(true);
    expect(rsMultiStdio.responses.get(5).result.content[0].text).toContain('Input validation error');

    // split valid call: raw-byte JSON + structuredContent match
    expectRawJsonBytesEqual(rsMultiStdio.responses.get(6).result.content[0].text, bnMultiStdio.responses.get(6).result.content[0].text);
    expectOrderedJsonEqual(rsMultiStdio.responses.get(6).result.structuredContent, bnMultiStdio.responses.get(6).result.structuredContent);

    // split non-object return: exact Bun error text (`mcp/04.yml`!)
    expect(rsMultiStdio.responses.get(7).result.isError).toBe(true);
    expect(bnMultiStdio.responses.get(7).result.isError).toBe(true);
    expect(rsMultiStdio.responses.get(7).result.content[0].text).toBe(bnMultiStdio.responses.get(7).result.content[0].text);
    expect(rsMultiStdio.responses.get(7).result.content[0].text).toBe(
      'Error: the flow of split returned "nobody to split for", and its output is an object'
    );

    // unknown tool: JSON-RPC InvalidParams error on both
    expect(rsMultiStdio.responses.get(8).error?.code).toBe(-32602);
    expect(bnMultiStdio.responses.get(8).error?.code).toBe(-32602);

    // Also verify multi-tool dispatch over Streamable HTTP!
    const multiPort = await getFreePort();
    const rsMultiHttp = spawn(
      rsMulti.binPath,
      ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '127.0.0.1', '--cli-port', String(multiPort)],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    SPAWNED.push(rsMultiHttp);
    try {
      await waitForPort(multiPort, rsMultiHttp);
      const url = `http://127.0.0.1:${multiPort}/mcp`;
      const hdrs = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
      const initR = await fetch(url, {
        method: 'POST', headers: hdrs,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
      });
      const sid = initR.headers.get('mcp-session-id');
      expect(sid).toBeTruthy();
      const sHdrs = { ...hdrs, 'mcp-session-id': sid };
      await fetch(url, { method: 'POST', headers: sHdrs, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });

      const listR = await fetch(url, { method: 'POST', headers: sHdrs, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) });
      const listJ = await parseMcpHttpBody(listR);
      expect(listJ.result.tools.map((t) => t.name)).toEqual(['menu', 'place_order', 'split']);

      const callOrderR = await fetch(url, {
        method: 'POST', headers: sHdrs,
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'place_order', arguments: { drink: 'tea', size: 'large', name: 'Grace' } } }),
      });
      const callOrderJ = await parseMcpHttpBody(callOrderR);
      expect(callOrderJ.result.content[0].text).toBe('{"ticket":"TEA-L-GRACE","drink":"tea","size":"large","name":"Grace"}');

      const callSplitR = await fetch(url, {
        method: 'POST', headers: sHdrs,
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'split', arguments: { total: 13, guests: 2 } } }),
      });
      const callSplitJ = await parseMcpHttpBody(callSplitR);
      expect(callSplitJ.result.structuredContent).toEqual({ each: 6.5 });
    } finally {
      await stopProcess(rsMultiHttp);
    }
  }, 240_000);

  test('fnet create --runtime rust + fnet build + fnet cli + fnet install end-to-end (isolated HOME, protocols: ["call/1"])', () => {
    const parent = makeTempDir('fnet-8c-e2e-create-');
    const fakeHome = makeTempDir('fnet-8c-e2e-home-');
    const env = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      CARGO_HOME: process.env.CARGO_HOME || path.join(os.homedir(), '.cargo'),
      RUSTUP_HOME: process.env.RUSTUP_HOME || path.join(os.homedir(), '.rustup'),
      CARGO_TARGET_DIR: SHARED_TARGET_DIR,
    };

    const created = spawnSync(process.execPath, [FNET_CLI, 'create', '--name', 'e2e-rs-flow', '--runtime', 'rust', '--no-build', '--no-git'], {
      cwd: parent,
      encoding: 'utf8',
      env,
      timeout: 60_000,
    });
    expect(created.status).toBe(0);
    const projDir = path.join(parent, 'e2e-rs-flow');
    expect(fs.existsSync(path.join(projDir, 'fnet.yml'))).toBe(true);
    expect(fs.existsSync(path.join(projDir, 'src', 'index.yml'))).toBe(true);

    const built = spawnSync(process.execPath, [FNET_CLI, 'build', '--dev'], {
      cwd: projDir,
      encoding: 'utf8',
      env,
      timeout: 180_000,
    });
    expect(built.status).toBe(0);

    const wsDir = path.join(projDir, '.workspace', 'rust');
    const warnCheck = spawnSync('cargo', ['build', '--message-format=json', '--bin', 'e2e-rs-flow'], {
      cwd: wsDir,
      encoding: 'utf8',
      env,
      timeout: 120_000,
    });
    expect(warnCheck.status).toBe(0);
    const warnings = (warnCheck.stdout || '')
      .split('\n')
      .filter((l) => l.trim().startsWith('{'))
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((m) => m && m.reason === 'compiler-message' && m.message?.level === 'warning');
    expect(warnings).toEqual([]);

    const ranCli = spawnSync(process.execPath, [FNET_CLI, 'cli', '--', '--stdout-format', 'json'], {
      cwd: projDir,
      encoding: 'utf8',
      env,
      timeout: 60_000,
    });
    expect(ranCli.status).toBe(0);
    expect(JSON.parse(ranCli.stdout.trim())).toBe('Hello World!');

    const installed = spawnSync(process.execPath, [FNET_CLI, 'install', '--yes'], {
      cwd: projDir,
      encoding: 'utf8',
      env,
      timeout: 180_000,
    });
    expect(installed.status).toBe(0);

    const metaPath = path.join(fakeHome, '.fnet', 'metadata', 'binaries.json');
    expect(fs.existsSync(metaPath)).toBe(true);
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const rec = meta.binaries['e2e-rs-flow'];
    expect(rec).toBeTruthy();
    expect(rec.protocols).toEqual(['call/1']);
    expect(fs.existsSync(rec.path)).toBe(true);

    const runInstalled = runRustBin(rec.path, ['--stdout-format', 'json'], { env });
    expect(runInstalled.status).toBe(0);
    expect(runInstalled.json).toBe('Hello World!');

    const runInstalledCall = runRustBin(rec.path, ['--cli-mode', 'call'], { env, input: '{}\n' });
    expect(runInstalledCall.status).toBe(0);
    expect(runInstalledCall.stdout.trim()).toBe('"Hello World!"');
  }, 300_000);
});
