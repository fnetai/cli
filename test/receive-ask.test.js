import { test, expect, afterAll, beforeAll, describe } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// receive: with ask: (fnetai/cli#218): a run that waits for a person to answer, in an Atom. What
// the build refuses of an ask (its shape, as Atom's AS1 takes it), what it builds (the wait is
// given the ask; without message:, no for), the BPMN of it (a User Task), the guard on a secret
// in it, and the player that stands in for an Atom: it checks the ask as Atom's wait() does
// (AS1, AS2) and answers it as a person would (continue: { answer }), its data checked against
// the form (AS8). Each project is a folder of the temporary directory, built with this
// checkout's CLI from source; HOME is a folder of it too, so that nothing outside is read.

const REPO = path.resolve(import.meta.dir, '..');
const CLI = path.join(REPO, 'src', 'fnet-cli', 'index.js');
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-ask-')));
const HOME = path.join(ROOT, 'home');
fs.mkdirSync(HOME, { recursive: true });
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const CACHE = process.env.BUN_INSTALL_CACHE_DIR || path.join(os.homedir(), '.bun', 'install', 'cache');
const ENV = { ...process.env, HOME, BUN_INSTALL_CACHE_DIR: CACHE, PATH: `${path.join(REPO, 'node_modules', '.bin')}${path.delimiter}${process.env.PATH}` };
delete ENV.PAYMENT_KEY;

function project(name, flows, file = '') {
  const dir = path.join(ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'fnet.yml'), `name: ask-${name}\nfeatures:\n  runtime:\n    type: bun\n${file}flows: g::file://./flows.yml\n`);
  fs.writeFileSync(path.join(dir, 'flows.yml'), flows);
  return dir;
}

function build(dir, args = ['--mode', 'file']) {
  const run = Bun.spawnSync(['bun', CLI, 'build', ...args], { cwd: dir, env: ENV, stdout: 'pipe', stderr: 'pipe' });
  return { code: run.exitCode, said: `${run.stdout.toString()}\n${run.stderr.toString()}` };
}

// A flow whose one step receives with this receive:.
const flow = (receive) => `main:\n  steps:\n    - approval:\n        receive:\n${receive.trim().split('\n').map(line => `          ${line}`).join('\n')}\n`;
const ANSWERS = 'answers: [{ name: approve, label: Approve }, { name: reject, label: Reject }]';
const RULE = 'answers is a list of one to eight answers, each { name, label }';

describe('the build refuses', () => {
  const refused = [
    ['an ask that is a name', 'message: approve\nask: approve', ['Step /main/approval has receive: ask: "approve". receive: takes ask: { of, say, form, answers, about }']],
    ['a key an ask does not take', `ask: { of: finance, say: Approve?, ${ANSWERS}, priority: high }`, ['Step /main/approval has receive: ask: with priority. An ask takes of, say, form, answers, about, as an Atom takes it.']],
    ['an ask without of', `ask: { say: Approve?, ${ANSWERS} }`, ['Step /main/approval has receive: ask: without of. An ask says who answers it']],
    ['an ask without say', `ask: { of: finance, ${ANSWERS} }`, ['Step /main/approval has receive: ask: without say.']],
    ['an ask with until alone', 'until: e::v.deadline\nask: { of: finance, say: Approve? }', ['Step /main/approval has receive: ask: with neither message nor answers. A person ends the wait by an answer']],
    ['no answers', 'ask: { of: finance, say: Approve?, answers: [] }', ['receive: ask: answers: [].', RULE]],
    ['nine answers', `ask: { of: finance, say: Approve?, answers: [${'abcdefghi'.split('').map(n => `{ name: ${n}, label: ${n} }`).join(', ')}] }`, [RULE]],
    ['an answer that is a name', 'ask: { of: finance, say: Approve?, answers: [approve] }', ['receive: ask: answers: ["approve"].', RULE]],
    ['an answer with a key it does not take', 'ask: { of: finance, say: Approve?, answers: [{ name: approve, label: Approve, value: 1 }] }', ['An answer takes name, label, form, not value.']],
    ['an answer without a label', 'ask: { of: finance, say: Approve?, answers: [{ name: approve }] }', ['Each answer has a name (the message it ends the wait with) and a label']],
    ['an answer named with capitals', 'ask: { of: finance, say: Approve?, answers: [{ name: Approve, label: Approve }] }', ['The name of an answer is the name of the message it ends the wait with: 1 to 64 of a-z 0-9 . _ -']],
    ['two answers of one name', 'ask: { of: finance, say: Approve?, answers: [{ name: approve, label: Yes }, { name: approve, label: Sure }] }', ['Two answers are named approve: each answer has a name of its own.']],
    ['form: true on an answer', 'ask: { of: finance, say: Approve?, form: { type: object, properties: { why: { type: string } } }, answers: [{ name: approve, label: Approve, form: true }] }', ['form: on an answer is only false: that answer takes no form']],
    ['form: false on an answer of an ask without a form', 'ask: { of: finance, say: Approve?, answers: [{ name: reject, label: Reject, form: false }] }', ['form: false on an answer leaves out the form of the ask, and this ask has none.']],
    ['an answer the step does not wait for', `message: [approve, cancelled]\nask: { of: finance, say: Approve?, ${ANSWERS} }`, ['The answer reject is not one of the names the step waits for (message: ["approve","cancelled"]).']],
  ];
  for (const [name, receive, says] of refused) {
    test(name, () => {
      const { code, said } = build(project(`refused-${name.replace(/[^a-z0-9]+/gi, '-')}`, flow(receive)));
      expect(code).toBe(1);
      for (const part of says) expect(said).toContain(part);
    }, 60000);
  }
});

describe('the build builds', () => {
  const step = (dir) => fs.readFileSync(path.join(dir, '.workspace', 'bun', 'src', 'default', 'blocks', 'B_0_0_receive.js'), 'utf8');

  test('an ask with answers and no message: the wait is given the ask, and no for (Atom takes it from the answers)', () => {
    const dir = project('answers-alone', flow(`ask: { of: finance, say: Approve?, ${ANSWERS} }\nas: decision`));
    const { code, said } = build(dir);
    expect({ code, said: code === 0 ? '' : said }).toEqual({ code: 0, said: '' });
    expect(step(dir)).toContain('if (ask !== undefined) asked.ask = ask;');
    expect(step(dir)).not.toContain('asked.for');
  }, 60000);

  test('an ask written as an expression, and fields of one written as expressions', () => {
    const one = project('ask-expression', `main:\n  params:\n    - ask: null\n  steps:\n    - approval:\n        receive: { ask: e::v.ask }\n`);
    expect(build(one).code).toBe(0);
    const two = project('ask-fields', flow(`message: [approve, reject, cancelled]\nask: { of: e::v.role, say: "e::'Approve ' + v.item + '?'", form: { type: object, properties: { refund: { type: number, default: v::amount } } }, answers: e::v.answers }`));
    const { code, said } = build(two);
    expect({ code, said: code === 0 ? '' : said }).toEqual({ code: 0, said: '' });
    expect(step(two)).toContain('default: v.amount');
    expect(step(two)).toContain('asked.for = names');
  }, 60000);

  test('a receive without ask is built without one', () => {
    const dir = project('no-ask', flow('message: paid'));
    expect(build(dir).code).toBe(0);
    expect(step(dir)).not.toContain('asked.ask');
  }, 60000);

  test('BPMN: an ask is a User Task named by say, with no message; its until is the timer; a receive without one is a Receive Task', () => {
    const dir = project('bpmn', `main:
  steps:
    - approval:
        receive:
          ask: { of: finance, say: Approve this expense?, ${ANSWERS} }
          until: e::v.deadline
          as: decision
    - paid:
        receive: { message: paid }
    - computed:
        receive: { message: [ok, later], ask: { of: finance, say: "e::'Approve ' + v.item" } }
`);
    const { code, said } = build(dir, ['--mode', 'file', '--bpmn']);
    expect({ code, said: code === 0 ? '' : said }).toEqual({ code: 0, said: '' });
    const bpmn = fs.readFileSync(path.join(dir, '.workspace', 'bun', 'flows.bpmn'), 'utf8');
    const users = [...bpmn.matchAll(/<bpmn:userTask [^>]*>/g)].map(match => match[0]);
    expect(users).toEqual([
      '<bpmn:userTask id="node.0.0" name="Approve this expense?">',
      '<bpmn:userTask id="node.0.2" name="ok, later">',
    ]);
    expect(bpmn).toContain('<bpmn:receiveTask id="node.0.1" name="paid" messageRef="message_paid">');
    expect(bpmn).not.toContain('message_approve');
    expect(bpmn).not.toContain('message_ok');
    expect(bpmn).toMatch(/<bpmn:boundaryEvent id="[^"]*_receive-until0" name="until" attachedToRef="node.0.0">/);
  }, 60000);
});

// A flow project that asks, built in full once: its host file run with a stand-in host, and its
// play lists played as fnet play plays them.
const FLOWS = `$play:
  good:
    entry: host
    steps:
      - call: expense
        with: { amount: 120 }
        run: {}
      - includes: { wait: { for: [approve, reject], ask: { of: [finance], form: { properties: { refund: { default: 120 } } } } } }
      - continue: { answer: { name: approve, data: { refund: -0, kind: travel }, by: adaLovelace1 } }
      - returns: { name: approve, data: { refund: 0, kind: travel }, by: adaLovelace1, asked: true }
  wrong:
    entry: host
    steps:
      - call: expense
        with: { amount: 120 }
        run: {}
      # Each of these differs: the player does not take what an Atom would not.
      - continue: { answer: { name: approve, data: { refund: 1 } }, refused: ask.invalid }
      - continue: { answer: { name: approve, data: { refund: 1 } }, refused: run.not_waiting }
      - continue: { answer: { name: approve, data: { refund: "1" } } }
      - continue: { answer: { name: escalate } }
      - continue: { answer: { name: approve, data: { refund: -1 } }, refused: ask.invalid, issues: [{ path: refund, code: maximum }] }
      - continue: { answer: { name: approve }, message: { name: approve } }
      - continue: { message: { name: approve }, refused: ask.invalid }
      - call: plain
        run: {}
      - continue: { answer: { name: paid } }
      - continue: { answer: { name: paid }, refused: run.not_waiting }
      - continue: { answer: { name: paid }, refused: atom.not_found }
  big:
    entry: host
    steps:
      - call: expense
        with: { amount: 120 }
        run: {}
      - continue: { answer: { name: approve, data: { refund: 1, kind: "${'x'.repeat(70000)}" } } }
  asks:
    entry: host
    steps:
${[
  ['{ for: ok, ask: { of: finance, say: "two\\nlines" } }', 'wait: ask.say is what the person is asked: plain text: not empty, with no line break, tab, control or direction character, of 1 to 200 characters'],
  ['{ for: ok, ask: { of: Finance!, say: Ok? } }', 'wait: ask.of is who answers: a role (1 to 64 of a-z 0-9 . _ -, such as finance), or a list of 1 to 16, each once; user:<id> and group:<id> only where an administrator lets the flow name them'],
  ['{ for: ok, ask: { of: "group:group/unauthenticated", say: Ok? } }', 'wait: ask.of is who answers: a role (1 to 64 of a-z 0-9 . _ -, such as finance), or a list of 1 to 16, each once; user:<id> and group:<id> only where an administrator lets the flow name them'],
  ['{ until: "2026-12-20T00:00:00.000Z", ask: { of: finance, say: Ok? } }', 'wait: an ask is answered with a name: give for, or ask.answers (a wait for a time alone asks nobody)'],
  ['{ for: ok, ask: { of: finance, say: Ok?, form: { type: object, properties: { who: { type: object } } } } }', 'wait: ask.form.properties.who has type "object": a field is a string, a number, an integer or a boolean (a form is flat: no object, list or null)'],
  ['{ for: ok, ask: { of: finance, say: Ok?, form: { type: object, properties: { mail: { type: string, format: password } } } } }', 'wait: ask.form.properties.mail has format "password": a format is one of email, uri, date, date-time'],
  ['{ for: ok, ask: { of: finance, say: Ok?, form: { type: object, properties: { n: { type: integer, minimum: 5, default: 2 } } } } }', 'wait: ask.form.properties.n has a default its own field would refuse (minimum)'],
  ['{ for: ok, ask: { of: finance, say: Ok?, form: { type: object, properties: { n: { type: number } }, required: [m] } } }', 'wait: ask.form.required is a list of the names of its fields, each once'],
  ['{ for: ok, ask: { of: finance, say: Ok?, form: { type: object, properties: { n: { type: number } }, additionalProperties: true } } }', 'wait: ask.form takes additionalProperties: false only: an answer never holds a field the form does not have'],
  ['{ for: ok, ask: { of: finance, say: Ok?, answers: [{ name: yes, label: Yes }] } }', 'wait: ask.answers has yes, which the wait is not for (for: ["ok"]): an answer ends the wait with its name'],
  ['{ for: ok, ask: { of: finance, say: Ok?, about: "a/b" } }', 'wait: ask.about is the id of an atom the ask is about: 1 to 255 bytes of text, with no / and no control character'],
  ['{ for: ok, ask: { of: finance, say: Ok?, priority: 1 } }', 'wait: ask takes of, say, form, answers and about, not priority'],
  ['{ for: ok, until: "-000001-01-01T00:00:00.000Z" }', 'wait: until is a time as Date.prototype.toISOString writes it, such as 2026-12-14T12:00:00.000Z'],
].map(([asked, says]) => `      - call: waits
        with: { asked: ${asked} }
        run: {}
      - fails: ${JSON.stringify(says)}`).join('\n')}
      # Explicit undefined is left out, as Atom leaves it out (AS1).
      - call: waits-with-nothing
        run: {}
      - includes: { wait: { for: [ok], ask: { of: [finance], say: Ok? } } }
      # What follows user: is read as Atom reads it, a line separator in it too (AS3).
      - call: waits
        with: { asked: { for: ok, ask: { of: "user:a\\u2028b", say: Ok? } } }
        run: {}
      - includes: { wait: { for: [ok], ask: { of: ["user:a\\u2028b"] } } }

main:
  steps:
    - one:
        return: 1

expense:
  params:
    - amount: 0
  steps:
    - approval:
        receive:
          ask:
            of: finance
            say: Approve this expense?
            form:
              type: object
              properties:
                refund: { type: number, minimum: 0, maximum: 500, default: v::amount }
                kind: { type: string, enum: [travel, meals] }
              required: [refund]
            answers:
              - { name: approve, label: Approve }
              - { name: reject, label: Reject, form: false }
          as: decision
    - done:
        return: v::decision

plain:
  steps:
    - paid:
        receive: { message: paid }

waits:
  params:
    - asked: null
  steps:
    - wait:
        return: e::engine.wait(v.asked)

waits-with-nothing:
  steps:
    - wait:
        return: "e::engine.wait({ for: 'ok', until: undefined, ask: { of: 'finance', say: 'Ok?', form: undefined, about: undefined } })"

shows:
  steps:
    - approval:
        receive:
          ask: { of: finance, say: "e::'Pay with ' + (await engine.secret('payment_key')) + '?'", ${ANSWERS} }
    - done:
        return: 1

asks-with-it:
  steps:
    - read:
        assign:
          - key: e::await engine.secret('payment_key')
    - wait:
        return: "e::engine.wait({ for: 'ok', ask: { of: 'finance', say: 'Ok?', form: { type: 'object', properties: { k: { type: 'string', default: v.key } } } } })"
`;

let built;
beforeAll(() => {
  const dir = project('runs', FLOWS, '  host: true\nsecrets:\n  payment_key:\n    description: The key the payment provider gave us\n');
  // features: host: true sits under features, beside runtime.
  fs.writeFileSync(path.join(dir, 'fnet.yml'), fs.readFileSync(path.join(dir, 'fnet.yml'), 'utf8').replace('  host: true\nsecrets:', 'secrets:').replace('    type: bun\n', '    type: bun\n  host: true\n'));
  const result = build(dir, ['--mode', 'build']);
  if (result.code !== 0) throw new Error(result.said);
  built = path.join(dir, '.workspace', 'bun');
}, 300000);

function play(list) {
  const run = Bun.spawnSync(['bun', path.join(built, 'play', 'index.js'), list], { cwd: built, env: ENV, stdout: 'pipe', stderr: 'pipe' });
  return { code: run.exitCode, lines: run.stdout.toString().split('\n').filter(line => /^(ok|DIFFERS|        |All steps|\d+ step)/.test(line)) };
}

// Runs a script with the host file in a child process; prints JSON lines.
function run(script) {
  const file = path.join(ROOT, `script-${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(file, `const { default: Host } = await import(${JSON.stringify(path.join(built, 'dist', 'host', 'esm', 'index.js'))});
const out = async (f) => { try { console.log(JSON.stringify({ value: await f() })); } catch (error) { console.log(JSON.stringify({ error: error.message })); } };
${script}`);
  const child = Bun.spawnSync(['bun', file], { cwd: ROOT, env: ENV, stdout: 'pipe', stderr: 'pipe' });
  if (child.exitCode !== 0) throw new Error(child.stderr.toString());
  return child.stdout.toString().trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

describe('a run that asks', () => {
  test('the host is asked to wait with the ask as it is written, the form\'s default given, and no for', () => {
    const [said] = run(`await out(() => new Host({ wait: (asked) => ({ asked }), run: { id: 'r', key: 'k', leg: 1, again: 0 } }).flow('expense').run({ amount: 80 }));`);
    const { asked } = said.value;
    expect(Object.keys(asked)).toEqual(['ask', 'keep']);
    expect(asked.ask).toEqual({
      of: 'finance',
      say: 'Approve this expense?',
      form: { type: 'object', properties: { refund: { type: 'number', minimum: 0, maximum: 500, default: 80 }, kind: { type: 'string', enum: ['travel', 'meals'] } }, required: ['refund'] },
      answers: [{ name: 'approve', label: 'Approve' }, { name: 'reject', label: 'Reject', form: false }],
    });
  }, 60000);

  test('the next leg gets the answer in as:, as the host gives it', () => {
    const [said] = run(`const kept = await new Host({ wait: (asked) => ({ asked }), run: { id: 'r', key: 'k', leg: 1, again: 0 } }).flow('expense').run({ amount: 80 });
await out(() => new Host({ wait: () => {}, run: { id: 'r', key: 'k', leg: 2, again: 0, kept: kept.asked.keep, message: { name: 'reject', by: 'adaLovelace1', asked: true } } }).flow('expense').run({ amount: 80 }));`);
    expect(said).toEqual({ value: { name: 'reject', by: 'adaLovelace1', asked: true } });
  }, 60000);

  test('a secret read in this leg is never shown in an ask: by a receive: step, or by engine.wait', () => {
    const said = run(`const secret = async () => 'sk-test-abcdef123456';
const host = () => new Host({ secret, wait: (asked) => ({ wait: asked }), run: { id: 'r', key: 'k', leg: 1, again: 0 } });
await out(() => host().flow('shows').run({}));
await out(() => host().flow('asks-with-it').run({}));`);
    expect(said[0].error).toBe('receive: step /shows/approval of the flow shows would show the value of the secret payment_key to a person (at ask.say). An ask is shown to whoever answers it: a secret is never in its say, form (its defaults among it), answers or about.');
    expect(said[1].error).toBe('engine.wait: ask holds the value of the secret payment_key (at ask.form.properties.k.default), read in this leg. An ask is shown to whoever answers it: a secret is never in its say, form (its defaults among it), answers or about.');
  }, 60000);

  test('the guard looks at the whole ask, and lets one without the secret go', () => {
    const reader = path.join(built, 'src', 'default', 'secrets.js');
    const said = run(`const { Secrets } = await import(${JSON.stringify(reader)});
const secrets = new Secrets(async () => 'sk-live-SECRET-1234');
const key = await secrets.read('payment_key');
const place = { $flownet: { flow: 'f', step: '/f/w', variables: {} } };
const tries = [
  ['say', () => secrets.guardWait({ for: 'ok', keep: place, ask: { of: 'finance', say: 'Use ' + key + '?' } })],
  ['label', () => secrets.guardWait({ for: 'ok', keep: place, ask: { of: 'finance', say: 'Ok?', answers: [{ name: 'ok', label: key }] } })],
  ['about', () => secrets.guardWait({ for: 'ok', ask: { of: 'finance', say: 'Ok?', about: key } })],
  ['none', () => secrets.guardWait({ for: 'ok', keep: place, ask: { of: 'finance', say: 'Ok?' } }) ?? 'not refused'],
  ['default', () => secrets.guardWait({ for: 'ok', ask: { of: 'finance', say: 'Ok?', form: { type: 'object', properties: { token: { type: 'string', default: key } } } } })],
  ['choice', () => secrets.guardWait({ for: 'ok', ask: { of: 'finance', say: 'Ok?', form: { type: 'object', properties: { pick: { type: 'string', oneOf: [{ const: key, title: 'A' }] } } } } })],
];
// The words of the schema are not what a person is shown: a secret that is one of them is not found there.
const short = new Secrets(async () => 'ring');
await short.read('payment_key');
tries.push(['toJSON', () => secrets.guardWait({ for: 'ok', ask: { toJSON: () => ({ of: 'finance', say: 'Use ' + key + '?' }) } })]);
tries.push(['answers not a list', () => secrets.guardWait({ for: 'ok', ask: { of: 'finance', say: 'Ok?', answers: key } })]);
tries.push(['schema words', () => short.guardWait({ for: 'ok', keep: place, ask: { of: 'finance', say: 'Your name?', form: { type: 'object', properties: { who: { type: 'string', minLength: 1 } }, required: ['who'] } } }) ?? 'not refused']);
for (const [label, f] of tries) await out(async () => { try { return label + ': ' + f(); } catch (error) { return label + ': ' + error.message; } });`);
    expect(said.map(one => one.value)).toEqual([
      'say: receive: step /f/w of the flow f would show the value of the secret payment_key to a person (at ask.say). An ask is shown to whoever answers it: a secret is never in its say, form (its defaults among it), answers or about.',
      'label: receive: step /f/w of the flow f would show the value of the secret payment_key to a person (at ask.answers[0].label). An ask is shown to whoever answers it: a secret is never in its say, form (its defaults among it), answers or about.',
      'about: engine.wait: ask holds the value of the secret payment_key (at ask.about), read in this leg. An ask is shown to whoever answers it: a secret is never in its say, form (its defaults among it), answers or about.',
      'none: not refused',
      'default: engine.wait: ask holds the value of the secret payment_key (at ask.form.properties.token.default), read in this leg. An ask is shown to whoever answers it: a secret is never in its say, form (its defaults among it), answers or about.',
      'choice: engine.wait: ask holds the value of the secret payment_key (at ask.form.properties.pick.oneOf[0].const), read in this leg. An ask is shown to whoever answers it: a secret is never in its say, form (its defaults among it), answers or about.',
      'toJSON: engine.wait: ask holds the value of the secret payment_key (at ask.say), read in this leg. An ask is shown to whoever answers it: a secret is never in its say, form (its defaults among it), answers or about.',
      'answers not a list: engine.wait: ask holds the value of the secret payment_key (at ask.answers), read in this leg. An ask is shown to whoever answers it: a secret is never in its say, form (its defaults among it), answers or about.',
      'schema words: not refused',
    ]);
  }, 60000);
});

describe('the player stands in for an Atom', () => {
  test('a person answers: the data passes the form (-0 is 0), and the next leg gets { name, data, by, asked: true }', () => {
    const { code, lines } = play('good');
    expect(lines.at(-1)).toBe('All steps as written');
    expect(code).toBe(0);
  }, 60000);

  test('the data of an answer is 64 KiB at most, as an Atom takes it', () => {
    const { code, lines } = play('big');
    expect(code).toBe(1);
    expect(lines.at(-2)).toBe('        an Atom answers 400 input.invalid: the data of an answer is 64 KiB at most, written as JSON');
  }, 60000);

  test('what an Atom would not take differs', () => {
    const { code, lines } = play('wrong');
    expect(code).toBe(1);
    expect(lines.filter(line => !line.startsWith('ok'))).toEqual([
      'DIFFERS continue: {"answer":{"name":"approve","data":{"refund":1}},"refused":"ask.invalid"}',
      '        the form takes the data, and a leg would begin (no leg was begun)',
      'DIFFERS continue: {"answer":{"name":"approve","data":{"refund":1}},"refused":"run.not_waiting"}',
      '        the ask takes ["approve","reject"]: it takes approve, and a leg would begin (no leg was begun)',
      'DIFFERS continue: {"answer":{"name":"approve","data":{"refund":"1"}}}',
      '        an Atom answers 422 ask.invalid with the issues [{"path":"refund","code":"type"}] (say refused: ask.invalid where that is expected)',
      'DIFFERS continue: {"answer":{"name":"escalate"}}',
      '        the ask takes ["approve","reject"]: an Atom answers escalate with 409 run.not_waiting (say refused: run.not_waiting where that is expected)',
      'DIFFERS continue: {"answer":{"name":"approve","data":{"refund":-1}},"refused":"ask.invalid","issues":[{"path":"refund","code":"maximum"}]}',
      '        an Atom answers 422 ask.invalid with the issues [{"path":"refund","code":"minimum"}]',
      'DIFFERS continue: {"answer":{"name":"approve"},"message":{"name":"approve"}}',
      '        continue: says a message or an answer, not both',
      'DIFFERS continue: {"message":{"name":"approve"},"refused":"ask.invalid"}',
      '        continue: refused: is run.not_waiting, next to a message or an answer the wait does not take; ask.invalid, next to an answer whose data the form refuses; or atom.not_found, next to an answer to a wait that asks nobody',
      'DIFFERS continue: {"answer":{"name":"paid"}}',
      '        the wait asks nobody: an Atom answers an answer with 404 atom.not_found (say refused: atom.not_found where that is expected), and only a message ends it (continue: { message })',
      'DIFFERS continue: {"answer":{"name":"paid"},"refused":"run.not_waiting"}',
      '        the wait asks nobody: an Atom answers an answer with 404 atom.not_found (say refused: atom.not_found where that is expected), and only a message ends it (continue: { message })',
      '9 step(s) differ',
    ]);
  }, 60000);

  test('an ask is checked as Atom\'s wait() checks it (AS1, AS2), and explicit undefined is left out', () => {
    const { code, lines } = play('asks');
    expect(lines.filter(line => !line.startsWith('ok'))).toEqual(['All steps as written']);
    expect(code).toBe(0);
  }, 60000);
});
