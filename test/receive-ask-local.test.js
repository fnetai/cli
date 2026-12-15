import { test, expect, afterAll, beforeAll, describe } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// receive: { ask } answered without an Atom (fnetai/cli#221):
//   1. Unit tests on the shared AS1/AS2/AS8 validation and prompt/schema mapping (src/default/ask.js)
//   2. Terminal CLI (cliMode === 'default'), including entry: program structured answers:,
//      until: expiration (past and live timer), cancel, invalid data, and secrets guard
//   3. MCP elicitation (cliMode === 'mcp', 2025-06-18 and 2026-07-28): 2-step approve,
//      1-step form:false reject, 1-step single-answer form, decline/cancel failure, until: expiry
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
          until: "e::v.expired ? new Date(Date.now() - 1000) : new Date(Date.now() + 60000)"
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
    workspace = path.join(dir, '.workspace');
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

    // 1 answer + form skips answer select; multiple answers produces select with labels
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

    // choiceSchemaOf includes enumNames only when labels differ from names
    expect(choiceSchemaOf([{ name: 'approve', label: 'Approve' }, { name: 'reject', label: 'Reject' }])).toEqual({
      type: 'object',
      properties: {
        answer: { type: 'string', title: 'Answer', enum: ['approve', 'reject'], enumNames: ['Approve', 'Reject'] }
      },
      required: ['answer'],
      additionalProperties: false
    });
    expect(choiceSchemaOf([{ name: 'yes', label: 'yes' }]).properties.answer.enumNames).toBeUndefined();

    // buildFormQuestions maps every AS2 field type accurately
    const qs = buildFormQuestions(form);
    expect(qs.map((q) => [q.name, q.type])).toEqual([
      ['kind', 'select'],
      ['tier', 'select'],
      ['amount', 'input'],
      ['when', 'input'],
      ['urgent', 'select'],
      ['confirm_ok', 'confirm']
    ]);
    // oneOf choices preserve const -> title and default index
    expect(qs[0].choices).toEqual([{ name: 'a', message: 'Alpha' }, { name: 'b', message: 'Beta' }]);
    expect(qs[0].initial).toBe(0);
    // Optional enum adds (skip) and maps skip -> undefined
    expect(qs[1].choices.at(-1).message).toBe('(skip)');
    expect(qs[1].result(qs[1].choices.at(-1).name)).toBeUndefined();
    // Integer validation and -0 normalization
    expect(qs[2].validate('3.5')).not.toBe(true);
    expect(qs[2].validate('0')).not.toBe(true);
    expect(qs[2].validate('42')).toBe(true);
    expect(qs[2].result('-0')).toBe(0);
    // Date format validation rejects impossible calendar date
    expect(qs[3].validate('2026-02-30')).not.toBe(true);
    expect(qs[3].validate('2026-02-28')).toBe(true);
    expect(qs[3].validate('')).toBe(true);
    expect(qs[3].result('')).toBeUndefined();
    // AS8 answerIssues
    expect(answerIssues(multiAsk, 'approve', { kind: 'a', amount: 10, confirm_ok: true })).toEqual([]);
    expect(answerIssues(multiAsk, 'reject', { kind: 'a' })).toEqual([{ path: '', code: 'unexpected' }]);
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

  test('terminal CLI sets by to machine username', () => {
    const cli = path.join(workspace, 'dist', 'cli', 'esm', 'index.js');
    const res = Bun.spawnSync(['bun', cli, '--amount', '75', '--stdout-format', 'json'], {
      env: {
        ...ENV,
        FNET_PLAY_ASK_ANSWERS: JSON.stringify([{ answer: 'approve' }, { category: 'meals', refund: 75, receipt: false }])
      },
      stdout: 'pipe',
      stderr: 'pipe'
    });
    expect(res.exitCode).toBe(0);
    expect(JSON.parse(res.stdout.toString())).toEqual({
      approved: true,
      by: MACHINE_USER,
      asked: true,
      category: 'meals',
      refund: 75,
      receipt: false
    });
  });

  test('fnet play covers both entry: program (terminal) and entry: mcp (2025 & 2026)', () => {
    const dir = path.dirname(workspace);
    const termPlay = runFnet(dir, ['play', 'terminal']);
    expect(termPlay.code).toBe(0);
    expect(termPlay.out).toContain('All steps as written');

    const mcpPlay = runFnet(dir, ['play', 'mcp']);
    expect(mcpPlay.code).toBe(0);
    expect(mcpPlay.out).toContain('All steps as written');
  }, 120000);

  test('keyed message:, until:-only, and library without host still refuse clearly', async () => {
    const { default: Engine } = await import(path.join(workspace, 'dist', 'default', 'esm', 'index.js'));
    // Direct library call without wait or answerAsk refuses receive: { ask }
    await expect(new Engine().flow('main').run({ amount: 10 })).rejects.toThrow(/asks a person.*run it in an Atom, in a terminal, or as an MCP tool/);
    // Keyed message: without ask: refuses even when answerAsk is provided
    await expect(new Engine({ answerAsk: async () => ({ name: 'paid' }) }).flow('keyed-only').run({})).rejects.toThrow(/waits for a message, and this host keeps no runs/);
    // until: alone without ask: refuses even when answerAsk is provided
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
      // Re-evaluated expression gives a new future timestamp on replay, but original until wins
      until: new Date(Date.now() + 60000).toISOString()
    });
    expect(res).toBeNull();
  });
});

describe('secrets guard on local receive: { ask }', () => {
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
    const built = runFnet(dir, ['build']);
    expect(built.code).toBe(0);
    const cli = path.join(dir, '.workspace', 'dist', 'cli', 'esm', 'index.js');
    const res = Bun.spawnSync(['bun', cli], {
      env: {
        ...ENV,
        PAYMENT_KEY: 'sk-super-secret-9999',
        FNET_PLAY_ASK_ANSWERS: JSON.stringify([{ answer: 'ok' }])
      },
      stdout: 'pipe',
      stderr: 'pipe'
    });
    expect(res.exitCode).toBe(1);
    expect(res.stderr.toString()).toContain('would show the value of the secret payment_key to a person (at ask.say)');
    expect(res.stderr.toString()).not.toContain('sk-super-secret-9999');

    const mcpPlay = runFnet(dir, ['play']);
    expect(mcpPlay.code).toBe(0);
    expect(mcpPlay.out).toContain('All steps as written');
    expect(mcpPlay.out).not.toContain('sk-super-secret-9999');
  }, 180000);
});
