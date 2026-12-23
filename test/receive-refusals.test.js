import { test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// What the build refuses of receive: (fnetai/cli#212), and two flows it builds. Each case is a
// flow project of its own, in a folder of the temporary directory, built as files only
// (fnet build --mode file) with this checkout's CLI, from source. A refused build ends with exit
// 1 and says why; nothing is fetched. The formatter of a build that goes through is the one this
// checkout installed (node_modules/.bin first in PATH), and HOME is the case's folder, so that
// nothing outside the repository is read.

const REPO = path.resolve(import.meta.dir, '..');
const CLI = path.join(REPO, 'src', 'fnet-cli', 'index.js');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-receive-'));
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

function build(name, flows) {
  const dir = path.join(ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'fnet.yml'), `name: rcv-${name}\nfeatures:\n  runtime:\n    type: bun\nflows: g::file://./flows.yml\n`);
  fs.writeFileSync(path.join(dir, 'flows.yml'), flows);
  const run = Bun.spawnSync(['bun', CLI, 'build', '--mode', 'file'], {
    cwd: dir,
    env: { ...process.env, HOME: dir, PATH: `${path.join(REPO, 'node_modules', '.bin')}${path.delimiter}${process.env.PATH}` },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { code: run.exitCode, said: `${run.stdout.toString()}\n${run.stderr.toString()}` };
}

const OUTSIDE = 'A run waits for a message only at a step of the flow itself';
const BESIDE = 'beside receive:. The step waits, and the next leg goes on at the step after it';
const NAMES = 'message is a name, or a list of one to eight names, each once; a name is 1 to 64 of a-z 0-9 . _ -';

const refused = [
  ['inside a for', `main:
  steps:
    - loop:
        for:
          in: e::[1, 2]
          as: n
          steps:
            - paid:
                receive: { message: paid }
`, ['Step /main/loop/paid has receive:, inside the body of a for (/main/loop)', OUTSIDE]],
  ['inside a parallel', `main:
  steps:
    - both:
        parallel:
          - one:
              receive: { message: paid }
          - two:
              return: 1
`, ['Step /main/both/one has receive:, inside a branch of a parallel (/main/both)', OUTSIDE]],
  ['inside a try', `main:
  steps:
    - guarded:
        try:
          receive: { message: paid }
        except:
          return: failed
`, ['Step /main/guarded/try has receive:, inside a try or an except (/main/guarded)', OUTSIDE]],
  ['with onerror (a try)', `main:
  steps:
    - paid:
        receive: { message: paid }
        onerror: done
    - done:
        return: 1
`, ['Step /main/paid/try has receive:, inside a try or an except (/main/paid)', OUTSIDE]],
  ['with retry', `main:
  steps:
    - paid:
        retry: 3
        receive: { message: paid }
`, ['Step /main/paid has retry ' + BESIDE]],
  ['inside a branch of an if', `main:
  steps:
    - check:
        if::e::true:
          receive: { message: paid }
`, ['Step /main/check/then has receive:, inside a branch of a switch or an if (/main/check)', OUTSIDE]],
  ['inside a steps group', `main:
  steps:
    - group:
        steps:
          - paid:
              receive: { message: paid }
`, ['Step /main/group/paid has receive:, inside a steps group (/main/group)', OUTSIDE]],
  ['inside a branch of a switch', `main:
  steps:
    - pick:
        switch:
          - condition: e::true
            receive: { message: paid }
          - default:
              return: 1
`, ['Step /main/pick/case-1 has receive:, inside a branch of a switch or an if (/main/pick)', OUTSIDE]],
  ['inside a function of modules', `main:
  steps:
    - fns:
        modules:
          - wait-pay:
              export: pay
              receive: { message: paid }
        return: 1
`, ['Step /main/fns/wait-pay has receive:, inside a function of modules (/main/fns)', OUTSIDE]],
  ['a flow that receives, called', `main:
  steps:
    - run-order:
        call: order
order:
  steps:
    - paid:
        receive: { message: paid }
`, ['Step /main/run-order calls the flow order, which waits for a message (receive: at step /order/paid)', 'never called by another flow']],
  ['a name with capitals and !', `main:
  steps:
    - paid:
        receive: { message: Paid! }
`, ['Step /main/paid has receive: message: "Paid!"', NAMES]],
  ['nine names', `main:
  steps:
    - paid:
        receive: { message: [a, b, c, d, e, f, g, h, i] }
`, [NAMES]],
  ['a name twice', `main:
  steps:
    - paid:
        receive: { message: [paid, paid] }
`, ['receive: message: ["paid","paid"]', NAMES]],
  ['a name of 65', `main:
  steps:
    - paid:
        receive: { message: ${'a'.repeat(65)} }
`, [NAMES]],
  ['neither message nor until', `main:
  steps:
    - paid:
        receive: { as: payment }
`, ['Step /main/paid has receive: with neither message nor until']],
  ['assign beside it', `main:
  steps:
    - paid:
        receive: { message: paid }
        assign:
          - x: 1
`, ['Step /main/paid has assign ' + BESIDE]],
  ['call beside it', `main:
  steps:
    - paid:
        call: tidy
        receive: { message: paid }
`, ['Step /main/paid has call ' + BESIDE]],
  ['a key it does not take', `main:
  steps:
    - paid:
        receive: { message: paid, timeout: 5 }
`, ['Step /main/paid has receive: with timeout. receive: takes message, until, tell, ask, as.']],
  ['a name in place of a map', `main:
  steps:
    - paid:
        receive: paid
`, ['Step /main/paid has receive: "paid". receive: takes message, until, tell, ask, as: write receive: { message: paid }.']],
  ['as: an expression', `main:
  steps:
    - paid:
        receive: { message: paid, as: "v::x" }
`, ['Step /main/paid has receive: as: "v::x". as names the variable that gets the message']],
  ['two steps of one name', `main:
  steps:
    - r:
        receive: { message: a }
    - x:
        assign:
          - x: 1
    - r:
        receive: { message: b }
`, ['The flow main has two steps named r, and a step that receives (/main/r)', 'give each step of the flow a name of its own']],
  ...[
    ['an if branch', `    - pick:
        if::e::true:
          modules:
            add:
              export: plus
              return: e::args[0] + args[1]
          assign:
            - picked: true
`, '/main/pick/then/add', '/main/pick'],
    ['a try', `    - t:
        try:
          modules:
            add:
              export: plus
              return: e::args[0] + args[1]
          assign:
            - tried: true
        except:
          assign:
            - err: true
`, '/main/t/try/add', '/main/t'],
    ['a steps group', `    - g:
        steps:
          - d:
              modules:
                add:
                  export: plus
                  return: e::args[0] + args[1]
              assign:
                - x: 1
`, '/main/g/d/add', '/main/g'],
  ].map(([where, step, from, inside]) => [`a function exported inside ${where} before it`, `main:
  steps:
${step}    - r:
        receive: { message: go }
    - use:
        return: e::await m::plus(2, 3)
`, [`Step ${from} exports the function plus from inside step ${inside}, before the step that receives (/main/r)`, 'move the modules to a step of the flow before /main/r']]),
  ['a function name exported twice before it', `main:
  steps:
    - adef:
        modules:
          f:
            export: f
            return: A
    - bdef:
        modules:
          f:
            export: f
            return: B
    - r:
        receive: { message: go }
    - out:
        return: e::await m::f()
`, ['Steps /main/adef and /main/bdef both export the function f before the step that receives (/main/r)', 'before a receive, a function name is exported once']],
  ...['__proto__', 'constructor', 'prototype', '$params', '$flownet'].map(as => [`as: ${as}`, `main:
  steps:
    - paid:
        receive: { message: paid, as: "${as}" }
`, [`Step /main/paid has receive: as: "${as}".`, 'not __proto__, constructor, prototype, nor one that starts with $']]),
];

for (const [name, flows, says] of refused) {
  test(`receive: refused, ${name}`, () => {
    const { code, said } = build(name.replace(/[^a-z0-9]+/gi, '-'), flows);
    expect(code).toBe(1);
    for (const part of says) expect(said).toContain(part);
  }, 60000);
}

const built = [
  ['names, an until, as and next', `main:
  steps:
    - paid:
        receive: { message: [paid, cancelled], until: e::v.deadline, tell: { run: e::engine.thisRun.id }, as: payment }
        next: done
    - skipped:
        return: 0
    - done:
        return: v::payment
`],
  ['names given by an expression', `main:
  params:
    - names: [paid]
  steps:
    - paid:
        receive: { message: e::v.names }
`],
  // new: with import: makes an object, and call: names a method of it, not the flow of that name.
  ['new: with call: a method named as a flow that receives', `main:
  steps:
    - make:
        new: []
        import: npm:dayjs
        call: order
    - one:
        return: 1
order:
  steps:
    - paid:
        receive: { message: paid }
`, 'B_1_subworkflow.js', 'B_1_0_receive.js'],
  // A step of the flow before the receive that exports a function: the next leg defines it
  // again, and nothing else of the step runs, not even its sleep.
  ['a function exported by a step before it', `main:
  steps:
    - define:
        modules:
          add:
            export: plus
            return: e::args[0] + args[1]
        assign:
          - count: 1
        sleep: 2000
    - r:
        receive: { message: go }
    - use:
        return: e::await m::plus(2, 3)
`, 'B_0_workflow.js', 'B_0_1_receive.js', (dir) => {
    const step = fs.readFileSync(path.join(ROOT, dir, '.workspace', 'bun', 'src', 'default', 'blocks', 'B_0_0_modules.js'), 'utf8');
    const stop = step.indexOf('_this.context?.definesOnly === true');
    expect(stop).toBeGreaterThan(-1);
    expect(stop).toBeLessThan(step.indexOf('await sleep('));
    expect(stop).toBeLessThan(step.indexOf('engine?.step?.('));
  }],
];

for (const [name, flows, flowFile = 'B_0_workflow.js', receiveFile = 'B_0_0_receive.js', more] of built) {
  test(`receive: built, ${name}`, () => {
    const dir = name.replace(/[^a-z0-9]+/gi, '-');
    const { code, said } = build(dir, flows);
    expect({ code, said: code === 0 ? '' : said }).toEqual({ code: 0, said: '' });
    // The flow keeps its place: the table of the steps that receive is in its code.
    const flow = fs.readFileSync(path.join(ROOT, dir, '.workspace', 'bun', 'src', 'default', flowFile), 'utf8');
    expect(flow).toContain('const RECEIVES = new Map(');
    expect(fs.existsSync(path.join(ROOT, dir, '.workspace', 'bun', 'src', 'default', 'blocks', receiveFile))).toBe(true);
    more?.(dir);
  }, 60000);
}
