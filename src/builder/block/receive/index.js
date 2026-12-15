import cloneDeep from 'lodash.clonedeep';
import { stepPath } from '../../common/report.js';

// RECEIVE: BPMN's Receive Task. The run waits here for a message (or a time), in a host that
// keeps runs that wait (an Atom: its contract the-runs-that-wait.md). The step makes the leg
// return engine.wait({ for, until, tell, keep }), and keeps in keep the place to go on at and
// the variables of the flow; the next leg of the flow begins at the step after this one
// (workflow.js.njk). fnetai/cli#212.
//
//   receive:
//     message: paid            a name or a list of 1 to 8 (Atom's for)
//     until: e::v.deadline     a Date, or a time as toISOString writes it (Atom's until)
//     tell: { ... }            what the first leg's request is answered with (Atom's tell)
//     ask: { of, say, ... }    a person is asked to answer (Atom's ask, the-asks.md AS1): the
//                              step is then BPMN's User Task. fnetai/cli#218.
//     as: payment              the variable that gets the message, { name, data }; a person's
//                              answer is { name, data, by, asked: true }; null when until
//                              ended the wait
//
// wait: keeps its meaning: a signal inside one process.

// A name of a message, as an Atom takes one (RN2).
const NAME = /^[a-z0-9._-]{1,64}$/;
// What receive: takes.
const KEYS = ['message', 'until', 'tell', 'ask', 'as'];
// What the step may have beside receive:. Anything that does work (assign, output, return,
// print, wait, signal, retry, call ...) would run in one leg and be read in another, so it is
// written as a step of its own.
const BESIDE = ['receive', 'next', 'enabled', 'title', 'description', 'label', 'dynamic'];
// Names as: cannot take.
const RESERVED = ['__proto__', 'constructor', 'prototype'];
// A value written as an expression (e::, v:: ...), not as it is.
const isExpression = (value) => typeof value === 'string' && /^[a-z]+::/.test(value);

// Where a step is that is not a step of a flow itself, in words.
const KINDS = {
  for: 'the body of a for',
  parallel: 'a branch of a parallel',
  tryexcept: 'a try or an except',
  retry: 'a retry',
  schedule: 'a schedule',
  if: 'a branch of an if',
  switch: 'a branch of a switch or an if',
  steps: 'a steps group',
  modules: 'a function of modules',
};

async function hits({ node }) {
  // A step: a flow is never one (a key receive: of a flow is not read).
  if (node.type === 'workflow' || node.type === 'subworkflow') return false;
  return node.definition.hasOwnProperty('receive');
}

async function init({ node }) {
  node.type = 'receive';
  const where = stepPath(node);
  const parent = node.parent;

  // Only a step of the flow itself: below it, the place is a closure (a round of a for, a branch
  // that runs beside others, the try around it) that cannot be kept between legs.
  if (parent?.type !== 'workflow' && parent?.type !== 'subworkflow') {
    const kind = node.module === true ? 'a function of modules' : (KINDS[parent?.type] || `a ${parent?.type} step`);
    throw new Error(`Step ${where} has receive:, inside ${kind} (${stepPath(parent)}). A run waits for a message only at a step of the flow itself: the next leg begins at the step after it, and the place inside another step (a round, a branch, a try) cannot be kept between legs. Make it a step of the flow.`);
  }

  const receive = node.definition.receive;
  if (receive === null || typeof receive !== 'object' || Array.isArray(receive))
    throw new Error(`Step ${where} has receive: ${JSON.stringify(receive)}. receive: takes ${KEYS.join(', ')}: write receive: { message: paid }.`);

  const other = Object.keys(receive).filter(key => !KEYS.includes(key));
  if (other.length > 0)
    throw new Error(`Step ${where} has receive: with ${other.join(', ')}. receive: takes ${KEYS.join(', ')}.`);

  const beside = Object.keys(node.definition).filter(key => !BESIDE.includes(key));
  if (beside.length > 0)
    throw new Error(`Step ${where} has ${beside.join(', ')} beside receive:. The step waits, and the next leg goes on at the step after it: write what it does as a step of its own, before or after it. Beside receive: a step takes next: and enabled:.`);

  const { message, until, ask, as } = receive;
  // An ask may stand for message: its answers end the wait as a message does (Atom takes for
  // from them, AS1); checkAsk below refuses one that has neither.
  if (message === undefined && until === undefined && ask === undefined)
    throw new Error(`Step ${where} has receive: with neither message nor until. Say the message that ends the wait, a time when it ends by itself, or both.`);

  // The names, where they are written as they are; an expression is asked when the step runs.
  if (message !== undefined && !isExpression(message)) {
    const names = Array.isArray(message) ? message : [message];
    const written = names.filter(name => !isExpression(name));
    const wrong = written.filter(name => typeof name !== 'string' || !NAME.test(name));
    if (names.length < 1 || names.length > 8 || wrong.length > 0 || new Set(written).size !== written.length)
      throw new Error(`Step ${where} has receive: message: ${JSON.stringify(message)}. message is a name, or a list of one to eight names, each once; a name is 1 to 64 of a-z 0-9 . _ -, as an Atom takes it.`);
  }

  // An ask: its shape, and that a person can end the wait (message:, or its answers).
  if (ask !== undefined) checkAsk(where, ask, message);

  // A name of a variable: not one of the object's own (__proto__, constructor, prototype), and
  // not one that starts with $ ($params, $flownet are the engine's).
  if (as !== undefined && (typeof as !== 'string' || !/^[A-Za-z_][\w$]*$/.test(as) || RESERVED.includes(as)))
    throw new Error(`Step ${where} has receive: as: ${JSON.stringify(as)}. as names the variable that gets the message (a name such as payment, written as it is; not ${RESERVED.join(', ')}, nor one that starts with $).`);

  node.resolve = resolve;
}

// What an ask has: of, say, form, answers and about (Atom's AS1).
const ASK_KEYS = ['of', 'say', 'form', 'answers', 'about'];
// What one of its answers has.
const ANSWER_KEYS = ['name', 'label', 'form'];
const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// ASK (fnetai/cli#218): what is written as it is, as Atom's wait() takes it (the-asks.md AS1).
// Only the shape: what a person is shown (say, a label, the form's schema) and who may answer
// (of) are checked when the step runs, by the wait (Atom's, or the player's that stands in for
// it), which has the whole of AS1 and AS2.
function checkAsk(where, ask, message) {
  if (isExpression(ask)) return;
  const shape = 'ask: { of, say, form, answers, about }: of the role (or roles) that answers, say what the person is asked, form the fields they fill in, answers the buttons they choose from';
  if (!isMap(ask))
    throw new Error(`Step ${where} has receive: ask: ${JSON.stringify(ask)}. receive: takes ${shape}.`);
  const other = Object.keys(ask).filter(key => !ASK_KEYS.includes(key));
  if (other.length > 0)
    throw new Error(`Step ${where} has receive: ask: with ${other.join(', ')}. An ask takes ${ASK_KEYS.join(', ')}, as an Atom takes it.`);
  const missing = ['of', 'say'].filter(key => ask[key] === undefined);
  if (missing.length > 0)
    throw new Error(`Step ${where} has receive: ask: without ${missing.join(' and ')}. An ask says who answers it (of: a role, such as finance) and what the person is asked (say:).`);
  // An until alone ends the wait by the time: nobody could answer it.
  if (message === undefined && ask.answers === undefined)
    throw new Error(`Step ${where} has receive: ask: with neither message nor answers. A person ends the wait by an answer: say the answers (ask: answers: [{ name: approve, label: Approve }]), or the message names they answer with (message:).`);

  const { answers, form } = ask;
  if (answers === undefined || isExpression(answers)) return;
  const said = `Step ${where} has receive: ask: answers: ${JSON.stringify(answers)}.`;
  const rule = 'answers is a list of one to eight answers, each { name, label } and, where the ask has a form, form: false for one that takes no form (a reject)';
  if (!Array.isArray(answers) || answers.length < 1 || answers.length > 8)
    throw new Error(`${said} ${rule}.`);
  const names = [];
  for (const answer of answers) {
    if (isExpression(answer)) continue;
    if (!isMap(answer))
      throw new Error(`${said} ${rule}.`);
    const more = Object.keys(answer).filter(key => !ANSWER_KEYS.includes(key));
    if (more.length > 0)
      throw new Error(`${said} An answer takes ${ANSWER_KEYS.join(', ')}, not ${more.join(', ')}.`);
    if (answer.name === undefined || answer.label === undefined)
      throw new Error(`${said} Each answer has a name (the message it ends the wait with) and a label (the words of its button).`);
    if (!isExpression(answer.name)) {
      if (typeof answer.name !== 'string' || !NAME.test(answer.name))
        throw new Error(`${said} The name of an answer is the name of the message it ends the wait with: 1 to 64 of a-z 0-9 . _ -, as an Atom takes it.`);
      if (names.includes(answer.name))
        throw new Error(`${said} Two answers are named ${answer.name}: each answer has a name of its own.`);
      names.push(answer.name);
    }
    if (answer.form !== undefined && !isExpression(answer.form)) {
      if (answer.form !== false)
        throw new Error(`${said} form: on an answer is only false: that answer takes no form (a reject needs no fields filled in).`);
      if (form === undefined)
        throw new Error(`${said} form: false on an answer leaves out the form of the ask, and this ask has none.`);
    }
  }

  // Every answer ends the wait with one of the names it waits for (Atom's AS1).
  if (message === undefined || isExpression(message)) return;
  const waited = Array.isArray(message) ? message : [message];
  if (waited.some(isExpression)) return;
  const outside = names.filter(name => !waited.includes(name));
  if (outside.length > 0)
    throw new Error(`${said} The answer ${outside.join(', ')} is not one of the names the step waits for (message: ${JSON.stringify(message)}). An answer ends the wait with its name: name it in message:, or leave message: out (the answers are then what the step waits for).`);
}

async function resolve({ node, transformExpression, resolveNextBlock }) {
  node.context.transform = node.context.transform || cloneDeep(node.definition);
  const transform = node.context.transform;
  const receive = transform.receive;

  // The parts as code; the ones not said stay undefined.
  transform.receiveFor = receive.message === undefined ? undefined : await transformExpression(receive.message);
  transform.receiveUntil = receive.until === undefined ? undefined : await transformExpression(receive.until);
  transform.receiveTell = receive.tell === undefined ? undefined : await transformExpression(receive.tell);
  transform.receiveAsk = receive.ask === undefined ? undefined : await transformExpression(receive.ask);
  transform.receiveAs = receive.as;

  // Where the next leg goes on: the step after this one (or the one next: names), or nowhere.
  resolveNextBlock({ node });
}

export default {
  hits,
  init,
  resolve
};
