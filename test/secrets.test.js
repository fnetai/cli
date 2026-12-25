import { test, expect, afterAll, beforeAll, describe } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// secrets: in the project file (fnetai/cli#215). What the build refuses of it, that a project
// without it is built without any of it, and, built in full, the order a run reads a secret in
// and the guards on what it read. Each project is a folder of the temporary directory, built
// with this checkout's CLI from source. HOME is a folder of the temporary directory too, so that
// nothing outside it is read: no ~/.fnet, no .fnet of a folder above the repository. Bun's cache
// of packages is the one of the machine, so that a full build does not fetch them again.

const REPO = path.resolve(import.meta.dir, '..');
const FNET = path.join(REPO, 'src', 'fnet-cli', 'index.js');
const FNODE = path.join(REPO, 'src', 'fnode-cli', 'index.js');
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-secrets-')));
const HOME = path.join(ROOT, 'home');
fs.mkdirSync(HOME, { recursive: true });
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const CACHE = process.env.BUN_INSTALL_CACHE_DIR || path.join(os.homedir(), '.bun', 'install', 'cache');
const ENV = { ...process.env, HOME, BUN_INSTALL_CACHE_DIR: CACHE, PATH: `${path.join(REPO, 'node_modules', '.bin')}${path.delimiter}${process.env.PATH}` };
for (const name of ['PAYMENT_KEY', 'MAIL_PASSWORD']) delete ENV[name];

const SECRETS = `secrets:
  payment_key:
    description: The key the payment provider gave us
  mail_password:
    description: For the outgoing mail account
`;

function project(name, { kind = 'fnet', file = '', flows, source } = {}) {
  const dir = path.join(ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  if (kind === 'fnet') {
    fs.writeFileSync(path.join(dir, 'fnet.yml'), `name: sec-${name}\nfeatures:\n  runtime:\n    type: bun\n${file}flows: g::file://./flows.yml\n`);
    fs.writeFileSync(path.join(dir, 'flows.yml'), flows ?? 'main:\n  steps:\n    - one:\n        return: 1\n');
  } else {
    fs.writeFileSync(path.join(dir, 'fnode.yml'), `name: sec-${name}\nfeatures:\n  runtime:\n    type: bun\n${file}`);
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'index.js'), source ?? 'export default async (input) => input;\n');
  }
  return dir;
}

function build(dir, { kind = 'fnet', mode = 'file' } = {}) {
  const run = Bun.spawnSync(['bun', kind === 'fnet' ? FNET : FNODE, 'build', '--mode', mode], { cwd: dir, env: ENV, stdout: 'pipe', stderr: 'pipe' });
  return { code: run.exitCode, said: `${run.stdout.toString()}\n${run.stderr.toString()}` };
}

describe('the build refuses', () => {
  const refused = [
    ['a list', 'secrets: [payment_key]\n', {}, ['secrets: in the project file is ["payment_key"], and it is a map of the secrets the project needs.']],
    ['an empty secrets:', 'secrets:\n', {}, ['secrets: in the project file is empty']],
    ['a name with capitals and a dash', 'secrets:\n  Payment-Key:\n    description: x\n', {}, ['names the secret "Payment-Key". A name is 1 to 64 of a-z 0-9 _, beginning with a letter']],
    ['a name that begins with a digit', 'secrets:\n  1key:\n    description: x\n', {}, ['names the secret "1key"']],
    [`a name of 65`, `secrets:\n  ${'a'.repeat(65)}:\n    description: x\n`, {}, ['A name is 1 to 64']],
    ['a description as the value', 'secrets:\n  payment_key: The key\n', {}, ['secrets: payment_key in the project file is "The key", and it is a map that says what the secret is for.']],
    ['a value beside the description', 'secrets:\n  payment_key:\n    description: x\n    value: sk_live\n', {}, ['secrets: payment_key in the project file says value. A secret says description: alone']],
    ['no description', 'secrets:\n  payment_key: {}\n', {}, ['secrets: payment_key in the project file has no description.']],
    ['a read of an undeclared name', SECRETS, { flows: "main:\n  steps:\n    - read:\n        return: e::await engine.secret('payment_kye')\n" }, ['A step reads the secret payment_kye, which is not declared in secrets: of the project file (declared: payment_key, mail_password).']],
    ['a read without secrets:', '', { flows: "main:\n  steps:\n    - read:\n        return: e::await engine.secret('payment_key')\n" }, ['A step reads engine.secret(...), and the project file declares no secrets:.']],
    ['a play list that gives a stand-in as a number', SECRETS, { flows: "$play:\n  entry: library\n  secrets: { payment_key: 4242 }\n  steps:\n    - returns: 1\nmain:\n  steps:\n    - one:\n        return: 1\n" }, ['The play list play gives the secret payment_key as number: a stand-in value is text. Quote it: payment_key: "...".']],
    ['a play list that gives an undeclared name', SECRETS, { flows: "$play:\n  entry: library\n  secrets: { other_key: x }\n  steps:\n    - returns: 1\nmain:\n  steps:\n    - one:\n        return: 1\n" }, ['The play list play gives the secret other_key, which is not declared in secrets: of the project file']],
    ['a play list that gives secrets without secrets:', '', { flows: "$play:\n  entry: library\n  secrets: { payment_key: x }\n  steps:\n    - returns: 1\nmain:\n  steps:\n    - one:\n        return: 1\n" }, ['The play list play gives secrets:, and the project file declares none']],
    ['the removed node runtime', SECRETS.replace('secrets:', 'secrets:'), { runtime: 'node' }, ["Unsupported runtime type 'node'. Supported: bun, rust.", "Run 'fnet migrate' to move the project to bun."]],
  ];
  for (const [name, file, more, says] of refused) {
    test(name, () => {
      const dir = project(`refused-${name.replace(/[^a-z0-9]+/gi, '-')}`, { file, flows: more.flows });
      if (more.runtime) fs.writeFileSync(path.join(dir, 'fnet.yml'), fs.readFileSync(path.join(dir, 'fnet.yml'), 'utf8').replace('type: bun', `type: ${more.runtime}`));
      const { code, said } = build(dir);
      expect(code).toBe(1);
      for (const part of says) expect(said).toContain(part);
    }, 60000);
  }

  test('a node with a name that breaks the rule', () => {
    const dir = project('refused-node', { kind: 'fnode', file: 'secrets:\n  PaymentKey:\n    description: x\n' });
    const { code, said } = build(dir, { kind: 'fnode' });
    expect(code).toBe(1);
    expect(said).toContain('names the secret "PaymentKey"');
  }, 60000);
});

describe('the build reads only reads', () => {
  // engine.secret( inside a text, or a method of another name, is not a read: a project without
  // secrets: that builds on main still builds.
  test('a text that says engine.secret(, and a method of another name, in a project without secrets:', () => {
    const dir = project('not-reads', { flows: `main:
  steps:
    - doc:
        assign:
          - said: "e::'see myengine.secret(1) and engine.secret(2) in the docs'"
          - own: "e::({ secret(x) { return x } }).secret('a')"
          - other: "e::(() => { const myengine = { secret: (x) => x }; return myengine.secret('b') })()"
    - note:
        return: call engine.secret('x') later
` });
    const { code, said } = build(dir);
    expect({ code, said: code === 0 ? '' : said }).toEqual({ code: 0, said: '' });
  }, 60000);

  test('a name made by a template literal is read when the run reads it, not refused by the build', () => {
    const dir = project('template-name', { file: SECRETS, flows: "main:\n  params:\n    - which: key\n  steps:\n    - read:\n        return: e::await engine.secret(`payment_${v.which}`)\n" });
    const { code, said } = build(dir);
    expect({ code, said: code === 0 ? '' : said }).toEqual({ code: 0, said: '' });
  }, 60000);

  test('a read inside the ${} of a template literal is a read', () => {
    const dir = project('template-read', { file: SECRETS, flows: "main:\n  steps:\n    - read:\n        return: e::`key ${await engine.secret('payment_kye')}`\n" });
    const { code, said } = build(dir);
    expect(code).toBe(1);
    expect(said).toContain('A step reads the secret payment_kye, which is not declared');
  }, 60000);
});

describe('without secrets:', () => {
  test('a flow project has no reader, and its engine no secret', () => {
    const dir = project('none');
    expect(build(dir).code).toBe(0);
    expect(fs.existsSync(path.join(dir, '.workspace', 'bun', 'src', 'default', 'secrets.js'))).toBe(false);
    expect(fs.readFileSync(path.join(dir, '.workspace', 'bun', 'src', 'default', 'index.js'), 'utf8')).not.toContain('secret');
  }, 60000);
  test('a node has no reader', () => {
    const dir = project('none-node', { kind: 'fnode', file: '  host: true\n' });
    expect(build(dir, { kind: 'fnode' }).code).toBe(0);
    expect(fs.existsSync(path.join(dir, '.workspace', 'bun', 'src', 'default', 'secrets.js'))).toBe(false);
  }, 60000);
});

// A flow project that reads secrets, built in full once; the tests run its library and its host
// file in a child process, in a working folder and with an environment of their own.
const FLOWS = `main:
  params:
    - which: payment_key
  steps:
    - read:
        assign:
          - key: e::await engine.secret(v.which)
    - out:
        return: { tail: e::v.key.slice(-4) }

keeps:
  steps:
    - read:
        assign:
          - key: e::await engine.secret('payment_key')
    - wait:
        return: "e::engine.wait({ for: 'paid', keep: { card: { key: v.key } } })"

tells:
  steps:
    - read:
        assign:
          - key: e::await engine.secret('payment_key')
    - wait:
        return: "e::engine.wait({ for: 'paid', tell: { hint: 'ends ' + v.key } })"

keeps-the-name:
  steps:
    - read:
        assign:
          - key: e::await engine.secret('payment_key')
    - wait:
        return: "e::engine.wait({ for: 'paid', keep: { secret: 'payment_key', tail: v.key.slice(-2) } })"

receives:
  steps:
    - read:
        assign:
          - key: e::await engine.secret('payment_key')
          - item: tea
    - paid:
        receive: { message: paid }
    - done:
        return: v::item

receives-after-forgetting:
  steps:
    - read:
        assign:
          - key: e::await engine.secret('payment_key')
          - item: tea
    - forget:
        assign:
          - key: e::undefined
    - paid:
        receive: { message: paid }
    - done:
        return: v::item

fails:
  steps:
    - read:
        assign:
          - key: e::await engine.secret('payment_key')
    - bad:
        raise: e::'the provider refused the key ' + v.key
`;

let built;
beforeAll(() => {
  const dir = project('runs', { file: `${SECRETS}`, flows: FLOWS });
  fs.writeFileSync(path.join(dir, 'fnet.yml'), fs.readFileSync(path.join(dir, 'fnet.yml'), 'utf8').replace('    type: bun\n', '    type: bun\n  host: true\n'));
  const result = build(dir, { mode: 'build' });
  if (result.code !== 0) throw new Error(result.said);
  built = path.join(dir, '.workspace', 'bun');
}, 300000);

// Runs a script in a child process: cwd and env of its own; prints JSON lines.
function run(script, { cwd, env = {} }) {
  const file = path.join(ROOT, `script-${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(file, `const LIB = ${JSON.stringify(path.join(built, 'dist', 'default', 'esm', 'index.js'))};
const HOST = ${JSON.stringify(path.join(built, 'dist', 'host', 'esm', 'index.js'))};
const { default: Engine } = await import(LIB);
const { default: Host } = await import(HOST);
const out = async (f) => { try { console.log(JSON.stringify({ value: await f() })); } catch (error) { console.log(JSON.stringify({ error: error.message })); } };
${script}`);
  const child = Bun.spawnSync(['bun', file], { cwd, env: { ...ENV, ...env }, stdout: 'pipe', stderr: 'pipe' });
  const lines = child.stdout.toString().trim().split('\n').filter(Boolean);
  if (child.exitCode !== 0) throw new Error(child.stderr.toString());
  return lines.map(line => JSON.parse(line));
}

// Where a run looks for .fnet/secrets.fnet (as @fnet/config 0.3.2 looks): the working folder and
// every folder above it up to the root, then home; a .fnet/ in a shared folder (others may write,
// sticky bit: /tmp) is skipped.
function placesFrom(start, home) {
  const shared = (folder) => {
    if (process.platform === 'win32') return false;
    try { return (fs.statSync(folder).mode & 0o1002) === 0o1002; } catch { return false; }
  };
  const places = [];
  const add = (dir) => {
    if (!shared(dir)) places.push(path.join(dir, '.fnet', 'secrets.fnet'));
  };
  for (let dir = start; ; dir = path.dirname(dir)) {
    add(dir);
    if (path.dirname(dir) === dir) break;
  }
  add(home);
  return [...new Set(places)];
}

// A working folder four deep, each with its own .fnet/secrets.fnet when asked.
function folders(name, files = {}) {
  const top = path.join(ROOT, name);
  const deep = path.join(top, 'a', 'b', 'c', 'd');
  fs.mkdirSync(deep, { recursive: true });
  const at = { d: deep, c: path.dirname(deep), b: path.dirname(path.dirname(deep)), a: path.join(top, 'a'), top, home: path.join(top, 'home') };
  for (const [where, text] of Object.entries(files)) {
    fs.mkdirSync(path.join(at[where], '.fnet'), { recursive: true });
    fs.writeFileSync(path.join(at[where], '.fnet', 'secrets.fnet'), text);
  }
  fs.mkdirSync(at.home, { recursive: true });
  return at;
}

describe('a run reads a secret', () => {
  test('in the order: the environment, the working folder and the folders above, then home', () => {
    const at = folders('order', { d: 'payment_key: from-d-1111\n', b: 'payment_key: from-b-2222\nmail_password: from-b-3333\n', home: 'mail_password: from-home-4444\n' });
    const env = { HOME: at.home };
    const said = run(`await out(() => new Engine().run({}));
await out(() => new Engine().run({ which: 'mail_password' }));
process.env.PAYMENT_KEY = 'from-env-5555';
await out(() => new Engine().run({}));`, { cwd: at.d, env });
    expect(said).toEqual([{ value: { tail: '1111' } }, { value: { tail: '3333' } }, { value: { tail: '5555' } }]);
    // From c, b is the folder above: its file; from a (top beside it), home.
    expect(run(`await out(() => new Engine().run({}));`, { cwd: at.c, env })).toEqual([{ value: { tail: '2222' } }]);
    expect(run(`await out(() => new Engine().run({ which: 'mail_password' }));`, { cwd: at.a, env })).toEqual([{ value: { tail: '4444' } }]);
  }, 60000);

  test('every folder above is looked at, up to the root; found nowhere, every place is named', () => {
    const at = folders('far', { top: 'payment_key: from-top-0000\n' });
    const env = { HOME: at.home };
    // top is four folders above d: before @fnet/config 0.3 it was too far.
    expect(run(`await out(() => new Engine().run({}));`, { cwd: at.d, env })).toEqual([{ value: { tail: '0000' } }]);
    // A name no file on the machine holds, so that the folders above the test's own are only listed.
    const [said] = run(`await out(() => new Engine().run({ which: 'mail_password' }));`, { cwd: at.d, env });
    const places = placesFrom(at.d, at.home);
    expect(places.slice(0, 5)).toEqual(['d', 'c', 'b', 'a', 'top'].map(one => path.join(at[one], '.fnet', 'secrets.fnet')));
    expect(places.at(-1)).toBe(path.join(at.home, '.fnet', 'secrets.fnet'));
    expect(said.error).toBe(`The secret mail_password is declared and was found nowhere. Looked at: the environment variable MAIL_PASSWORD, then ${places.join(', ')}. In an Atom, secrets come from the Atom: give it there (a flow in an Atom sees none of its environment, runs with --no-env-file, and has no .fnet).`);
    // Home above the working folder is looked at once, in its place in the climb.
    const [inHome] = run(`await out(() => new Engine().run({ which: 'mail_password' }));`, { cwd: at.d, env: { HOME: at.top } });
    const once = placesFrom(at.d, at.top);
    expect(once.filter(one => one === path.join(at.top, '.fnet', 'secrets.fnet'))).toHaveLength(1);
    expect(inHome.error).toContain(`then ${once.join(', ')}.`);
  }, 60000);

  test('a .fnet/ in a shared folder (as /tmp) is not read, and is named; a 0777 drive is read', () => {
    if (process.platform === 'win32') return;
    const at = folders('shared', { top: 'payment_key: planted-0000\n' });
    const env = { HOME: at.home };
    fs.chmodSync(at.top, 0o1777);
    try {
      const [said] = run(`await out(() => new Engine().run({}));`, { cwd: at.d, env });
      expect(said.error).toContain('The secret payment_key is declared and was found nowhere.');
      expect(said.error).toContain(`; not read, in a folder others may write into: ${path.join(at.top, '.fnet', 'secrets.fnet')}. In an Atom`);
    } finally {
      fs.chmodSync(at.top, 0o755);
    }
    // 0777 without the sticky bit, as WSL /mnt/c or a FAT drive shows every folder: read.
    fs.chmodSync(at.top, 0o777);
    fs.chmodSync(path.join(at.top, '.fnet'), 0o777);
    try {
      expect(run(`await out(() => new Engine().run({}));`, { cwd: at.d, env })).toEqual([{ value: { tail: '0000' } }]);
    } finally {
      fs.chmodSync(path.join(at.top, '.fnet'), 0o755);
      fs.chmodSync(at.top, 0o755);
    }
  }, 60000);

  test('a name the project does not declare is refused when it is read', () => {
    const at = folders('undeclared');
    expect(run(`await out(() => new Engine().run({ which: 'payment_kye' }));`, { cwd: at.d, env: { HOME: at.home } }))
      .toEqual([{ error: 'The secret payment_kye is not declared in secrets: of the project file (declared: payment_key, mail_password).' }]);
  }, 60000);

  test('the host first, and only the host', () => {
    const at = folders('host', { d: 'payment_key: from-file-1111\nmail_password: from-file-2222\n' });
    const said = run(`const secret = async (name) => (name === 'payment_key' ? 'from-host-9999' : undefined);
await out(() => new Host({ secret }).flow('main').run({}));
await out(() => new Host({ secret }).flow('main').run({ which: 'mail_password' }));
await out(() => Host.secrets);`, { cwd: at.d, env: { HOME: at.home, PAYMENT_KEY: 'from-env-0000', MAIL_PASSWORD: 'from-env-0000' } });
    expect(said).toEqual([
      { value: { tail: '9999' } },
      { error: 'The secret mail_password is declared, and the host gave none when it was asked (context.secret). In an Atom, secrets come from the Atom: give it there (a flow in an Atom sees none of its environment, runs with --no-env-file, and has no .fnet).' },
      { value: ['payment_key', 'mail_password'] },
    ]);
  }, 60000);
});

describe('what was read does not leave by the run', () => {
  const host = `const secret = async () => 'sk-test-abcdef123456';
const wait = (asked) => ({ wait: asked });
const leg = (name) => new Host({ secret, wait, run: { id: 'r', key: 'k', leg: 1, again: 0 } }).flow(name).run({});`;

  test('a wait that keeps or tells it is refused; its name and a part of it are not', () => {
    const at = folders('waits');
    const said = run(`${host}
await out(() => leg('keeps'));
await out(() => leg('tells'));
await out(() => leg('keeps-the-name'));`, { cwd: at.d, env: { HOME: at.home } });
    expect(said[0].error).toBe("engine.wait: keep holds the value of the secret payment_key (at keep.card.key), read in this leg. The host keeps it with the run, and a run never keeps a secret: keep less, and read the secret again with engine.secret('payment_key') in the next leg.");
    expect(said[1].error).toBe('engine.wait: tell holds the value of the secret payment_key (at tell.hint), read in this leg. tell answers the request that began the run: a secret never leaves by it.');
    expect(said[2]).toEqual({ value: { wait: { for: 'paid', keep: { secret: 'payment_key', tail: '56' } } } });
  }, 60000);

  test('a receive: step that would keep it in a variable is refused, and goes once it is forgotten', () => {
    const at = folders('receives');
    const said = run(`${host}
await out(() => leg('receives'));
await out(async () => (await leg('receives-after-forgetting')).wait.keep.$flownet.variables);`, { cwd: at.d, env: { HOME: at.home } });
    expect(said[0].error).toBe("receive: step /receives/paid of the flow receives would keep the value of the secret payment_key (in the variable key) for the next leg. A run never keeps a secret: set the variable to undefined before the step, and read the secret again with engine.secret('payment_key') where it is used.");
    expect(said[1]).toEqual({ value: { item: 'tea' } });
  }, 60000);

  test('an error that leaves the engine names the secret, not its value', () => {
    const at = folders('errors');
    const said = run(`await out(() => new Engine().flow('fails').run({}));
await out(() => new Host({ secret: async () => 'sk-host-zyxw9876' }).flow('fails').run({}));`, { cwd: at.d, env: { HOME: at.home, PAYMENT_KEY: 'sk-env-abcd1234' } });
    expect(said).toEqual([{ error: 'the provider refused the key [secret payment_key]' }, { error: 'the provider refused the key [secret payment_key]' }]);
  }, 60000);

  test('a form whose props hold it is refused', () => {
    const at = folders('forms');
    const reader = path.join(built, 'src', 'default', 'secrets.js');
    const said = run(`const { Secrets } = await import(${JSON.stringify(pathToFileURL(reader).href)});
const secrets = new Secrets(async () => 'sk-form-secret-42');
await secrets.read('payment_key');
await out(() => secrets.guardShown({ title: 'Pay', input: { value: 'sk-form-secret-42' } }, '/main/ask'));
await out(() => secrets.guardShown({ title: 'Pay', input: { value: '' } }, '/main/ask') ?? 'shown');`, { cwd: at.d, env: { HOME: at.home } });
    expect(said).toEqual([
      { error: 'Step /main/ask shows a form whose props.input.value holds the value of the secret payment_key. A form shows what it is given to whoever is at the screen: a secret is never one of its props or defaults.' },
      { value: 'shown' },
    ]);
  }, 60000);
});

describe('what JSON writes is what is guarded', () => {
  const reader = () => path.join(built, 'src', 'default', 'secrets.js');

  test('keep and tell are looked at as JSON writes them: a URL, a class, toJSON, a $$typeof key, a JSON text', () => {
    const at = folders('json-guards');
    const said = run(`const { Secrets } = await import(${JSON.stringify(pathToFileURL(reader()).href)});
const secrets = new Secrets(async () => 'sk-live-SECRET-1234');
const key = await secrets.read('payment_key');
const quoted = new Secrets(async () => 'pa"ss\\\\word-9');
const odd = await quoted.read('payment_key');
const tries = [
  ['url', () => secrets.guardWait({ for: 'paid', keep: { endpoint: new URL('https://api.example/x?key=' + key) } })],
  ['class', () => secrets.guardWait({ for: 'paid', keep: { c: new (class Creds { constructor(k) { this.k = k; } })(key) } })],
  ['toJSON', () => secrets.guardWait({ for: 'paid', keep: { t: { toJSON: () => key } } })],
  ['null prototype', () => secrets.guardWait({ for: 'paid', keep: Object.assign(Object.create(null), { k: key }) })],
  ['$$typeof', () => secrets.guardWait({ for: 'paid', keep: { $$typeof: 1, k: key } })],
  ['tell', () => secrets.guardWait({ for: 'paid', tell: { u: new URL('https://x.example/?k=' + key) } })],
  ['json text', () => quoted.guardWait({ for: 'paid', keep: { body: JSON.stringify({ k: odd }) } })],
  ['receive variable', () => secrets.guardWait({ for: 'paid', keep: { $flownet: { flow: 'f', step: '/f/w', variables: { creds: new URL('https://a.example/?k=' + key) } } } })],
];
for (const [label, f] of tries) await out(async () => { try { f(); return label + ': not refused'; } catch (error) { return label + ': ' + error.message.slice(0, error.message.indexOf(')') + 1); } });
await out(async () => { const all = []; for (const [, f] of tries) try { f(); } catch (error) { all.push(error.message); } return all.some((one) => one.includes(key) || one.includes(odd)); });`, { cwd: at.d, env: { HOME: at.home } });
    expect(said.map(one => one.value)).toEqual([
      'url: engine.wait: keep holds the value of the secret payment_key (at keep.endpoint)',
      'class: engine.wait: keep holds the value of the secret payment_key (at keep.c.k)',
      'toJSON: engine.wait: keep holds the value of the secret payment_key (at keep.t)',
      'null prototype: engine.wait: keep holds the value of the secret payment_key (at keep.k)',
      '$$typeof: engine.wait: keep holds the value of the secret payment_key (at keep.k)',
      'tell: engine.wait: tell holds the value of the secret payment_key (at tell.u)',
      'json text: engine.wait: keep holds the value of the secret payment_key (at keep.body)',
      'receive variable: receive: step /f/w of the flow f would keep the value of the secret payment_key (in the variable creds)',
      false,
    ]);
  }, 60000);

  test('a form: an element of React in its props is passed over, a URL that holds it is not', () => {
    const at = folders('form-json');
    const said = run(`const { Secrets } = await import(${JSON.stringify(pathToFileURL(reader()).href)});
const secrets = new Secrets(async () => 'sk-form-secret-42');
const key = await secrets.read('payment_key');
const element = { $$typeof: Symbol.for('react.element'), props: { children: 'Pay' } };
element._owner = element;
await out(() => secrets.guardShown({ title: 'Pay', icon: element, onClick: () => key }, '/main/ask') ?? 'shown');
await out(() => secrets.guardShown({ title: 'Pay', link: new URL('https://pay.example/?k=' + key) }, '/main/ask'));`, { cwd: at.d, env: { HOME: at.home } });
    expect(said).toEqual([
      { value: 'shown' },
      { error: 'Step /main/ask shows a form whose props.link holds the value of the secret payment_key. A form shows what it is given to whoever is at the screen: a secret is never one of its props or defaults.' },
    ]);
  }, 60000);

  test('an error is redacted in its own texts, plain values, the errors of an AggregateError, and as JSON writes the value', () => {
    const at = folders('redact-more');
    const said = run(`const { Secrets, redactError } = await import(${JSON.stringify(pathToFileURL(reader()).href)});
// Made at run time, so that the source a printed error quotes does not hold them.
const secrets = new Secrets(async (name) => (name === 'payment_key' ? ['sk-live', 'SECRET-1234'].join('-') : ['pa"ss', 'word-77'].join('-')));
const key = await secrets.read('payment_key');
const odd = await secrets.read('mail_password');
const one = Object.assign(new Error('failed'), { path: 'http://x/?key=' + key, config: { headers: { auth: 'Bearer ' + key } }, body: JSON.stringify({ p: odd }) });
redactError(one);
await out(() => ({ path: one.path, auth: one.config.headers.auth, body: one.body }));
let any; try { await Promise.any([Promise.reject(new Error('any ' + key)), Promise.reject('plain ' + key)]); } catch (error) { any = redactError(error); }
await out(() => any.errors.map((e) => (typeof e === 'string' ? e : e.message)));
const deep = redactError(new Error('top', { cause: Object.assign(new Error('mid ' + key), { url: key }) }));
await out(() => [deep.cause.message, deep.cause.url]);
await out(() => Bun.inspect(one).includes(key) || Bun.inspect(any).includes(key));`, { cwd: at.d, env: { HOME: at.home } });
    expect(said).toEqual([
      { value: { path: 'http://x/?key=[secret payment_key]', auth: 'Bearer [secret payment_key]', body: '{"p":"[secret mail_password]"}' } },
      { value: ['any [secret payment_key]', 'plain [secret payment_key]'] },
      { value: ['mid [secret payment_key]', '[secret payment_key]'] },
      { value: false },
    ]);
  }, 60000);

  test('a value of .fnet/secrets.fnet that YAML reads as other than text is refused, by Bun and without it; quoted, it is read', () => {
    const at = folders('yaml-types', { d: 'payment_key: 012345\nmail_password: "012345"\nnowhere: 1\n' });
    const file = path.join(at.d, '.fnet', 'secrets.fnet');
    const script = path.join(ROOT, 'yaml-types.mjs');
    fs.writeFileSync(script, `const { Secrets } = await import(${JSON.stringify(pathToFileURL(reader()).href)});
for (const name of ['payment_key', 'mail_password']) { try { console.log(JSON.stringify(await new Secrets().read(name))); } catch (error) { console.log(JSON.stringify(error.message)); } }`);
    const refused = `The secret payment_key in ${file} is not text: YAML reads it as `;
    for (const [runtime, as] of [['bun', 'a number'], ['node', 'a number or true or false']]) {
      const child = Bun.spawnSync([runtime, script], { cwd: at.d, env: { ...ENV, HOME: at.home }, stdout: 'pipe', stderr: 'pipe' });
      const lines = child.stdout.toString().trim().split('\n').map(line => JSON.parse(line));
      expect([runtime, lines]).toEqual([runtime, [`${refused}${as}. Quote it: payment_key: "...".`, '012345']]);
    }
  }, 60000);
});

describe('the reader without YAML reads as Bun does', () => {
  // Each line is the whole file; what is read, or that it is refused, must be the same by both.
  const lines = [
    ['payment_key: "my-secret #123"  # a note', { value: 'my-secret #123' }],
    ["payment_key: 'pass #word ''x'''", { value: "pass #word 'x'" }],
    ['payment_key: "a\\"b\\\\c-d"', { value: 'a"b\\c-d' }],
    ['payment_key: abcd #note', { value: 'abcd' }],
    ['payment_key: abcd#note', { value: 'abcd#note' }],
    ['payment_key: -0x1F', { refused: true }],
    ['payment_key: +0o17', { refused: true }],
    ['payment_key: [abcd]', { refused: true }],
    ['payment_key: {a: abcd}', { refused: true }],
  ];
  test.each(lines)('%s', (line, expected) => {
    const at = folders(`plain-${Math.random().toString(36).slice(2)}`, { d: `${line}\n` });
    const script = path.join(ROOT, `plain-${Math.random().toString(36).slice(2)}.mjs`);
    fs.writeFileSync(script, `const { Secrets } = await import(${JSON.stringify(pathToFileURL(path.join(built, 'src', 'default', 'secrets.js')).href)});
try { console.log(JSON.stringify({ value: await new Secrets().read('payment_key') })); } catch { console.log(JSON.stringify({ refused: true })); }`);
    const said = ['bun', 'node'].map((runtime) => {
      const child = Bun.spawnSync([runtime, script], { cwd: at.d, env: { ...ENV, HOME: at.home }, stdout: 'pipe', stderr: 'pipe' });
      return [runtime, JSON.parse(child.stdout.toString().trim())];
    });
    expect(said).toEqual([['bun', expected], ['node', expected]]);
  }, 60000);
});

describe('an error is redacted in its keys, URLs and what cannot be set', () => {
  test('a key that holds the value, a URL, a property that is not writable', () => {
    const at = folders('redact-keys');
    const said = run(`const { Secrets, redactError } = await import(${JSON.stringify(pathToFileURL(path.join(built, 'src', 'default', 'secrets.js')).href)});
const secrets = new Secrets(async () => ['sk-live', 'KEY-9876'].join('-'));
const key = await secrets.read('payment_key');
const one = Object.assign(new Error('failed'), { headers: { [key]: '1' }, url: new URL('https://api.example/x?key=' + key) });
Object.defineProperty(one, 'token', { value: 'Bearer ' + key, writable: false, configurable: true, enumerable: true });
redactError(one);
await out(() => ({ headers: Object.keys(one.headers), url: String(one.url), token: one.token }));
await out(() => Bun.inspect(one).includes(key));`, { cwd: at.d, env: { HOME: at.home } });
    expect(said).toEqual([
      { value: { headers: ['[secret payment_key]'], url: 'https://api.example/x?key=[secret payment_key]', token: 'Bearer [secret payment_key]' } },
      { value: false },
    ]);
  }, 60000);
});

// A node with host: true and a program: its function gets secret(name) in its second argument.
describe('a node', () => {
  let node;
  beforeAll(() => {
    const dir = project('node', {
      kind: 'fnode',
      file: `  host: true\n${SECRETS}`,
      source: "export default async (input, context) => ({ tail: (await context.secret(input?.which || 'payment_key')).slice(-4) });\n",
    });
    const result = build(dir, { kind: 'fnode', mode: 'build' });
    if (result.code !== 0) throw new Error(result.said);
    node = path.join(dir, '.workspace', 'bun');
  }, 300000);

  test('with host: true asks the host; its program reads the environment', () => {
    const at = folders('node-runs');
    const script = path.join(ROOT, 'node-host.mjs');
    fs.writeFileSync(script, `const { default: Host } = await import(${JSON.stringify(pathToFileURL(path.join(node, 'dist', 'host', 'esm', 'index.js')).href)});
console.log(JSON.stringify(Host.secrets));
console.log(JSON.stringify(await new Host({ secret: async () => 'sk-node-host-7777' }).flow('main').run({})));
try { await new Host({ secret: async () => undefined }).flow('main').run({}); } catch (error) { console.log(error.message); }`);
    const host = Bun.spawnSync(['bun', script], { cwd: at.d, env: { ...ENV, HOME: at.home }, stdout: 'pipe', stderr: 'pipe' });
    expect(host.stdout.toString().trim().split('\n')).toEqual([
      '["payment_key","mail_password"]',
      '{"tail":"7777"}',
      'The secret payment_key is declared, and the host gave none when it was asked (context.secret). In an Atom, secrets come from the Atom: give it there (a flow in an Atom sees none of its environment, runs with --no-env-file, and has no .fnet).',
    ]);
    const program = Bun.spawnSync(['bun', path.join(node, 'dist', 'cli', 'esm', 'index.js'), '--stdout-format', 'json'], { cwd: at.d, env: { ...ENV, HOME: at.home, PAYMENT_KEY: 'sk-node-env-8888' }, stdout: 'pipe', stderr: 'pipe' });
    expect(JSON.parse(program.stdout.toString())).toEqual({ tail: '8888' });
    const nowhere = Bun.spawnSync(['bun', path.join(node, 'dist', 'cli', 'esm', 'index.js'), '--which', 'mail_password'], { cwd: at.d, env: { ...ENV, HOME: at.home }, stdout: 'pipe', stderr: 'pipe' });
    expect(nowhere.exitCode).toBe(1);
    expect(nowhere.stderr.toString()).toContain('The secret mail_password is declared and was found nowhere. Looked at: the environment variable MAIL_PASSWORD, then ');
  }, 60000);
});

// What an atom deploy target says of each declared secret: what an Atom shows an administrator where
// a value is bound to the name (Atom's vault, VT5).
describe('the descriptions an Atom is given', () => {
  test('one line of plain text, 200 characters at most', async () => {
    const { secretsSaidOf } = await import('../src/builder/deploy/atom/index.js');
    const long = 'A key '.repeat(50);
    const atom = { doc: { features: { secret_names: ['payment_key', 'mail_password', 'long_one'] }, secrets: {
      payment_key: { description: 'The key the payment provider gave us' },
      mail_password: { description: 'For the outgoing\nmail account,‮turned\t here ' },
      long_one: { description: long },
    } } };
    const said = secretsSaidOf(atom);
    expect(said.payment_key).toBe('The key the payment provider gave us');
    expect(said.mail_password).toBe('For the outgoing mail account, turned here');
    expect([...said.long_one].length).toBe(200);
    expect(said.long_one.endsWith('...')).toBe(true);
    expect(Object.keys(said)).toEqual(['payment_key', 'mail_password', 'long_one']);
  });
});
