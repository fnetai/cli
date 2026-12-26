import { describe, test, expect, afterAll } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const IS_WIN = process.platform === 'win32';
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;
const CLI_ENTRY = path.resolve(import.meta.dir, '../src/fnet-cli/index.js');
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-563-target-');
const SHARED_CARGO_TARGET = CARGO_TARGET.dir;
const TMP_DIRS = CARGO_TARGET.owned ? [SHARED_CARGO_TARGET] : [];
const SPAWNED_PIDS = new Set();

function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

function makeEnv(extra = {}) {
  const base = { ...process.env };
  const pathVal = base.PATH || base.Path || '';
  if (IS_WIN) delete base.Path;
  return {
    ...base,
    PATH: [path.dirname(process.execPath), pathVal].filter(Boolean).join(path.delimiter),
    ...extra,
  };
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

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killQuiet(pid) {
  if (isAlive(pid)) {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
}

function seededRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function buildMultiProject(runtime, name, { slowMarker, slowPidFile, parMarker, parPidFile }) {
  const isRust = runtime === 'rust';
  const dir = makeTempDir(`fnet-563-${runtime}-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nversion: 0.1.0\nfeatures:\n  runtime:\n    type: ${runtime}\n  app: false\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n`,
    'utf8'
  );
  const pairExpr = isRust
    ? 'e::format!("{}|{}", flow.get_var("a").get("first").and_then(|x| x.as_str()).unwrap_or(""), flow.get_var("b").get("second").and_then(|x| x.as_str()).unwrap_or(""))'
    : 'e::`${v.a.first}|${v.b.second}`';
  const oneExpr = isRust
    ? 'e::flow.get_var("a").get("ans").and_then(|x| x.as_str()).unwrap_or("").to_string()'
    : 'e::v.a.ans';
  const topicMsgExpr = isRust
    ? 'e::format!("Topic {}?", flow.get_var("topic").as_str().unwrap_or(""))'
    : 'e::`Topic ${v.topic}?`';
  const tplReturnExpr = isRust
    ? 'e::format!("tpl:{}:{}", flow.get_var("topic").as_str().unwrap_or(""), flow.get_var("a").get("ans").and_then(|x| x.as_str()).unwrap_or(""))'
    : 'e::`tpl:${v.topic}:${v.a.ans}`';
  const varReturnExpr = isRust
    ? 'e::format!("doc:{}:{}", flow.get_var("id").as_str().unwrap_or(""), flow.get_var("a").get("ans").and_then(|x| x.as_str()).unwrap_or(""))'
    : 'e::`doc:${v.id}:${v.a.ans}`';
  const slowCmd = `echo $$ > "${slowPidFile}"; sleep 1.2; echo done > "${slowMarker}"`;
  const parCmd = `echo $$ > "${parPidFile}"; sleep 20; echo done > "${parMarker}"`;
  const flowsYaml = `
main:
  steps:
    - ok: { return: ok }

ask_tool:
  tool: Interactive tool with two questions.
  steps:
    - q1:
        prompt: { type: input, name: first, message: First? }
        result: a
    - q2:
        prompt: { type: input, name: second, message: Second? }
        result: b
    - out:
        return: ${JSON.stringify(pairExpr)}

ask_res:
  resource:
    uri: note://pair
    name: pair
  steps:
    - q1:
        prompt: { type: input, name: first, message: First? }
        result: a
    - q2:
        prompt: { type: input, name: second, message: Second? }
        result: b
    - out:
        return: ${JSON.stringify(pairExpr)}

ask_res_b:
  resource:
    uri: note://other
    name: other
  steps:
    - q1:
        prompt: { type: input, name: ans, message: Other? }
        result: a
    - out:
        return: ${JSON.stringify(oneExpr)}

ask_doc:
  resource:
    uri: note://docs/{id}
    name: doc
    list: list_docs
    complete:
      id: [alpha, beta]
  params:
    - id: alpha
  steps:
    - q1:
        prompt: { type: input, name: ans, message: Doc note? }
        result: a
    - out:
        return: ${JSON.stringify(varReturnExpr)}

list_docs:
  steps:
    - r: { return: [alpha, beta] }

plain_res:
  resource:
    uri: note://plain
    name: plain
  steps:
    - r: { return: plain-resource-ok }

try_res:
  resource:
    uri: note://try
    name: try_res
  steps:
    - t:
        try:
          steps:
            - q1:
                prompt: { type: input, name: ans, message: Decline me? }
                result: a
            - ok:
                return: ${JSON.stringify(oneExpr)}
        except:
          steps:
            - fb: { return: caught-decline }

ask_prompt:
  prompt-template:
    name: ask_prompt
    description: Interactive prompt with two questions.
  steps:
    - q1:
        prompt: { type: input, name: first, message: First? }
        result: a
    - q2:
        prompt: { type: input, name: second, message: Second? }
        result: b
    - out:
        return: ${JSON.stringify(pairExpr)}

topic_prompt:
  prompt-template:
    name: topic_prompt
    description: Interactive prompt with argument.
    arguments:
      topic:
        description: Topic name
        complete: [rust, bun]
  params:
    - topic
  steps:
    - q1:
        prompt:
          type: input
          name: ans
          message: ${JSON.stringify(topicMsgExpr)}
        result: a
    - out:
        return: ${JSON.stringify(tplReturnExpr)}

plain_prompt:
  prompt-template:
    name: plain_prompt
    description: Non-asking prompt.
  steps:
    - r: { return: plain-prompt-ok }

try_prompt:
  prompt-template:
    name: try_prompt
    description: Catches decline.
  steps:
    - t:
        try:
          steps:
            - q1:
                prompt: { type: input, name: ans, message: Decline me? }
                result: a
            - ok:
                return: ${JSON.stringify(oneExpr)}
        except:
          steps:
            - fb: { return: prompt-caught-decline }

weird_slow:
  prompt-template:
    name: weird_slow
    description: Returns a malformed block after a short delay.
  steps:
    - wait:
        assign: { ready: true }
        sleep: 150
    - out:
        return:
          - role: user
            content:
              type: image
              tag: resume_ok

slow_prompt:
  prompt-template:
    name: slow_prompt
    description: Runs a shell command for HTTP cancel verification.
  steps:
    - run:
        shell:
          commands: ['${slowCmd}']
    - out: { return: slow-done }

parallel_ask_shell:
  prompt-template:
    name: parallel_ask_shell
    description: Runs a shell program beside an open question for cancel verification.
  steps:
    - p:
        parallel:
          - bg:
              shell:
                commands: ['${parCmd}']
          - ask:
              steps:
                - wait:
                    assign: { ready: true }
                    sleep: 350
                - q:
                    prompt: { type: input, name: ans, message: Still open? }
                    result: a
    - out: { return: parallel-done }
`;
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  const env = makeEnv({ CARGO_TARGET_DIR: SHARED_CARGO_TARGET });
  if (!isRust) {
    const b = spawnSync(process.execPath, [CLI_ENTRY, 'build'], { cwd: dir, env, encoding: 'utf8', timeout: 180_000 });
    if (b.status !== 0) throw new Error(`bun build failed:\n${b.stdout}\n${b.stderr}`);
    return { dir, cmd: process.execPath, entry: path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js') };
  }
  const g = spawnSync(process.execPath, [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 });
  if (g.status !== 0) throw new Error(`rust gen failed:\n${g.stdout}\n${g.stderr}`);
  const c = spawnSync('cargo', ['build', '--message-format=json'], { cwd: path.join(dir, '.workspace', 'rust'), env, encoding: 'utf8', timeout: 240_000 });
  if (c.status !== 0) throw new Error(`cargo build failed:\n${c.stdout}\n${c.stderr}`);
  const warnings = (c.stdout || '').split('\n').filter((l) => l.startsWith('{')).map((l) => {
    try { return JSON.parse(l); } catch { return null; }
  }).filter((m) => m?.reason === 'compiler-message' && m.message?.level === 'warning');
  expect(warnings, `cargo warnings in ${name}`).toEqual([]);
  const ext = IS_WIN ? '.exe' : '';
  return { dir, cmd: path.join(SHARED_CARGO_TARGET, 'debug', `${name}${ext}`), entry: null };
}

function buildSingleToolWithResourceAndPrompt() {
  const name = 'm563single';
  const dir = makeTempDir('fnet-563-rs-single-');
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nversion: 0.1.0\nfeatures:\n  runtime:\n    type: rust\n  app: false\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n`,
    'utf8'
  );
  // Single project tool + static resource + prompt-template (no list:, no completions -> exercises mcpNeedsFlowInvoke tightening & mcpElicitHasFlowTargets).
  fs.writeFileSync(
    path.join(dir, 'fnet', 'flows.yaml'),
    `
main:
  steps:
    - q1:
        prompt: { type: input, name: ans, message: Main? }
        result: a
    - out:
        return: ${JSON.stringify('e::format!("main:{}", flow.get_var("a").get("ans").and_then(|x| x.as_str()).unwrap_or(""))')}
s_res:
  resource:
    uri: note://single
    name: single
  steps:
    - q1:
        prompt: { type: input, name: ans, message: Single res? }
        result: a
    - out: { return: 'e::format!("sres:{}", flow.get_var("a").get("ans").and_then(|x| x.as_str()).unwrap_or(""))' }
s_prompt:
  prompt-template:
    name: s_prompt
    description: Single prompt.
  steps:
    - q1:
        prompt: { type: input, name: ans, message: Single prompt? }
        result: a
    - out: { return: 'e::format!("sprompt:{}", flow.get_var("a").get("ans").and_then(|x| x.as_str()).unwrap_or(""))' }
`,
    'utf8'
  );
  const env = makeEnv({ CARGO_TARGET_DIR: SHARED_CARGO_TARGET });
  const g = spawnSync(process.execPath, [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 });
  if (g.status !== 0) throw new Error(`single rust gen failed:\n${g.stdout}\n${g.stderr}`);
  const c = spawnSync('cargo', ['build', '--message-format=json'], { cwd: path.join(dir, '.workspace', 'rust'), env, encoding: 'utf8', timeout: 240_000 });
  if (c.status !== 0) throw new Error(`single cargo failed:\n${c.stdout}\n${c.stderr}`);
  const warnings = (c.stdout || '').split('\n').filter((l) => l.startsWith('{')).map((l) => {
    try { return JSON.parse(l); } catch { return null; }
  }).filter((m) => m?.reason === 'compiler-message' && m.message?.level === 'warning');
  expect(warnings, 'cargo warnings in single-tool+resource+prompt').toEqual([]);
  const ext = IS_WIN ? '.exe' : '';
  return { dir, cmd: path.join(SHARED_CARGO_TARGET, 'debug', `${name}${ext}`), entry: null };
}

function startStdio(built) {
  const args = built.entry ? [built.entry, '--cli-mode', 'mcp', '--mcp-transport', 'stdio'] : ['--cli-mode', 'mcp', '--mcp-transport', 'stdio'];
  const proc = spawn(built.cmd, args, { cwd: built.dir, env: makeEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  let stderr = '';
  const queue = [];
  const waiters = [];
  proc.stderr.on('data', (d) => { stderr += d.toString(); });
  proc.stdout.on('data', (d) => {
    buf += d.toString();
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (waiters.length) waiters.shift()(msg);
      else queue.push(msg);
    }
  });
  return {
    send: (o) => proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n'),
    recv: (timeoutMs = 10_000) => new Promise((resolve, reject) => {
      if (queue.length) return resolve(queue.shift());
      const t = setTimeout(() => reject(new Error(`stdio timeout; stderr=${stderr}`)), timeoutMs);
      waiters.push((v) => { clearTimeout(t); resolve(v); });
    }),
    close: async () => {
      const t0 = Date.now();
      try { proc.stdin.end(); } catch {}
      await waitForCondition(() => proc.exitCode !== null, 5_000, 'stdio close').catch(() => {
        try { proc.kill('SIGKILL'); } catch {}
      });
      return { exitCode: proc.exitCode, elapsedMs: Date.now() - t0 };
    },
  };
}

function extractText(method, result) {
  if (method === 'tools/call') return result?.content?.[0]?.text ?? null;
  if (method === 'resources/read') return result?.contents?.[0]?.text ?? null;
  return result?.messages?.[0]?.content?.text ?? null;
}

const META_FORM = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } } };
const META_URL = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': { elicitation: { url: {} } } };
const META_NONE = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };

// Single table covering tools/call, resources/read, and prompts/get identically on Bun and Rust.
const METHOD_TABLE = [
  {
    key: 'tool',
    method: 'tools/call',
    pairParams: () => ({ name: 'ask_tool', arguments: {} }),
    tryParams: null,
    plainParams: null,
    expectTwo: '"one|two"',
    isTool: true,
  },
  {
    key: 'resource',
    method: 'resources/read',
    pairParams: () => ({ uri: 'note://pair' }),
    tryParams: () => ({ uri: 'note://try' }),
    plainParams: () => ({ uri: 'note://plain' }),
    expectTwo: 'one|two',
    expectTry: 'caught-decline',
    expectPlain: 'plain-resource-ok',
    isTool: false,
  },
  {
    key: 'prompt',
    method: 'prompts/get',
    pairParams: () => ({ name: 'ask_prompt', arguments: {} }),
    tryParams: () => ({ name: 'try_prompt', arguments: {} }),
    plainParams: () => ({ name: 'plain_prompt', arguments: {} }),
    expectTwo: 'one|two',
    expectTry: 'prompt-caught-decline',
    expectPlain: 'plain-prompt-ok',
    isTool: false,
  },
];

afterAll(() => {
  for (const p of SPAWNED_PIDS) killQuiet(p);
  for (const dir of TMP_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe.skipIf(!HAS_CARGO)('fnetai/cli#563: single-table MCP elicitation parity across tools/call, resources/read, prompts/get', () => {
  test('Bun and Rust match across 2025-06-18, 2025-11-25, 2026-07-28, capabilities, try/except, cross-state, HTTP cancel/resume/malformed/batch, single-tool, and seeded random order', async () => {
    const markerDir = makeTempDir('fnet-563-markers-');
    const bunSlowMarker = path.join(markerDir, 'bun-slow.txt');
    const bunSlowPid = path.join(markerDir, 'bun-slow.pid');
    const bunParMarker = path.join(markerDir, 'bun-par.txt');
    const bunParPid = path.join(markerDir, 'bun-par.pid');
    const rustSlowMarker = path.join(markerDir, 'rust-slow.txt');
    const rustSlowPid = path.join(markerDir, 'rust-slow.pid');
    const rustParMarker = path.join(markerDir, 'rust-par.txt');
    const rustParPid = path.join(markerDir, 'rust-par.pid');

    const bun = buildMultiProject('bun', 'm563bun', { slowMarker: bunSlowMarker, slowPidFile: bunSlowPid, parMarker: bunParMarker, parPidFile: bunParPid });
    const rust = buildMultiProject('rust', 'm563rust', { slowMarker: rustSlowMarker, slowPidFile: rustSlowPid, parMarker: rustParMarker, parPidFile: rustParPid });
    const single = buildSingleToolWithResourceAndPrompt();

    for (const [rt, built, parPidFile, parMarker] of [['bun', bun, bunParPid, bunParMarker], ['rust', rust, rustParPid, rustParMarker]]) {
      // 1. 2025-06-18 and 2025-11-25 WITH elicitation: two questions, decline, cancel, try/except
      for (const pv of ['2025-06-18', '2025-11-25']) {
        const c = startStdio(built);
        try {
          c.send({ id: 1, method: 'initialize', params: { protocolVersion: pv, capabilities: { elicitation: {} }, clientInfo: { name: 't', version: '1' } } });
          await c.recv();
          c.send({ method: 'notifications/initialized' });
          let nextId = 10;
          for (const row of METHOD_TABLE) {
            const rid = ++nextId;
            c.send({ id: rid, method: row.method, params: row.pairParams() });
            const q0 = await c.recv();
            expect(q0.method, `${rt} ${pv} ${row.key} q0`).toBe('elicitation/create');
            c.send({ id: q0.id, result: { action: 'accept', content: { first: 'one' } } });
            const q1 = await c.recv();
            expect(q1.method, `${rt} ${pv} ${row.key} q1`).toBe('elicitation/create');
            c.send({ id: q1.id, result: { action: 'accept', content: { second: 'two' } } });
            const done = await c.recv();
            expect(extractText(row.method, done.result), `${rt} ${pv} ${row.key} text`).toBe(row.expectTwo);

            for (const act of ['decline', 'cancel']) {
              const drid = ++nextId;
              c.send({ id: drid, method: row.method, params: row.pairParams() });
              const dq = await c.recv();
              expect(dq.method).toBe('elicitation/create');
              c.send({ id: dq.id, result: { action: act } });
              const dres = await c.recv();
              if (row.isTool) {
                expect(dres.result?.isError, `${rt} ${pv} tool ${act}`).toBe(true);
              } else {
                expect(dres.error?.code, `${rt} ${pv} ${row.key} ${act}`).toBe(-32603);
                expect(dres.error?.message).toBe('The question was cancelled.');
              }
            }

            if (row.tryParams) {
              const trid = ++nextId;
              c.send({ id: trid, method: row.method, params: row.tryParams() });
              const tq = await c.recv();
              c.send({ id: tq.id, result: { action: 'decline' } });
              const tres = await c.recv();
              expect(extractText(row.method, tres.result), `${rt} ${pv} ${row.key} try/except`).toBe(row.expectTry);
            }
          }
        } finally {
          await c.close();
        }
      }

      // 1b. Cancel with a question open beside a parallel: shell: program (program gone & call ended)
      const cPar = startStdio(built);
      let cParClosed = false;
      try {
        cPar.send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: { elicitation: {} }, clientInfo: { name: 't', version: '1' } } });
        await cPar.recv();
        cPar.send({ method: 'notifications/initialized' });
        cPar.send({ id: 90, method: 'prompts/get', params: { name: 'parallel_ask_shell', arguments: {} } });
        let ppid = 0;
        await waitForCondition(() => {
          try { const t = fs.readFileSync(parPidFile, 'utf8').trim(); ppid = Number(t); return ppid > 1; } catch { return false; }
        }, 5_000, `${rt} parallel_ask_shell pid file`);
        SPAWNED_PIDS.add(ppid);
        const pq = await cPar.recv();
        expect(pq.method, `${rt} parallel_ask_shell elicitation`).toBe('elicitation/create');
        // Both Bun (controller.abort()) and Rust (replay cancel/abort) end the parallel shell:
        // child as soon as the question opens, before any client cancel arrives.
        await waitForCondition(() => !isAlive(ppid), 5_000, `${rt} parallel_ask_shell pid ended on question`);
        cPar.send({ method: 'notifications/cancelled', params: { requestId: 90, reason: 'stop' } });
        cPar.send({ id: 91, method: 'ping', params: {} });
        let pingMsg = null;
        for (let i = 0; i < 4; i++) {
          const msg = await cPar.recv(5_000);
          if (msg.id === 91) { pingMsg = msg; break; }
        }
        expect(pingMsg?.result, `${rt} parallel_ask_shell ping after cancel`).toEqual({});
        const closed = await cPar.close();
        cParClosed = true;
        expect(closed.exitCode, `${rt} parallel_ask_shell exitCode`).toBe(0);
        expect(closed.elapsedMs, `${rt} parallel_ask_shell close elapsedMs`).toBeLessThan(3_000);
        expect(fs.existsSync(parMarker), `${rt} parallel_ask_shell marker absent`).toBe(false);
        expect(isAlive(ppid), `${rt} parallel_ask_shell pid stays gone`).toBe(false);
      } finally {
        if (!cParClosed) await cPar.close();
      }

      // 2. 2025-06-18 WITHOUT elicitation and WITH url-only elicitation
      for (const [capLabel, caps] of [['none', {}], ['url-only', { elicitation: { url: {} } }]]) {
        const c = startStdio(built);
        try {
          c.send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: caps, clientInfo: { name: 't', version: '1' } } });
          await c.recv();
          c.send({ method: 'notifications/initialized' });
          let nextId = 20;
          for (const row of METHOD_TABLE) {
            if (row.plainParams) {
              c.send({ id: ++nextId, method: row.method, params: row.plainParams() });
              const pres = await c.recv();
              expect(extractText(row.method, pres.result), `${rt} 2025 ${capLabel} ${row.key} plain`).toBe(row.expectPlain);
            }
            c.send({ id: ++nextId, method: row.method, params: row.pairParams() });
            const res = await c.recv();
            if (row.isTool) {
              expect(res.result?.isError, `${rt} 2025 ${capLabel} tool`).toBe(true);
            } else {
              expect(res.error?.code, `${rt} 2025 ${capLabel} ${row.key}`).toBe(-32603);
              expect(res.error?.message).toContain("Cannot request input 'q0'");
            }
          }
          // resources/list and completion/complete still work and never ask
          c.send({ id: ++nextId, method: 'resources/list', params: {} });
          const lr = await c.recv();
          expect(Array.isArray(lr.result?.resources)).toBe(true);
          c.send({ id: ++nextId, method: 'completion/complete', params: { ref: { type: 'ref/prompt', name: 'topic_prompt' }, argument: { name: 'topic', value: 'r' } } });
          const cr = await c.recv();
          expect(cr.result?.completion?.values).toEqual(['rust']);
        } finally {
          await c.close();
        }
      }

      // 3. 2026-07-28 stdio: two questions, decline/cancel, try/except, url-only, no-cap, plain, seeded random order
      const c26 = startStdio(built);
      try {
        let nextId = 100;
        for (const row of METHOD_TABLE) {
          c26.send({ id: ++nextId, method: row.method, params: { ...row.pairParams(), _meta: META_FORM } });
          const r0 = await c26.recv();
          expect(r0.result?.resultType, `${rt} 2026 ${row.key} r0`).toBe('input_required');
          expect(Object.keys(r0.result?.inputRequests || {})).toEqual(['q0']);
          c26.send({ id: ++nextId, method: row.method, params: { ...row.pairParams(), requestState: r0.result.requestState, inputResponses: { q0: { action: 'accept', content: { first: 'one' } } }, _meta: META_FORM } });
          const r1 = await c26.recv();
          expect(r1.result?.resultType).toBe('input_required');
          expect(Object.keys(r1.result?.inputRequests || {})).toEqual(['q1']);
          c26.send({ id: ++nextId, method: row.method, params: { ...row.pairParams(), requestState: r1.result.requestState, inputResponses: { q1: { action: 'accept', content: { second: 'two' } } }, _meta: META_FORM } });
          const r2 = await c26.recv();
          expect(r2.result?.resultType).toBe('complete');
          expect(extractText(row.method, r2.result)).toBe(row.expectTwo);

          for (const act of ['decline', 'cancel']) {
            c26.send({ id: ++nextId, method: row.method, params: { ...row.pairParams(), requestState: r0.result.requestState, inputResponses: { q0: { action: act } }, _meta: META_FORM } });
            const dres = await c26.recv();
            if (row.isTool) expect(dres.result?.isError).toBe(true);
            else {
              expect(dres.error?.code).toBe(-32603);
              expect(dres.error?.message).toBe('The question was cancelled.');
            }
          }

          if (row.tryParams) {
            c26.send({ id: ++nextId, method: row.method, params: { ...row.tryParams(), _meta: META_FORM } });
            const t0 = await c26.recv();
            c26.send({ id: ++nextId, method: row.method, params: { ...row.tryParams(), requestState: t0.result.requestState, inputResponses: { q0: { action: 'decline' } }, _meta: META_FORM } });
            const t1 = await c26.recv();
            expect(extractText(row.method, t1.result)).toBe(row.expectTry);
          }

          for (const [capLabel, meta] of [['none', META_NONE], ['url-only', META_URL]]) {
            if (row.plainParams) {
              c26.send({ id: ++nextId, method: row.method, params: { ...row.plainParams(), _meta: meta } });
              const pres = await c26.recv();
              expect(extractText(row.method, pres.result), `${rt} 2026 ${capLabel} ${row.key} plain`).toBe(row.expectPlain);
            }
            c26.send({ id: ++nextId, method: row.method, params: { ...row.pairParams(), _meta: meta } });
            const eres = await c26.recv();
            expect(eres.error?.code, `${rt} 2026 ${capLabel} ${row.key}`).toBe(-32021);
          }
        }

        // Seeded random interleaving over all three methods
        const rng = seededRng(5632026);
        const pending = [];
        for (let i = 0; i < 6; i++) {
          const row = METHOD_TABLE[Math.floor(rng() * METHOD_TABLE.length)];
          const a = `a${i}`;
          const b = `b${i}`;
          c26.send({ id: ++nextId, method: row.method, params: { ...row.pairParams(), _meta: META_FORM } });
          const r0 = await c26.recv();
          pending.push({ row, step: 0, state: r0.result.requestState, a, b });
        }
        while (pending.length > 0) {
          const idx = Math.floor(rng() * pending.length);
          const item = pending[idx];
          if (item.step === 0) {
            c26.send({ id: ++nextId, method: item.row.method, params: { ...item.row.pairParams(), requestState: item.state, inputResponses: { q0: { action: 'accept', content: { first: item.a } } }, _meta: META_FORM } });
            const r1 = await c26.recv();
            expect(r1.result?.resultType).toBe('input_required');
            item.state = r1.result.requestState;
            item.step = 1;
          } else {
            c26.send({ id: ++nextId, method: item.row.method, params: { ...item.row.pairParams(), requestState: item.state, inputResponses: { q1: { action: 'accept', content: { second: item.b } } }, _meta: META_FORM } });
            const r2 = await c26.recv();
            const want = item.row.isTool ? `"${item.a}|${item.b}"` : `${item.a}|${item.b}`;
            expect(extractText(item.row.method, r2.result)).toBe(want);
            pending.splice(idx, 1);
          }
        }
      } finally {
        await c26.close();
      }
    }

    // 4. Rust-only security & HTTP checks: cross-method/cross-URI requestState, single-tool+resource+prompt, HTTP cancel, Last-Event-ID resume, malformed prompts/get, 2025 HTTP batch guard
    const cSec = startStdio(rust);
    try {
      cSec.send({ id: 1, method: 'prompts/get', params: { name: 'ask_prompt', arguments: {}, _meta: META_FORM } });
      const pr = await cSec.recv();
      cSec.send({ id: 2, method: 'resources/read', params: { uri: 'note://pair', requestState: pr.result.requestState, inputResponses: { q0: { action: 'accept', content: { first: 'x' } } }, _meta: META_FORM } });
      const crossMethod = await cSec.recv();
      expect(crossMethod.error?.code).toBe(-32602);
      expect(crossMethod.error?.message).toBe('Invalid or expired requestState; send the request again without requestState.');

      cSec.send({ id: 3, method: 'resources/read', params: { uri: 'note://pair', _meta: META_FORM } });
      const ra = await cSec.recv();
      cSec.send({ id: 4, method: 'resources/read', params: { uri: 'note://other', requestState: ra.result.requestState, inputResponses: { q0: { action: 'accept', content: { ans: 'x' } } }, _meta: META_FORM } });
      const crossUri = await cSec.recv();
      expect(crossUri.error?.code).toBe(-32602);
      expect(crossUri.error?.message).toBe('Invalid or expired requestState; send the request again without requestState.');
    } finally {
      await cSec.close();
    }

    // Single-tool + resource + prompt (zero warnings already asserted on build)
    const cSingle = startStdio(single);
    try {
      for (const [method, params, want] of [
        ['tools/call', { name: 'm563single', arguments: {} }, '"main:m1"'],
        ['resources/read', { uri: 'note://single' }, 'sres:m1'],
        ['prompts/get', { name: 's_prompt', arguments: {} }, 'sprompt:m1'],
      ]) {
        cSingle.send({ id: 1, method, params: { ...params, _meta: META_FORM } });
        const r0 = await cSingle.recv();
        expect(r0.result?.resultType, `single ${method}`).toBe('input_required');
        cSingle.send({ id: 2, method, params: { ...params, requestState: r0.result.requestState, inputResponses: { q0: { action: 'accept', content: { ans: 'm1' } } }, _meta: META_FORM } });
        const r1 = await cSingle.recv();
        expect(extractText(method, r1.result), `single ${method} result`).toBe(want);
      }
    } finally {
      await cSingle.close();
    }

    // HTTP checks on Rust
    const port = await getFreePort();
    const httpProc = spawn(rust.cmd, ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '127.0.0.1', '--cli-port', String(port)], {
      cwd: rust.dir,
      env: makeEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      await waitForPort(port);
      const url = `http://127.0.0.1:${port}/mcp`;
      const hdrs = (extra = {}) => ({ 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...extra });
      const init = await fetch(url, {
        method: 'POST',
        headers: hdrs(),
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: { elicitation: {} }, clientInfo: { name: 't', version: '1' } } }),
      });
      const sid = init.headers.get('mcp-session-id');
      await init.text();
      await fetch(url, { method: 'POST', headers: hdrs({ 'mcp-session-id': sid }), body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });

      // (a) HTTP prompts/get cancel kills slow shell command and marker never appears
      const slowProm = fetch(url, {
        method: 'POST',
        headers: hdrs({ 'mcp-session-id': sid }),
        body: JSON.stringify({ jsonrpc: '2.0', id: 50, method: 'prompts/get', params: { name: 'slow_prompt' } }),
      });
      let spid = 0;
      await waitForCondition(() => {
        try { const t = fs.readFileSync(rustSlowPid, 'utf8').trim(); spid = Number(t); return spid > 1; } catch { return false; }
      }, 4_000, 'slow_prompt pid file');
      SPAWNED_PIDS.add(spid);
      const cancelResp = await fetch(url, {
        method: 'POST',
        headers: hdrs({ 'mcp-session-id': sid }),
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 50, reason: 'stop' } }),
      });
      expect(cancelResp.status).toBe(202);
      await waitForCondition(() => !isAlive(spid), 4_000, 'slow_prompt pid killed after cancel');
      await Promise.race([slowProm.then((r) => r.text()), Bun.sleep(2_000)]);
      expect(fs.existsSync(rustSlowMarker)).toBe(false);

      // (b) Malformed prompts/get (single & batch)
      const malformedList = [
        { id: 60, method: 'prompts/get', params: {} },
        { id: 61, method: 'prompts/get', params: { name: 'ask_prompt', arguments: 'x' } },
        { id: 62, method: 'prompts/get', params: { name: 'ask_prompt', arguments: [] } },
        { id: 63, method: 'prompts/get' },
      ];
      for (const m of malformedList) {
        const mr = await fetch(url, { method: 'POST', headers: hdrs({ 'mcp-session-id': sid }), body: JSON.stringify({ jsonrpc: '2.0', ...m }) });
        const txt = await mr.text();
        expect(txt, `malformed ${m.id}`).toContain('"error"');
        expect(txt, `malformed ${m.id} not success`).not.toContain('"messages"');
      }
      const malformedBatch = await fetch(url, {
        method: 'POST',
        headers: hdrs({ 'mcp-session-id': sid }),
        body: JSON.stringify(malformedList.map((m, i) => ({ jsonrpc: '2.0', ...m, id: 160 + i }))),
      });
      const malformedBatchText = await malformedBatch.text();
      expect(malformedBatchText).toContain('"error"');
      expect(malformedBatchText).not.toContain('"messages"');
      // arguments: null is accepted as omitted arguments
      const nullArgs = await fetch(url, {
        method: 'POST',
        headers: hdrs({ 'mcp-session-id': sid }),
        body: JSON.stringify({ jsonrpc: '2.0', id: 64, method: 'prompts/get', params: { name: 'plain_prompt', arguments: null } }),
      });
      expect(await nullArgs.text()).toContain('plain-prompt-ok');

      // (c) 2025 HTTP batch guard for asking resources/read, prompts/get, and tools/call
      const batchResp = await fetch(url, {
        method: 'POST',
        headers: hdrs({ 'mcp-session-id': sid }),
        body: JSON.stringify([
          { jsonrpc: '2.0', id: 70, method: 'resources/read', params: { uri: 'note://pair' } },
          { jsonrpc: '2.0', id: 71, method: 'prompts/get', params: { name: 'ask_prompt', arguments: {} } },
          { jsonrpc: '2.0', id: 72, method: 'tools/call', params: { name: 'ask_tool', arguments: {} } },
        ]),
      });
      const batchText = await batchResp.text();
      expect(batchText).toContain('cannot run inside a JSON-RPC batch');
      expect(batchText).toContain('-32603');
      expect(batchText).toContain('"isError":true');

      // (d) Last-Event-ID resume on weird_slow prompt preserves raw malformed block
      const dropCtrl = new AbortController();
      const wsResp = await fetch(url, {
        method: 'POST',
        headers: hdrs({ 'mcp-session-id': sid }),
        body: JSON.stringify({ jsonrpc: '2.0', id: 80, method: 'prompts/get', params: { name: 'weird_slow' } }),
        signal: dropCtrl.signal,
      });
      const reader = wsResp.body.getReader();
      const firstChunk = new TextDecoder().decode((await reader.read()).value || new Uint8Array());
      const idMatch = /id:\s*(\S+)/.exec(firstChunk);
      expect(idMatch, `priming event id in ${firstChunk}`).not.toBeNull();
      dropCtrl.abort();
      const resumeResp = await fetch(url, {
        method: 'GET',
        headers: { accept: 'text/event-stream', 'mcp-session-id': sid, 'last-event-id': idMatch[1] },
      });
      const rReader = resumeResp.body.getReader();
      let resumed = '';
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline && !resumed.includes('resume_ok')) {
        const next = await Promise.race([rReader.read(), Bun.sleep(500).then(() => ({ done: true }))]);
        if (next.done) break;
        resumed += new TextDecoder().decode(next.value || new Uint8Array());
      }
      rReader.cancel().catch(() => {});
      expect(resumed).toContain('"type":"image"');
      expect(resumed).toContain('"tag":"resume_ok"');
    } finally {
      try { httpProc.kill('SIGKILL'); } catch {}
    }
  }, 300_000);
});
