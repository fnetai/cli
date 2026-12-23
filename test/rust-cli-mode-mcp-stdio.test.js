import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const EXE_EXT = process.platform === 'win32' ? '.exe' : '';
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;

// Share a single CARGO_TARGET_DIR across test builds so rmcp + jsonschema compile once.
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-rust-mcp-target-');
const SHARED_TARGET_DIR = CARGO_TARGET.dir;

const TMP_DIRS = CARGO_TARGET.owned ? [SHARED_TARGET_DIR] : [];
function makeTempDir(prefix, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_DIRS.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

function runFnode(cwd, args, envExtra = {}) {
  return spawnSync(process.execPath, [FNODE_CLI, ...args], {
    cwd,
    env: {
      ...process.env,
      CARGO_TARGET_DIR: SHARED_TARGET_DIR,
      RUSTFLAGS: '-Dwarnings',
      ...envExtra,
    },
    encoding: 'utf8',
    timeout: 240_000,
  });
}

function runMcpBatch(binPath, lines, { args = ['--cli-mode', 'mcp'], timeout = 15_000 } = {}) {
  const input = lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + (lines.length ? '\n' : '');
  const res = spawnSync(binPath, args, {
    input,
    encoding: 'utf8',
    timeout,
  });
  const messages = (res.stdout || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', messages };
}

function openMcpSession(binPath, args = ['--cli-mode', 'mcp']) {
  const child = spawn(binPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  let stderr = '';
  const queue = [];
  const waiters = [];

  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const parsed = JSON.parse(line);
      if (waiters.length > 0) {
        waiters.shift().resolve(parsed);
      } else {
        queue.push(parsed);
      }
    }
  });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });

  const nextMessage = (timeoutMs = 5000) => {
    if (queue.length > 0) return Promise.resolve(queue.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.resolve === wrappedResolve);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for MCP message. stderr=${stderr}`));
      }, timeoutMs);
      const wrappedResolve = (val) => { clearTimeout(timer); resolve(val); };
      waiters.push({ resolve: wrappedResolve });
    });
  };

  const sendRaw = (line) => { child.stdin.write(line + '\n'); };
  const send = (obj) => sendRaw(JSON.stringify(obj));

  const close = async () => {
    try { child.stdin.end(); } catch {}
    await new Promise((resolve) => {
      const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 3000);
      child.once('exit', () => { clearTimeout(t); resolve(); });
    });
    return { stderr };
  };

  return { child, send, sendRaw, nextMessage, close, getStderr: () => stderr };
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Rust --cli-mode mcp (stdio): crate gating & build-time validation', () => {
  test('plain Rust node does not include rmcp, libc, jsonschema, regex, or MCP code', () => {
    const dir = makeTempDir('fnet-rust-mcp-plain-', {
      'fnode.yml': `name: plain-node
features:
  s::runtime.type: rust
`,
      'src/index.rs': `pub fn default(input: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    Ok(input)
}
`,
    });
    const res = runFnode(dir, ['build', '--mode', 'file']);
    expect(res.status).toBe(0);
    const cargo = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'Cargo.toml'), 'utf8');
    const cli = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'src', 'bin', 'cli.rs'), 'utf8');
    expect(cargo).not.toContain('rmcp');
    expect(cargo).not.toContain('libc');
    expect(cargo).not.toContain('jsonschema');
    expect(cargo).not.toContain('regex');
    expect(cli).not.toContain('run_mcp_stdio_server');
    expect(cli).not.toContain('--mcp-transport');
  }, 60_000);

  test('MCP-enabled node without input/output schema gates out jsonschema & regex', () => {
    const dir = makeTempDir('fnet-rust-mcp-noschema-', {
      'fnode.yml': `name: noschema-mcp
features:
  s::runtime.type: rust
  cli:
    mcp:
      enabled: true
`,
      'src/index.rs': `pub fn default(input: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    Ok(input)
}
`,
    });
    const res = runFnode(dir, ['build', '--mode', 'file']);
    expect(res.status).toBe(0);
    const cargo = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'Cargo.toml'), 'utf8');
    expect(cargo).toContain('rmcp = { version = "=3.15.0"');
    expect(cargo).toContain('libc = "0.2"');
    expect(cargo).not.toContain('jsonschema');
    expect(cargo).not.toContain('regex');
  }, 60_000);

  test('cli.mcp.resources: true automatically enables MCP mode and embeds resources', () => {
    const dir = makeTempDir('fnet-rust-mcp-resauto-', {
      'fnode.yml': `name: resauto-mcp
input:
  type: object
  properties:
    name: { type: string }
features:
  s::runtime.type: rust
  cli:
    mcp:
      resources: true
`,
      'readme.md': `# resauto-mcp\n\nAuto-enabled MCP resources fixture.\f\n`,
      'src/index.rs': `pub fn default(input: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    Ok(input)
}
`,
    });
    const res = runFnode(dir, ['build', '--mode', 'file']);
    expect(res.status).toBe(0);
    const cargo = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'Cargo.toml'), 'utf8');
    const cli = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'src', 'bin', 'cli.rs'), 'utf8');
    expect(cargo).toContain('rmcp = { version = "=3.15.0"');
    expect(cargo).toContain('jsonschema');
    expect(cli).toContain('MCP_PROJECT_RESOURCES');
    expect(cli).toContain('flownet://resauto-mcp/readme');
    expect(cli).toContain('flownet://resauto-mcp/input');
  }, 60_000);

  test('build-time validation rejects invalid cli.mcp.tool.annotations and cli.mcp.tool.output', () => {
    const badAnnDir = makeTempDir('fnet-rust-mcp-badann-', {
      'fnode.yml': `name: bad-ann
features:
  s::runtime.type: rust
  cli:
    mcp:
      enabled: true
      tool:
        annotations: "invalid"
`,
      'src/index.rs': `pub fn default(input: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> { Ok(input) }\n`,
    });
    const badAnnRes = runFnode(badAnnDir, ['build', '--mode', 'file']);
    expect(badAnnRes.status).not.toBe(0);
    expect(`${badAnnRes.stdout}${badAnnRes.stderr}`).toContain('must be a map');

    const missingOutDir = makeTempDir('fnet-rust-mcp-noout-', {
      'fnode.yml': `name: missing-out
features:
  s::runtime.type: rust
  cli:
    mcp:
      enabled: true
      tool:
        output: true
`,
      'src/index.rs': `pub fn default(input: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> { Ok(input) }\n`,
    });
    const missingOutRes = runFnode(missingOutDir, ['build', '--mode', 'file']);
    expect(missingOutRes.status).not.toBe(0);
    expect(`${missingOutRes.stdout}${missingOutRes.stderr}`).toContain('project file has none');

    const nonObjOutDir = makeTempDir('fnet-rust-mcp-nonobjout-', {
      'fnode.yml': `name: nonobj-out
features:
  s::runtime.type: rust
  cli:
    mcp:
      enabled: true
      tool:
        output:
          type: string
`,
      'src/index.rs': `pub fn default(input: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> { Ok(input) }\n`,
    });
    const nonObjOutRes = runFnode(nonObjOutDir, ['build', '--mode', 'file']);
    expect(nonObjOutRes.status).not.toBe(0);
    expect(`${nonObjOutRes.stdout}${nonObjOutRes.stderr}`).toContain('must be a JSON schema of an object');
  }, 60_000);
});

describe.skipIf(!HAS_CARGO)('Rust --cli-mode mcp (stdio): runtime behavior', () => {
  let syncBin;
  let asyncBin;

  test('builds sync MCP node (with schemas, structuredContent, annotations, and resources)', () => {
    const dir = makeTempDir('fnet-rust-mcp-sync-', {
      'fnode.yml': `name: mcp-sync-demo
version: 1.2.3
description: Sync MCP test node
input:
  type: object
  required: [name]
  properties:
    name: { type: string }
    count: { type: integer, minimum: 1, default: 2 }
    email: { type: string, format: email }
    mode: { type: string }
output:
  type: object
  required: [greeting, count]
  properties:
    greeting: { type: string }
    count: { type: integer }
features:
  s::runtime.type: rust
  cli:
    mcp:
      enabled: true
      name: custom-sync-server
      resources: true
      tool:
        name: greet_user
        title: "Greet User"
        description: "Greets a user with structured output"
        annotations:
          readOnlyHint: true
          idempotentHint: true
        output: true
`,
      'readme.md': `# mcp-sync-demo

Sync MCP test node documentation.
`,
      'src/index.rs': `use crate::FlowError;
use serde_json::{json, Value};

pub fn default(input: Value) -> Result<Value, FlowError> {
    let mode = input.get("mode").and_then(Value::as_str).unwrap_or("ok");
    match mode {
        "noisy" => {
            println!("NOISY_STDOUT_LINE_SHOULD_GO_TO_STDERR");
            let name = input.get("name").and_then(Value::as_str).unwrap_or("world");
            let count = input.get("count").and_then(Value::as_i64).unwrap_or(1);
            Ok(json!({ "greeting": format!("Hi, {name}!"), "count": count }))
        }
        "non_object" => Ok(json!("not-an-object")),
        "bad_output_schema" => Ok(json!({ "greeting": "missing-count" })),
        "flow_error_full" => Err(FlowError::new("Menu item missing")
            .with_name("item.unknown")
            .with_code("NOT_ON_MENU")
            .with_status(404)),
        "flow_error_generic_name" => Err(FlowError::new("Generic named error")
            .with_name("Error")
            .with_code("E_GENERIC")),
        "flow_error_plain" => Err(FlowError::new("Plain failure")),
        "panic" => panic!("sync core exploded"),
        "echo_transport" => {
            let t = input.get("mcp-transport").and_then(Value::as_str).unwrap_or("none");
            Ok(json!({ "greeting": t, "count": 1 }))
        }
        _ => {
            let name = input.get("name").and_then(Value::as_str).unwrap_or("world");
            let count = input.get("count").and_then(Value::as_i64).unwrap_or(0);
            Ok(json!({ "greeting": format!("Hello, {name}!"), "count": count }))
        }
    }
}
`,
    });
    const res = runFnode(dir, ['build', '--dev']);
    if (res.status !== 0) {
      throw new Error(`Rust sync MCP build failed:\n${res.stdout}\n${res.stderr}`);
    }
    syncBin = path.join(dir, '.workspace', 'rust', '.bin', `mcp-sync-demo${EXE_EXT}`);
    expect(fs.existsSync(syncBin)).toBe(true);
  }, 240_000);

  test('--help, default-mode --mcp-transport passthrough, unsupported transport, bare flag, and empty EOF', () => {
    const help = spawnSync(syncBin, ['--help'], { encoding: 'utf8' });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('mcp');
    expect(help.stdout).toContain('--mcp-transport <type>');

    // In default mode, --mcp-transport passes through to Core input unchanged.
    const passthrough = spawnSync(
      syncBin,
      ['--name', 'Ada', '--mode', 'echo_transport', '--mcp-transport', 'custom-val', '--stdout-format', 'json'],
      { encoding: 'utf8' }
    );
    expect(passthrough.status).toBe(0);
    expect(JSON.parse(passthrough.stdout)).toEqual({ greeting: 'custom-val', count: 1 });

    // Unsupported MCP transport exits 1 with Bun-compatible message.
    const badTransport = spawnSync(syncBin, ['--cli-mode', 'mcp', '--mcp-transport', 'grpc'], { encoding: 'utf8' });
    expect(badTransport.status).toBe(1);
    expect(badTransport.stderr).toContain('Unknown MCP transport type: grpc');
    expect(badTransport.stderr).toContain('Supported types: stdio, http');

    // Bare --mcp-transport fails cleanly.
    const bareTransport = spawnSync(syncBin, ['--cli-mode', 'mcp', '--mcp-transport'], { encoding: 'utf8' });
    expect(bareTransport.status).toBe(1);
    expect(bareTransport.stderr).toContain('Missing value for --mcp-transport');

    // Empty stdin EOF exits 0 cleanly.
    const eof = runMcpBatch(syncBin, []);
    expect(eof.status).toBe(0);
    expect(eof.messages).toEqual([]);
  }, 60_000);

  test('initialize, tools/list, tools/call (valid, defaults, validation, structuredContent, FlowError _meta, panic, stdout redirect, progressToken)', () => {
    const res = runMcpBatch(syncBin, [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'greet_user', arguments: { name: 'Ada' }, _meta: { progressToken: 'tok-1' } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'greet_user', arguments: { count: 0 } } },
      { jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'greet_user', arguments: { name: 'Ada', email: 'not-an-email' } } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'unknown_tool', arguments: {} } },
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'greet_user', arguments: { name: 'Ada', mode: 'non_object' } } },
      { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'greet_user', arguments: { name: 'Ada', mode: 'bad_output_schema' } } },
      { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'greet_user', arguments: { name: 'Ada', mode: 'flow_error_full' } } },
      { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'greet_user', arguments: { name: 'Ada', mode: 'flow_error_generic_name' } } },
      { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'greet_user', arguments: { name: 'Ada', mode: 'flow_error_plain' } } },
      { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'greet_user', arguments: { name: 'Ada', mode: 'panic' } } },
      { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'greet_user', arguments: { name: 'Grace', mode: 'noisy' } } },
    ]);

    expect(res.status).toBe(0);
    const byId = (id) => res.messages.find((m) => m.id === id);

    // 1. initialize (advertises listChanged: true on tools and resources)
    const init = byId(1)?.result;
    expect(init.protocolVersion).toBe('2025-06-18');
    expect(init.serverInfo).toMatchObject({ name: 'custom-sync-server', version: '1.2.3' });
    expect(init.capabilities.tools).toEqual({ listChanged: true });
    expect(init.capabilities.resources).toEqual({ listChanged: true });

    // 2. tools/list
    const tools = byId(2)?.result?.tools;
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      name: 'greet_user',
      title: 'Greet User',
      description: 'Greets a user with structured output',
      annotations: { readOnlyHint: true, idempotentHint: true },
    });
    expect(tools[0].inputSchema.required).toEqual(['name']);
    expect(tools[0].outputSchema.required).toEqual(['greeting', 'count']);

    // 3. valid tools/call: schema defaults are NOT injected (count stays absent -> 0 in Core), progressToken accepted
    const ok = byId(3)?.result;
    expect(ok.isError).toBeUndefined();
    expect(ok.structuredContent).toEqual({ greeting: 'Hello, Ada!', count: 0 });
    expect(JSON.parse(ok.content[0].text)).toEqual({ greeting: 'Hello, Ada!', count: 0 });

    // 4. invalid args (missing name & count < 1) -> Bun Ajv text format ("data<path> <msg>, ...")
    const invalidMulti = byId(4)?.result;
    expect(invalidMulti.isError).toBe(true);
    expect(invalidMulti.content[0].text).toContain('Input validation error: Invalid arguments for tool greet_user: ');
    expect(invalidMulti.content[0].text).toContain('data/count must be >= 1');
    expect(invalidMulti.content[0].text).toContain("data must have required property 'name'");

    // 13. invalid email format -> isError: true with Bun format
    const invalidEmail = byId(13)?.result;
    expect(invalidEmail.isError).toBe(true);
    expect(invalidEmail.content[0].text).toBe('Input validation error: Invalid arguments for tool greet_user: data/email must match format "email"');

    // 5. unknown tool -> JSON-RPC -32602
    const unk = byId(5)?.error;
    expect(unk.code).toBe(-32602);
    expect(unk.message).toContain('unknown_tool');

    // 6. non-object result with outputSchema -> isError: true
    const nonObj = byId(6)?.result;
    expect(nonObj.isError).toBe(true);
    expect(nonObj.content[0].text).toContain('and its output is an object');

    // 7. output violating outputSchema -> isError: true with Bun format
    const badOut = byId(7)?.result;
    expect(badOut.isError).toBe(true);
    expect(badOut.content[0].text).toBe("Output validation error: Invalid structured content for tool greet_user: data must have required property 'count'");

    // 8. FlowError with full facts -> _meta['ai.flownet/error']
    const feFull = byId(8)?.result;
    expect(feFull.isError).toBe(true);
    expect(feFull.content[0].text).toBe('Error: Menu item missing');
    expect(feFull._meta).toEqual({
      'ai.flownet/error': { name: 'item.unknown', code: 'NOT_ON_MENU', status: 404 },
    });

    // 9. FlowError with name: "Error" omits name but keeps code
    const feGen = byId(9)?.result;
    expect(feGen.isError).toBe(true);
    expect(feGen._meta).toEqual({
      'ai.flownet/error': { code: 'E_GENERIC' },
    });

    // 10. Plain FlowError without facts omits _meta completely
    const fePlain = byId(10)?.result;
    expect(fePlain.isError).toBe(true);
    expect(fePlain.content[0].text).toBe('Error: Plain failure');
    expect(fePlain._meta).toBeUndefined();

    // 11. Panic caught and returned as isError: true, server stays alive for #12
    const panicked = byId(11)?.result;
    expect(panicked.isError).toBe(true);
    expect(panicked.content[0].text).toContain('sync core exploded');

    // 12. Noisy println! went to stderr (Unix) and stdout remained clean JSON-RPC
    const noisy = byId(12)?.result;
    expect(noisy.isError).toBeUndefined();
    expect(noisy.structuredContent).toEqual({ greeting: 'Hi, Grace!', count: 1 });
    if (process.platform !== 'win32') {
      expect(res.stderr).toContain('NOISY_STDOUT_LINE_SHOULD_GO_TO_STDERR');
      expect(res.stdout).not.toContain('NOISY_STDOUT_LINE_SHOULD_GO_TO_STDERR');
    }
  }, 60_000);

  test('resources/list, resources/read (readme & input), unknown URI error, and protocolVersion 2024-11-05', () => {
    const res = runMcpBatch(syncBin, [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'old', version: '1.0' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'resources/list', params: {} },
      { jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'flownet://mcp-sync-demo/readme' } },
      { jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'flownet://mcp-sync-demo/input' } },
      { jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'flownet://mcp-sync-demo/does-not-exist' } },
    ]);

    expect(res.status).toBe(0);
    const byId = (id) => res.messages.find((m) => m.id === id);

    expect(byId(1)?.result?.protocolVersion).toBe('2024-11-05');

    const resources = byId(2)?.result?.resources || [];
    expect(resources.map((r) => r.uri)).toEqual([
      'flownet://mcp-sync-demo/readme',
      'flownet://mcp-sync-demo/input',
    ]);

    const readme = byId(3)?.result?.contents?.[0];
    expect(readme.uri).toBe('flownet://mcp-sync-demo/readme');
    expect(readme.mimeType).toBe('text/markdown');
    expect(readme.text).toContain('mcp-sync-demo');

    const inputRes = byId(4)?.result?.contents?.[0];
    expect(inputRes.uri).toBe('flownet://mcp-sync-demo/input');
    expect(inputRes.mimeType).toBe('application/schema+json');
    expect(JSON.parse(inputRes.text).required).toEqual(['name']);

    const missing = byId(5)?.error;
    expect(missing.code).toBe(-32602);
    expect(missing.message).toBe('Resource not found: flownet://mcp-sync-demo/does-not-exist');
    expect(missing.data).toEqual({ uri: 'flownet://mcp-sync-demo/does-not-exist' });
  }, 60_000);

  test('malformed JSON-RPC lines, batches, non-2.0, and invalid params are silently dropped (matching Bun)', async () => {
    const sess = openMcpSession(syncBin);
    try {
      sess.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'malformed', version: '1.0' } } });
      const init = await sess.nextMessage();
      expect(init.id).toBe(1);
      sess.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

      // All of these must be silently dropped (no -32600 without id)
      sess.sendRaw('{not valid json');
      sess.sendRaw('{"foo":"bar"}');
      sess.sendRaw('[{"jsonrpc":"2.0","id":99,"method":"ping"}]');
      sess.sendRaw('{"jsonrpc":"1.0","id":10,"method":"ping"}');
      sess.sendRaw('{"jsonrpc":"2.0","id":11}');
      sess.sendRaw('{"jsonrpc":"2.0","id":14,"method":"tools/list","params":"x"}');
      sess.sendRaw('{"jsonrpc":"2.0","id":null,"method":"ping"}');
      sess.sendRaw('{"jsonrpc":"2.0","id":18446744073709551615,"method":"ping"}');

      // Invalid UTF-8 bytes are decoded lossily to U+FFFD and answered cleanly (matching Bun)
      sess.child.stdin.write(Buffer.concat([
        Buffer.from('{"jsonrpc":"2.0","id":88,"method":"tools/call","params":{"name":"greet_user","arguments":{"name":"Bad'),
        Buffer.from([0xff, 0xfe]),
        Buffer.from('"}}}\n'),
      ]));
      const utf8Reply = await sess.nextMessage();
      expect(utf8Reply.id).toBe(88);
      expect(utf8Reply.result?.structuredContent?.greeting).toBe('Hello, Bad\uFFFD\uFFFD!');

      // Over-cap (> 16 MiB) request fails fast with -32600 "Request too large" + id + stderr notice, keeping session alive
      // Test BOTH id-first and TS SDK's id-last layout at 17 MiB (with nested "id" inside params ignored).
      const bigPad = 'a'.repeat(17 * 1024 * 1024);
      sess.sendRaw(`{"jsonrpc":"2.0","id":77,"method":"tools/call","params":{"name":"greet_user","arguments":{"name":"${bigPad}"}}}`);
      const tooLargeFirst = await sess.nextMessage(10_000);
      expect(tooLargeFirst).toEqual({
        jsonrpc: '2.0',
        id: 77,
        error: { code: -32600, message: 'Request too large' },
      });

      sess.sendRaw(`{"method":"tools/call","params":{"id":999,"name":"greet_user","arguments":{"name":"${bigPad}"}},"jsonrpc":"2.0","id":78}`);
      const tooLargeLast = await sess.nextMessage(10_000);
      expect(tooLargeLast).toEqual({
        jsonrpc: '2.0',
        id: 78,
        error: { code: -32600, message: 'Request too large' },
      });
      expect(sess.getStderr()).toContain('16 MiB');

      // The very next message on stdout must be the reply to id: 2 (nothing leaked from bad lines)
      sess.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'greet_user', arguments: { name: 'AfterBad' } } });
      const reply = await sess.nextMessage();
      expect(reply.id).toBe(2);
      expect(reply.result?.structuredContent).toEqual({ greeting: 'Hello, AfterBad!', count: 0 });
    } finally {
      await sess.close();
    }
  }, 60_000);

  test('node without input: compiles with zero warnings, serves default inputSchema with required:[], and readme-only resources compiles warning-free', () => {
    // 1. No input:, resources: true (checks inputSchema required:[] & /input text & zero warnings with -Dwarnings)
    const noInputDir = makeTempDir('fnet-rust-mcp-noinput-', {
      'fnode.yml': `name: noinput-mcp
features:
  s::runtime.type: rust
  cli:
    mcp:
      enabled: true
      resources: true
`,
      'readme.md': `# noinput-mcp\n`,
      'src/index.rs': `pub fn default(input: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> { Ok(input) }\n`,
    });
    const noInputBuild = runFnode(noInputDir, ['build', '--dev']);
    if (noInputBuild.status !== 0) {
      throw new Error(`noinput-mcp build failed (RUSTFLAGS=-Dwarnings):\n${noInputBuild.stdout}\n${noInputBuild.stderr}`);
    }
    const noInputBin = path.join(noInputDir, '.workspace', 'rust', '.bin', `noinput-mcp${EXE_EXT}`);
    const res = runMcpBatch(noInputBin, [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'flownet://noinput-mcp/input' } },
    ]);
    expect(res.status).toBe(0);
    const byId = (id) => res.messages.find((m) => m.id === id);
    expect(byId(2)?.result?.tools?.[0]?.inputSchema).toEqual({ type: 'object', properties: {}, required: [] });
    expect(JSON.parse(byId(3)?.result?.contents?.[0]?.text)).toEqual({ type: 'object', properties: {}, required: [] });

    // 2. resources: [readme] only (verifies MCP_TOOL_INPUT_SCHEMA_PRETTY_JSON is not emitted/unused with -Dwarnings)
    const readmeOnlyDir = makeTempDir('fnet-rust-mcp-readmeonly-', {
      'fnode.yml': `name: readmeonly-mcp
features:
  s::runtime.type: rust
  cli:
    mcp:
      enabled: true
      resources: [readme]
`,
      'readme.md': `# readmeonly-mcp\n`,
      'src/index.rs': `pub fn default(input: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> { Ok(input) }\n`,
    });
    const readmeOnlyBuild = runFnode(readmeOnlyDir, ['build', '--dev']);
    if (readmeOnlyBuild.status !== 0) {
      throw new Error(`readmeonly-mcp build failed (RUSTFLAGS=-Dwarnings):\n${readmeOnlyBuild.stdout}\n${readmeOnlyBuild.stderr}`);
    }
  }, 240_000);

  test('builds async MCP node (without resources) and tests async call, panic recovery, and notifications/cancelled', async () => {
    const dir = makeTempDir('fnet-rust-mcp-async-', {
      'fnode.yml': `name: mcp-async-demo
features:
  s::runtime.type: rust
  cli:
    mcp:
      enabled: true
`,
      'src/index.rs': `use serde_json::{json, Value};

pub async fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    if input.get("panic").and_then(Value::as_bool) == Some(true) {
        panic!("async core exploded");
    }
    if let Some(ms) = input.get("sleep_ms").and_then(Value::as_u64) {
        tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
    }
    let name = input.get("name").and_then(Value::as_str).unwrap_or("world");
    Ok(json!({ "ok": true, "name": name }))
}
`,
    });
    const buildRes = runFnode(dir, ['build', '--dev']);
    if (buildRes.status !== 0) {
      throw new Error(`Rust async MCP build failed:\n${buildRes.stdout}\n${buildRes.stderr}`);
    }
    asyncBin = path.join(dir, '.workspace', 'rust', '.bin', `mcp-async-demo${EXE_EXT}`);

    const sess = openMcpSession(asyncBin, ['--cli_mode', 'mcp']);
    try {
      sess.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'async-test', version: '1.0' } } });
      const init = await sess.nextMessage();
      expect(init.result.capabilities.resources).toBeUndefined();
      sess.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

      // resources/list is -32601 when resources are not configured
      sess.send({ jsonrpc: '2.0', id: 2, method: 'resources/list', params: {} });
      const noRes = await sess.nextMessage();
      expect(noRes.error?.code).toBe(-32601);

      // Start a 10s async call, then cancel it immediately and issue a fast call
      const t0 = Date.now();
      sess.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'mcp-async-demo', arguments: { sleep_ms: 10000 } } });
      await new Promise((r) => setTimeout(r, 80));
      sess.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 3, reason: 'client cancelled' } });
      sess.send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'mcp-async-demo', arguments: { name: 'FastAfterCancel' } } });
      const fast = await sess.nextMessage(4000);
      expect(fast.id).toBe(4);
      expect(JSON.parse(fast.result.content[0].text)).toEqual({ ok: true, name: 'FastAfterCancel' });
      expect(Date.now() - t0).toBeLessThan(3000);

      // Async panic is caught and server stays alive
      sess.send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'mcp-async-demo', arguments: { panic: true } } });
      const panicked = await sess.nextMessage();
      expect(panicked.id).toBe(5);
      expect(panicked.result.isError).toBe(true);
      expect(panicked.result.content[0].text).toContain('async core exploded');

      sess.send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'mcp-async-demo', arguments: { name: 'StillAlive' } } });
      const alive = await sess.nextMessage();
      expect(alive.id).toBe(6);
      expect(JSON.parse(alive.result.content[0].text)).toEqual({ ok: true, name: 'StillAlive' });
    } finally {
      await sess.close();
    }
  }, 240_000);
});
