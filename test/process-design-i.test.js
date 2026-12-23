// Design I proof tests in fnetai/cli (fnetai/cli#531).
// Written alongside implementation; run after maintainer review.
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

describe('Design I CLI proof tests (#531)', () => {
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
    expect(fs.existsSync(path.join(projDir, '.workspace', 'rust', 'Cargo.toml'))).toBe(true);
  }, 120_000);

  test('[Q1] released package layout (bin/ next to dist/ + template/ + scripts/ + package.json) builds a Rust flow outside the repo', () => {
    const buildRes = spawnSync(process.execPath, [path.join(ROOT, 'build.js')], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(buildRes.status, buildRes.stderr).toBe(0);

    const pkgDir = path.join(tmpRoot, 'released-pkg');
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(pkgDir, 'package.json'));
    for (const dirName of ['bin', 'dist', 'template', 'scripts']) {
      fs.cpSync(path.join(ROOT, dirName), path.join(pkgDir, dirName), { recursive: true });
    }
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(pkgDir, 'node_modules'), 'dir');

    const projDir = path.join(tmpRoot, 'q1-released-proj');
    writeRustFlowProject(projDir, 'q1-released-flow');

    const res = spawnSync(process.execPath, [path.join(pkgDir, 'bin', 'fnet'), 'build', '--mode', 'file'], {
      cwd: projDir,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    expect(fs.existsSync(path.join(projDir, '.workspace', 'rust', 'Cargo.toml'))).toBe(true);
  }, 120_000);

  test('play program-mode template uses vendored end-tree endChildren on timeout (kills grandchild tree)', async () => {
    const playDir = path.join(tmpRoot, 'play-timeout-proj');
    fs.mkdirSync(path.join(playDir, 'fnet'), { recursive: true });
    const pidFile = path.join(tmpRoot, 'play-grandchild.pid');
    const parentScript = path.join(playDir, 'spawn-grandchild.mjs');
    fs.writeFileSync(
      parentScript,
      `import fs from 'node:fs';\n` +
        `import { spawn } from 'node:child_process';\n` +
        `const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });\n` +
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));\n` +
        `setInterval(() => {}, 1000);\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(playDir, 'fnet.yml'),
      `name: play-timeout-test\nfeatures:\n  runtime:\n    type: bun\n  cli:\n    enabled: true\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(playDir, 'fnet', 'flows.yaml'),
      `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - ${JSON.stringify(`"${process.execPath}" "${parentScript}"`)}\n$play:\n  timeout-case:\n    entry: program\n    timeout: 1\n    steps:\n      - run:\n          args: []\n        expect:\n          exit: 0\n`,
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
    // play exits 1 when a run exceeds timeout: and prints the timeout line after calling endChildren().
    expect(played.status, `${played.stdout}\n${played.stderr}`).toBe(1);
    expect(`${played.stdout}\n${played.stderr}`).toContain('the program had not ended after 1 s');
    expect(fs.existsSync(pidFile), `missing grandchild pid file: ${pidFile}`).toBe(true);
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    expect(pid).toBeGreaterThan(1);
    let stillAlive = true;
    try { process.kill(pid, 0); } catch { stillAlive = false; }
    if (stillAlive) try { process.kill(pid, 'SIGKILL'); } catch {}
    expect(stillAlive).toBe(false);
  }, 150_000);

  test('run-process splitArgs handles quotes and escapes', () => {
    expect(splitArgs(`--flag="a b" 'c d' e\\ f`)).toEqual(['--flag=a b', 'c d', 'e f']);
    expect(() => splitArgs('--unclosed "abc')).toThrow(/Unclosed quote/);
  });

  test('run-process refuses % in Windows .cmd/.bat arguments without printing value', async () => {
    const src = fs.readFileSync(path.join(ROOT, 'src', 'utils', 'run-process.js'), 'utf8');
    expect(src).not.toContain(".replace(/%/g, '%%')");
    expect(src).toContain("s.includes('%')");
    expect(src).not.toContain('(%VAR% even inside quotes) (${s})');
    expect(src).not.toContain('contains \'%\' (${s})');
    const r = await runProcess(process.execPath, ['-e', 'console.log("ok")']);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe('ok');
  });
});
