import { describe, test, expect, afterAll } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeCliErrorFormat } from '../src/builder/common/cli-error-format.js';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(REPO_ROOT, 'src', 'fnode-cli', 'index.js');
const FNET_CLI = path.join(REPO_ROOT, 'src', 'fnet-cli', 'index.js');

const tmpDirs = [];

function makeProject(prefix, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

function buildBunProject(cliEntry, dir) {
  const res = spawnSync(process.execPath, [cliEntry, 'build'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, NO_COLOR: '1' },
  });
  if (res.status !== 0) {
    throw new Error(`build failed (${res.status}):\n${res.stdout}\n${res.stderr}`);
  }
  const ws = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');
  return fs.existsSync(ws) ? ws : path.join(dir, '.workspace', 'dist', 'cli', 'esm', 'index.js');
}

function runCli(entry, args, { input, env = {} } = {}) {
  return spawnSync(process.execPath, [entry, ...args], {
    input,
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, NO_COLOR: '1', ...env },
  });
}

afterAll(() => {
  for (const d of tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe('Structured CLI error format (--cli-error-format, #271, Bun)', () => {
  test('normalizeCliErrorFormat validates values without mutating input', () => {
    expect(normalizeCliErrorFormat({})).toBe('text');
    expect(normalizeCliErrorFormat({ error_format: null })).toBe('text');
    expect(normalizeCliErrorFormat({ error_format: 'text' })).toBe('text');
    expect(normalizeCliErrorFormat({ error_format: 'json' })).toBe('json');
    expect(() => normalizeCliErrorFormat({ error_format: 'yaml' })).toThrow(/cli\.error_format/);

    const dir = makeProject('fnet-errfmt-bad-', {
      'fnode.yml': `name: bad-errfmt\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    error_format: yaml\n`,
      'src/index.js': `export default async () => ({ ok: true });\n`,
    });
    const res = spawnSync(process.execPath, [FNODE_CLI, 'build', '--mode', 'file'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, NO_COLOR: '1' },
    });
    expect(res.status).not.toBe(0);
    expect(`${res.stdout}\n${res.stderr}`).toContain('cli.error_format');
  }, 60_000);

  test('Bun node covers default, pipeline, pre-start errors, param error_format, call/1 parity, and secret redaction (frozen + toJSON)', () => {
    const dir = makeProject('fnode-errfmt-', {
      'fnode.yml': [
        'name: errfmt-node',
        'input:',
        '  type: object',
        '  properties:',
        '    kind: { type: string }',
        '    error_format: { type: string }',
        '  required: [kind]',
        'secrets:',
        '  api_key:',
        '    description: Secret API key',
        'features:',
        '  runtime:',
        '    type: bun',
        '  app: false',
        '  cli:',
        '    pipeline:',
        '      enabled: true',
        '',
      ].join('\n'),
      'src/index.js': [
        'export default async (input, ctx) => {',
        '  if (input.kind === "ok") return { got_error_format: input.error_format ?? null };',
        '  if (input.kind === "named") {',
        '    const err = new Error("boom");',
        '    err.name = "drink.unknown";',
        '    err.code = "NOT_ON_MENU";',
        '    err.status = 404;',
        '    throw err;',
        '  }',
        '  if (input.kind === "plain") throw new Error("plain failure");',
        '  if (input.kind === "frozen_secret") {',
        '    const sec = await ctx.secret("api_key");',
        '    const err = new Error("leaked " + sec);',
        '    err.name = "sec." + sec;',
        '    err.code = "CODE_" + sec;',
        '    Object.freeze(err);',
        '    throw err;',
        '  }',
        '  if (input.kind === "tojson_secret") {',
        '    const sec = await ctx.secret("api_key");',
        '    throw { toJSON() { return { secret: sec }; }, message: "msg " + sec, name: "n." + sec, code: "c." + sec, status: 500 };',
        '  }',
        '  if (input.kind === "uncaught") {',
        '    const sec = await ctx.secret("api_key");',
        '    setTimeout(() => { throw new Error("uncaught " + sec); }, 5);',
        '    await new Promise(() => {});',
        '  }',
        '  if (input.kind === "unhandled") {',
        '    const sec = await ctx.secret("api_key");',
        '    Promise.reject(new Error("unhandled " + sec));',
        '    await new Promise(() => {});',
        '  }',
        '  return { ok: true };',
        '};',
        '',
      ].join('\n'),
    });
    const entry = buildBunProject(FNODE_CLI, dir);
    const secVal = 'super-secret-token-271';

    // 1. Default text mode unchanged
    const txt = runCli(entry, ['--kind', 'named']);
    expect(txt.status).toBe(1);
    expect(txt.stderr.trim()).toBe('boom');
    expect(txt.stdout).toBe('');

    // 2. Invalid --cli-error-format value prints plain text and exits 1
    const badFlag = runCli(entry, ['--kind', 'ok', '--cli-error-format', 'yaml']);
    expect(badFlag.status).toBe(1);
    expect(badFlag.stderr).toContain('--cli-error-format');
    expect(badFlag.stderr.trim().startsWith('{')).toBe(false);

    // 3. Project param error_format is NOT stolen by --cli-error-format
    const paramOk = runCli(entry, ['--kind', 'ok', '--error_format', 'mine', '--stdout-format', 'json']);
    expect(paramOk.status).toBe(0);
    expect(JSON.parse(paramOk.stdout)).toEqual({ got_error_format: 'mine' });

    // 4. Default mode JSON output has exact canonical key order (message, name, code, status)
    const jNamed = runCli(entry, ['--kind', 'named', '--cli-error-format', 'json']);
    expect(jNamed.status).toBe(1);
    expect(jNamed.stdout).toBe('');
    expect(jNamed.stderr.trim()).toBe('{"error":{"message":"boom","name":"drink.unknown","code":"NOT_ON_MENU","status":404}}');

    // 5. Plain Error omits name/code/status
    const jPlain = runCli(entry, ['--kind', 'plain', '--cli-error-format', 'json']);
    expect(jPlain.status).toBe(1);
    expect(jPlain.stderr.trim()).toBe('{"error":{"message":"plain failure"}}');

    // 6. call/1 output matches identically
    const callRes = runCli(entry, ['--cli-mode', 'call'], { input: JSON.stringify({ kind: 'named' }) });
    expect(callRes.status).toBe(1);
    expect(callRes.stdout.trim()).toBe(jNamed.stderr.trim());

    // 7. Pipeline lines & full emit pure JSON line (no prefix)
    const pLines = runCli(entry, ['--cli-mode', 'pipeline', '--cli-error-format', 'json'], {
      input: '{"kind":"ok"}\n{"kind":"named"}\n',
    });
    expect(pLines.status).toBe(0);
    expect(JSON.parse(pLines.stdout.trim())).toEqual({ got_error_format: null });
    expect(pLines.stderr.trim()).toBe('{"error":{"message":"boom","name":"drink.unknown","code":"NOT_ON_MENU","status":404}}');

    const pFull = runCli(entry, ['--cli-mode', 'pipeline', '--pipeline-mode', 'full', '--cli-error-format', 'json'], {
      input: '{"kind":"named"}',
    });
    expect(pFull.status).toBe(1);
    expect(pFull.stderr.trim()).toBe('{"error":{"message":"boom","name":"drink.unknown","code":"NOT_ON_MENU","status":404}}');

    // 8. Pre-start errors (--json invalid, validation failure, unknown mode, bad pipeline inputs/flags) emit canonical names
    const badJson = runCli(entry, ['--json', '{bad', '--cli-error-format', 'json']);
    expect(badJson.status).toBe(1);
    const badJsonParsed = JSON.parse(badJson.stderr.trim());
    expect(badJsonParsed.error.name).toBe('InputError');
    expect(badJsonParsed.error.message).toContain('Invalid JSON for --json');

    const badVal = runCli(entry, ['--cli-error-format', 'json']);
    expect(badVal.status).toBe(1);
    const badValParsed = JSON.parse(badVal.stderr.trim());
    expect(badValParsed.error.name).toBe('ValidationError');
    expect(badValParsed.error.message).toContain('Validation Errors:');

    const badMode = runCli(entry, ['--cli-mode', 'nope', '--cli-error-format', 'json']);
    expect(badMode.status).toBe(1);
    expect(JSON.parse(badMode.stderr.trim()).error.name).toBe('InputError');

    const badPipeLine = runCli(entry, ['--cli-mode', 'pipeline', '--cli-error-format', 'json'], {
      input: '{bad\n{"kind":"ok"}\n',
    });
    expect(badPipeLine.status).toBe(0);
    expect(JSON.parse(badPipeLine.stderr.trim()).error.name).toBe('InputError');

    const badPipeVal = runCli(entry, ['--cli-mode', 'pipeline', '--cli-error-format', 'json'], {
      input: '{}\n',
    });
    expect(badPipeVal.status).toBe(0);
    expect(JSON.parse(badPipeVal.stderr.trim()).error.name).toBe('ValidationError');

    const badPipeFull = runCli(entry, ['--cli-mode', 'pipeline', '--pipeline-mode', 'full', '--cli-error-format', 'json'], {
      input: '{bad',
    });
    expect(badPipeFull.status).toBe(1);
    expect(JSON.parse(badPipeFull.stderr.trim()).error.name).toBe('InputError');

    const badPipeOrder = runCli(entry, ['--cli-mode', 'pipeline', '--pipeline-order', 'nope', '--cli-error-format', 'json']);
    expect(badPipeOrder.status).toBe(1);
    expect(JSON.parse(badPipeOrder.stderr.trim()).error.name).toBe('InputError');

    // 9. Frozen error & toJSON() secret redaction on finished facts
    const fz = runCli(entry, ['--kind', 'frozen_secret', '--cli-error-format', 'json'], { env: { API_KEY: secVal } });
    expect(fz.status).toBe(1);
    expect(fz.stderr).not.toContain(secVal);
    expect(fz.stderr).toContain('[secret api_key]');

    const tj = runCli(entry, ['--kind', 'tojson_secret', '--cli-error-format', 'json'], { env: { API_KEY: secVal } });
    expect(tj.status).toBe(1);
    expect(tj.stderr).not.toContain(secVal);
    expect(tj.stderr).toContain('[secret api_key]');

    // 10. uncaughtException & unhandledRejection in default + pipeline JSON mode (and text stays raw)
    for (const kind of ['uncaught', 'unhandled']) {
      const defJson = runCli(entry, ['--kind', kind, '--cli-error-format', 'json'], { env: { API_KEY: secVal } });
      expect(defJson.status).toBe(1);
      expect(defJson.stderr).not.toContain(secVal);
      const defParsed = JSON.parse(defJson.stderr.trim());
      expect(defParsed.error.message).toContain(`${kind} [secret api_key]`);

      const defTxt = runCli(entry, ['--kind', kind], { env: { API_KEY: secVal } });
      expect(defTxt.status).toBe(1);
      expect(defTxt.stderr.trim().startsWith('{"error":')).toBe(false);

      const pipJson = runCli(entry, ['--cli-mode', 'pipeline', '--cli-error-format', 'json'], {
        input: JSON.stringify({ kind }) + '\n',
        env: { API_KEY: secVal },
      });
      expect(pipJson.status).toBe(1);
      expect(pipJson.stderr).not.toContain(secVal);
      expect(JSON.parse(pipJson.stderr.trim()).error.message).toContain(`${kind} [secret api_key]`);
    }
  }, 180_000);

  test('Bun 1 MB JSON error survives slow stderr reader and exits cleanly on closed stderr', async () => {
    const dir = makeProject('fnode-errfmt-pipe-', {
      'fnode.yml': `name: errfmt-pipe\nfeatures:\n  runtime:\n    type: bun\n  app: false\n`,
      'src/index.js': `export default async () => { throw new Error("x".repeat(1024 * 1024)); };\n`,
    });
    const entry = buildBunProject(FNODE_CLI, dir);

    const slowResult = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [entry, '--cli-error-format', 'json'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30_000,
        env: { ...process.env, NO_COLOR: '1' },
      });
      const chunks = [];
      let timer = null;
      child.on('error', reject);
      child.stderr.on('data', (c) => {
        chunks.push(c);
        child.stderr.pause();
        timer = setTimeout(() => child.stderr.resume(), 2);
      });
      child.stderr.pause();
      let code = null;
      let ended = false;
      const done = () => {
        if (code !== null && ended) {
          if (timer) clearTimeout(timer);
          resolve({ code, out: Buffer.concat(chunks).toString('utf8') });
        }
      };
      child.on('exit', (c) => {
        code = c;
        done();
      });
      child.stderr.on('end', () => {
        ended = true;
        done();
      });
      setTimeout(() => child.stderr.resume(), 100);
    });
    expect(slowResult.code).toBe(1);
    const parsed = JSON.parse(slowResult.out.trim());
    expect(parsed.error.message.length).toBe(1024 * 1024);

    const closedResult = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [entry, '--cli-error-format', 'json'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30_000,
        env: { ...process.env, NO_COLOR: '1' },
      });
      child.on('error', reject);
      child.stderr.destroy();
      child.on('exit', (code, signal) => resolve({ code, signal }));
    });
    expect(closedResult.code).toBe(1);
    expect(closedResult.signal).toBe(null);
  }, 120_000);

  test('Bun flow with features.cli.error_format: json and cli.extend works identically', () => {
    const dir = makeProject('fnet-errfmt-ext-', {
      'fnet.yml': `name: errfmt-flow\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    extend: true\n    error_format: json\n`,
      'cli/index.js': `export default async function run(args, { Engine }) { return new Engine().run(args); }\n`,
      'fnet/flows.yaml': `main:\n  steps:\n    - fail:\n        raise:\n          name: flow.boom\n          code: E_BOOM\n          status: 422\n          message: flow failed\n`,
    });
    const entry = buildBunProject(FNET_CLI, dir);
    const res = runCli(entry, []);
    expect(res.status).toBe(1);
    expect(res.stderr.trim()).toBe('{"error":{"message":"flow failed","name":"flow.boom","code":"E_BOOM","status":422}}');

    // --cli-error-format text overrides baked-in json setting
    const txt = runCli(entry, ['--cli-error-format', 'text']);
    expect(txt.status).toBe(1);
    expect(txt.stderr.trim()).toBe('flow failed');

    // Invalid flag still prints plain text even when default is json
    const bad = runCli(entry, ['--cli-error-format', 'bad']);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('--cli-error-format');
    expect(bad.stderr.trim().startsWith('{')).toBe(false);
  }, 120_000);
});
