import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FNET_ENTRY = path.join(REPO_ROOT, 'src', 'fnet-cli', 'index.js');

function mkTemp(prefix, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, 'utf8');
  }
  return dir;
}

async function runCmd(cmd, args, { cwd } = {}) {
  const proc = Bun.spawn([cmd, ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [status, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { status, stdout, stderr };
}

describe('Group 4 B4: Bun retry.onRetry & dead flow key warnings (fnetai/cli#531)', () => {
  test('retry.onRetry runs after failed attempt, before wait, never after last attempt, and propagates errors', async () => {
    const tmp = mkTemp('fnet-b4-onretry-', {
      'fnet.yml': 'name: b4-retry\nfeatures:\n  s::runtime.type: bun\nflows: g::file://./src/index.yml\n',
      'src/flaky.js': [
        'export default async function flaky() {',
        '  const mode = globalThis.__b4Mode;',
        '  globalThis.__b4Log = globalThis.__b4Log || [];',
        '  globalThis.__b4Count = (globalThis.__b4Count || 0) + 1;',
        '  const n = globalThis.__b4Count;',
        '  globalThis.__b4Log.push({ kind: "attempt", n, t: Date.now() });',
        '  if (mode === "succeed-3" && n < 3) throw new Error(`fail-${n}`);',
        '  if (mode === "always-fail") throw new Error(`fail-${n}`);',
        '  if (mode === "hook-fail") throw new Error(`fail-${n}`);',
        '  return { n, log: globalThis.__b4Log };',
        '}',
      ].join('\n') + '\n',
      'src/index.yml': [
        'main:',
        '  steps:',
        '    - run:',
        '        retry:',
        '          attempts: 3',
        '          delay: 45',
        '          backoff: fixed',
        '          onRetry: e::globalThis.__b4Hook(attempt, error)',
        '        call: src:flaky',
        '        result: out',
        '    - ret:',
        '        return: v::out',
      ].join('\n') + '\n',
    });
    try {
      const b = await runCmd(process.execPath, [FNET_ENTRY, 'build', '--mode', 'file'], { cwd: tmp });
      expect(b.status, b.stderr).toBe(0);
      const entry = path.join(tmp, '.workspace', 'bun', 'src', 'default', 'index.js');

      const rOk = await runCmd(process.execPath, ['-e', `
        import Engine from ${JSON.stringify(entry)};
        globalThis.__b4Mode = 'succeed-3';
        globalThis.__b4Hook = (attempt, err) => { globalThis.__b4Log.push({ kind: 'hook', attempt, msg: err.message, t: Date.now() }); };
        const eng = new Engine();
        const res = await eng.run({});
        console.log(JSON.stringify(res));
      `], { cwd: tmp });
      expect(rOk.status, rOk.stderr).toBe(0);
      const okData = JSON.parse(rOk.stdout.trim());
      expect(okData.n).toBe(3);
      // attempt 1 -> hook 1 -> (~45ms) -> attempt 2 -> hook 2 -> (~45ms) -> attempt 3 (no hook after success)
      expect(okData.log.map((e) => `${e.kind}:${e.attempt ?? e.n}`)).toEqual([
        'attempt:1',
        'hook:1',
        'attempt:2',
        'hook:2',
        'attempt:3',
      ]);
      expect(okData.log[2].t - okData.log[1].t).toBeGreaterThanOrEqual(25);

      const rExhaust = await runCmd(process.execPath, ['-e', `
        import Engine from ${JSON.stringify(entry)};
        globalThis.__b4Mode = 'always-fail';
        globalThis.__b4Hook = (attempt, err) => { globalThis.__b4Log.push({ kind: 'hook', attempt, msg: err.message, t: Date.now() }); };
        const eng = new Engine();
        try {
          await eng.run({});
          process.exit(2);
        } catch (err) {
          console.log(JSON.stringify({ msg: err.message, log: globalThis.__b4Log }));
        }
      `], { cwd: tmp });
      expect(rExhaust.status, rExhaust.stderr).toBe(0);
      const exData = JSON.parse(rExhaust.stdout.trim());
      expect(exData.msg).toContain('Retry failed after 3 attempts');
      // Never runs onRetry after the last attempt (attempt 3)!
      expect(exData.log.map((e) => `${e.kind}:${e.attempt ?? e.n}`)).toEqual([
        'attempt:1',
        'hook:1',
        'attempt:2',
        'hook:2',
        'attempt:3',
      ]);

      const rHookFail = await runCmd(process.execPath, ['-e', `
        import Engine from ${JSON.stringify(entry)};
        globalThis.__b4Mode = 'hook-fail';
        globalThis.__b4Hook = async (attempt, err) => { globalThis.__b4Log.push({ kind: 'hook', attempt, msg: err.message, t: Date.now() }); throw new Error('hook-boom'); };
        const eng = new Engine();
        try {
          await eng.run({});
          process.exit(2);
        } catch (err) {
          console.log(JSON.stringify({ msg: err.message, log: globalThis.__b4Log }));
        }
      `], { cwd: tmp });
      expect(rHookFail.status, rHookFail.stderr).toBe(0);
      const hfData = JSON.parse(rHookFail.stdout.trim());
      expect(hfData.msg).toContain('hook-boom');
      expect(hfData.log.length).toBe(2);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test('warns on retry.on, explicit except.as/catchAs, and http.{responseType,followRedirects,validateStatus}', async () => {
    const tmp = mkTemp('fnet-b4-deadkeys-', {
      'fnet.yml': 'name: b4-warn\nfeatures:\n  s::runtime.type: bun\nflows: g::file://./src/index.yml\n',
      'src/index.yml': [
        'main:',
        '  steps:',
        '    - r:',
        '        retry:',
        '          attempts: 2',
        '          on: [NetworkError]',
        '        return: 1',
        '    - t1:',
        '        try:',
        '          steps:',
        '            - x:',
        '                return: 1',
        '        except:',
        '          as: customErr',
        '          catchAs: otherErr',
        '          steps:',
        '            - y:',
        '                return: 2',
        '    - h:',
        '        http:',
        '          url: https://example.com',
        '          responseType: text',
        '          followRedirects: false',
        '          validateStatus: true',
      ].join('\n') + '\n',
    });
    const tmpClean = mkTemp('fnet-b4-clean-', {
      'fnet.yml': 'name: b4-clean\nfeatures:\n  s::runtime.type: bun\nflows: g::file://./src/index.yml\n',
      'src/index.yml': [
        'main:',
        '  steps:',
        '    - t1:',
        '        try:',
        '          steps:',
        '            - x:',
        '                return: 1',
        '        except:',
        '          steps:',
        '            - y:',
        '                return: 2',
      ].join('\n') + '\n',
    });
    try {
      const rWarn = await runCmd(process.execPath, [FNET_ENTRY, 'build', '--mode', 'file'], { cwd: tmp });
      expect(rWarn.status, rWarn.stderr).toBe(0);
      expect(rWarn.stderr).toContain('retry.on');
      expect(rWarn.stderr).toContain('except.as/catchAs');
      expect(rWarn.stderr).toContain('http.responseType');
      expect(rWarn.stderr).toContain('http.followRedirects');
      expect(rWarn.stderr).toContain('http.validateStatus');

      const rClean = await runCmd(process.execPath, [FNET_ENTRY, 'build', '--mode', 'file'], { cwd: tmpClean });
      expect(rClean.status, rClean.stderr).toBe(0);
      expect(rClean.stderr).not.toContain('except.');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(tmpClean, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('retry: a written 0 is not a missing number (fnetai/cli#545)', () => {
  const flow = (type, retry) => mkTemp('fnet-retry-zero-', {
    'fnet.yml': `name: retry-zero\nfeatures:\n  s::runtime.type: ${type}\nflows: g::file://./src/index.yml\n`,
    'src/index.yml': `main:\n  steps:\n    - flaky:\n        retry: ${retry}\n        steps:\n          - fail:\n              raise: always\n`,
  });
  const build = (cwd) => runCmd(process.execPath, [FNET_ENTRY, 'build', '--mode', 'file'], { cwd });

  test('delay: 0 waits 0 ms on Bun and Rust, and a missing delay waits one second', async () => {
    const seen = {};
    for (const [type, name, file, find] of [
      ['bun', 'zero', 'src/default/blocks/B_0_0_retry.js', /initialDelay = (\d+)/],
      ['bun', 'none', 'src/default/blocks/B_0_0_retry.js', /initialDelay = (\d+)/],
      ['rust', 'zero', null, /__base_delay = [^;]*?json!\((\d+)/],
      ['rust', 'none', null, /__base_delay = [^;]*?json!\((\d+)/],
    ]) {
      const dir = flow(type, name === 'zero' ? '{ attempts: 2, delay: 0 }' : '{ attempts: 2 }');
      try {
        const run = await build(dir);
        expect(run.status, run.stderr).toBe(0);
        const root = path.join(dir, '.workspace', type);
        const text = file
          ? fs.readFileSync(path.join(root, file), 'utf8')
          : [...new Bun.Glob('src/**/*.rs').scanSync(root)].map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n');
        seen[`${type} ${name}`] = text.match(find)?.[1];
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    expect(seen).toEqual({ 'bun zero': '0', 'bun none': '1000', 'rust zero': '0', 'rust none': '1000' });
  }, 120_000);

  test('attempts: 0 is refused, as retry: 0 is', async () => {
    for (const retry of ['{ attempts: 0 }', '0']) {
      const dir = flow('bun', retry);
      try {
        const run = await build(dir);
        expect(run.status).not.toBe(0);
        expect(run.stdout + run.stderr).toContain('requires attempts >= 1');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 120_000);
});
