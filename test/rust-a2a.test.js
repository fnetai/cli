import { describe, test, expect, afterAll } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const CLI_ENTRY = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-a2a-target-');
const TMP_DIRS = [];

function writeProject(prefix, fnetYml, flowsYaml) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'fnet.yml'), fnetYml, 'utf8');
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  return dir;
}

function buildProject(dir, args = ['build']) {
  return spawnSync(process.execPath, [CLI_ENTRY, ...args], {
    cwd: dir,
    env: { ...process.env, CARGO_TARGET_DIR: CARGO_TARGET.dir },
    encoding: 'utf8',
    timeout: 240_000,
  });
}

function workspaceBin(dir, name) {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  return path.join(CARGO_TARGET.dir, 'release', exe);
}

async function waitForCondition(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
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

function killQuiet(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  try { process.kill(pid, 'SIGKILL'); } catch {}
}

function parseSseEvents(text) {
  return text
    .split(/\r?\n\r?\n/)
    .map((block) => block.trim())
    .filter((block) => block && !block.startsWith(':'))
    .map((block) => {
      const data = block
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trimStart())
        .join('\n');
      return JSON.parse(data);
    });
}

async function startA2aServer(bin, extraArgs = [], extraEnv = {}) {
  let stdout = '';
  let stderr = '';
  const proc = spawn(bin, ['--cli-mode', 'a2a', '--cli-port', '0', '--cli-host', '127.0.0.1', ...extraArgs], {
    env: { ...process.env, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
  proc.stderr.on('data', (d) => { stderr += d.toString('utf8'); });

  let base = '';
  await waitForCondition(() => {
    const m = stdout.match(/Agent card:\s*(http:\/\/127\.0\.0\.1:\d+)/);
    if (m) {
      base = m[1];
      return true;
    }
    return false;
  }, 10_000, `A2A server startup (${stderr})`);

  let seq = 0;
  const rpc = async (method, params, version = '1.0') => {
    const headers = { 'content-type': 'application/json' };
    if (version !== null) headers['a2a-version'] = version;
    const res = await fetch(`${base}/a2a`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }),
    });
    const text = await res.text();
    const ct = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    return {
      status: res.status,
      contentType: ct,
      text,
      json: ct === 'text/event-stream' ? null : JSON.parse(text),
      events: ct === 'text/event-stream' ? parseSseEvents(text) : null,
    };
  };

  return {
    base,
    proc,
    rpc,
    getLogs: () => ({ stdout, stderr }),
    stop: async () => {
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      proc.kill('SIGTERM');
      await new Promise((resolve) => proc.once('exit', resolve));
    },
  };
}

afterAll(() => {
  CARGO_TARGET.cleanup();
  for (const d of TMP_DIRS) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe('Rust A2A v1.0 server (PR A, #460)', () => {
  test('card, guards, exact JSON depth 126..129, 8 MiB body, routing, SSE, SubscribeToTask, disconnects, redaction, PROMPT_NOT_ASKED, and end-tree CancelTask/SIGTERM', async () => {
    const dir = writeProject(
      'fnet-rust-a2a-',
      `name: a2a-rs
description: Rust A2A test agent
features:
  s::runtime.type: rust
  app: false
  print_steps: false
  cli:
    enabled: true
    a2a:
      enabled: true
      origins:
        - https://allowed.example
`,
      `main:
  agent: Front desk test
  params:
    - text: ""
  steps:
    - route:
        call: echo
        args:
          text: v::text
        result: res
        return: v::res
echo:
  skill:
    name: Echo
    description: Echoes and handles test modes
    tags: [test]
  params:
    - mode: "echo"
    - text: ""
    - tag: ""
    - pid_file: ""
    - pad: ""
    - secret: ""
  steps:
    - sw:
        switch:
          - condition: 'e::v::mode == "empty"'
            steps:
              - r: { return: null }
          - condition: 'e::v::mode == "fail"'
            steps:
              - f:
                  raise:
                    message: "boom"
                    code: "A2A_BOOM"
                    status: 418
          - condition: 'e::v::mode == "slow"'
            steps:
              - a: { sleep: 180, assign: [{ a: 1 }] }
              - b: { sleep: 180, assign: [{ b: 2 }] }
              - r: { return: { tag: v::tag, ok: true } }
          - condition: 'e::v::mode == "shell_cancel"'
            steps:
              - sh:
                  shell:
                    env:
                      PID_FILE: v::pid_file
                    commands:
                      - 'sh "$A2A_HELPER"'
              - r: { return: "shell_done" }
          - condition: 'e::v::mode == "pipe_cancel"'
            steps:
              - p:
                  pipeline: sh
                  args:
                    - "-c"
                    - 'exec sh "$A2A_HELPER"'
                  env:
                    PID_FILE: v::pid_file
              - r: { return: "pipe_done" }
          - condition: 'e::v::mode == "ask"'
            steps:
              - q:
                  prompt:
                    type: select
                    name: size
                    message: "Pick a size"
                    choices: [small, medium, large]
                  result: ans
              - r: { return: v::ans }
          - condition: 'e::v::mode == "ask_val"'
            steps:
              - q:
                  prompt:
                    type: input
                    name: code
                    message: "Enter code"
                    validate: 'e::|v: &serde_json::Value| if v.as_str().is_some_and(|s| s.len() >= 3) { Ok(()) } else { Err("Too short".to_string()) }'
                  result: ans
              - r: { return: v::ans }
          - condition: 'e::v::mode == "secret_test"'
            steps:
              - q:
                  prompt:
                    type: password
                    name: tok
                    message: "Tok?"
                  result: s
              - r: { return: v::s }
          - condition: 'e::v::mode == "echo"'
            steps:
              - r:
                  return:
                    text: v::text
                    tag: v::tag
                    pad_len: 'e::v::pad.as_str().unwrap_or("").len()'
quiet:
  skill:
    name: Quiet
    steps: false
  steps:
    - s1: { assign: [{ a: 1 }] }
    - r: { return: "quiet-ok" }
`
    );

    const helperSh = path.join(dir, 'cancel-helper.sh');
    fs.writeFileSync(
      helperSh,
      "#!/bin/sh\nsh -c \"trap '' TERM; sleep 30\" &\necho $! > \"$PID_FILE\"\necho $$ >> \"$PID_FILE\"\nwait\n",
      { mode: 0o755 }
    );
    const b = buildProject(dir);
    if (b.status !== 0) throw new Error(`build failed:\n${b.stderr}\n${b.stdout}`);
    const bin = workspaceBin(dir, 'a2a-rs');
    const srv = await startA2aServer(bin, [], { A2A_HELPER: helperSh });

    try {
      // 1. Agent Card
      const cardRes = await fetch(`${srv.base}/.well-known/agent-card.json`);
      expect(cardRes.status).toBe(200);
      const card = await cardRes.json();
      expect(card.name).toBe('a2a-rs');
      expect(card.description).toBe('Front desk test');
      expect(card.supportedInterfaces).toEqual([
        { url: `${srv.base}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
      ]);
      expect(card.skills.map((s) => s.id)).toEqual(['echo', 'quiet']);

      // 2. Host/Origin guards (403 JSON)
      const badHost = await fetch(`${srv.base}/.well-known/agent-card.json`, {
        headers: { host: 'evil.example' },
      });
      expect(badHost.status).toBe(403);
      expect(await badHost.json()).toEqual({ error: 'Invalid Host: evil.example' });

      const badOrigin = await fetch(`${srv.base}/.well-known/agent-card.json`, {
        headers: { origin: 'https://evil.example' },
      });
      expect(badOrigin.status).toBe(403);

      const goodOrigin = await fetch(`${srv.base}/.well-known/agent-card.json`, {
        headers: { origin: 'https://allowed.example' },
      });
      expect(goodOrigin.status).toBe(200);

      // 3. Protocol version & parse error
      const noVer = await srv.rpc('SendMessage', {
        message: { messageId: 'm-nover', role: 'ROLE_USER', parts: [{ text: 'hi' }] },
      }, null);
      expect(noVer.status).toBe(200);
      expect(noVer.json.error.code).toBe(-32009);
      expect(noVer.json.error.data[0].reason).toBe('VERSION_NOT_SUPPORTED');

      const badJson = await fetch(`${srv.base}/a2a`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
        body: '{',
      });
      expect((await badJson.json()).error.code).toBe(-32700);

      // 4. Exact JSON depth border: 126, 127 ACCEPT; 128, 129 REJECT (-32700) for objects and arrays
      for (const kind of ['obj', 'arr']) {
        for (const total of [126, 127, 128, 129]) {
          const inner = total - 5;
          const payload = kind === 'obj'
            ? '{"a":'.repeat(inner) + '1' + '}'.repeat(inner)
            : '['.repeat(inner) + '1' + ']'.repeat(inner);
          const body = `{"jsonrpc":"2.0","id":1,"method":"SendMessage","params":{"message":{"messageId":"d-${kind}-${total}","role":"ROLE_USER","metadata":{"skill":"echo"},"parts":[{"data":${payload}}]}}}`;
          const res = await fetch(`${srv.base}/a2a`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
            body,
          });
          const txt = await res.text();
          if (total <= 127) {
            expect(txt, `${kind} total=${total}`).not.toContain('-32700');
          } else {
            expect(txt, `${kind} total=${total}`).toContain('-32700');
          }
        }
      }

      // 5. No body limit of its own (8 MiB accepted)
      const big = await srv.rpc('SendMessage', {
        message: {
          messageId: 'm-8m',
          role: 'ROLE_USER',
          metadata: { skill: 'echo' },
          parts: [{ data: { mode: 'echo', pad: 'x'.repeat(8 * 1024 * 1024) } }],
        },
      });
      expect(big.status).toBe(200);
      expect(big.json.result.task.status.state).toBe('TASK_STATE_COMPLETED');
      expect(big.json.result.task.artifacts[0].parts[0].data.pad_len).toBe(8 * 1024 * 1024);

      // 6. Routing: front desk, unknown skill, empty return (artifacts omitted), fail metadata.error
      const desk = await srv.rpc('SendMessage', {
        message: { messageId: 'm-desk', role: 'ROLE_USER', parts: [{ text: 'hello-desk' }] },
      });
      expect(desk.json.result.task.metadata).toEqual({ agent: true });
      expect(desk.json.result.task.artifacts[0].parts[0].data, JSON.stringify(desk.json.result.task)).toEqual({
        type: 'return',
        value: {
          text: 'hello-desk',
          tag: '',
          pad_len: 0,
        },
      });

      const unk = await srv.rpc('SendMessage', {
        message: { messageId: 'm-unk', role: 'ROLE_USER', metadata: { skill: 'nope' }, parts: [{ text: 'hi' }] },
      });
      expect(unk.json.result.task.status.state).toBe('TASK_STATE_REJECTED');
      expect(unk.json.result.task.status.message.parts[0].text).toBe('The agent has no skill "nope"; its skills: echo, quiet.');

      const empty = await srv.rpc('SendMessage', {
        message: { messageId: 'm-empty', role: 'ROLE_USER', metadata: { skill: 'echo' }, parts: [{ data: { mode: 'empty' } }] },
      });
      expect(empty.json.result.task.status.state).toBe('TASK_STATE_COMPLETED');
      expect('artifacts' in empty.json.result.task).toBe(false);

      const fail = await srv.rpc('SendMessage', {
        message: { messageId: 'm-fail', role: 'ROLE_USER', metadata: { skill: 'echo' }, parts: [{ data: { mode: 'fail' } }] },
      });
      expect(fail.json.result.task.status.state).toBe('TASK_STATE_FAILED');
      expect(fail.json.result.task.status.message.parts[0].text).toBe('Error: boom');
      expect(fail.json.result.task.status.message.metadata.error).toEqual({ code: 'A2A_BOOM', status: 418 });

      // 7. PR B: input-required replay (select wrong->valid, validate error->valid, cancel while asking, password PROMPT_NOT_ASKED)
      const ask1 = await srv.rpc('SendMessage', {
        message: { messageId: 'm-ask-1', role: 'ROLE_USER', metadata: { skill: 'echo' }, parts: [{ data: { mode: 'ask' } }] },
      });
      expect(ask1.json.result.task.status.state).toBe('TASK_STATE_INPUT_REQUIRED');
      const askTid = ask1.json.result.task.id;
      const askCid = ask1.json.result.task.contextId;
      expect(ask1.json.result.task.status.message.parts[1].mediaType).toBe('application/schema+json');

      const askBad = await srv.rpc('SendMessage', {
        message: { messageId: 'm-ask-bad', role: 'ROLE_USER', taskId: askTid, contextId: askCid, parts: [{ text: '__invalid__' }] },
      });
      expect(askBad.json.result.task.status.state).toBe('TASK_STATE_INPUT_REQUIRED');
      expect(askBad.json.result.task.status.message.parts[0].text).toContain('That answer does not fit the question:');

      const wrongCtx = await srv.rpc('SendMessage', {
        message: { messageId: 'm-ask-ctx', role: 'ROLE_USER', taskId: askTid, contextId: 'other-ctx', parts: [{ text: 'large' }] },
      });
      expect(wrongCtx.json.error.code).toBe(-32602);
      expect(wrongCtx.json.error.data[0].reason).toBe('INVALID_PARAMS');
      expect(wrongCtx.json.error.message).toBe(`contextId mismatch: message contextId 'other-ctx' does not match task '${askTid}' contextId '${askCid}'`);

      const askGood = await srv.rpc('SendMessage', {
        message: { messageId: 'm-ask-good', role: 'ROLE_USER', taskId: askTid, contextId: askCid, parts: [{ text: 'large' }] },
      });
      expect(askGood.json.result.task.status.state).toBe('TASK_STATE_COMPLETED');
      expect(askGood.json.result.task.artifacts[0].parts[0].data).toEqual({ size: 'large' });
      expect(askGood.json.result.task.metadata.answers).toEqual([
        { question: 'Pick a size', answer: { size: 'large' } },
      ]);

      // Validate error re-ask -> valid via streaming
      const askVal1 = await srv.rpc('SendStreamingMessage', {
        message: { messageId: 'm-val-1', role: 'ROLE_USER', metadata: { skill: 'echo' }, parts: [{ data: { mode: 'ask_val' } }] },
      });
      expect(askVal1.contentType).toBe('text/event-stream');
      expect(askVal1.events.some((e) => e.result?.statusUpdate?.status?.state === 'TASK_STATE_INPUT_REQUIRED')).toBe(true);
      const valTid = askVal1.events[0].result.task.id;
      const valCid = askVal1.events[0].result.task.contextId;
      const askValBad = await srv.rpc('SendMessage', {
        message: { messageId: 'm-val-bad', role: 'ROLE_USER', taskId: valTid, contextId: valCid, parts: [{ text: 'ab' }] },
      });
      expect(askValBad.json.result.task.status.state).toBe('TASK_STATE_INPUT_REQUIRED');
      expect(askValBad.json.result.task.status.message.parts[0].text).toContain('Too short');
      const askValGood = await srv.rpc('SendStreamingMessage', {
        message: { messageId: 'm-val-good', role: 'ROLE_USER', taskId: valTid, contextId: valCid, parts: [{ text: 'abc' }] },
      });
      expect(askValGood.events.some((e) => e.result?.statusUpdate?.status?.state === 'TASK_STATE_COMPLETED')).toBe(true);

      // Cancel while asking + idempotent second CancelTask
      const askCan = await srv.rpc('SendMessage', {
        message: { messageId: 'm-ask-can', role: 'ROLE_USER', metadata: { skill: 'echo' }, parts: [{ data: { mode: 'ask' } }] },
      });
      const canTid = askCan.json.result.task.id;
      const can1 = await srv.rpc('CancelTask', { id: canTid });
      expect(can1.json.result.status.state).toBe('TASK_STATE_CANCELED');
      const can2 = await srv.rpc('CancelTask', { id: canTid });
      expect(can2.json.result.status.state).toBe('TASK_STATE_CANCELED');

      // Secret prompt type stays PROMPT_NOT_ASKED
      const secAsk = await srv.rpc('SendMessage', {
        message: { messageId: 'm-ask-sec', role: 'ROLE_USER', metadata: { skill: 'echo' }, parts: [{ data: { mode: 'secret_test' } }] },
      });
      expect(secAsk.json.result.task.status.state).toBe('TASK_STATE_FAILED');
      expect(secAsk.json.result.task.status.message.metadata.error.code).toBe('PROMPT_NOT_ASKED');

      // PR A parity checks: unknown taskId, missing messageId, push methods, extended card, terminal SubscribeToTask
      const unkTask = await srv.rpc('SendMessage', {
        message: { messageId: 'm-unk-tid', role: 'ROLE_USER', taskId: 'does-not-exist', parts: [{ text: 'x' }] },
      });
      expect(unkTask.json.error.code).toBe(-32001);
      expect(unkTask.json.error.data[0].reason).toBe('TASK_NOT_FOUND');

      const noMid = await srv.rpc('SendMessage', {
        message: { role: 'ROLE_USER', parts: [{ text: 'x' }] },
      });
      expect(noMid.json.error.code).toBe(-32602);
      expect(noMid.json.error.data[0].reason).toBe('INVALID_PARAMS');

      const pushErr = await srv.rpc('CreateTaskPushNotificationConfig', { taskId: 'x', id: 'y' });
      expect(pushErr.json.error.code).toBe(-32003);
      expect(pushErr.json.error.data[0].reason).toBe('PUSH_NOTIFICATION_NOT_SUPPORTED');

      const extCard = await srv.rpc('GetExtendedAgentCard', {});
      expect(extCard.json.error.code).toBe(-32004);
      expect(extCard.json.error.data[0].reason).toBe('UNSUPPORTED_OPERATION');

      const subDone = await srv.rpc('SubscribeToTask', { id: askTid });
      expect(subDone.json.error.code).toBe(-32004);
      expect(subDone.json.error.data[0].reason).toBe('UNSUPPORTED_OPERATION');

      // 8. Streaming + step progress + quiet flow + history exclusion + historyLength
      const st = await srv.rpc('SendStreamingMessage', {
        message: { messageId: 'm-st', role: 'ROLE_USER', metadata: { skill: 'echo' }, parts: [{ data: { mode: 'echo', tag: 'sse' } }] },
      });
      expect(st.contentType).toBe('text/event-stream');
      const steps = st.events
        .map((e) => e.result?.statusUpdate?.status?.message?.metadata?.step)
        .filter(Boolean);
      expect(steps.length).toBeGreaterThan(0);
      const stTid = st.events[0].result.task.id;
      const gDef = (await srv.rpc('GetTask', { id: stTid })).json.result;
      expect(gDef.history.length).toBe(1);
      const gHl0 = (await srv.rpc('GetTask', { id: stTid, historyLength: 0 })).json.result;
      expect('history' in gHl0).toBe(false);
      const gHl1 = (await srv.rpc('GetTask', { id: stTid, historyLength: 1 })).json.result;
      expect(gHl1.history.length).toBe(1);

      const qSt = await srv.rpc('SendStreamingMessage', {
        message: { messageId: 'm-qst', role: 'ROLE_USER', metadata: { skill: 'quiet' }, parts: [{ text: 'q' }] },
      });
      const qSteps = qSt.events
        .map((e) => e.result?.statusUpdate?.status?.message?.metadata?.step)
        .filter(Boolean);
      expect(qSteps).toEqual([]);

      const listHl0 = (await srv.rpc('ListTasks', { historyLength: 0 })).json.result;
      expect(listHl0.totalSize).toBeGreaterThan(0);
      expect(listHl0.pageSize).toBe(50);
      expect('history' in listHl0.tasks[0]).toBe(false);
      expect('artifacts' in listHl0.tasks[0]).toBe(false);

      const listWithArtifacts = (await srv.rpc('ListTasks', { includeArtifacts: true })).json.result;
      expect(listWithArtifacts.tasks.some((t) => Array.isArray(t.artifacts) && t.artifacts.length > 0)).toBe(true);

      // 9. Disconnect tests: blocking abort, SSE drop, SubscribeToTask drop while first open, SubscribeToTask after first dropped
      const acBlk = new AbortController();
      const pBlk = fetch(`${srv.base}/a2a`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 901,
          method: 'SendMessage',
          params: { message: { messageId: 'm-disc-blk', role: 'ROLE_USER', metadata: { skill: 'echo' }, parts: [{ data: { mode: 'slow', tag: 'blk' } }] } },
        }),
        signal: acBlk.signal,
      }).catch(() => null);
      await waitForCondition(async () => {
        const l = (await srv.rpc('ListTasks', {})).json.result.tasks;
        return l.some((t) => t.history?.[0]?.messageId === 'm-disc-blk');
      }, 3_000, 'blocking task started');
      acBlk.abort();
      await pBlk;
      await waitForCondition(async () => {
        const l = (await srv.rpc('ListTasks', {})).json.result.tasks;
        const t = l.find((x) => x.history?.[0]?.messageId === 'm-disc-blk');
        return t?.status?.state === 'TASK_STATE_COMPLETED';
      }, 5_000, 'blocking task completes after client abort');

      // SSE stream + concurrent SubscribeToTask drop while first stream stays open
      const res1 = await fetch(`${srv.base}/a2a`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 902,
          method: 'SendStreamingMessage',
          params: { message: { messageId: 'm-disc-sub', role: 'ROLE_USER', metadata: { skill: 'echo' }, parts: [{ data: { mode: 'slow', tag: 'sub1' } }] } },
        }),
      });
      const r1 = res1.body.getReader();
      const firstEv = parseSseEvents(new TextDecoder().decode((await r1.read()).value))[0];
      const subTid = firstEv.result.task.id;

      // Open SubscribeToTask and immediately drop it while stream 1 stays open
      const acSub = new AbortController();
      const resSub = await fetch(`${srv.base}/a2a`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 903, method: 'SubscribeToTask', params: { id: subTid } }),
        signal: acSub.signal,
      });
      const rSub = resSub.body.getReader();
      await rSub.read();
      await rSub.cancel();
      acSub.abort();

      // Stream 1 still receives completion
      let rest1 = '';
      while (true) {
        const { value, done } = await r1.read();
        if (done) break;
        rest1 += new TextDecoder().decode(value);
      }
      expect(rest1).toContain('TASK_STATE_COMPLETED');

      // Drop first SSE stream immediately, then SubscribeToTask after drop and verify completion arrives
      const acS1 = new AbortController();
      const resS1 = await fetch(`${srv.base}/a2a`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 904,
          method: 'SendStreamingMessage',
          params: { message: { messageId: 'm-disc-sse2', role: 'ROLE_USER', metadata: { skill: 'echo' }, parts: [{ data: { mode: 'slow', tag: 'sse2' } }] } },
        }),
        signal: acS1.signal,
      });
      const rS1 = resS1.body.getReader();
      const s2First = parseSseEvents(new TextDecoder().decode((await rS1.read()).value))[0];
      const s2Tid = s2First.result.task.id;
      await rS1.cancel();
      acS1.abort();

      const resS2 = await srv.rpc('SubscribeToTask', { id: s2Tid });
      expect(resS2.contentType).toBe('text/event-stream');
      expect(resS2.text).toContain('TASK_STATE_COMPLETED');

      // 10. CancelTask on shell: and pipeline: with SIGTERM-ignoring grandchild + 22 busy sibling processes
      const busyProcs = [];
      try {
        for (let i = 0; i < 22; i++) {
          busyProcs.push(spawn('sh', ['-c', 'sleep 30'], { stdio: 'ignore' }));
        }
        for (const mode of ['shell_cancel', 'pipe_cancel']) {
          const pf = path.join(dir, `pids-${mode}.txt`);
          const start = await srv.rpc('SendMessage', {
            message: {
              messageId: `m-${mode}`,
              role: 'ROLE_USER',
              metadata: { skill: 'echo' },
              parts: [{ data: { mode, pid_file: pf } }],
            },
            configuration: { returnImmediately: true },
          });
          const tid = start.json.result.task.id;
          // Sibling task runs cleanly while cancel target is active
          const sibling = srv.rpc('SendMessage', {
            message: {
              messageId: `m-sib-${mode}`,
              role: 'ROLE_USER',
              metadata: { skill: 'echo' },
              parts: [{ data: { mode: 'echo', tag: `sib-${mode}` } }],
            },
          });
          await waitForCondition(
            () => fs.existsSync(pf) && fs.readFileSync(pf, 'utf8').trim().split(/\s+/).length >= 2,
            5_000,
            `${mode} pid file`
          ).catch(async (err) => {
            const st = await srv.rpc('GetTask', { id: tid });
            throw new Error(`${err.message} (task=${JSON.stringify(st.json)})`);
          });
          const pids = fs.readFileSync(pf, 'utf8').trim().split(/\s+/).map(Number).filter(Number.isInteger);
          try {
            const canceled = await srv.rpc('CancelTask', { id: tid });
            if (!canceled.json.result) {
              const st = await srv.rpc('GetTask', { id: tid });
              throw new Error(`CancelTask failed: ${JSON.stringify(canceled.json)} task=${JSON.stringify(st.json)}`);
            }
            expect(canceled.json.result.status.state).toBe('TASK_STATE_CANCELED');
            const sibRes = await sibling;
            expect(sibRes.json.result.task.status.state).toBe('TASK_STATE_COMPLETED');
            await waitForCondition(() => pids.every((p) => !pidAlive(p)), 8_000, `${mode} child+grandchild exited`);
          } finally {
            for (const p of pids) killQuiet(p);
          }
        }
      } finally {
        for (const bp of busyProcs) {
          try { bp.kill('SIGKILL'); } catch {}
        }
      }

      // 11. Server SIGTERM with 2 running shell: tasks leaves 0 children
      const pf1 = path.join(dir, 'pids-term-1.txt');
      const pf2 = path.join(dir, 'pids-term-2.txt');
      await srv.rpc('SendMessage', {
        message: { messageId: 'm-t1', role: 'ROLE_USER', metadata: { skill: 'echo' }, parts: [{ data: { mode: 'shell_cancel', pid_file: pf1 } }] },
        configuration: { returnImmediately: true },
      });
      await srv.rpc('SendMessage', {
        message: { messageId: 'm-t2', role: 'ROLE_USER', metadata: { skill: 'echo' }, parts: [{ data: { mode: 'shell_cancel', pid_file: pf2 } }] },
        configuration: { returnImmediately: true },
      });
      await waitForCondition(
        () => fs.existsSync(pf1) && fs.existsSync(pf2) &&
          fs.readFileSync(pf1, 'utf8').trim().split(/\s+/).length >= 2 &&
          fs.readFileSync(pf2, 'utf8').trim().split(/\s+/).length >= 2,
        5_000,
        'SIGTERM pid files'
      );
      const termPids = [
        ...fs.readFileSync(pf1, 'utf8').trim().split(/\s+/).map(Number),
        ...fs.readFileSync(pf2, 'utf8').trim().split(/\s+/).map(Number),
      ].filter(Number.isInteger);
      try {
        await srv.stop();
        await waitForCondition(() => termPids.every((p) => !pidAlive(p)), 8_000, 'SIGTERM ended all children');
      } finally {
        for (const p of termPids) killQuiet(p);
      }
    } finally {
      await srv.stop();
    }
  }, 240_000);

  test('redacts secrets in artifacts (keys & values), raised FlowError message/code, SSE step paths, and keeps raw answers/questions for replay', async () => {
    const secretVal = 'A2A-SUPER-SECRET-TOK-9481';
    const dir = writeProject(
      'fnet-rust-a2a-sec-',
      `name: a2a-rs-sec
description: Rust A2A redaction test
secrets:
  a2a_tok:
    description: test secret for A2A redaction
features:
  s::runtime.type: rust
  app: false
  print_steps: false
  cli:
    enabled: true
    a2a:
      enabled: true
`,
      `main:
  skill:
    name: Redact
  params:
    - mode: "ok"
  steps:
    - sw:
        switch:
          - condition: 'e::v::mode == "err"'
            steps:
              - f:
                  raise:
                    message: 'e::format!("boom {}", ctx.secret("a2a_tok")?)'
                    code: 'e::format!("ERR_{}", ctx.secret("a2a_tok")?)'
                    status: 500
          - condition: 'e::v::mode == "ok"'
            steps:
              - r:
                  return: 'e::{ let mut m = serde_json::Map::new(); let s = ctx.secret("a2a_tok")?; m.insert(format!("k_{s}"), serde_json::Value::String(format!("v_{s}"))); serde_json::Value::Object(m) }'
          - condition: 'e::v::mode == "replay_sec"'
            steps:
              - q1:
                  prompt:
                    type: input
                    name: a1
                    message: 'e::format!("Ask1 {}", ctx.secret("a2a_tok")?)'
                  result: r1
              - q2:
                  prompt:
                    type: input
                    name: a2
                    message: "Ask2?"
                  result: r2
              - r:
                  return:
                    same: 'e::v::r1["a1"].as_str() == ctx.secret("a2a_tok").ok().as_deref()'
                    len: 'e::v::r1["a1"].as_str().unwrap_or("").len()'
                    a2: 'e::v::r2["a2"].clone()'
`
    );

    const b = buildProject(dir);
    if (b.status !== 0) throw new Error(`build failed:\n${b.stderr}\n${b.stdout}`);
    const bin = workspaceBin(dir, 'a2a-rs-sec');
    const srv = await startA2aServer(bin, [], { A2A_TOK: secretVal });

    try {
      const okRes = await srv.rpc('SendStreamingMessage', {
        message: { messageId: 'm-red-ok', role: 'ROLE_USER', parts: [{ data: { mode: 'ok' } }] },
      });
      expect(okRes.status).toBe(200);
      expect(okRes.text).not.toContain(secretVal);
      expect(okRes.text).toContain('k_[secret a2a_tok]');
      expect(okRes.text).toContain('v_[secret a2a_tok]');

      const errRes = await srv.rpc('SendMessage', {
        message: { messageId: 'm-red-err', role: 'ROLE_USER', parts: [{ data: { mode: 'err' } }] },
      });
      expect(errRes.status).toBe(200);
      expect(errRes.text).not.toContain(secretVal);
      const st = errRes.json.result.task.status;
      expect(st.state).toBe('TASK_STATE_FAILED');
      expect(st.message.parts[0].text).toBe('Error: boom [secret a2a_tok]');
      expect(st.message.metadata.error.code).toBe('ERR_[secret a2a_tok]');

      // Replay with secret value in BOTH question text AND user answer:
      // outbound metadata.asking/question, status, history, and artifacts redact,
      // while client-written metadata.answers[].answer stays unredacted for replay (same: true).
      const rp1 = await srv.rpc('SendMessage', {
        message: { messageId: 'm-rp-1', role: 'ROLE_USER', parts: [{ data: { mode: 'replay_sec' } }] },
      });
      expect(rp1.json.result.task.status.state).toBe('TASK_STATE_INPUT_REQUIRED');
      expect(rp1.json.result.task.metadata.asking).toBe('Ask1 [secret a2a_tok]');
      expect(rp1.json.result.task.status.message.parts[0].text).toBe('Ask1 [secret a2a_tok]');
      const rpTid = rp1.json.result.task.id;

      const rp2 = await srv.rpc('SendMessage', {
        message: { messageId: 'm-rp-2', role: 'ROLE_USER', taskId: rpTid, parts: [{ text: secretVal }] },
      });
      expect(rp2.json.result.task.status.state).toBe('TASK_STATE_INPUT_REQUIRED');
      expect(rp2.json.result.task.metadata.answers[0].question).toBe('Ask1 [secret a2a_tok]');
      expect(rp2.json.result.task.metadata.answers[0].answer).toEqual({ a1: secretVal });

      const rp3 = await srv.rpc('SendMessage', {
        message: { messageId: 'm-rp-3', role: 'ROLE_USER', taskId: rpTid, parts: [{ text: 'done' }] },
      });
      expect(rp3.json.result.task.status.state).toBe('TASK_STATE_COMPLETED');
      expect(rp3.json.result.task.artifacts[0].parts[0].data).toEqual({
        same: true,
        len: secretVal.length,
        a2: 'done',
      });
      expect(rp3.json.result.task.metadata.answers[0]).toEqual({
        question: 'Ask1 [secret a2a_tok]',
        answer: { a1: secretVal },
      });
    } finally {
      await srv.stop();
    }
  }, 240_000);
});
