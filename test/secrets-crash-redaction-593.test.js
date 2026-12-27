import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const TMP_DIRS = [];

function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

afterAll(() => {
  while (TMP_DIRS.length > 0) {
    const dir = TMP_DIRS.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

const SECRET_VAL = 'sk-crash-secret-918273645';
const MULTI_SECRET = 'KEY-HEAD-11111\nKEY-MID-22222\nKEY-TAIL-33333';

function buildNode(name, nodeSrc, fnodeExtra = '') {
  const dir = makeTempDir(`fnet-593-${name}-`);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnode.yml'),
    [
      `name: ${name}`,
      'features:',
      '  runtime:',
      '    type: bun',
      '  cli:',
      '    enabled: true',
      '    http:',
      '      enabled: true',
      '    pipeline:',
      '      enabled: true',
      'secrets:',
      '  api_key:',
      '    description: API key for crash redaction tests',
      fnodeExtra,
      '',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'src', 'index.js'), nodeSrc, 'utf8');
  const build = spawnSync(process.execPath, [FNODE_CLI, 'build'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 60_000,
  });
  expect({ name, status: build.status, out: build.stdout, err: build.stderr }).toMatchObject({ status: 0 });
  return {
    dir,
    entry: path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js'),
  };
}

function runBin(binPath, args = [], envExtra = {}, input = undefined) {
  return spawnSync(binPath, args, {
    env: { ...process.env, API_KEY: SECRET_VAL, ...envExtra },
    input,
    encoding: 'utf8',
    timeout: 15_000,
  });
}

function runEntry(entry, args = [], envExtra = {}, input = undefined) {
  return spawnSync(process.execPath, [entry, ...args], {
    env: { ...process.env, API_KEY: SECRET_VAL, ...envExtra },
    input,
    encoding: 'utf8',
    timeout: 15_000,
  });
}

async function runHttpCrash(entry, extraArgs = []) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(
    process.execPath,
    [entry, '--cli-mode', 'http', '--cli-host', '127.0.0.1', '--cli-port', String(port), ...extraArgs],
    {
      env: { ...process.env, API_KEY: SECRET_VAL },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => { stdout += String(c); });
  child.stderr.on('data', (c) => { stderr += String(c); });

  const deadline = Date.now() + 8000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`).catch(() => null);
      if (r) {
        ready = true;
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 30));
  }
  expect(ready, `http server ready stdout=${stdout} stderr=${stderr}`).toBe(true);

  fetch(`http://127.0.0.1:${port}/crash-http`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'unhandled' }),
  }).catch(() => {});

  const [code] = await Promise.race([
    once(child, 'close'),
    new Promise((_, rej) => setTimeout(() => { child.kill('SIGKILL'); rej(new Error('http server did not exit on crash')); }, 8000)),
  ]);
  return { code, stdout, stderr };
}

const CRASH_NODE_SRC = [
  'export default async (input = {}, { secret } = {}) => {',
  '  const key = await secret("api_key");',
  '  const mode = input.mode || "unhandled";',
  '  if (mode === "ok") return { ok: true };',
  '  if (mode === "unhandled") {',
  '    Promise.reject(new Error("late " + key));',
  '    await new Promise((r) => setTimeout(r, 40));',
  '    return { ok: true };',
  '  }',
  '  if (mode === "uncaught") {',
  '    setTimeout(() => { throw new Error("boom " + key); }, 10);',
  '    await new Promise((r) => setTimeout(r, 120));',
  '    return { ok: true };',
  '  }',
  '  if (mode === "string") {',
  '    Promise.reject("late-str " + key);',
  '    await new Promise((r) => setTimeout(r, 40));',
  '    return { ok: true };',
  '  }',
  '  if (mode === "user-rej") {',
  '    process.on("unhandledRejection", () => {});',
  '    Promise.reject(new Error("handled-by-user " + key));',
  '    await new Promise((r) => setTimeout(r, 60));',
  '    return { ok: true };',
  '  }',
  '  if (mode === "user-exc") {',
  '    process.on("uncaughtException", () => {});',
  '    setTimeout(() => { throw new Error("handled-by-user " + key); }, 10);',
  '    await new Promise((r) => setTimeout(r, 80));',
  '    return { ok: true };',
  '  }',
  '  if (mode === "user-once-rej") {',
  '    process.once("unhandledRejection", () => {});',
  '    Promise.reject(new Error("handled-by-once " + key));',
  '    await new Promise((r) => setTimeout(r, 60));',
  '    return { ok: true };',
  '  }',
  '  if (mode === "user-once-exc") {',
  '    process.once("uncaughtException", () => {});',
  '    setTimeout(() => { throw new Error("handled-by-once " + key); }, 10);',
  '    await new Promise((r) => setTimeout(r, 80));',
  '    return { ok: true };',
  '  }',
  '  return { ok: false };',
  '};',
  '',
].join('\n');

describe('Bun crash secret redaction (#593)', () => {
  test('redacts unhandledRejection, uncaughtException, string rejection, and multi-line secret in default, pipeline, http, and compiled modes', async () => {
    const { dir, entry } = buildNode('crash-http', CRASH_NODE_SRC);

    // 1. Default text mode: unhandledRejection
    const defRej = runEntry(entry, ['--mode', 'unhandled']);
    expect(defRej.status).toBe(1);
    expect(defRej.stderr).toContain('[secret api_key]');
    expect(defRej.stderr).not.toContain(SECRET_VAL);

    // 2. Default text mode: uncaughtException
    const defExc = runEntry(entry, ['--mode', 'uncaught']);
    expect(defExc.status).toBe(1);
    expect(defExc.stderr).toContain('[secret api_key]');
    expect(defExc.stderr).not.toContain(SECRET_VAL);

    // 3. String rejection preserves Bun `error: text` form without surrounding quotes
    const defStr = runEntry(entry, ['--mode', 'string']);
    expect(defStr.status).toBe(1);
    expect(defStr.stderr).toContain('error: late-str [secret api_key]');
    expect(defStr.stderr).not.toContain('"late-str ');
    expect(defStr.stderr).not.toContain(SECRET_VAL);

    // 4. Multi-line secret: whole value is redacted (redact() matches whole values, matching Rust).
    const defMlFull = runEntry(entry, ['--mode', 'unhandled'], { API_KEY: MULTI_SECRET });
    expect(defMlFull.status).toBe(1);
    expect(defMlFull.stderr).toContain('[secret api_key]');
    expect(defMlFull.stderr).not.toContain('KEY-MID-22222');

    // 5. Pipeline text mode
    const pipeRej = runEntry(entry, ['--cli-mode', 'pipeline'], {}, JSON.stringify({ mode: 'unhandled' }) + '\n');
    expect(pipeRej.status).toBe(1);
    expect(pipeRej.stderr).toContain('[secret api_key]');
    expect(pipeRej.stderr).not.toContain(SECRET_VAL);

    // 6. HTTP server mode (text format AND json format — servers always emit redacted text crash)
    const httpText = await runHttpCrash(entry);
    expect(httpText.code).toBe(1);
    expect(httpText.stderr).toContain('[secret api_key]');
    expect(httpText.stderr).not.toContain(SECRET_VAL);

    const httpJson = await runHttpCrash(entry, ['--cli-error-format', 'json']);
    expect(httpJson.code).toBe(1);
    expect(httpJson.stderr).toContain('[secret api_key]');
    expect(httpJson.stderr).not.toContain(SECRET_VAL);
    expect(httpJson.stderr.trim().startsWith('{"error":')).toBe(false);

    // 7. Compiled binary
    const binPath = path.join(dir, 'crash-bin');
    const compile = spawnSync(process.execPath, ['build', '--compile', entry, '--outfile', binPath], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect({ status: compile.status, out: compile.stdout, err: compile.stderr }).toMatchObject({ status: 0 });
    const binRej = runBin(binPath, ['--mode', 'unhandled']);
    expect(binRej.status).toBe(1);
    expect(binRej.stderr).toContain('[secret api_key]');
    expect(binRej.stderr).not.toContain(SECRET_VAL);

    const binExc = runBin(binPath, ['--mode', 'uncaught']);
    expect(binExc.status).toBe(1);
    expect(binExc.stderr).toContain('[secret api_key]');
    expect(binExc.stderr).not.toContain(SECRET_VAL);

    // 8. Normal end exits 0 promptly (handler does not keep event loop alive)
    const t0 = Date.now();
    const okRun = runEntry(entry, ['--mode', 'ok']);
    expect(okRun.status).toBe(0);
    expect(Date.now() - t0).toBeLessThan(2000);
  }, 120_000);

  test('steps aside when user code listens (process.on and process.once) in text and json', () => {
    const { entry } = buildNode('crash-user-listener', CRASH_NODE_SRC);
    for (const fmt of ['text', 'json']) {
      for (const mode of ['user-rej', 'user-exc', 'user-once-rej', 'user-once-exc']) {
        const res = runEntry(entry, ['--mode', mode, '--cli-error-format', fmt]);
        expect({ fmt, mode, status: res.status, stderr: res.stderr }).toMatchObject({ status: 0 });
        expect(res.stderr, `${fmt} ${mode}`).not.toContain('[secret api_key]');
        expect(res.stderr, `${fmt} ${mode}`).not.toContain('{"error":');
      }
    }
  }, 60_000);

  test('coordinates with running shell: (@fnet/end-tree): redacts once, sends SIGTERM, and respects user listeners', () => {
    const dir = makeTempDir('fnet-593-shell-');
    const toldFile = path.join(dir, 'told.txt');
    const readyFile = path.join(dir, 'ready.txt');
    const shortFlag = path.join(dir, 'short.flag');
    const trapScript = path.join(dir, 'trap.sh');
    fs.writeFileSync(
      trapScript,
      [
        '#!/bin/sh',
        `trap 'echo TOLD >> "${toldFile}"; sleep 0.1; exit 0' TERM`,
        `echo READY > "${readyFile}"`,
        `if [ -f "${shortFlag}" ]; then sleep 0.3; exit 0; fi`,
        'while true; do sleep 0.05; done',
        '',
      ].join('\n'),
      { mode: 0o755 }
    );
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'fnet.yml'),
      [
        'name: crash-shell-593',
        'secrets:',
        '  api_key:',
        '    description: API key for shell crash test',
        'features:',
        '  runtime:',
        '    type: bun',
        '  app: false',
        '  print_steps: false',
        '  cli: true',
        '',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'crash.js'),
      [
        'import fs from "node:fs";',
        'export default async function ({ kind, userListen, extraEndTree, key }) {',
        '  if (userListen) {',
        '    process.once(kind === "exc" ? "uncaughtException" : "unhandledRejection", () => {});',
        '  }',
        '  if (extraEndTree) {',
        '    const ev = kind === "exc" ? "uncaughtException" : "unhandledRejection";',
        '    const shared = (globalThis[Symbol.for("@fnet/ending")] ??= { ending: new Set(), listeners: new Set(), id: null });',
        '    const dummy = (msg) => {',
        '      if (process.listeners(ev).some((f) => !shared.listeners.has(f))) return;',
        '      console.error("SECOND-COPY-REPORT " + msg);',
        '    };',
        '    shared.listeners.add(dummy);',
        '    process.on(ev, dummy);',
        '  }',
        '  const deadline = Date.now() + 5000;',
        `  while (!fs.existsSync(${JSON.stringify(readyFile)})) {`,
        '    if (Date.now() > deadline) throw new Error("shell did not start");',
        '    await new Promise((r) => setTimeout(r, 15));',
        '  }',
        '  if (kind === "rej") Promise.reject(new Error("shell-boom " + key));',
        '  else if (kind === "exc") setTimeout(() => { throw new Error("shell-boom " + key); }, 10);',
        '  await new Promise((r) => setTimeout(r, 120));',
        '  return { ok: true };',
        '}',
        '',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'fnet', 'flows.yaml'),
      [
        'main:',
        '  params:',
        '    - kind: rej',
        '    - userListen: false',
        '    - extraEndTree: false',
        '  steps:',
        '    - sec:',
        '        assign:',
        "          - apiKey: e::await engine.secret('api_key')",
        '    - par:',
        '        strategy: race',
        '        parallel:',
        '          - sh:',
        '              shell:',
        '                commands:',
        `                  - "${trapScript}"`,
        '          - cr:',
        '              call: src:crash',
        '              args:',
        '                kind: v::kind',
        '                userListen: v::userListen',
        '                extraEndTree: v::extraEndTree',
        '                key: v::apiKey',
        '    - done:',
        '        return: { ok: true }',
        '',
      ].join('\n'),
      'utf8'
    );
    const build = spawnSync(process.execPath, [FNET_CLI, 'build'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect({ status: build.status, out: build.stdout, err: build.stderr }).toMatchObject({ status: 0 });
    const entry = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');

    for (const fmt of ['text', 'json']) {
      for (const kind of ['rej', 'exc']) {
        if (fs.existsSync(toldFile)) fs.unlinkSync(toldFile);
        if (fs.existsSync(readyFile)) fs.unlinkSync(readyFile);
        const res = runEntry(entry, ['--kind', kind, '--cli-error-format', fmt]);
        expect({ fmt, kind, status: res.status, stderr: res.stderr }).toMatchObject({ status: 1 });
        expect(res.stderr, `${fmt} ${kind}`).toContain('[secret api_key]');
        expect(res.stderr, `${fmt} ${kind}`).not.toContain(SECRET_VAL);
        const matches = res.stderr.split('shell-boom [secret api_key]').length - 1;
        expect(matches, `${fmt} ${kind} printed once: ${res.stderr}`).toBe(1);
        if (fmt === 'json') {
          const jsonLines = res.stderr.split('\n').filter((l) => l.startsWith('{"error":'));
          expect(jsonLines.length, `${fmt} ${kind} json lines`).toBe(1);
          expect(JSON.parse(jsonLines[0]).error.message).toBe('shell-boom [secret api_key]');
        }
        expect(fs.existsSync(toldFile), `${fmt} ${kind} child got SIGTERM`).toBe(true);
      }
    }

    // Two copies of @fnet/end-tree listening: crash text still printed exactly once, zero leak.
    if (fs.existsSync(toldFile)) fs.unlinkSync(toldFile);
    if (fs.existsSync(readyFile)) fs.unlinkSync(readyFile);
    const twoCopies = runEntry(entry, ['--kind', 'rej', '--extraEndTree', 'true', '--cli-error-format', 'text']);
    expect(twoCopies.status).toBe(1);
    expect(twoCopies.stderr).not.toContain(SECRET_VAL);
    expect(twoCopies.stderr).not.toContain('SECOND-COPY-REPORT');
    expect(twoCopies.stderr.split('shell-boom [secret api_key]').length - 1).toBe(1);
    expect(fs.existsSync(toldFile)).toBe(true);

    // User listener + running shell: program lives on cleanly (exit 0), zero crash output from us or end-tree.
    if (fs.existsSync(toldFile)) fs.unlinkSync(toldFile);
    if (fs.existsSync(readyFile)) fs.unlinkSync(readyFile);
    fs.writeFileSync(shortFlag, '1', 'utf8');
    const userWithShell = runEntry(entry, ['--kind', 'rej', '--userListen', 'true', '--cli-error-format', 'text']);
    expect({ status: userWithShell.status, stderr: userWithShell.stderr }).toMatchObject({ status: 0 });
    expect(userWithShell.stderr).not.toContain('shell-boom');
    expect(userWithShell.stderr).not.toContain('[secret api_key]');
    expect(userWithShell.stderr).not.toContain(SECRET_VAL);
  }, 120_000);

  test('project without secrets: emits no crash-redaction handler', () => {
    const dir = makeTempDir('fnet-593-no-secrets-');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'fnode.yml'),
      'name: no-secrets-593\nfeatures:\n  runtime:\n    type: bun\n  cli:\n    enabled: true\n',
      'utf8'
    );
    fs.writeFileSync(path.join(dir, 'src', 'index.js'), 'export default async () => ({ ok: true });\n', 'utf8');
    const build = spawnSync(process.execPath, [FNODE_CLI, 'build', '--mode', 'file'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(build.status, `${build.stdout}\n${build.stderr}`).toBe(0);
    const cliCode = fs.readFileSync(path.join(dir, '.workspace', 'bun', 'src', 'cli', 'index.js'), 'utf8');
    expect(cliCode).not.toContain('formatCrashText');
    expect(cliCode).not.toContain('redactText');
    expect(cliCode).not.toContain('installTextCrashHandlers');
  }, 60_000);
});
