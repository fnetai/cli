import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import nunjucks from 'nunjucks';
import semver from 'semver';
import { AsyncLocalStorage } from 'node:async_hooks';
import { reserveFreePortSync } from './helpers/server-port.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const TEMPLATES = path.join(ROOT, 'template', 'fnet', 'bun', 'src', 'cli', 'v2');
const TMP_DIRS = [];

function makeTemp(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function loadQuestionsModule({ receiveAsk = false, redact } = {}) {
  const env = new nunjucks.Environment(new nunjucks.FileSystemLoader(TEMPLATES), { autoescape: false });
  const src = env.render('modes/questions.njk', { cliView: { receiveAsk } });
  const factory = new Function(
    'AsyncLocalStorage',
    'redact',
    `${src}\nreturn { fieldsOf, finishAnswer, fitOfAnswer, createAsking, runWithAsker };`
  );
  return factory(AsyncLocalStorage, redact);
}

function linkLocalPackages(wsDir) {
  const ofsPkg = process.env.OFS_LOCAL_PKG;
  const promptPkg = process.env.PROMPT_LOCAL_PKG;
  const pkgPath = path.join(wsDir, 'package.json');
  if (!fs.existsSync(pkgPath)) return;
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  let changed = false;
  if (ofsPkg && pkg.dependencies?.['@fnet/object-from-schema']) {
    pkg.dependencies['@fnet/object-from-schema'] = `file:${path.resolve(ofsPkg)}`;
    changed = true;
  }
  if (promptPkg) {
    if (pkg.dependencies?.['@fnet/prompt']) {
      pkg.dependencies['@fnet/prompt'] = `file:${path.resolve(promptPkg)}`;
    }
    pkg.overrides = { ...(pkg.overrides || {}), '@fnet/prompt': `file:${path.resolve(promptPkg)}` };
    changed = true;
  }
  if (changed) {
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
  }
  // Ensure nested @fnet/prompt inside @fnet/object-from-schema also resolves to the local build
  // when both env vars are supplied.
  return { ofsPkg, promptPkg };
}

function installPromptOverride(wsDir, promptPkg) {
  if (!promptPkg) return;
  const srcPrompt = path.resolve(promptPkg);
  const targets = [
    path.join(wsDir, 'node_modules', '@fnet', 'prompt'),
    path.join(wsDir, 'node_modules', '@fnet', 'object-from-schema', 'node_modules', '@fnet', 'prompt'),
  ];
  for (const target of targets) {
    if (fs.existsSync(path.dirname(target))) {
      fs.rmSync(target, { recursive: true, force: true });
      fs.cpSync(srcPrompt, target, { recursive: true });
    }
  }
}

function buildFlowProject(name, { fnetYml, flowsYml }) {
  const dir = makeTemp(`fnet-671-${name}-`);
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'fnet.yml'), fnetYml, 'utf8');
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYml, 'utf8');
  const cache = process.env.BUN_INSTALL_CACHE_DIR || path.join(os.homedir(), '.bun', 'install', 'cache');
  const env = { ...process.env, HOME: home, BUN_INSTALL_CACHE_DIR: cache };
  const gen = spawnSync('bun', [FNET, 'build', '--mode', 'file'], {
    cwd: dir,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  });
  expect(gen.status, `${gen.stdout}\n${gen.stderr}`).toBe(0);
  const ws = path.join(dir, '.workspace', 'bun');
  const { promptPkg } = linkLocalPackages(ws);
  const inst = spawnSync('bun', ['install', '--ignore-scripts'], {
    cwd: ws,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  });
  expect(inst.status, `${inst.stdout}\n${inst.stderr}`).toBe(0);
  installPromptOverride(ws, promptPkg);
  const bld = spawnSync('bun', ['run', 'build'], {
    cwd: ws,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  });
  expect(bld.status, `${bld.stdout}\n${bld.stderr}`).toBe(0);
  // Assert installed versions satisfy the asker-door contract (unless overridden locally).
  const readInstalledVersion = (pkgName) => {
    const p = path.join(ws, 'node_modules', ...pkgName.split('/'), 'package.json');
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8')).version;
    return null;
  };
  const readNestedVersion = (parent, pkgName) => {
    const p = path.join(ws, 'node_modules', ...parent.split('/'), 'node_modules', ...pkgName.split('/'), 'package.json');
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8')).version;
    return null;
  };
  if (!process.env.OFS_LOCAL_PKG) {
    const ofsVer = readInstalledVersion('@fnet/object-from-schema');
    expect(ofsVer, '@fnet/object-from-schema missing in node_modules').toBeTruthy();
    expect(semver.gte(ofsVer, '0.2.2'), `stale @fnet/object-from-schema ${ofsVer} (< 0.2.2)`).toBe(true);
  }
  if (!process.env.PROMPT_LOCAL_PKG) {
    const promptVer = readInstalledVersion('@fnet/prompt') || readNestedVersion('@fnet/object-from-schema', '@fnet/prompt');
    expect(promptVer, '@fnet/prompt missing in node_modules').toBeTruthy();
    expect(semver.gte(promptVer, '0.2.21'), `stale @fnet/prompt ${promptVer} (< 0.2.21)`).toBe(true);
  }
  return { dir, ws, home, env, entry: path.join(ws, 'dist', 'cli', 'esm', 'index.js') };
}

function driveStdio(cmd, args, env, onMessage, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], env });
    let buf = '';
    let stderr = '';
    let done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { proc.kill('SIGTERM'); } catch {}
      if (err) reject(new Error(`${err.message}\nstderr=${stderr}`));
      else resolve({ value: val, stderr });
    };
    const timer = setTimeout(() => finish(new Error('timeout waiting for stdio MCP response')), timeoutMs);
    const send = (obj) => proc.stdin.write(JSON.stringify(obj) + '\n');
    proc.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      while (true) {
        const nl = buf.indexOf('\n');
        if (nl === -1) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        Promise.resolve(onMessage(msg, send, (val) => finish(null, val))).catch((e) => finish(e));
      }
    });
    proc.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    proc.on('exit', (code) => {
      if (!done) finish(new Error(`stdio MCP exited early (${code})`));
    });
    Promise.resolve(onMessage(null, send, (val) => finish(null, val))).catch((e) => finish(e));
  });
}

async function waitForUrl(url, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url);
      if (r.ok) return r;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Server at ${url} did not respond within ${timeoutMs}ms`);
}

function parseSseOrJson(text) {
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) return JSON.parse(trimmed);
  const lines = trimmed.split('\n').filter((l) => l.startsWith('data: '));
  return JSON.parse(lines[lines.length - 1].slice(6));
}

const SERVICE_FLOWS_YML = `main:
  steps:
    - hi:
        return: ok

configure:
  tool: Configures a service from a JSON Schema.
  steps:
    - ask:
        call: npm:@fnet/object-from-schema
        args:
          schema:
            type: object
            title: Service Config
            properties:
              name:
                type: string
                title: Service name
              env:
                type: string
                title: Environment
                enum: [dev, prod]
              optFlag:
                type: boolean
                title: Optional flag
              optChoice:
                type: string
                title: Optional tier
                enum: [basic, pro]
              db:
                type: object
                title: Database
                properties:
                  host:
                    type: string
                    title: DB host
                  port:
                    type: integer
                    title: DB port
                    minimum: 1
                    maximum: 65535
                required: [host, port]
              tags:
                type: array
                description: Service tags
                uniqueItems: true
                items:
                  type: string
              auth:
                description: Auth mode
                oneOf:
                  - title: Token
                    type: object
                    properties:
                      token: { type: string, title: Bearer token }
                    required: [token]
                  - title: None
                    type: object
                    properties:
                      anon: { type: boolean, title: Anonymous }
                    required: [anon]
            required: [name, env]
            if:
              properties:
                env:
                  const: prod
              required: [env]
            then:
              properties:
                region:
                  type: string
                  title: Production region
              required: [region]
        result: config
    - done:
        return: v::config

secretTool:
  tool: Asks for a secret via object-from-schema.
  steps:
    - ask:
        try:
          call: npm:@fnet/object-from-schema
          args:
            schema:
              type: object
              properties:
                apiKey:
                  type: string
                  subtype: password
                  description: Secret key
              required: [apiKey]
            ref:
              apiKey: s3cr3t-value-999
          result: out
        except:
          return:
            code: e::error.code
            message: e::error.message

cfgResource:
  resource:
    uri: "cfg://service"
    name: "Service configuration"
  steps:
    - ask:
        call: npm:@fnet/object-from-schema
        args:
          schema:
            type: object
            title: Resource Config
            properties:
              label: { type: string, title: Label }
            required: [label]
        result: cfg
    - done:
        return: v::cfg

cfgPrompt:
  prompt-template:
    name: "cfg-prompt"
    description: "Builds a prompt message from a schema."
  steps:
    - ask:
        call: npm:@fnet/object-from-schema
        args:
          schema:
            type: object
            title: Prompt Config
            properties:
              topic: { type: string, title: Topic }
            required: [topic]
        result: cfg
    - done:
        return: "e::[{ role: 'user', content: 'Topic: ' + v.cfg.topic }]"

configureSkill:
  skill:
    name: Configure Service
    description: Configures a service from a JSON Schema.
  steps:
    - ask:
        call: npm:@fnet/object-from-schema
        args:
          schema:
            type: object
            title: Service Config
            properties:
              name: { type: string, title: Service name }
              env: { type: string, title: Environment, enum: [dev, prod] }
              optFlag: { type: boolean, title: Optional flag }
              db:
                type: object
                title: Database
                properties:
                  host: { type: string, title: DB host }
                  port: { type: integer, title: DB port }
                required: [host, port]
              tags:
                type: array
                description: Service tags
                uniqueItems: true
                items: { type: string }
              auth:
                description: Auth mode
                oneOf:
                  - title: Token
                    type: object
                    properties:
                      token: { type: string, title: Bearer token }
                    required: [token]
                  - title: None
                    type: object
                    properties:
                      anon: { type: boolean, title: Anonymous }
                    required: [anon]
            required: [name, env]
            if:
              properties: { env: { const: prod } }
              required: [env]
            then:
              properties:
                region: { type: string, title: Production region }
              required: [region]
        result: config
    - done:
        return: v::config
`;

function answerForSchemaCall(label, msgText, schema) {
  const props = schema?.properties || {};
  if (props.name && props.env) {
    // Omit optFlag and optChoice on purpose to verify omit: true keeps them absent.
    return { name: label, env: 'prod' };
  }
  if (props.host && props.port) {
    return { host: `${label}.db`, port: 5432 };
  }
  if (props.region) {
    return { region: 'eu-west-1' };
  }
  if (props.token) {
    return { token: `${label}-tok` };
  }
  if (props.value?.enum && msgText.includes('Auth mode')) {
    return { value: props.value.enum[0] };
  }
  if (props.label) {
    return { label: `${label}-res` };
  }
  if (props.topic) {
    return { topic: `${label}-topic` };
  }
  if (props.value?.type === 'boolean' && msgText.includes('Add an item')) {
    return { value: true };
  }
  if (props.value?.type === 'boolean' && msgText.includes('another item')) {
    return { value: false };
  }
  if (props.value?.type === 'string') {
    return { value: `${label}-tag` };
  }
  throw new Error(`Unexpected question: ${msgText} / ${JSON.stringify(schema)}`);
}

describe('questions.njk contract (2a, 2b, omit, title/description, about, signal)', () => {
  test('2a: finishAnswer runs validate on raw value BEFORE result', () => {
    const { finishAnswer } = loadQuestionsModule();
    const calls = [];
    const one = {
      name: 'val',
      validate(v) {
        calls.push(['validate', v]);
        return v === 'abc' ? true : `expected raw abc, got ${v}`;
      },
      result(v) {
        calls.push(['result', v]);
        return String(v).toUpperCase();
      },
    };
    expect(finishAnswer(one, 'abc', {})).toEqual({ value: 'ABC' });
    expect(calls).toEqual([['validate', 'abc'], ['result', 'abc']]);
    expect(finishAnswer(one, 'ABC', {})).toEqual({ problem: 'expected raw abc, got ABC' });
  });

  test('2b: required: false without initial leaves required only for input, text, list, multiselect, and form parts', () => {
    const { fieldsOf } = loadQuestionsModule();
    const asker = { secret: 'no secret', flat: 'flat only', again: 'again' };

    const optionalTypes = [
      { spec: { type: 'input', name: 'f', message: 'm', required: false }, empty: '' },
      { spec: { type: 'text', name: 'f', message: 'm', required: false }, empty: '' },
      { spec: { type: 'list', name: 'f', message: 'm', required: false }, empty: [] },
      { spec: { type: 'multiselect', name: 'f', message: 'm', choices: ['a', 'b'], required: false }, empty: [] },
      { spec: { type: 'form', name: 'f', message: 'm', choices: [{ name: 'x' }, { name: 'y' }], required: false }, empty: { x: '', y: '' } },
    ];
    for (const { spec, empty } of optionalTypes) {
      const f = fieldsOf(spec, {}, asker, undefined, 's', false);
      expect(f.required, spec.type).toEqual([]);
      expect(f.valueOf({}), spec.type).toEqual(empty);
    }

    const stillRequired = [
      { type: 'numeral', name: 'f', message: 'm', required: false },
      { type: 'number', name: 'f', message: 'm', required: false },
      { type: 'confirm', name: 'f', message: 'm', required: false },
      { type: 'toggle', name: 'f', message: 'm', required: false },
      { type: 'select', name: 'f', message: 'm', choices: ['a', 'b'], required: false },
      { type: 'autocomplete', name: 'f', message: 'm', choices: ['a', 'b'], required: false },
    ];
    for (const spec of stillRequired) {
      const f = fieldsOf(spec, {}, asker, undefined, 's', false);
      expect(f.required, spec.type).toEqual(['f']);
    }

    // Form with per-part required: false keeps the other part required
    const mixedForm = fieldsOf(
      { type: 'form', name: 'f', message: 'm', choices: [{ name: 'req' }, { name: 'opt', required: false }] },
      {},
      asker,
      undefined,
      's',
      false
    );
    expect(mixedForm.required).toEqual(['f.req']);
  });

  test('omit: true drops every optional type without initial from required and answers, skipping validate/result', async () => {
    const { createAsking, fitOfAnswer } = loadQuestionsModule();
    const asker = { secret: 'no secret', flat: 'flat only', again: 'again' };
    const touched = [];
    const specs = [
      { type: 'input', name: 'q_input', message: 'input', required: false },
      { type: 'text', name: 'q_text', message: 'text', required: false },
      { type: 'numeral', name: 'q_numeral', message: 'numeral', required: false },
      { type: 'number', name: 'q_number', message: 'number', required: false },
      { type: 'confirm', name: 'q_confirm', message: 'confirm', required: false },
      { type: 'toggle', name: 'q_toggle', message: 'toggle', required: false },
      { type: 'select', name: 'q_select', message: 'select', choices: ['a', 'b'], required: false },
      { type: 'autocomplete', name: 'q_auto', message: 'auto', choices: ['a', 'b'], required: false },
      { type: 'multiselect', name: 'q_multi', message: 'multi', choices: ['a', 'b'], required: false },
      { type: 'form', name: 'q_form', message: 'form', choices: [{ name: 'x' }, { name: 'y' }], required: false },
      { type: 'string', name: 'q_init', message: 'init', required: false, initial: 'kept' },
    ].map((s) => ({
      ...s,
      type: s.type === 'string' ? 'input' : s.type,
      validate() { touched.push(['validate', s.name]); return true; },
      result(v) { touched.push(['result', s.name]); return v; },
    }));

    const round1 = createAsking({ known: [], checkAnswer: fitOfAnswer, misfit: 'throw', asker });
    round1.ask(specs, 's', { omit: true, about: 'obj: Details' }).catch(() => {});
    const q = await round1.waiting;
    expect(q.requestedSchema.required).toBeUndefined();
    expect(q.message.startsWith('obj: Details\n')).toBe(true);

    const round2 = createAsking({
      known: [{ message: q.message, action: 'accept', content: {} }],
      checkAnswer: fitOfAnswer,
      misfit: 'throw',
      asker,
    });
    const out = await round2.ask(specs, 's', { omit: true, about: 'obj: Details' });
    expect(out).toEqual({ q_init: 'kept' });
    for (const s of specs) {
      if (s.name !== 'q_init') expect(Object.hasOwn(out, s.name), s.name).toBe(false);
    }
    expect(touched).toEqual([['validate', 'q_init'], ['result', 'q_init']]);
  });

  test('title and description are forwarded and empty description is omitted; aborted signal throws RUN_STOPPED', async () => {
    const { fieldsOf, createAsking, fitOfAnswer } = loadQuestionsModule();
    const asker = { secret: 'no secret', flat: 'flat only', again: 'again' };
    const f1 = fieldsOf({ name: 'a', message: 'Msg A', title: 'Title A', description: 'Desc A' }, {}, asker, undefined, 's', false);
    expect(f1.properties.a.title).toBe('Title A');
    expect(f1.properties.a.description).toBe('Desc A');

    const f2 = fieldsOf({ name: 'b', message: 'Msg B' }, {}, asker, undefined, 's', false);
    expect(f2.properties.b.title).toBe('Msg B');
    expect(Object.hasOwn(f2.properties.b, 'description')).toBe(false);

    const ac = new AbortController();
    ac.abort();
    const c = createAsking({ known: [], checkAnswer: fitOfAnswer, misfit: 'throw', asker });
    let err;
    try {
      await c.ask({ name: 'x', message: 'X?' }, 's', { signal: ac.signal });
    } catch (e) {
      err = e;
    }
    expect(err?.code).toBe('RUN_STOPPED');
  });

  test('multi-question validate returning false names the field title; single question and author strings stay unchanged', async () => {
    const { finishAnswer, createAsking, fitOfAnswer } = loadQuestionsModule();
    const asker = { secret: 'no secret', flat: 'flat only', again: 'again' };

    expect(finishAnswer({ name: 'a', validate: () => false }, 'x', {})).toEqual({ problem: 'That answer is not valid.' });
    expect(finishAnswer({ name: 'a', validate: () => 'custom author reason' }, 'x', {}, 'Field A')).toEqual({ problem: 'custom author reason' });
    expect(finishAnswer({ name: 'a', validate: () => false }, 'x', {}, 'Field A')).toEqual({ problem: 'Field A: That answer is not valid.' });

    const specs = [
      { name: 'first', title: 'First Name', message: 'First?', validate: () => true },
      { name: 'second', title: 'Drink Choice', message: 'Drink?', validate: () => false },
    ];
    const r1 = createAsking({ known: [], checkAnswer: fitOfAnswer, misfit: 'throw', asker });
    r1.ask(specs, 's').catch(() => {});
    const q1 = await r1.waiting;
    const r2 = createAsking({
      known: [{ message: q1.message, action: 'accept', content: { first: 'Ada', second: 'tea' } }],
      checkAnswer: fitOfAnswer,
      misfit: 'throw',
      asker,
    });
    r2.ask(specs, 's').catch(() => {});
    const q2 = await r2.waiting;
    expect(q2.shown.startsWith('Drink Choice: That answer is not valid.\n')).toBe(true);

    const single = [{ name: 'only', title: 'Only Field', message: 'Only?', validate: () => false }];
    const s1 = createAsking({ known: [], checkAnswer: fitOfAnswer, misfit: 'throw', asker });
    s1.ask(single, 's').catch(() => {});
    const sq1 = await s1.waiting;
    const s2 = createAsking({
      known: [{ message: sq1.message, action: 'accept', content: { only: 'x' } }],
      checkAnswer: fitOfAnswer,
      misfit: 'throw',
      asker,
    });
    s2.ask(single, 's').catch(() => {});
    const sq2 = await s2.waiting;
    expect(sq2.shown.startsWith('That answer is not valid.\n')).toBe(true);
  });

  test('engine.js.njk and non-MCP/non-A2A imports.njk stay free of async_hooks', () => {
    const engineTpl = fs.readFileSync(path.join(ROOT, 'template', 'fnet', 'bun', 'src', 'default', 'engine.js.njk'), 'utf8');
    expect(engineTpl).not.toMatch(/async_hooks|fnet\.asker/);
    const env = new nunjucks.Environment(new nunjucks.FileSystemLoader(TEMPLATES), { autoescape: false });
    env.addFilter('jsSingleString', (v) => JSON.stringify(v));
    const rendered = env.render('core/imports.njk', {
      cliView: { entryFile: 'index.js', cliExtend: false, mcpEnabled: false, mcpSdk2: false, a2aEnabled: false, offeredEntries: [], receiveAsk: false, elicitRedaction: false, appEnabled: false },
      atom: { rootFromEntry: '.' },
    });
    expect(rendered).not.toMatch(/async_hooks/);
    const renderedV1 = env.render('core/imports.njk', {
      cliView: { entryFile: 'index.js', cliExtend: false, mcpEnabled: true, mcpSdk2: false, a2aEnabled: false, offeredEntries: [], receiveAsk: false, elicitRedaction: false, appEnabled: false },
      atom: { rootFromEntry: '.' },
    });
    expect(renderedV1).not.toMatch(/async_hooks/);
  });
});

describe('real Bun flow calling @fnet/object-from-schema across MCP 2025, MCP 2026-07-28, resource, prompt, A2A, concurrency, and compiled binary', () => {
  let proj;
  beforeAll(() => {
    proj = buildFlowProject('schema-asker-671', {
      fnetYml: `name: schema-asker-671
features:
  runtime:
    type: bun
  app: false
  cli:
    enabled: true
    mcp:
      enabled: true
      transport: both
    a2a:
      enabled: true
`,
      flowsYml: SERVICE_FLOWS_YML,
    });
  }, 120_000);

  test('stdio: MCP 2025-11-25 tool call and password PROMPT_NOT_ASKED', async () => {

    // 1. MCP 2025-11-25 over stdio (elicitation/create)
    const mcp2025 = await driveStdio(
      process.execPath,
      [proj.entry, '--cli-mode', 'mcp', '--mcp-transport', 'stdio'],
      proj.env,
      (msg, send, done) => {
        if (!msg) {
          send({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-11-25',
              capabilities: { elicitation: {} },
              clientInfo: { name: 'test-2025', version: '1.0' },
            },
          });
          return;
        }
        if (msg.id === 1) {
          send({ jsonrpc: '2.0', method: 'notifications/initialized' });
          send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'configure', arguments: {} } });
          return;
        }
        if (msg.method === 'elicitation/create') {
          const content = answerForSchemaCall('web25', msg.params.message, msg.params.requestedSchema);
          send({ jsonrpc: '2.0', id: msg.id, result: { action: 'accept', content } });
          return;
        }
        if (msg.id === 2) {
          done(msg);
        }
      }
    );
    expect(mcp2025.value.result?.content, JSON.stringify(mcp2025.value) + '\nstderr=' + mcp2025.stderr).toBeDefined();
    const out25 = JSON.parse(mcp2025.value.result.content[0].text);
    expect(out25).toEqual({
      name: 'web25',
      env: 'prod',
      db: { host: 'web25.db', port: 5432 },
      tags: ['web25-tag'],
      auth: { token: 'web25-tok' },
      region: 'eu-west-1',
    });
    expect(Object.hasOwn(out25, 'optFlag')).toBe(false);
    expect(Object.hasOwn(out25, 'optChoice')).toBe(false);

    // 2. Password refusal over MCP 2025-11-25 (no secret value or name leak)
    const secretRes = await driveStdio(
      process.execPath,
      [proj.entry, '--cli-mode', 'mcp', '--mcp-transport', 'stdio'],
      proj.env,
      (msg, send, done) => {
        if (!msg) {
          send({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-11-25', capabilities: { elicitation: {} }, clientInfo: { name: 'test-sec', version: '1.0' } },
          });
          return;
        }
        if (msg.id === 1) {
          send({ jsonrpc: '2.0', method: 'notifications/initialized' });
          send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'secretTool', arguments: {} } });
          return;
        }
        if (msg.id === 2) done(msg);
      }
    );
    expect(secretRes.value.result?.content, JSON.stringify(secretRes.value) + '\nstderr=' + secretRes.stderr).toBeDefined();
    const secretOut = JSON.parse(secretRes.value.result.content[0].text);
    expect(secretOut.code).toBe('PROMPT_NOT_ASKED');
    const secretBlob = JSON.stringify(secretRes.value) + secretRes.stderr;
    expect(secretBlob).not.toContain('s3cr3t-value-999');
    expect(secretBlob).not.toContain('apiKey');
  }, 120_000);

  test('HTTP and compiled binary: MCP 2026-07-28 concurrent calls, resource, and prompt-template', async () => {

    // MCP 2026-07-28 HTTP server + compiled binary check + concurrency + resource + prompt
    const runHttp2026 = async (cmd, args) => {
      const port = reserveFreePortSync();
      const base = `http://127.0.0.1:${port}`;
      const mcpUrl = `${base}/mcp`;
      const srv = spawn(cmd, [...args, '--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '127.0.0.1', '--cli-port', String(port)], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: proj.env,
      });
      try {
        await waitForUrl(`${base}/.well-known/agent-card.json`.replace('agent-card.json', 'noop')).catch(() => {});
        // Poll MCP endpoint until listening.
        const deadline = Date.now() + 8_000;
        while (Date.now() < deadline) {
          try {
            const probe = await fetch(mcpUrl, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                accept: 'application/json, text/event-stream',
                'mcp-protocol-version': '2026-07-28',
                'mcp-method': 'tools/list',
              },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 0,
                method: 'tools/list',
                params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': { elicitation: {} } } },
              }),
            });
            if (probe.ok) break;
          } catch {}
          await new Promise((r) => setTimeout(r, 50));
        }

        const drive2026 = async (method, targetParams, label) => {
          let inputResponses;
          let requestState;
          let sawDbAbout = false;
          const seenMessages = [];
          for (let round = 0; round < 10; round++) {
            const headers = {
              'content-type': 'application/json',
              accept: 'application/json, text/event-stream',
              'mcp-protocol-version': '2026-07-28',
              'mcp-method': method,
            };
            if ((method === 'tools/call' || method === 'prompts/get') && targetParams.name) {
              headers['mcp-name'] = targetParams.name;
            } else if (method === 'resources/read' && targetParams.uri) {
              headers['mcp-name'] = targetParams.uri;
            }
            const res = await fetch(mcpUrl, {
              method: 'POST',
              headers,
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: round + 1,
                method,
                params: {
                  ...targetParams,
                  _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': { elicitation: {} } },
                  ...(inputResponses ? { inputResponses } : {}),
                  ...(requestState ? { requestState } : {}),
                },
              }),
            });
            const json = parseSseOrJson(await res.text());
            if (json.error) {
              throw new Error(`2026-07-28 RPC error on round ${round}: ${JSON.stringify(json.error)}`);
            }
            const reqs = json.result?.inputRequests;
            if (!reqs) return { result: json.result, sawDbAbout, seenMessages };
            requestState = json.result.requestState;
            inputResponses = {};
            for (const [k, req] of Object.entries(reqs)) {
              const p = req.params ?? req;
              seenMessages.push(p.message);
              if (String(p.message).includes('db: Database')) sawDbAbout = true;
              const content = answerForSchemaCall(label, p.message, p.requestedSchema);
              inputResponses[k] = { action: 'accept', content };
            }
          }
          throw new Error('too many 2026-07-28 rounds');
        };

        // Concurrent calls
        const [rA, rB] = await Promise.all([
          drive2026('tools/call', { name: 'configure', arguments: {} }, 'alpha'),
          drive2026('tools/call', { name: 'configure', arguments: {} }, 'beta'),
        ]);
        expect(rA.sawDbAbout, JSON.stringify({ result: rA.result, seen: rA.seenMessages })).toBe(true);
        expect(rB.sawDbAbout, JSON.stringify({ result: rB.result, seen: rB.seenMessages })).toBe(true);
        expect(JSON.parse(rA.result.content[0].text)).toEqual({
          name: 'alpha',
          env: 'prod',
          db: { host: 'alpha.db', port: 5432 },
          tags: ['alpha-tag'],
          auth: { token: 'alpha-tok' },
          region: 'eu-west-1',
        });
        expect(JSON.parse(rB.result.content[0].text)).toEqual({
          name: 'beta',
          env: 'prod',
          db: { host: 'beta.db', port: 5432 },
          tags: ['beta-tag'],
          auth: { token: 'beta-tok' },
          region: 'eu-west-1',
        });

        // Resource
        const rRes = await drive2026('resources/read', { uri: 'cfg://service' }, 'res');
        expect(JSON.parse(rRes.result.contents[0].text)).toEqual({ label: 'res-res' });

        // Prompt-template
        const rPr = await drive2026('prompts/get', { name: 'cfg-prompt', arguments: {} }, 'pr');
        expect(rPr.result.messages[0].content.text).toBe('Topic: pr-topic');
      } finally {
        try { srv.kill('SIGTERM'); } catch {}
      }
    };

    await runHttp2026(process.execPath, [proj.entry]);

    // 4. Compiled binary running the same 2026-07-28 suite
    const binPath = path.join(proj.dir, 'schema-asker-bin');
    const comp = spawnSync('bun', ['build', '--compile', proj.entry, '--outfile', binPath], {
      cwd: proj.ws,
      env: proj.env,
      encoding: 'utf8',
      timeout: 90_000,
    });
    expect(comp.status, `${comp.stdout}\n${comp.stderr}`).toBe(0);
    await runHttp2026(binPath, []);
  }, 120_000);

  test('A2A: skill input-required with about and schema data part', async () => {

    // A2A skill (input-required with about + schema data part)
    const a2aPort = reserveFreePortSync();
    const a2aBase = `http://127.0.0.1:${a2aPort}`;
    const a2aSrv = spawn(process.execPath, [proj.entry, '--cli-mode', 'a2a', '--cli-host', '127.0.0.1', '--cli-port', String(a2aPort)], {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: proj.env,
    });
    try {
      await waitForUrl(`${a2aBase}/.well-known/agent-card.json`);
      const rpc = async (id, method, params) => {
        const res = await fetch(`${a2aBase}/a2a`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        });
        return res.json();
      };

      const sent = await rpc(1, 'SendMessage', {
        message: {
          messageId: 'm0',
          role: 'ROLE_USER',
          parts: [{ text: 'configure' }],
        },
        metadata: { skill: 'configureSkill' },
      });
      let task = sent.result.task;
      let sawA2aDbAbout = false;
      for (let round = 0; round < 10; round++) {
        const st = String(task.status.state);
        if (st === 'TASK_STATE_COMPLETED') break;
        expect(st).toBe('TASK_STATE_INPUT_REQUIRED');
        const msg = task.status.message;
        const msgText = (msg.parts || []).filter((p) => typeof p.text === 'string').map((p) => p.text).join('\n');
        const schema = (msg.parts || []).find((p) => p.mediaType === 'application/schema+json')?.data;
        if (msgText.includes('db: Database')) sawA2aDbAbout = true;
        const data = answerForSchemaCall('a2a', msgText, schema);
        const reply = await rpc(round + 2, 'SendMessage', {
          message: {
            messageId: `m${round + 1}`,
            taskId: task.id,
            contextId: task.contextId,
            role: 'ROLE_USER',
            parts: [{ data }],
          },
        });
        task = reply.result.task;
      }
      expect(sawA2aDbAbout).toBe(true);
      expect(String(task.status.state)).toBe('TASK_STATE_COMPLETED');
      const artifact = task.artifacts[0].parts[0].data;
      expect(artifact).toEqual({
        name: 'a2a',
        env: 'prod',
        db: { host: 'a2a.db', port: 5432 },
        tags: ['a2a-tag'],
        auth: { token: 'a2a-tok' },
        region: 'eu-west-1',
      });
      expect(Object.hasOwn(artifact, 'optFlag')).toBe(false);
    } finally {
      try { a2aSrv.kill('SIGTERM'); } catch {}
    }
  }, 180_000);
});
