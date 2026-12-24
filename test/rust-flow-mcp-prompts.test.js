import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

// Removing a Cargo target folder on a Windows runner can take longer than a hook's default
// time; a cleanup that is cut short fails a test that passed (seen on #488).
const CLEANUP_TIMEOUT_MS = 180_000;

const IS_WIN = process.platform === 'win32';
const CLI_ENTRY = path.resolve(import.meta.dir, '../src/fnet-cli/index.js');
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-mcp-prompt-target-');
const SHARED_CARGO_TARGET = CARGO_TARGET.dir;
const TMP_DIRS = CARGO_TARGET.owned ? [SHARED_CARGO_TARGET] : [];

function makeChildEnv(extra = {}) {
  const baseEnv = { ...process.env };
  const existingPath = baseEnv.PATH || baseEnv.Path || '';
  if (IS_WIN) delete baseEnv.Path;
  const bunBinDir = path.dirname(process.execPath);
  return {
    ...baseEnv,
    PATH: [bunBinDir, existingPath].filter(Boolean).join(path.delimiter),
    ...extra,
  };
}

function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

function buildRustFlow(name, flowsYaml, { extraRoot = '', extraFeatures = '', extraArgs = [] } = {}) {
  const dir = makeTempDir(`fnet-mcpprompt-rs-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\n${extraRoot}features:\n  runtime:\n    type: rust\n    profile: debug\n${extraFeatures}`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');

  const env = makeChildEnv({ CARGO_TARGET_DIR: SHARED_CARGO_TARGET });
  const gen = spawnSync(process.execPath, [CLI_ENTRY, 'build', '--mode', 'file', ...extraArgs], {
    cwd: dir,
    encoding: 'utf8',
    env,
    timeout: 60_000,
  });
  if (gen.status !== 0) {
    throw new Error(`rust fnet build --mode file failed (${name}):\n${gen.stdout}\n${gen.stderr}`);
  }

  const cargo = spawnSync('cargo', ['build', '--message-format=json', '--bin', name], {
    cwd: path.join(dir, '.workspace', 'rust'),
    encoding: 'utf8',
    env,
    timeout: 240_000,
  });
  if (cargo.status !== 0) {
    throw new Error(`cargo build failed (${name}):\n${cargo.stdout}\n${cargo.stderr}`);
  }

  const warnings = [];
  for (const line of (cargo.stdout || '').split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.reason === 'compiler-message' && msg.message?.level === 'warning') {
        warnings.push(msg.message.rendered || msg.message.message);
      }
    } catch {}
  }
  expect(warnings).toEqual([]);

  const ext = IS_WIN ? '.exe' : '';
  return { dir, binPath: path.join(SHARED_CARGO_TARGET, 'debug', `${name}${ext}`) };
}

function buildBunFlow(name, flowsYaml, { extraRoot = '', extraFeatures = '', extraArgs = [] } = {}) {
  const dir = makeTempDir(`fnet-mcpprompt-bun-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\n${extraRoot}features:\n  runtime:\n    type: bun\n${extraFeatures}`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');

  const build = spawnSync(process.execPath, [CLI_ENTRY, 'build', '--mode', 'build', ...extraArgs], {
    cwd: dir,
    encoding: 'utf8',
    env: makeChildEnv(),
    timeout: 120_000,
  });
  if (build.status !== 0) {
    throw new Error(`bun fnet build failed (${name}):\n${build.stdout}\n${build.stderr}`);
  }
  return { dir, entry: path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js') };
}

function startMcpStdio(rt, built, { cwd = built.dir, extraEnv = {} } = {}) {
  const cmd = rt === 'rust' ? built.binPath : process.execPath;
  const argv = rt === 'rust'
    ? ['--cli-mode', 'mcp', '--mcp-transport', 'stdio']
    : [built.entry, '--cli-mode', 'mcp', '--mcp-transport', 'stdio'];
  const proc = spawn(cmd, argv, { cwd, env: makeChildEnv(extraEnv), stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  const queue = [];
  const waiters = [];
  const stderrChunks = [];
  proc.stderr.on('data', (c) => stderrChunks.push(c));
  proc.stdout.on('data', (c) => {
    buf += c.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let parsed;
      try { parsed = JSON.parse(line); } catch { continue; }
      const idx = waiters.findIndex((w) => w.pred(parsed));
      if (idx >= 0) {
        const w = waiters.splice(idx, 1)[0];
        clearTimeout(w.timer);
        w.resolve(parsed);
      } else {
        queue.push(parsed);
      }
    }
  });
  let nextId = 1;
  const waitFor = (pred, timeoutMs = 10_000) => {
    const idx = queue.findIndex(pred);
    if (idx >= 0) return Promise.resolve(queue.splice(idx, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = waiters.indexOf(entry);
        if (i >= 0) waiters.splice(i, 1);
        reject(new Error(`Timed out waiting for MCP message (${rt}). stderr=${Buffer.concat(stderrChunks).toString('utf8')}`));
      }, timeoutMs);
      const entry = { pred, resolve, reject, timer };
      waiters.push(entry);
    });
  };
  const send = (msg) => {
    proc.stdin.write(`${JSON.stringify(msg)}\n`);
  };
  const request = (method, params) => {
    const id = nextId++;
    send({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
    return waitFor((m) => m.id === id);
  };
  const notify = (method, params) => {
    send({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) });
  };
  const close = async () => {
    try { proc.stdin.end(); } catch {}
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch {}
        resolve();
      }, 3000);
      proc.once('exit', () => { clearTimeout(t); resolve(); });
    });
  };
  return { proc, request, notify, waitFor, close, stderr: () => Buffer.concat(stderrChunks).toString('utf8') };
}

async function startMcpHttp(rt, built) {
  const cmd = rt === 'rust' ? built.binPath : process.execPath;
  const argv = rt === 'rust'
    ? ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0']
    : [built.entry, '--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0'];
  const proc = spawn(cmd, argv, { cwd: built.dir, env: makeChildEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out starting MCP HTTP (${rt}): stdout=${out} stderr=${err}`)), 15_000);
    proc.stdout.on('data', (c) => {
      out += c.toString('utf8');
      const m = out.match(/MCP endpoint: (http:\/\/127\.0\.0\.1:\d+\/\S+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    proc.stderr.on('data', (c) => { err += c.toString('utf8'); });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`MCP HTTP (${rt}) exited early (${code}): stdout=${out} stderr=${err}`));
    });
  });
  const close = async () => {
    try { proc.kill('SIGTERM'); } catch {}
    await new Promise((resolve) => {
      const t = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} resolve(); }, 3000);
      proc.once('exit', () => { clearTimeout(t); resolve(); });
    });
  };
  return { url, close };
}

async function parseMcpHttpResponse(res) {
  const ct = res.headers.get('content-type') || '';
  const text = await res.text();
  if (ct.includes('text/event-stream')) {
    const messages = [];
    for (const block of text.split(/\r?\n\r?\n/)) {
      const dataLines = block
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trim())
        .filter(Boolean);
      if (dataLines.length > 0) {
        messages.push(JSON.parse(dataLines.join('\n')));
      }
    }
    return messages[messages.length - 1];
  }
  return JSON.parse(text);
}

const SINGLE_TOOL_PROMPTS_FLOWS = `
main:
  steps:
    - done:
        return: ok

hello:
  prompt-template: Simple greeting prompt.
  steps:
    - done:
        return: "Hello from prompt!"

review:
  prompt-template:
    name: code_review
    title: Code Review
    description: Reviews code with typed arguments and completions.
    arguments:
      code: The code to review
      lang:
        description: Programming language
        complete:
          - TypeScript
          - Rust
          - Éclair
      topic:
        description: Focus area
        complete: complete_topic
      limit: Max findings
      strict: Strict mode
      tags: Filter tags
      meta: Extra metadata
  params:
    - code
    - lang: rust
    - topic: general
    - limit: 5
    - strict: true
    - tags:
        - a
    - meta:
        env: dev
  steps:
    - done:
        return:
          description: Reviewed
          messages:
            - role: user
              text: "code"
            - role: assistant
              content:
                code: v::code
                lang: v::lang
                topic: v::topic
                limit: v::limit
                strict: v::strict
                tags: v::tags
                meta: v::meta

complete_topic:
  params:
    - value: ""
    - arguments: {}
  steps:
    - done:
        return:
          values:
            - security
            - style
            - v::value
          total: 3
          hasMore: false

blocks:
  prompt-template: All five MCP content block kinds.
  steps:
    - done:
        return:
          - role: user
            content:
              type: text
              text: "hi"
          - role: user
            content:
              type: image
              data: "iVBORw0KGgo="
              mimeType: image/png
          - role: assistant
            content:
              type: audio
              data: "SUQzBAAAAAA="
              mimeType: audio/mpeg
          - role: user
            content:
              type: resource
              resource:
                uri: "cafe://menu"
                mimeType: text/plain
                text: "Espresso"
          - role: user
            content:
              type: resource_link
              uri: "cafe://menu"
              name: menu
          - role: assistant
            content:
              type: custom
              v: 1

boom:
  prompt-template: Always fails.
  steps:
    - fail:
        raise: "prompt failed intentionally"
`;

const COMBINED_FLOWS = `
main:
  steps:
    - done:
        return: ok

dual:
  tool: Runs as both tool and prompt.
  prompt-template:
    name: dual_prompt
    description: Same flow exposed as a prompt.
    arguments:
      who: Target name
  params:
    - who
  steps:
    - done:
        return:
          greeting: v::who

menu:
  resource:
    uri: cafe://menu
    description: Static menu
  steps:
    - done:
        return:
          - espresso
          - latte

slow:
  prompt-template: Sleeps before returning so cancellation can interrupt it.
  steps:
    - pause:
        assign:
          - waiting: true
        sleep: 5000
    - done:
        return: "too late"

weird_blocks:
  prompt-template: Returns content blocks with extra keys and malformed blocks.
  steps:
    - done:
        return:
          - role: user
            content:
              type: image
              extra: 1
          - role: user
            content:
              type: text
              foo: bar
          - role: assistant
            content:
              type: text
              text: hi
              extra: 2

echo_text:
  prompt-template: Echoes user text directly into a single prompt message.
  params:
    - text
  steps:
    - done:
        return: v::text

weird_slow:
  prompt-template: Returns a malformed block after a brief sleep for concurrency testing.
  steps:
    - pause:
        assign:
          - ok: true
        sleep: 150
    - done:
        return:
          - role: user
            content:
              type: image
              secret_tag: session_a_only
`;

describe('Rust flow-level MCP prompt-template: parity (#460 Step 3)', () => {
  afterAll(() => {
    for (const dir of TMP_DIRS) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  }, CLEANUP_TIMEOUT_MS);

  test('prompts-only single-tool server (server.rs.njk) matches Bun across prompts/list, prompts/get, validation, coercion, completions, errors, and BPMN', async () => {
    const rustBuilt = buildRustFlow('mcpprompt-single', SINGLE_TOOL_PROMPTS_FLOWS, { extraArgs: ['--bpmn'] });
    const bunBuilt = buildBunFlow('mcpprompt-single', SINGLE_TOOL_PROMPTS_FLOWS, { extraArgs: ['--bpmn'] });

    // Byte-identical BPMN output
    const rustBpmn = fs.readFileSync(path.join(rustBuilt.dir, 'fnet', 'flows.bpmn'), 'utf8');
    const bunBpmn = fs.readFileSync(path.join(bunBuilt.dir, 'fnet', 'flows.bpmn'), 'utf8');
    expect(rustBpmn).toBe(bunBpmn);

    const runChecks = async (rt, built) => {
      const client = startMcpStdio(rt, built);
      try {
        const init = await client.request('initialize', {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0' },
        });
        expect(init.result.capabilities.prompts).toEqual({ listChanged: true });
        expect(init.result.capabilities.completions).toEqual({});
        client.notify('notifications/initialized');

        const tools = await client.request('tools/list');
        expect(tools.result.tools.map((t) => t.name)).toEqual(['mcpprompt-single']);

        const list = await client.request('prompts/list');
        const hello = await client.request('prompts/get', { name: 'hello', arguments: { ignored: 'x' } });
        const coerced = await client.request('prompts/get', {
          name: 'code_review',
          arguments: {
            code: 'fn main(){}',
            limit: ' 42 ',
            strict: 'FALSE',
            tags: '[1,2]',
            meta: '{"a":1}',
          },
        });
        const nonCoercible = await client.request('prompts/get', {
          name: 'code_review',
          arguments: {
            code: 'x',
            limit: 'Infinity',
            strict: 'maybe',
            tags: '{"not":"array"}',
            meta: '[1]',
          },
        });
        const blocks = await client.request('prompts/get', { name: 'blocks' });
        const missing = await client.request('prompts/get', { name: 'nope' });
        const missingReq = await client.request('prompts/get', { name: 'code_review', arguments: {} });
        const badType = await client.request('prompts/get', { name: 'code_review', arguments: { code: 123 } });
        const boom = await client.request('prompts/get', { name: 'boom' });
        const compStatic = await client.request('completion/complete', {
          ref: { type: 'ref/prompt', name: 'code_review' },
          argument: { name: 'lang', value: 'é' },
        });
        const compFlow = await client.request('completion/complete', {
          ref: { type: 'ref/prompt', name: 'code_review' },
          argument: { name: 'topic', value: 'sec' },
          context: { arguments: { lang: 'rust' } },
        });
        const compEmpty = await client.request('completion/complete', {
          ref: { type: 'ref/prompt', name: 'code_review' },
          argument: { name: 'code', value: 'x' },
        });
        const compUnknown = await client.request('completion/complete', {
          ref: { type: 'ref/prompt', name: 'nope' },
          argument: { name: 'lang', value: 'r' },
        });

        return {
          list: list.result,
          hello: hello.result,
          coerced: coerced.result,
          nonCoercible: nonCoercible.result,
          blocks: blocks.result,
          missing: missing.error,
          missingReq: missingReq.error,
          badType: badType.error,
          boom: boom.error,
          compStatic: compStatic.result,
          compFlow: compFlow.result,
          compEmpty: compEmpty.result,
          compUnknown: compUnknown.error,
        };
      } finally {
        await client.close();
      }
    };

    const [rs, bn] = await Promise.all([
      runChecks('rust', rustBuilt),
      runChecks('bun', bunBuilt),
    ]);

    expect(rs.list).toEqual(bn.list);
    expect(rs.hello).toEqual(bn.hello);
    expect(rs.coerced).toEqual(bn.coerced);
    expect(rs.nonCoercible).toEqual(bn.nonCoercible);
    expect(rs.blocks).toEqual(bn.blocks);
    expect(rs.missing.code).toBe(-32602);
    expect(bn.missing.code).toBe(-32602);
    expect(rs.missing.message).toContain('Prompt nope not found');
    expect(rs.missingReq.code).toBe(-32602);
    expect(bn.missingReq.code).toBe(-32602);
    expect(rs.missingReq.message).toContain('Invalid arguments for prompt code_review');
    expect(rs.badType.code).toBe(-32602);
    expect(bn.badType.code).toBe(-32602);
    expect(rs.badType.message).toBe(bn.badType.message);
    expect(rs.boom.code).toBe(-32603);
    expect(bn.boom.code).toBe(-32603);
    expect(rs.boom.message).toContain('prompt failed intentionally');
    expect(rs.compStatic).toEqual(bn.compStatic);
    expect(rs.compFlow).toEqual(bn.compFlow);
    expect(rs.compEmpty).toEqual(bn.compEmpty);
    expect(rs.compUnknown.code).toBe(-32602);
    expect(bn.compUnknown.code).toBe(-32602);
    expect(rs.compUnknown.message).toContain('Prompt nope not found');
  }, 180_000);

  test('combined multi-tool + resource + prompt server (tools.rs.njk) works over stdio, HTTP 2025, HTTP 2026-07-28, and supports cancellation', async () => {
    const rustBuilt = buildRustFlow('mcpprompt-combo', COMBINED_FLOWS);
    const bunBuilt = buildBunFlow('mcpprompt-combo', COMBINED_FLOWS);

    // Stdio cancellation check on Rust
    const stdio = startMcpStdio('rust', rustBuilt);
    try {
      await stdio.request('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'cancel-test', version: '1.0' },
      });
      stdio.notify('notifications/initialized');

      const started = Date.now();
      stdio.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'prompts/get', params: { name: 'slow' } })}\n`);
      await new Promise((r) => setTimeout(r, 150));
      stdio.notify('notifications/cancelled', { requestId: 99, reason: 'user aborted' });
      const listAfterCancel = await stdio.request('prompts/list');
      expect(listAfterCancel.result.prompts.map((p) => p.name)).toEqual([
        'dual_prompt',
        'slow',
        'weird_blocks',
        'echo_text',
        'weird_slow',
      ]);
      await stdio.close();
      const elapsed = Date.now() - started;
      // Server exits promptly on stdin EOF instead of waiting for the 5000ms sleep
      expect(elapsed).toBeLessThan(2500);
    } finally {
      await stdio.close();
    }

    // Streamable HTTP (2025 stateful + 2026-07-28 stateless) parity vs Bun
    const checkHttp = async (rt, built) => {
      const srv = await startMcpHttp(rt, built);
      try {
        const initRes = await fetch(srv.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'http', version: '1.0' } },
          }),
        });
        expect(initRes.status).toBe(200);
        const sessionId = initRes.headers.get('mcp-session-id');
        expect(sessionId).toBeTruthy();

        const listRes = await fetch(srv.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'Mcp-Session-Id': sessionId,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'prompts/list' }),
        });
        expect(listRes.status).toBe(200);
        const listBody = await parseMcpHttpResponse(listRes);

        const getRes = await fetch(srv.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'Mcp-Session-Id': sessionId,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'prompts/get', params: { name: 'dual_prompt', arguments: { who: 'Ada' } } }),
        });
        expect(getRes.status).toBe(200);
        const getBody = await parseMcpHttpResponse(getRes);

        const toolRes = await fetch(srv.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'Mcp-Session-Id': sessionId,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'dual', arguments: { who: 'Ada' } } }),
        });
        expect(toolRes.status).toBe(200);
        const toolBody = await parseMcpHttpResponse(toolRes);

        // 2026-07-28 stateless prompts/get
        const meta26 = {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'http26', version: '1.0' },
          'io.modelcontextprotocol/clientCapabilities': {},
        };
        const v2026Res = await fetch(srv.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'MCP-Protocol-Version': '2026-07-28',
            'Mcp-Method': 'prompts/get',
            'Mcp-Name': 'dual_prompt',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 5,
            method: 'prompts/get',
            params: { name: 'dual_prompt', arguments: { who: 'Grace' }, _meta: meta26 },
          }),
        });
        expect(v2026Res.status).toBe(200);
        const v2026Body = await parseMcpHttpResponse(v2026Res);

        const weird2025Res = await fetch(srv.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'Mcp-Session-Id': sessionId,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'prompts/get', params: { name: 'weird_blocks' } }),
        });
        expect(weird2025Res.status).toBe(200);
        const weird2025Body = await parseMcpHttpResponse(weird2025Res);

        const weird2026Res = await fetch(srv.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'MCP-Protocol-Version': '2026-07-28',
            'Mcp-Method': 'prompts/get',
            'Mcp-Name': 'weird_blocks',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 7,
            method: 'prompts/get',
            params: { name: 'weird_blocks', _meta: meta26 },
          }),
        });
        expect(weird2026Res.status).toBe(200);
        const weird2026Body = await parseMcpHttpResponse(weird2026Res);

        const batchRes = await fetch(srv.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'Mcp-Session-Id': sessionId,
          },
          body: JSON.stringify([
            { jsonrpc: '2.0', id: 8, method: 'prompts/get', params: { name: 'weird_blocks' } },
            { jsonrpc: '2.0', id: 9, method: 'ping' },
          ]),
        });
        expect(batchRes.status).toBe(200);
        const batchText = await batchRes.text();
        const batchMsgs = batchText
          .split(/\r?\n\r?\n/)
          .map((block) => block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean).join('\n'))
          .filter(Boolean)
          .map((s) => JSON.parse(s));
        const batchPrompt = batchMsgs.find((m) => m.id === 8)?.result;
        const batchPing = batchMsgs.find((m) => m.id === 9)?.result;

        // Concurrent two-session isolation check: Session B echoes a forged placeholder string
        // while Session A runs a slow malformed-block prompt; neither leaks into the other.
        const initResB = await fetch(srv.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 100,
            method: 'initialize',
            params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'http-b', version: '1.0' } },
          }),
        });
        expect(initResB.status).toBe(200);
        const sessionIdB = initResB.headers.get('mcp-session-id');
        expect(sessionIdB).toBeTruthy();

        const forgedToken = '__fnet_raw_prompt_1_1__';
        const [slowARes, echoBRes] = await Promise.all([
          fetch(srv.url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json, text/event-stream',
              'Mcp-Session-Id': sessionId,
            },
            body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'prompts/get', params: { name: 'weird_slow' } }),
          }),
          fetch(srv.url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json, text/event-stream',
              'Mcp-Session-Id': sessionIdB,
            },
            body: JSON.stringify({ jsonrpc: '2.0', id: 101, method: 'prompts/get', params: { name: 'echo_text', arguments: { text: forgedToken } } }),
          }),
        ]);
        expect(slowARes.status).toBe(200);
        expect(echoBRes.status).toBe(200);
        const slowABody = await parseMcpHttpResponse(slowARes);
        const echoBBody = await parseMcpHttpResponse(echoBRes);

        return {
          prompts: listBody.result.prompts.map((p) => p.name),
          get2025: getBody.result,
          toolText: toolBody.result.content[0].text,
          get2026Messages: v2026Body.result.messages,
          get2026ResultType: v2026Body.result.resultType,
          weird2025: weird2025Body.result,
          weird2026Messages: weird2026Body.result.messages,
          weird2026ResultType: weird2026Body.result.resultType,
          batchPrompt,
          batchPing,
          slowA: slowABody.result,
          echoB: echoBBody.result,
        };
      } finally {
        await srv.close();
      }
    };

    const [rsHttp, bnHttp] = await Promise.all([
      checkHttp('rust', rustBuilt),
      checkHttp('bun', bunBuilt),
    ]);
    expect(rsHttp).toEqual(bnHttp);
  }, 180_000);

  test('prompt flow errors redact declared secrets', async () => {
    const secretFlows = `
main:
  steps:
    - done:
        return: ok

leaky:
  prompt-template: Reads a secret and fails with it in the error message.
  steps:
    - fail:
        raise: 'e::format!("leaked {}", ctx.secret("api_token")?)'
`;
    const rustBuilt = buildRustFlow('mcpprompt-secret', secretFlows, {
      extraRoot: 'secrets:\n  api_token:\n    description: Test secret\n',
    });
    const client = startMcpStdio('rust', rustBuilt, {
      extraEnv: { API_TOKEN: 'super-secret-value-999' },
    });
    try {
      await client.request('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'secret-test', version: '1.0' },
      });
      client.notify('notifications/initialized');
      const res = await client.request('prompts/get', { name: 'leaky' });
      expect(res.error?.code).toBe(-32603);
      expect(res.error?.message).toContain('[secret api_token]');
      expect(res.error?.message).not.toContain('super-secret-value-999');
    } finally {
      await client.close();
    }
  }, 120_000);
});
