import { test, expect, afterAll, beforeAll, describe } from 'bun:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// receive: { ask } answered without an Atom (fnetai/cli#221):
//   1. Unit tests on the shared AS1/AS2/AS8 validation and prompt/schema mapping (src/default/ask.js)
//   2. Terminal CLI (cliMode === 'default'), including entry: program structured answers: over fd 3,
//      security gate (no env var can approve a shipped program), until: expiration (past and live timer),
//      refusal of timeout without until and refusal of omitted required fields (no default injection),
//      cancel, invalid data, and secrets guard
//   3. MCP elicitation (cliMode === 'mcp', 2025-06-18 and 2026-07-28): 2-step approve,
//      1-step form:false reject, 1-step single-answer form, decline/cancel failure, live 2025-06-18
//      open-elicitation cancellation at until:, 2026 replay until:, and SDK v1 clear error
//   4. Unchanged refusals: keyed message: without ask:, until: alone without ask:, and library call without host

const REPO = path.resolve(import.meta.dir, '..');
const FNET = path.join(REPO, 'src', 'fnet-cli', 'index.js');
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-ask-local-')));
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

const MACHINE_USER = (() => {
  try {
    const u = os.userInfo()?.username;
    if (u && u.trim()) return u.trim();
  } catch {}
  return process.env.USER?.trim() || process.env.USERNAME?.trim() || 'local';
})();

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

/** A build that must succeed: when it does not, the failure says what the build said. */
function built0(res) {
  if (res.code !== 0) throw new Error(`The build ended with ${res.code}:\n${res.err}\n${res.out}`);
  return res;
}

function spawnWithPlayBootstrap(cli, args, answers, extraEnv = {}) {
  const bootstrap = "import fs from 'node:fs'; import { pathToFileURL } from 'node:url'; globalThis[Symbol.for('fnet.play.askAnswers')] = JSON.parse(fs.readFileSync(3, 'utf8')); await import(pathToFileURL(process.argv[1]).href);";
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', bootstrap, cli, ...args], {
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      env: { ...ENV, ...extraEnv }
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => resolve({ code, out, err }));
    child.stdin.end('');
    child.stdio[3].end(JSON.stringify(answers));
  });
}

describe('receive: { ask } answered locally (terminal + MCP)', () => {
  let workspace;
  let askMod;

  beforeAll(async () => {
    const dir = makeProject('expense', {
      fnetYml: `name: ask-local-expense
features:
  runtime:
    type: bun
  cli:
    enabled: true
    mcp:
      enabled: true
  play:
    enabled: true
flows: g::file://./flows.yml
`,
      flowsYml: `$play:
  terminal:
    entry: program
    steps:
      - run: [--amount, "120", --stdout-format, json]
        answers: [{ answer: approve }, { category: travel, refund: 120, receipt: true }]
      - exit: 0
      - includes: { approved: true, asked: true, category: travel, refund: 120, receipt: true }
      - run: [--amount, "120", --stdout-format, json]
        answers: [{ answer: reject }]
      - exit: 0
      - includes: { approved: false, asked: true, rejected: true }
      - run: [--expired, "true", --stdout-format, json]
        answers: []
      - exit: 0
      - prints: { approved: false, expired: true }
      - run: [--amount, "120", --stdout-format, json]
        answers: [cancel]
      - exit: 1
      - run: [--amount, "120", --stdout-format, json]
        answers: [{ answer: approve }, { category: travel, refund: -5 }]
      - exit: 1
      # Required field with a default must still be supplied explicitly (no default injection, AS8)
      - run: [--amount, "120", --stdout-format, json]
        answers: [{ answer: approve }, { category: travel }]
      - exit: 1

  mcp:
    entry: mcp
    steps:
      - call: main
        with: { amount: 120 }
        answers: [{ answer: approve }, { category: travel, refund: 120, receipt: true }]
      - returns: { approved: true, by: mcp, asked: true, category: travel, refund: 120, receipt: true }
      - call: main
        with: { amount: 120 }
        answers: [{ answer: reject }]
      - returns: { approved: false, by: mcp, asked: true, rejected: true }
      - call: main
        with: { expired: true }
        answers: []
      - returns: { approved: false, expired: true }
      - call: main
        with: { amount: 120 }
        answers: [decline]
      - fails: "Error: The question was cancelled."
      - call: single-form
        answers: [{ note: "Looks good", count: 3 }]
      - returns: { name: submit, by: mcp, asked: true, note: "Looks good", count: 3 }

main:
  tool:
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
  tool:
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

keyed-only:
  steps:
    - wait-paid:
        receive:
          message: paid
          as: msg
    - done:
        return: e::v.msg

until-only:
  steps:
    - wait-time:
        receive:
          until: e::new Date(Date.now() + 10000)
          as: msg
    - done:
        return: e::v.msg
`
    });

    const built = runFnet(dir, ['build']);
    if (built.code !== 0) throw new Error(`build failed:\n${built.out}\n${built.err}`);
    workspace = path.join(dir, '.workspace', 'bun');
    askMod = await import(path.join(workspace, 'src', 'default', 'ask.js'));
  }, 300000);

  test('unit: prompt mapping, schema generation, and AS1/AS2/AS8 validation', () => {
    const {
      buildAnswerQuestion,
      buildFormQuestions,
      choiceSchemaOf,
      askProblem,
      answerIssues
    } = askMod;

    const form = {
      type: 'object',
      properties: {
        kind: { type: 'string', title: 'Kind', oneOf: [{ const: 'a', title: 'Alpha' }, { const: 'b', title: 'Beta' }], default: 'a' },
        tier: { type: 'string', title: 'Tier', enum: ['low', 'high'], enumNames: ['Low', 'High'] },
        amount: { type: 'integer', title: 'Amount', minimum: 1, maximum: 100, default: 10 },
        when: { type: 'string', title: 'Date', format: 'date' },
        urgent: { type: 'boolean', title: 'Urgent' },
        confirm_ok: { type: 'boolean', title: 'Confirmed', default: true }
      },
      required: ['kind', 'amount', 'confirm_ok']
    };
    const multiAsk = {
      of: 'finance',
      say: 'Approve request?',
      form,
      answers: [
        { name: 'approve', label: 'Approve' },
        { name: 'reject', label: 'Reject', form: false }
      ]
    };
    expect(askProblem(multiAsk, undefined)).toBeNull();
    expect(buildAnswerQuestion(multiAsk, [{ name: 'approve', label: 'Approve', form: true }, { name: 'reject', label: 'Reject', form: false }])).toEqual({
      type: 'select',
      name: 'answer',
      message: 'Approve request?',
      choices: [
        { name: 'approve', message: 'Approve' },
        { name: 'reject', message: 'Reject' }
      ]
    });
    expect(buildAnswerQuestion(multiAsk, [{ name: 'submit', label: 'Submit', form: true }])).toBeNull();

    expect(choiceSchemaOf([{ name: 'approve', label: 'Approve' }, { name: 'reject', label: 'Reject' }])).toEqual({
      type: 'object',
      properties: {
        answer: { type: 'string', title: 'Answer', enum: ['approve', 'reject'], enumNames: ['Approve', 'Reject'] }
      },
      required: ['answer'],
      additionalProperties: false
    });
    expect(choiceSchemaOf([{ name: 'yes', label: 'yes' }]).properties.answer.enumNames).toBeUndefined();

    const qs = buildFormQuestions(form);
    expect(qs.map((q) => [q.name, q.type])).toEqual([
      ['kind', 'select'],
      ['tier', 'select'],
      ['amount', 'input'],
      ['when', 'input'],
      ['urgent', 'select'],
      ['confirm_ok', 'confirm']
    ]);
    expect(qs[0].choices).toEqual([{ name: 'a', message: 'Alpha' }, { name: 'b', message: 'Beta' }]);
    expect(qs[0].initial).toBe(0);
    expect(qs[1].choices.at(-1).message).toBe('(skip)');
    expect(qs[1].result(qs[1].choices.at(-1).name)).toBeUndefined();
    expect(qs[2].validate('3.5')).not.toBe(true);
    expect(qs[2].validate('0')).not.toBe(true);
    expect(qs[2].validate('42')).toBe(true);
    expect(qs[2].result('-0')).toBe(0);
    expect(qs[3].validate('2026-02-30')).not.toBe(true);
    expect(qs[3].validate('2026-02-28')).toBe(true);
    expect(qs[3].validate('')).toBe(true);
    expect(qs[3].result('')).toBeUndefined();
    expect(answerIssues(multiAsk, 'approve', { kind: 'a', amount: 10, confirm_ok: true })).toEqual([]);
    expect(answerIssues(multiAsk, 'reject', { kind: 'a' })).toEqual([{ path: '', code: 'unexpected' }]);
  });

  test('unit: transcript refuses null/timeout when step has no until: and refuses missing required default', async () => {
    const { createTerminalAnswerAsk } = askMod;
    const noUntilAsk = {
      ask: {
        of: 'finance',
        say: 'Approve?',
        form: {
          type: 'object',
          properties: { amount: { type: 'number', default: 50 } },
          required: ['amount']
        },
        answers: [{ name: 'approve', label: 'Approve' }]
      }
    };
    // null / "timeout" refused when no until:
    await expect(createTerminalAnswerAsk({ transcript: [null] })(noUntilAsk)).rejects.toThrow(/has no until:/);
    await expect(createTerminalAnswerAsk({ transcript: ['timeout'] })(noUntilAsk)).rejects.toThrow(/has no until:/);
    // Missing required field with default refused (no default injection)
    await expect(createTerminalAnswerAsk({ transcript: [{}] })(noUntilAsk)).rejects.toThrow(/required/);
  });

  test('unit: terminal until: timer cancels an open interactive prompt cleanly and returns null', async () => {
    const { createTerminalAnswerAsk } = askMod;
    let cancelled = false;
    const fakePrompt = (q) => new Promise((_resolve, reject) => {
      const instance = {
        cancel() {
          cancelled = true;
          const err = new Error('The question was cancelled.');
          err.code = 'PROMPT_CANCELLED';
          reject(err);
        }
      };
      q.onRun?.(instance);
    });
    const answerAsk = createTerminalAnswerAsk({ promptFn: fakePrompt });
    const res = await answerAsk({
      ask: { of: 'finance', say: 'Wait for timer?', answers: [{ name: 'ok', label: 'OK' }] },
      until: new Date(Date.now() + 40).toISOString()
    });
    expect(cancelled).toBe(true);
    expect(res).toBeNull();
  });

  test('unit: an until further than setTimeout reaches (24.8 days) does not fire early', async () => {
    const fired = [];
    const far = askMod.atTime(Date.now() + 30 * 24 * 3600 * 1000, () => fired.push('far'));
    const near = askMod.atTime(Date.now() + 30, () => fired.push('near'));
    const past = askMod.atTime(Date.now() - 1, () => fired.push('past'));
    await new Promise((done) => setTimeout(done, 120));
    far(); near(); past();
    expect(fired).toEqual(['past', 'near']);
  });

  test('security: dist/cli has no env or fd reader — external launchers cannot approve', async () => {
    const cli = path.join(workspace, 'dist', 'cli', 'esm', 'index.js');
    const distSrc = fs.readFileSync(cli, 'utf8');
    expect(distSrc).not.toContain('FNET_PLAY_ASK_');

    // FNET_PLAY_ASK_ANSWERS is ignored; stdin closes -> PROMPT_INPUT_ENDED (exit 1)
    const r1 = Bun.spawnSync(['bun', cli, '--amount', '75'], {
      env: { ...ENV, FNET_PLAY_ASK_ANSWERS: JSON.stringify([{ answer: 'reject' }]) },
      stdin: new TextEncoder().encode(''),
      stdout: 'pipe',
      stderr: 'pipe'
    });
    expect(r1.exitCode).toBe(1);
    expect(r1.stdout.toString()).not.toContain('"asked": true');

    // Even attaching a real pipe on fd 3 + FNET_PLAY_ASK_FD=3 to dist/cli cannot approve
    const r2 = await new Promise((resolve) => {
      const child = spawn(process.execPath, [cli, '--amount', '75', '--stdout-format', 'json'], {
        stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
        env: { ...ENV, FNET_PLAY_ASK_FD: '3' }
      });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.on('close', (code) => resolve({ code, out }));
      child.stdin.end('');
      child.stdio[3].on('error', () => {});
      child.stdio[3].end(JSON.stringify([{ answer: 'reject' }]));
    });
    expect(r2.code).toBe(1);
    expect(r2.out).not.toContain('"asked": true');
  }, 60_000);

  test('terminal CLI sets by to machine username via in-process play bootstrap', async () => {
    const cli = path.join(workspace, 'dist', 'cli', 'esm', 'index.js');
    const res = await spawnWithPlayBootstrap(cli, ['--amount', '75', '--stdout-format', 'json'], [
      { answer: 'approve' },
      { category: 'meals', refund: 75, receipt: false }
    ]);
    expect(res.code).toBe(0);
    expect(JSON.parse(res.out)).toEqual({
      approved: true,
      by: MACHINE_USER,
      asked: true,
      category: 'meals',
      refund: 75,
      receipt: false
    });
  }, 60_000);

  test('fnet play covers both entry: program (terminal) and entry: mcp (2025 & 2026)', () => {
    const dir = path.dirname(workspace);
    const termPlay = built0(runFnet(dir, ['play', 'terminal']));
    expect(termPlay.out).toContain('All steps as written');

    const mcpPlay = built0(runFnet(dir, ['play', 'mcp']));
    expect(mcpPlay.out).toContain('All steps as written');
  }, 120000);

  test('MCP 2025-06-18 cancels an open elicitation at until: and returns null', async () => {
    const cli = path.join(workspace, 'dist', 'cli', 'esm', 'index.js');
    const mcp = spawn(process.execPath, [cli, '--cli-mode', 'mcp'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: ENV
    });

    const received = [];
    const waitFor = (pred, ms = 5000) => new Promise((resolve, reject) => {
      const existing = received.find(pred);
      if (existing) { resolve(existing); return; }
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for MCP message; got: ${JSON.stringify(received)}`)), ms);
      const check = () => {
        const hit = received.find(pred);
        if (hit) { clearTimeout(timer); resolve(hit); }
      };
      listeners.push(check);
    });
    const listeners = [];
    let buf = '';
    mcp.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      for (;;) {
        const nl = buf.indexOf('\n');
        if (nl < 0) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          received.push(JSON.parse(line));
          for (const fn of listeners) fn();
        } catch {}
      }
    });

    try {
      const send = (msg) => mcp.stdin.write(`${JSON.stringify(msg)}\n`);
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: { elicitation: { form: {} } }, clientInfo: { name: 'test-2025', version: '1' } } });
      await waitFor((m) => m.id === 1);
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });

      // Call tool with 150ms until; intentionally NEVER reply to elicitation/create
      send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'main', arguments: { amount: 100, ttl_ms: 150 } } });
      const elicitReq = await waitFor((m) => m.method === 'elicitation/create');
      expect(elicitReq.params.message).toBe('Approve this expense?');

      const callResp = await waitFor((m) => m.id === 2, 5000);
      expect(callResp.result?.isError).not.toBe(true);
      expect(JSON.parse(callResp.result.content[0].text)).toEqual({ approved: false, expired: true });
      // Server sent notifications/cancelled for the open elicitation request
      const cancelNote = received.find((m) => m.method === 'notifications/cancelled' && m.params?.requestId === elicitReq.id);
      expect(cancelNote).toBeDefined();
    } finally {
      mcp.kill('SIGTERM');
    }
  }, 30000);

  test('keyed message:, until:-only, and library without host still refuse clearly', async () => {
    const { default: Engine } = await import(path.join(workspace, 'dist', 'default', 'esm', 'index.js'));
    await expect(new Engine().flow('main').run({ amount: 10 })).rejects.toThrow(/asks a person.*run it in an Atom, in a terminal, as an MCP tool, or as an A2A skill/);
    await expect(new Engine({ answerAsk: async () => ({ name: 'paid' }) }).flow('keyed-only').run({})).rejects.toThrow(/waits for a message, and this host keeps no runs/);
    await expect(new Engine({ answerAsk: async () => null }).flow('until-only').run({})).rejects.toThrow(/waits for a message, and this host keeps no runs/);
  });

  test('MCP replay honors original until: when client replies after expiration', async () => {
    const { createElicitAnswerAsk } = askMod;
    const known = [
      { action: 'accept', message: 'Approve?', content: { answer: 'approve' }, until: new Date(Date.now() - 50).toISOString() },
      { action: 'timeout', message: 'Approve: Approve?', until: new Date(Date.now() - 50).toISOString() }
    ];
    let idx = 0;
    const fakeElicit = async (_msg, _schema, _check, meta) => {
      const r = known[idx++];
      if (r.action === 'timeout') return { timedOut: true, until: r.until };
      return { content: r.content, until: r.until ?? meta?.until };
    };
    const answerAsk = createElicitAnswerAsk({ elicit: fakeElicit, by: 'mcp' });
    const res = await answerAsk({
      ask: {
        of: 'finance',
        say: 'Approve?',
        form: { type: 'object', properties: { note: { type: 'string' } }, required: ['note'] },
        answers: [{ name: 'approve', label: 'Approve' }, { name: 'reject', label: 'Reject', form: false }]
      },
      until: new Date(Date.now() + 60000).toISOString()
    });
    expect(res).toBeNull();
  });
});

describe('MCP SDK v1 refusal and secrets guard on local receive: { ask }', () => {
  test('SDK v1 gives a clear message saying MCP SDK v2 is required', async () => {
    const dir = makeProject('sdk1-ask', {
      fnetYml: `name: ask-sdk1
features:
  runtime:
    type: bun
  cli:
    enabled: true
    mcp:
      enabled: true
      sdk: 1
flows: g::file://./flows.yml
`,
      flowsYml: `main:
  steps:
    - approval:
        receive:
          ask:
            of: finance
            say: Approve?
            answers: [{ name: ok, label: OK }]
          as: d
    - done:
        return: e::v.d
`
    });
    const built = built0(runFnet(dir, ['build']));
    // Confirm shipped build without play: has no fd-3 transcript loader
    const askSrc = fs.readFileSync(path.join(dir, '.workspace', 'bun', 'src', 'default', 'ask.js'), 'utf8');
    expect(askSrc).not.toContain('FNET_PLAY_ASK_FD');

    const cli = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');
    const mcp = spawn(process.execPath, [cli, '--cli-mode', 'mcp'], { stdio: ['pipe', 'pipe', 'pipe'], env: ENV });
    const received = [];
    const listeners = [];
    const waitFor = (pred, ms = 5000) => new Promise((resolve, reject) => {
      const hit = received.find(pred);
      if (hit) { resolve(hit); return; }
      const timer = setTimeout(() => reject(new Error(`Timeout: ${JSON.stringify(received)}`)), ms);
      listeners.push(() => { const h = received.find(pred); if (h) { clearTimeout(timer); resolve(h); } });
    });
    let buf = '';
    mcp.stdout.on('data', (c) => {
      buf += c.toString();
      for (;;) {
        const nl = buf.indexOf('\n');
        if (nl < 0) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try { received.push(JSON.parse(line)); for (const fn of listeners) fn(); } catch {}
      }
    });
    try {
      const send = (msg) => mcp.stdin.write(`${JSON.stringify(msg)}\n`);
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
      await waitFor((m) => m.id === 1);
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ask-sdk1', arguments: {} } });
      const resp = await waitFor((m) => m.id === 2);
      expect(resp.result.isError).toBe(true);
      expect(resp.result.content[0].text).toContain('requires MCP SDK v2 (cli.mcp.sdk: 2, the default)');
    } finally {
      mcp.kill('SIGTERM');
    }
  }, 180000);

  test('refuses a secret in ask.say before terminal or MCP prompt is shown', async () => {
    const dir = makeProject('secret-leak', {
      fnetYml: `name: ask-local-secret
features:
  runtime:
    type: bun
  cli:
    enabled: true
    mcp:
      enabled: true
  play:
    enabled: true
secrets:
  payment_key:
    description: Payment API key
flows: g::file://./flows.yml
`,
      flowsYml: `$play:
  entry: mcp
  secrets: { payment_key: sk-super-secret-9999 }
  steps:
    - call: main
      answers: [{ answer: ok }]
    - fails: "Error: receive: step /main/leak of the flow main would show the value of the secret payment_key to a person (at ask.say). An ask is shown to whoever answers it: a secret is never in its say, form (its defaults among it), answers or about."

main:
  tool:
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
    const built = built0(runFnet(dir, ['build']));
    const cli = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');
    const res = await spawnWithPlayBootstrap(cli, [], [{ answer: 'ok' }], { PAYMENT_KEY: 'sk-super-secret-9999' });
    expect(res.code).toBe(1);
    expect(res.err).toContain('would show the value of the secret payment_key to a person (at ask.say)');
    expect(res.err).not.toContain('sk-super-secret-9999');

    const mcpPlay = built0(runFnet(dir, ['play']));
    expect(mcpPlay.out).toContain('All steps as written');
    expect(mcpPlay.out).not.toContain('sk-super-secret-9999');
  }, 180000);

  test('already-expired until: followed by prompt: records timeout index on MCP 2025 and 2026', async () => {
    const dir = makeProject('expired-then-prompt', {
      fnetYml: `name: ask-expired-then-prompt
features:
  runtime:
    type: bun
  cli:
    enabled: true
    http:
      enabled: true
    mcp:
      enabled: true
flows: g::file://./flows.yml
`,
      flowsYml: `main:
  tool:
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
    built0(runFnet(dir, ['build']));
    const cli = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');

    // MCP 2025-11-25 stdio: Note? must be asked exactly once (no infinite loop)
    const mcp = spawn(process.execPath, [cli, '--cli-mode', 'mcp', '--mcp-transport', 'stdio'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: ENV
    });
    const received = [];
    const listeners = [];
    const waitFor = (pred, ms = 5000) => new Promise((resolve, reject) => {
      const hit = received.find(pred);
      if (hit) { resolve(hit); return; }
      const timer = setTimeout(() => reject(new Error(`Timeout: ${JSON.stringify(received)}`)), ms);
      listeners.push(() => { const h = received.find(pred); if (h) { clearTimeout(timer); resolve(h); } });
    });
    let buf = '';
    mcp.stdout.on('data', (c) => {
      buf += c.toString();
      for (;;) {
        const nl = buf.indexOf('\n');
        if (nl < 0) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try { received.push(JSON.parse(line)); for (const fn of listeners) fn(); } catch {}
      }
    });
    let elicitCount = 0;
    try {
      const send = (msg) => mcp.stdin.write(`${JSON.stringify(msg)}\n`);
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: { elicitation: { form: {} } }, clientInfo: { name: 'test', version: '1' } } });
      await waitFor((m) => m.id === 1);
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'main', arguments: {} } });
      const q = await waitFor((m) => m.method === 'elicitation/create');
      elicitCount++;
      expect(q.params.message).toBe('Note?');
      send({ jsonrpc: '2.0', id: q.id, result: { action: 'accept', content: { note: 'hello' } } });
      const resp = await waitFor((m) => m.id === 2);
      expect(resp.result?.isError).not.toBe(true);
      expect(JSON.parse(resp.result.content[0].text)).toEqual({ decision: null, note: { note: 'hello' } });
      expect(elicitCount).toBe(1);
    } finally {
      mcp.kill('SIGTERM');
    }

    // MCP 2026-07-28 HTTP
    const httpProc = spawn(process.execPath, [cli, '--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-port', '0', '--cli-host', '127.0.0.1'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: ENV
    });
    let port = null;
    let out = '';
    const waitPort = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`No port from MCP HTTP: ${out}`)), 8000);
      const onData = (c) => {
        out += c.toString();
        const m = out.match(/127\.0\.0\.1:(\d+)/);
        if (m) { clearTimeout(timer); resolve(Number(m[1])); }
      };
      httpProc.stdout.on('data', onData);
      httpProc.stderr.on('data', onData);
    });
    try {
      port = await waitPort;
      const rpc = async (id, params) => {
        const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'mcp-protocol-version': '2026-07-28',
            'mcp-method': 'tools/call',
            'mcp-name': params.name,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params })
        });
        const txt = await res.text();
        const ct = res.headers.get('content-type') || '';
        if (ct.includes('event-stream')) {
          const dataLines = txt.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6));
          return JSON.parse(dataLines.at(-1));
        }
        return JSON.parse(txt);
      };
      const meta = {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } }
      };
      const r1 = await rpc(1, { name: 'main', arguments: {}, _meta: meta });
      expect(r1.result?.resultType).toBe('input_required');
      const reqKey = Object.keys(r1.result.inputRequests)[0];
      expect(reqKey).toBe('q1');
      const r2 = await rpc(2, {
        name: 'main',
        arguments: {},
        requestState: r1.result.requestState,
        inputResponses: { [reqKey]: { action: 'accept', content: { note: 'hello-26' } } },
        _meta: meta
      });
      expect(r2.result?.isError).not.toBe(true);
      expect(JSON.parse(r2.result.content[0].text)).toEqual({ decision: null, note: { note: 'hello-26' } });
    } finally {
      httpProc.kill('SIGTERM');
    }
  }, 180000);

  const hasPty = process.platform !== 'win32' && Bun.spawnSync(['python3', '-c', 'import pty']).exitCode === 0;
  if (hasPty) {
    test('real PTY drops empty optional email/integer and (skip) optional select', async () => {
      const dir = makeProject('pty-optional-fields', {
        fnetYml: `name: ask-pty-opt
features:
  runtime:
    type: bun
  cli:
    enabled: true
flows: g::file://./flows.yml
`,
        flowsYml: `main:
  steps:
    - ask_opt:
        receive:
          ask:
            of: finance
            say: "Fill optional form"
            form:
              type: object
              properties:
                s:
                  type: string
                  title: S
                e:
                  type: string
                  title: E
                  format: email
                i:
                  type: integer
                  title: I
                z:
                  type: integer
                  title: Z
                b_opt:
                  type: boolean
                  title: BOpt
                opt_sel:
                  type: string
                  title: OptSel
                  enum: [a, b]
              required: [s]
            answers:
              - { name: submit, label: Submit }
          as: decision
    - done:
        return: e::v.decision
`
      });
      built0(runFnet(dir, ['build']));
      const cli = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');
      const py = `
import json, os, pty, select, subprocess, sys, time
exe, args_json = sys.argv[1], sys.argv[2]
args = json.loads(args_json)
master, slave = pty.openpty()
err_r, err_w = os.pipe()
proc = subprocess.Popen([exe, *args, "--stdout-format", "json"], stdin=slave, stdout=slave, stderr=err_w, close_fds=True)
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
drain(0.6)
os.write(master, b"ok\\r")
drain(0.25)
os.write(master, b"\\r")
drain(0.25)
os.write(master, b"\\r")
drain(0.25)
os.write(master, b"0\\r")
drain(0.25)
# b_opt choices: yes, no, (skip) -> Down, Down, Enter
os.write(master, b"\\x1b[B\\x1b[B\\r")
drain(0.25)
# opt_sel choices: a, b, (skip) -> Down, Down, Enter
os.write(master, b"\\x1b[B\\x1b[B\\r")
drain(0.5)
code = proc.wait(timeout=5)
drain(0.1)
err = os.read(err_r, 8192)
os.close(err_r)
os.close(master)
print(json.dumps({"code": code, "out": out.decode("utf-8", "replace"), "err": err.decode("utf-8", "replace")}))
`;
      const res = Bun.spawnSync(['python3', '-c', py, process.execPath, JSON.stringify([cli])], {
        env: ENV,
        encoding: 'utf8',
        timeout: 30_000
      });
      expect(res.exitCode).toBe(0);
      const parsed = JSON.parse(res.stdout.toString().trim());
      expect(parsed.code).toBe(0);
      const stripped = parsed.out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
      const jsonMatch = stripped.match(/\{\s*"name":\s*"submit"[\s\S]*\}\s*$/);
      expect(jsonMatch).toBeTruthy();
      const body = JSON.parse(jsonMatch[0]);
      expect(body.name).toBe('submit');
      expect(body.data).toEqual({ s: 'ok', z: 0 });
      expect(body.asked).toBe(true);
    }, 180000);
  }
});
