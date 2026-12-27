import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';

const ROOT = path.resolve(import.meta.dir, '..');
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
  '  if (mode === "multiline-line") {',
  '    const line = key.split("\\n")[1] || key;',
  '    Promise.reject(new Error("mid " + line));',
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

    // 4. Multi-line secret: full value AND single individual line (>=4 chars)
    const defMlFull = runEntry(entry, ['--mode', 'unhandled'], { API_KEY: MULTI_SECRET });
    expect(defMlFull.status).toBe(1);
    expect(defMlFull.stderr).toContain('[secret api_key]');
    expect(defMlFull.stderr).not.toContain('KEY-MID-22222');

    const defMlLine = runEntry(entry, ['--mode', 'multiline-line'], { API_KEY: MULTI_SECRET });
    expect(defMlLine.status).toBe(1);
    expect(defMlLine.stderr).toContain('[secret api_key]');
    expect(defMlLine.stderr).not.toContain('KEY-MID-22222');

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

  test('steps aside when user code listens on unhandledRejection/uncaughtException (text and json)', () => {
    const { entry } = buildNode('crash-user-listener', CRASH_NODE_SRC);
    for (const fmt of ['text', 'json']) {
      for (const mode of ['user-rej', 'user-exc']) {
        const res = runEntry(entry, ['--mode', mode, '--cli-error-format', fmt]);
        expect({ fmt, mode, status: res.status, stderr: res.stderr }).toMatchObject({ status: 0 });
        expect(res.stderr, `${fmt} ${mode}`).not.toContain('[secret api_key]');
        expect(res.stderr, `${fmt} ${mode}`).not.toContain('{"error":');
      }
    }
  }, 60_000);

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
    expect(cliCode).not.toContain("installCrashHandlers('text')");
  }, 60_000);
});
