// Regression tests for fnetai/cli#567: when child_process.spawn returns a streamless/pidless object
// (e.g. EMFILE under a lowered hard fd limit), pipeline: and call: bin: must settle via the `error`
// event with PipelineError / BinaryCallError and the OS error code instead of throwing TypeError.
import { describe, test, expect, afterAll } from 'bun:test';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import nunjucks from 'nunjucks';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const FBIN_CLI = path.join(ROOT, 'src', 'fbin-cli', 'index.js');
const IS_WIN = process.platform === 'win32';

const tmpDirs = [];
function makeTmp(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe('pipeline: and call: bin: handle streamless EMFILE spawns (fnetai/cli#567)', () => {
  test('unit: streamless/pidless spawn emitting EMFILE settles with PipelineError / BinaryCallError', async () => {
    const dir = makeTmp('fnet-567-unit-');
    const tplRoot = path.join(ROOT, 'template', 'common');
    const env = new nunjucks.Environment(new nunjucks.FileSystemLoader(tplRoot, { noCache: true }), { autoescape: false });
    const rendered = env.render('call-bin.js.njk', { secretsEnabled: false });

    const endTreeSrc = path.join(tplRoot, 'end-tree.js');
    fs.copyFileSync(endTreeSrc, path.join(dir, 'end-tree.js'));

    // Replace process.getBuiltinModule inside the rendered module for a deterministic fake spawn.
    const helperPath = path.join(dir, 'call-bin.mjs');
    fs.writeFileSync(helperPath, rendered, 'utf8');

    const fakeBin = path.join(dir, 'fake-callee.sh');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const sha = new Bun.CryptoHasher('sha256').update(fs.readFileSync(fakeBin)).digest('hex');
    const metaDir = path.join(dir, 'home', '.fnet', 'metadata');
    fs.mkdirSync(metaDir, { recursive: true });
    fs.writeFileSync(path.join(metaDir, 'binaries.json'), JSON.stringify({
      binaries: {
        emfilebin: {
          name: 'emfilebin',
          path: fakeBin,
          sha256: sha,
          protocols: ['call/1'],
        },
      },
    }), 'utf8');

    const origGetBuiltin = process.getBuiltinModule;
    const origHome = process.env.HOME;
    const fakeSpawn = () => {
      const ee = new EventEmitter();
      // Mirrors Bun/Node EMFILE return shape: no pid, no stdin/stdout/stderr streams.
      queueMicrotask(() => {
        const err = new Error('EMFILE: too many open files, socketpair');
        err.code = 'EMFILE';
        ee.emit('error', err);
      });
      return ee;
    };

    try {
      process.env.HOME = path.join(dir, 'home');
      process.getBuiltinModule = (name) => {
        const mod = origGetBuiltin.call(process, name);
        if (name === 'node:child_process' || name === 'child_process') {
          return { ...mod, spawn: fakeSpawn };
        }
        return mod;
      };
      const mod = await import(`${helperPath}?t=${Date.now()}`);

      const origSetTimeout = globalThis.setTimeout;
      const origClearTimeout = globalThis.clearTimeout;
      const activeTimers = new Map();
      globalThis.setTimeout = (...args) => {
        const id = origSetTimeout(...args);
        activeTimers.set(id, Number(args[1]) || 0);
        return id;
      };
      globalThis.clearTimeout = (id) => {
        activeTimers.delete(id);
        return origClearTimeout(id);
      };

      const remainingLongTimers = () => [...activeTimers.values()].filter((ms) => ms >= 1000);

      try {
        const t0 = performance.now();
        let pipeErr = null;
        try {
          await mod.runPipeline({ binary: '/bin/sh', args: ['-c', 'echo {}'], format: 'json', stepLabel: 'p', timeout: '30s' });
        } catch (e) {
          pipeErr = e;
        }
        expect(performance.now() - t0).toBeLessThan(2000);
        expect(pipeErr).not.toBeNull();
        expect(pipeErr.name).toBe('PipelineError');
        expect(pipeErr.code).toBe('EMFILE');
        expect(pipeErr.message).toContain('EMFILE');
        expect(remainingLongTimers()).toEqual([]);

        const t1 = performance.now();
        let binErr = null;
        try {
          await mod.callBin({ name: 'emfilebin', args: {}, step: 'c', timeout: '30s' });
        } catch (e) {
          binErr = e;
        }
        expect(performance.now() - t1).toBeLessThan(2000);
        expect(binErr).not.toBeNull();
        expect(binErr.name).toBe('BinaryCallError');
        expect(binErr.code).toBe('EMFILE');
        expect(binErr.message).toContain('EMFILE');
        expect(remainingLongTimers()).toEqual([]);
      } finally {
        for (const id of activeTimers.keys()) origClearTimeout(id);
        globalThis.setTimeout = origSetTimeout;
        globalThis.clearTimeout = origClearTimeout;
      }
    } finally {
      process.getBuiltinModule = origGetBuiltin;
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
    }
  }, 30_000);

  test.skipIf(IS_WIN)('real ulimit -Hn: Bun pipeline: reports PipelineError with code EMFILE', () => {
    const dir = makeTmp('fnet-567-bun-pipe-');
    fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'fnet.yml'), 'name: emfile-pipe-bun\nfeatures:\n  runtime:\n    type: bun\n  cli:\n    enabled: true\n');
    const branches = Array.from({ length: 150 }, (_, i) => [
      `              - p${i}:`,
      '                  pipeline: /bin/sh',
      '                  args: ["-c", "sleep 1; echo {}"]',
      '                  result: r',
    ].join('\n')).join('\n');
    fs.writeFileSync(
      path.join(dir, 'fnet', 'flows.yaml'),
      [
        'main:',
        '  steps:',
        '    - run:',
        '        try:',
        '          parallel:',
        branches,
        '        except:',
        '          return:',
        '            name: e::error.name',
        '            code: e::error.code',
        '            message: e::error.message',
        '',
      ].join('\n')
    );

    const built = spawnSync(process.execPath, [FNET_CLI, 'build'], { cwd: dir, encoding: 'utf8', timeout: 120_000 });
    expect(built.status, built.stderr).toBe(0);

    const entry = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');
    const run = spawnSync(
      'sh',
      ['-c', 'ulimit -Sn 256; ulimit -Hn 256; exec "$0" "$1" --stdout-format json', process.execPath, entry],
      { cwd: dir, encoding: 'utf8', timeout: 30_000 }
    );
    expect(run.stdout).not.toContain('proc.stdout.on');
    expect(run.stderr).not.toContain('proc.stdout.on');
    expect(run.status, run.stderr || run.stdout).toBe(0);
    const err = JSON.parse(run.stdout);
    expect(err.name, run.stdout).toBe('PipelineError');
    expect(err.code, run.stdout).toBe('EMFILE');
  }, 120_000);

  test.skipIf(IS_WIN)('real ulimit -Hn: Bun call: bin: reports BinaryCallError with code EMFILE', () => {
    const dir = makeTmp('fnet-567-bun-bin-');
    const fakeHome = path.join(dir, 'home');
    const helper = path.join(dir, 'slow-callee.sh');
    fs.writeFileSync(helper, '#!/bin/sh\nsleep 1\nprintf \'{"ok":true}\\n\'\n', { mode: 0o755 });
    const inst = spawnSync(process.execPath, [FBIN_CLI, 'install', '--source', helper, '--name', 'emfilecallee', '--force', '--yes'], {
      env: { ...process.env, HOME: fakeHome },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(inst.status, inst.stderr).toBe(0);
    const metaPath = path.join(fakeHome, '.fnet', 'metadata', 'binaries.json');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (meta.binaries?.emfilecallee) meta.binaries.emfilecallee.protocols = ['call/1'];
    else if (meta.emfilecallee) meta.emfilecallee.protocols = ['call/1'];
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));

    fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'fnet.yml'), 'name: emfile-bin-bun\nfeatures:\n  runtime:\n    type: bun\n  cli:\n    enabled: true\n');
    const branches = Array.from({ length: 150 }, (_, i) => [
      `              - c${i}:`,
      '                  call: bin:emfilecallee',
      '                  result: r',
    ].join('\n')).join('\n');
    fs.writeFileSync(
      path.join(dir, 'fnet', 'flows.yaml'),
      [
        'main:',
        '  steps:',
        '    - run:',
        '        try:',
        '          parallel:',
        branches,
        '        except:',
        '          return:',
        '            name: e::error.name',
        '            code: e::error.code',
        '            message: e::error.message',
        '',
      ].join('\n')
    );

    const built = spawnSync(process.execPath, [FNET_CLI, 'build'], { cwd: dir, encoding: 'utf8', timeout: 120_000 });
    expect(built.status, built.stderr).toBe(0);

    const entry = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');
    const run = spawnSync(
      'sh',
      ['-c', 'ulimit -Sn 256; ulimit -Hn 256; exec "$0" "$1" --stdout-format json', process.execPath, entry],
      { cwd: dir, env: { ...process.env, HOME: fakeHome }, encoding: 'utf8', timeout: 30_000 }
    );
    expect(run.stdout).not.toContain('proc.stdout.on');
    expect(run.stderr).not.toContain('proc.stdout.on');
    expect(run.status, run.stderr || run.stdout).toBe(0);
    const err = JSON.parse(run.stdout);
    expect(err.name, run.stdout).toBe('BinaryCallError');
    expect(err.code, run.stdout).toBe('EMFILE');
  }, 120_000);
});
