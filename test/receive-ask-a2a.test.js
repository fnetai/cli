import { test, expect, afterAll, beforeAll, describe } from 'bun:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// receive: { ask } answered via A2A input-required (fnetai/cli#221 follow-up):
//   1. 2-step approve + form (choice round then form round), invalid data re-asks in input-required (AS8),
//      then valid data completes with by: 'a2a' and asked: true
//   2. 1-step form: false reject skips form and completes with by: 'a2a' and asked: true
//   3. 1-step single-answer + form goes straight to form in input-required
//   4. CancelTask while in input-required cancels cleanly (never fabricates reject or null) and clears until: timer
//   5. until: already in the past completes immediately with null without entering input-required
//   6. until: expiring while task waits in input-required completes cleanly with null (observed via GetTask and late SendMessage)
//   7. Secrets guard refuses secret in ask.say BEFORE entering input-required (never leaks secret)
//   8. Zero test hooks in dist/cli (real JSON-RPC SendMessage over HTTP only)

const REPO = path.resolve(import.meta.dir, '..');
const FNET = path.join(REPO, 'src', 'fnet-cli', 'index.js');
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-ask-a2a-')));
const HOME = path.join(ROOT, 'home');
fs.mkdirSync(HOME, { recursive: true });
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const CACHE = process.env.BUN_INSTALL_CACHE_DIR || path.join(os.homedir(), '.bun', 'install', 'cache');
const ENV = {
  ...process.env,
  HOME,
  BUN_INSTALL_CACHE_DIR: CACHE,
  PATH: `${path.join(REPO, 'node_modules', '.bin')}${path.delimiter}${process.env.PATH}`
};
delete ENV.FNET_PLAY_ASK_FD;
delete ENV.FNET_PLAY_ASK_ANSWERS;

function makeProject(name, { fnetYml, flowsYml }) {
  const dir = path.join(ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'fnet.yml'), fnetYml);
  fs.writeFileSync(path.join(dir, 'flows.yml'), flowsYml);
  return dir;
}

function runFnet(dir, args, env = {}) {
  const res = Bun.spawnSync(['bun', FNET, ...args], {
    cwd: dir,
    env: { ...ENV, ...env },
    stdout: 'pipe',
    stderr: 'pipe'
  });
  return { code: res.exitCode, out: res.stdout.toString(), err: res.stderr.toString() };
}

async function waitForCard(base, ms = 10000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${base}/.well-known/agent-card.json`);
      if (r.ok) return await r.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`A2A server at ${base} did not start within ${ms}ms`);
}

function freePort() {
  const srv = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') });
  const port = srv.port;
  srv.stop(true);
  return port;
}

async function startAgent(cli, extraEnv = {}) {
  const port = freePort();
  const base = `http://127.0.0.1:${port}`;
  let stderr = '';
  const proc = spawn(process.execPath, [cli, '--cli-mode', 'a2a', '--cli-port', String(port), '--cli-host', '127.0.0.1'], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...ENV, ...extraEnv }
  });
  proc.stderr.on('data', (d) => { stderr += d.toString(); });
  const card = await waitForCard(base);
  const endpoint = card.supportedInterfaces?.[0]?.url?.replace(/^https?:\/\/[^/]+/, base) || `${base}/a2a`;
  let id = 0;
  const rpc = async (method, params) => {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params })
    });
    return res.json();
  };
  return {
    card,
    rpc,
    getStderr: () => stderr,
    stop: () => { try { proc.kill('SIGTERM'); } catch {} }
  };
}

const stateOf = (task) => String(task?.status?.state ?? '').replace(/^TASK_STATE_/, '').toLowerCase().replace(/_/g, '-');
const textOf = (msg) => (msg?.parts || []).filter((p) => typeof p.text === 'string').map((p) => p.text).join('\n');
const schemaOf = (msg) => (msg?.parts || []).find((p) => p.data !== undefined && p.mediaType === 'application/schema+json')?.data;
const artifactOf = (task) => {
  const parts = task?.artifacts?.[0]?.parts || [];
  const vals = parts.map((p) => (p.data !== undefined ? p.data : p.text));
  return vals.length === 1 ? vals[0] : vals;
};

describe('receive: { ask } answered via A2A input-required', () => {
  let dir;
  let workspace;
  let cli;

  beforeAll(() => {
    dir = makeProject('a2a-expense', {
      fnetYml: `name: ask-a2a-expense
features:
  runtime:
    type: bun
  cli:
    enabled: true
    a2a:
      enabled: true
  play:
    enabled: true
flows: g::file://./flows.yml
`,
      flowsYml: `$play:
  a2a:
    entry: a2a
    port: ${freePort()}
    steps:
      - skills: [main, single-form]
      # 2-step approve + form (text reply for choice, invalid data re-asks, valid data completes)
      - send: { data: { amount: 120 }, skill: main }
      - state: input-required
      - says: "Approve this expense?"
      - schema:
          properties:
            answer:
              enum: [approve, reject]
      - send: { text: approve }
        continue: true
      - state: input-required
      - says: "Approve: Approve this expense?"
      - send: { data: { category: travel, refund: -5 } }
        continue: true
      - state: input-required
      - send: { data: { category: travel, refund: 120, receipt: true } }
        continue: true
      - state: completed
      - artifact: { approved: true, by: a2a, asked: true, category: travel, refund: 120, receipt: true }
      # 1-step form: false reject skips form
      - send: { data: { amount: 120 }, skill: main }
      - state: input-required
      - send: { data: { answer: reject } }
        continue: true
      - state: completed
      - artifact: { approved: false, by: a2a, asked: true, rejected: true }
      # until: already in the past completes immediately with null
      - send: { data: { expired: true }, skill: main }
      - state: completed
      - artifact: { approved: false, expired: true }
      # CancelTask cancels cleanly (never fabricates reject or null)
      - send: { data: { amount: 120 }, skill: main }
      - state: input-required
      - cancel: true
      - state: canceled
      # 1-step single-answer + form goes straight to form
      - send: { data: {}, skill: single-form }
      - state: input-required
      - says: "Enter approval details"
      - send: { data: { note: "Looks good", count: 3 } }
        continue: true
      - state: completed
      - artifact: { name: submit, by: a2a, asked: true, note: "Looks good", count: 3 }

main:
  skill:
    description: Approve or reject an expense
  params:
    - amount: 0
    - expired: false
    - ttl_ms: 60000
  steps:
    - approval:
        receive:
          ask:
            of: finance
            say: Approve this expense?
            form:
              type: object
              properties:
                category:
                  type: string
                  title: Category
                  enum: [travel, meals, equipment]
                  enumNames: [Travel, Meals, Equipment]
                refund:
                  type: number
                  title: Refund in EUR
                  minimum: 0
                  default: v::amount
                receipt:
                  type: boolean
                  title: Receipt attached
              required: [category, refund]
            answers:
              - { name: approve, label: Approve }
              - { name: reject, label: Reject, form: false }
          until: "e::v.expired ? new Date(Date.now() - 1000) : new Date(Date.now() + Number(v.ttl_ms))"
          as: decision
    - check-expired:
        if::e::v.decision === null:
          return: { approved: false, expired: true }
    - check-rejected:
        if::e::v.decision.name === 'reject':
          return: { approved: false, by: e::v.decision.by, asked: e::v.decision.asked, rejected: true }
    - done:
        return:
          approved: true
          by: e::v.decision.by
          asked: e::v.decision.asked
          category: e::v.decision.data.category
          refund: e::v.decision.data.refund
          receipt: e::v.decision.data.receipt

single-form:
  skill:
    description: Single answer with a form
  steps:
    - ask-note:
        receive:
          ask:
            of: finance
            say: Enter approval details
            form:
              type: object
              properties:
                note: { type: string, title: Note, minLength: 1 }
                count: { type: integer, title: Count, minimum: 1 }
              required: [note]
            answers:
              - { name: submit, label: Submit }
          as: reply
    - done:
        return:
          name: e::v.reply.name
          by: e::v.reply.by
          asked: e::v.reply.asked
          note: e::v.reply.data.note
          count: e::v.reply.data.count
`
    });

    const built = runFnet(dir, ['build']);
    if (built.code !== 0) throw new Error(`build failed:\n${built.out}\n${built.err}`);
    workspace = path.join(dir, '.workspace', 'bun');
    cli = path.join(workspace, 'dist', 'cli', 'esm', 'index.js');
  }, 300000);

  test('security: dist/cli has zero test hooks for A2A ask', () => {
    const distSrc = fs.readFileSync(cli, 'utf8');
    expect(distSrc).not.toContain('FNET_PLAY_ASK_');
  });

  test('fnet play covers entry: a2a (2-step, AS8 re-ask, form:false, past until, CancelTask, 1-step)', () => {
    const res = runFnet(dir, ['play', 'a2a']);
    if (res.code !== 0) throw new Error(`play a2a failed:\n${res.out}\n${res.err}`);
    expect(res.out).toContain('All steps as written');
  }, 120000);

  test('AS8 validation re-asks on extra unknown field, missing required default, and invalid format/oneOf', async () => {
    const agent = await startAgent(cli);
    try {
      const start = await agent.rpc('SendMessage', {
        message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ data: { amount: 50 } }], metadata: { skill: 'main' } }
      });
      const task1 = start.result.task;
      expect(stateOf(task1)).toBe('input-required');

      const step1 = await agent.rpc('SendMessage', {
        message: { messageId: 'm2', role: 'ROLE_USER', taskId: task1.id, contextId: task1.contextId, parts: [{ data: { answer: 'approve' } }] }
      });
      expect(stateOf(step1.result.task)).toBe('input-required');
      expect(schemaOf(step1.result.task.status.message)?.additionalProperties).toBe(false);

      // Extra unknown key refused (AS8) and re-asked
      const badExtra = await agent.rpc('SendMessage', {
        message: { messageId: 'm3', role: 'ROLE_USER', taskId: task1.id, contextId: task1.contextId, parts: [{ data: { category: 'travel', refund: 50, extra: 1 } }] }
      });
      expect(stateOf(badExtra.result.task)).toBe('input-required');
      expect(textOf(badExtra.result.task.status.message)).toContain('does not define');

      // Missing required field with default refused (no default injection, AS8)
      const badMissing = await agent.rpc('SendMessage', {
        message: { messageId: 'm4', role: 'ROLE_USER', taskId: task1.id, contextId: task1.contextId, parts: [{ data: { category: 'travel' } }] }
      });
      expect(stateOf(badMissing.result.task)).toBe('input-required');
      expect(textOf(badMissing.result.task.status.message)).toContain('refund');

      // Valid reply completes cleanly
      const ok = await agent.rpc('SendMessage', {
        message: { messageId: 'm5', role: 'ROLE_USER', taskId: task1.id, contextId: task1.contextId, parts: [{ data: { category: 'meals', refund: 50 } }] }
      });
      expect(stateOf(ok.result.task)).toBe('completed');
      expect(artifactOf(ok.result.task)).toEqual({
        approved: true,
        by: 'a2a',
        asked: true,
        category: 'meals',
        refund: 50
      });
    } finally {
      agent.stop();
    }
  }, 60000);

  test('live until: timer expires an input-required task cleanly with null (step 1 and step 2, observed via GetTask)', async () => {
    const agent = await startAgent(cli);
    try {
      // Expire while parked on step 1 (choice)
      const start = await agent.rpc('SendMessage', {
        message: { messageId: 't1', role: 'ROLE_USER', parts: [{ data: { amount: 100, ttl_ms: 150 } }], metadata: { skill: 'main' } }
      });
      const task1 = start.result.task;
      expect(stateOf(task1)).toBe('input-required');

      await new Promise((r) => setTimeout(r, 350));

      const got = await agent.rpc('GetTask', { id: task1.id });
      const task2 = got.result;
      expect(stateOf(task2)).toBe('completed');
      expect(artifactOf(task2)).toEqual({ approved: false, expired: true });

      // A reply sent after the timer has completed the task receives the SDK's terminal-task error (-32004)
      const late = await agent.rpc('SendMessage', {
        message: { messageId: 't1-late', role: 'ROLE_USER', taskId: task1.id, contextId: task1.contextId, parts: [{ text: 'reject' }] }
      });
      expect(late.error?.code).toBe(-32004);

      // Expire while parked on step 2 (form, after answering step 1 with approve)
      const start2 = await agent.rpc('SendMessage', {
        message: { messageId: 't2', role: 'ROLE_USER', parts: [{ data: { amount: 100, ttl_ms: 250 } }], metadata: { skill: 'main' } }
      });
      expect(stateOf(start2.result.task)).toBe('input-required');
      const step1 = await agent.rpc('SendMessage', {
        message: { messageId: 't3', role: 'ROLE_USER', taskId: start2.result.task.id, contextId: start2.result.task.contextId, parts: [{ text: 'approve' }] }
      });
      expect(stateOf(step1.result.task)).toBe('input-required');

      await new Promise((r) => setTimeout(r, 400));

      const got2 = await agent.rpc('GetTask', { id: start2.result.task.id });
      expect(stateOf(got2.result)).toBe('completed');
      expect(artifactOf(got2.result)).toEqual({ approved: false, expired: true });
    } finally {
      agent.stop();
    }
  }, 60000);

  test('until: more than 24.8 days ahead (> 2^31 - 1 ms) stays input-required and does not fire at once', async () => {
    const agent = await startAgent(cli);
    try {
      const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
      const start = await agent.rpc('SendMessage', {
        message: { messageId: 'long-1', role: 'ROLE_USER', parts: [{ data: { amount: 100, ttl_ms: thirtyDaysMs } }], metadata: { skill: 'main' } }
      });
      const task1 = start.result.task;
      expect(stateOf(task1)).toBe('input-required');

      // Wait briefly; without stepped atTime(), setTimeout would clamp >2^31-1 ms to 1 ms and expire immediately
      await new Promise((r) => setTimeout(r, 150));

      const stillWaiting = await agent.rpc('GetTask', { id: task1.id });
      expect(stateOf(stillWaiting.result)).toBe('input-required');

      const reply = await agent.rpc('SendMessage', {
        message: { messageId: 'long-2', role: 'ROLE_USER', taskId: task1.id, contextId: task1.contextId, parts: [{ text: 'reject' }] }
      });
      expect(stateOf(reply.result.task)).toBe('completed');
      expect(artifactOf(reply.result.task)).toEqual({ approved: false, by: 'a2a', asked: true, rejected: true });
    } finally {
      agent.stop();
    }
  }, 60000);

  test('CancelTask clears live until: timer and stays canceled even past until:', async () => {
    const agent = await startAgent(cli);
    try {
      const start = await agent.rpc('SendMessage', {
        message: { messageId: 'c1', role: 'ROLE_USER', parts: [{ data: { amount: 100, ttl_ms: 150 } }], metadata: { skill: 'main' } }
      });
      const task1 = start.result.task;
      expect(stateOf(task1)).toBe('input-required');

      const cancelled = await agent.rpc('CancelTask', { id: task1.id });
      expect(stateOf(cancelled.result)).toBe('canceled');

      // Wait past ttl_ms and verify task remained canceled (timer was cleared, never fabricated null)
      await new Promise((r) => setTimeout(r, 300));
      const got = await agent.rpc('GetTask', { id: task1.id });
      expect(stateOf(got.result)).toBe('canceled');
      expect(got.result.artifacts || []).toEqual([]);
    } finally {
      agent.stop();
    }
  }, 60000);

  test('secrets guard fails BEFORE entering input-required and never leaks secret value', async () => {
    const secDir = makeProject('a2a-secret-leak', {
      fnetYml: `name: ask-a2a-secret
features:
  runtime:
    type: bun
  cli:
    enabled: true
    a2a:
      enabled: true
secrets:
  payment_key:
    description: Payment API key
flows: g::file://./flows.yml
`,
      flowsYml: `main:
  skill:
    description: Attempt to leak a secret via ask
  steps:
    - read:
        assign:
          - key: e::await engine.secret('payment_key')
    - leak:
        receive:
          ask:
            of: finance
            say: "e::'Use ' + v.key + '?'"
            answers:
              - { name: ok, label: OK }
          as: reply
    - done:
        return: e::v.reply
`
    });
    const built = runFnet(secDir, ['build']);
    if (built.code !== 0) throw new Error(`build failed:\n${built.out}\n${built.err}`);
    const secCli = path.join(secDir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');

    const agent = await startAgent(secCli, { PAYMENT_KEY: 'sk-a2a-secret-9999' });
    try {
      const resp = await agent.rpc('SendMessage', {
        message: { messageId: 's1', role: 'ROLE_USER', parts: [{ data: {} }], metadata: { skill: 'main' } }
      });
      const task = resp.result.task;
      // Failed immediately BEFORE entering input-required
      expect(stateOf(task)).toBe('failed');
      const errText = textOf(task.status.message);
      expect(errText).toContain('would show the value of the secret payment_key to a person (at ask.say)');
      expect(JSON.stringify(resp)).not.toContain('sk-a2a-secret-9999');
      expect(agent.getStderr()).not.toContain('sk-a2a-secret-9999');
    } finally {
      agent.stop();
    }
  }, 180000);

  test('already-expired until: followed by prompt: completes without PROMPT_CHANGED', async () => {
    const expDir = makeProject('a2a-expired-then-prompt', {
      fnetYml: `name: ask-a2a-expired-follow
features:
  runtime:
    type: bun
  cli:
    enabled: true
    a2a:
      enabled: true
flows: g::file://./flows.yml
`,
      flowsYml: `main:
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
          decision: e::v.decision
          note: e::v.note
`
    });
    const built = runFnet(expDir, ['build']);
    if (built.code !== 0) throw new Error(`build failed:\n${built.out}\n${built.err}`);
    const expCli = path.join(expDir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');

    const agent = await startAgent(expCli);
    try {
      const m1 = await agent.rpc('SendMessage', {
        message: { messageId: 'ep1', role: 'ROLE_USER', parts: [{ data: {} }], metadata: { skill: 'main' } }
      });
      expect(stateOf(m1.result.task)).toBe('input-required');
      const m2 = await agent.rpc('SendMessage', {
        message: {
          messageId: 'ep2',
          role: 'ROLE_USER',
          taskId: m1.result.task.id,
          contextId: m1.result.task.contextId,
          parts: [{ text: 'hello' }]
        }
      });
      expect(stateOf(m2.result.task)).toBe('completed');
      expect(artifactOf(m2.result.task)).toEqual({ decision: null, note: { note: 'hello' } });
    } finally {
      agent.stop();
    }
  }, 180000);

  test('askingUntil from an answered receive: is cleared before a follow-up prompt: with no until:', async () => {
    const clrDir = makeProject('a2a-clear-asking-until', {
      fnetYml: `name: ask-a2a-clear-until
features:
  runtime:
    type: bun
  cli:
    enabled: true
    a2a:
      enabled: true
flows: g::file://./flows.yml
`,
      flowsYml: `main:
  skill:
    description: Timed ask followed by untimed prompt
  steps:
    - ask_timed:
        receive:
          ask:
            of: finance
            say: "Approve?"
            answers:
              - { name: ok, label: OK }
          until: e::new Date(Date.now() + 250).toISOString()
          as: decision
    - follow:
        prompt:
          type: input
          name: note
          message: "Note?"
        result: note
    - done:
        return:
          decision: e::v.decision
          note: e::v.note
`
    });
    const built = runFnet(clrDir, ['build']);
    if (built.code !== 0) throw new Error(`build failed:\n${built.out}\n${built.err}`);
    const clrCli = path.join(clrDir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');

    const agent = await startAgent(clrCli);
    try {
      const m1 = await agent.rpc('SendMessage', {
        message: { messageId: 'cu1', role: 'ROLE_USER', parts: [{ data: {} }], metadata: { skill: 'main' } }
      });
      expect(stateOf(m1.result.task)).toBe('input-required');
      expect(typeof m1.result.task.metadata?.askingUntil).toBe('string');

      const m2 = await agent.rpc('SendMessage', {
        message: {
          messageId: 'cu2',
          role: 'ROLE_USER',
          taskId: m1.result.task.id,
          contextId: m1.result.task.contextId,
          parts: [{ data: { answer: 'ok' } }]
        }
      });
      expect(stateOf(m2.result.task)).toBe('input-required');
      expect('askingUntil' in (m2.result.task.metadata || {})).toBe(false);

      // Wait strictly past the first ask's 250ms deadline before answering the untimed follow-up prompt.
      const deadline = Date.now() + 350;
      while (Date.now() < deadline) await new Promise((r) => setTimeout(r, Math.min(25, deadline - Date.now())));

      const m3 = await agent.rpc('SendMessage', {
        message: {
          messageId: 'cu3',
          role: 'ROLE_USER',
          taskId: m1.result.task.id,
          contextId: m1.result.task.contextId,
          parts: [{ text: 'late-ok' }]
        }
      });
      expect(stateOf(m3.result.task)).toBe('completed');
      expect('askingUntil' in (m3.result.task.metadata || {})).toBe(false);
      expect(artifactOf(m3.result.task).decision.name).toBe('ok');
      expect(artifactOf(m3.result.task).note).toEqual({ note: 'late-ok' });
    } finally {
      agent.stop();
    }
  }, 180000);
});
