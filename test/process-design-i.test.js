// Design I proof tests in fnetai/cli (fnetai/cli#531, #1157).
// Written alongside implementation; run ONCE after maintainer review.
import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { splitArgs, runProcess } from '../src/utils/run-process.js';

const ROOT = path.resolve(import.meta.dir, '..');
const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-design-i-cli-')));

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

const writeRustFlowProject = (dir, name = 'q1-rust-flow') => {
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  runtime:\n    type: rust\n  cli:\n    enabled: true\n`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'fnet', 'flows.yaml'),
    `main:\n  steps:\n    - done:\n        return: ok\n`,
    'utf8'
  );
};

describe('Design I CLI proof tests (#531, #1157)', () => {
  test('[Q1] built dist/fnet/index.js builds a Rust flow from outside the repo (process-spec.json inlined)', () => {
    const buildRes = spawnSync(process.execPath, [path.join(ROOT, 'build.js')], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(buildRes.status, buildRes.stderr).toBe(0);

    const distEntry = path.join(ROOT, 'dist', 'fnet', 'index.js');
    const projDir = path.join(tmpRoot, 'q1-dist-proj');
    writeRustFlowProject(projDir, 'q1-dist-flow');

    const res = spawnSync(process.execPath, [distEntry, 'build', '--mode', 'file'], {
      cwd: projDir,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    expect(fs.existsSync(path.join(projDir, '.workspace', 'Cargo.toml'))).toBe(true);
  }, 120_000);

  test('[Q1] bun build --compile binary builds a Rust flow from outside the repo', () => {
    const outBin = path.join(tmpRoot, process.platform === 'win32' ? 'fnet-q1.exe' : 'fnet-q1');
    const comp = spawnSync(
      process.execPath,
      ['build', '--compile', path.join(ROOT, 'src', 'fnet-cli', 'index.js'), '--outfile', outBin],
      { cwd: ROOT, encoding: 'utf8', timeout: 120_000 }
    );
    expect(comp.status, comp.stderr).toBe(0);

    const projDir = path.join(tmpRoot, 'q1-compiled-proj');
    writeRustFlowProject(projDir, 'q1-compiled-flow');

    const res = spawnSync(outBin, ['build', '--mode', 'file'], {
      cwd: projDir,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    expect(fs.existsSync(path.join(projDir, '.workspace', 'Cargo.toml'))).toBe(true);
  }, 180_000);

  test('mixed-version: CLI 1.71.0 pipeline listener (onSigInt/onSigTerm) + tree-kill with @fnet/shell-flow 0.8.0', () => {
    const shellFlowDist = path.join(ROOT, 'node_modules', '@fnet', 'shell-flow', 'dist', 'default', 'esm', 'index.js');
    const code = `
      import shellFlow from ${JSON.stringify(shellFlowDist)};
      import 'tree-kill';
      const onSigInt = () => {};
      const onSigTerm = () => {};
      process.on('SIGINT', onSigInt);
      process.on('SIGTERM', onSigTerm);
      const res = await shellFlow({ commands: ['true'] });
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);
      console.log(JSON.stringify({ exitCode: res.exitCode }));
    `;
    const file = path.join(tmpRoot, 'mix-171.mjs');
    fs.writeFileSync(file, code, 'utf8');
    const res = spawnSync(process.execPath, [file], { encoding: 'utf8', timeout: 15_000 });
    expect(res.status, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout.trim()).exitCode).toBe(0);
  }, 30_000);

  test('mixed-version: CLI 1.72.0 end-tree 0.2.0 global state shape + vendored end-tree.js 0.3.0', () => {
    const vendored = path.join(ROOT, 'template', 'common', 'end-tree.js');
    const code = `
      import { spawn } from 'node:child_process';
      // Pre-seed 0.2.0 shared state (without hurry/maxGrace/rootArmed/rootLeaves)
      globalThis[Symbol.for('@fnet/ending')] = { ending: new Set(), listeners: new Set(), id: 'legacy-020' };
      const mod = await import(${JSON.stringify(vendored)});
      const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore' });
      mod.follow(c, { grace: 500 });
      await mod.endChildren([c], { grace: 500 });
      console.log(JSON.stringify({ grace: mod.SPEC.GRACE, killed: c.exitCode !== null || c.signalCode !== null }));
    `;
    const file = path.join(tmpRoot, 'mix-172.mjs');
    fs.writeFileSync(file, code, 'utf8');
    const res = spawnSync(process.execPath, [file], { encoding: 'utf8', timeout: 15_000 });
    expect(res.status, res.stderr).toBe(0);
    const out = JSON.parse(res.stdout.trim());
    expect(out.grace).toBe(5000);
    expect(out.killed).toBe(true);
  }, 30_000);

  test('play program-mode template uses vendored end-tree endChildren on timeout (kills grandchild tree)', async () => {
    const playDir = path.join(tmpRoot, 'play-timeout-proj');
    fs.mkdirSync(path.join(playDir, 'fnet'), { recursive: true });
    const pidFile = path.join(tmpRoot, 'play-grandchild.pid');
    fs.writeFileSync(
      path.join(playDir, 'fnet.yml'),
      `name: play-timeout-test\nfeatures:\n  runtime:\n    type: bun\n  cli:\n    enabled: true\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(playDir, 'fnet', 'flows.yaml'),
      `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - ${JSON.stringify(`sleep 25 & echo $! > "${pidFile}"; sleep 25`)}\n$play:\n  timeout-case:\n    entry: program\n    timeout: 1\n    steps:\n      - run:\n          args: []\n        expect:\n          late: true\n`,
      'utf8'
    );
    const built = spawnSync(process.execPath, [path.join(ROOT, 'src', 'fnet-cli', 'index.js'), 'build'], {
      cwd: playDir,
      encoding: 'utf8',
      timeout: 120_000,
    });
    expect(built.status, `${built.stdout}\n${built.stderr}`).toBe(0);

    const played = spawnSync(process.execPath, [path.join(ROOT, 'src', 'fnet-cli', 'index.js'), 'play', 'timeout-case'], {
      cwd: playDir,
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(played.status, `${played.stdout}\n${played.stderr}`).toBe(0);
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      if (pid > 1) {
        let stillAlive = true;
        try { process.kill(pid, 0); } catch { stillAlive = false; }
        if (stillAlive) try { process.kill(pid, 'SIGKILL'); } catch {}
        expect(stillAlive).toBe(false);
      }
    }
  }, 150_000);

  test('run-process splitArgs handles quotes and escapes', () => {
    expect(splitArgs(`--flag="a b" 'c d' e\\ f`)).toEqual(['--flag=a b', 'c d', 'e f']);
    expect(() => splitArgs('--unclosed "abc')).toThrow(/Unclosed quote/);
  });

  test('run-process refuses % in Windows .cmd/.bat arguments (#11)', async () => {
    const src = fs.readFileSync(path.join(ROOT, 'src', 'utils', 'run-process.js'), 'utf8');
    expect(src).not.toContain(".replace(/%/g, '%%')");
    expect(src).toContain("s.includes('%')");
    // Basic smoke test of runProcess on current platform
    const r = await runProcess(process.execPath, ['-e', 'console.log("ok")']);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe('ok');
  });
});
