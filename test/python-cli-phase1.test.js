import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const PYTHON_BIN = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0
  ? 'python3'
  : spawnSync('python', ['--version'], { stdio: 'ignore' }).status === 0
    ? 'python'
    : null;

const TMP_DIRS = [];
function makeTempProject(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-py-p1-'));
  TMP_DIRS.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

function runFnode(cwd, args) {
  return spawnSync(process.execPath, [FNODE_CLI, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
  });
}

function runGeneratedPyCli(dir, args) {
  const wsDir = path.join(dir, '.workspace');
  return spawnSync(PYTHON_BIN, [path.join(wsDir, 'src', 'cli', 'index.py'), ...args], {
    cwd: wsDir,
    env: { ...process.env, PYTHONPATH: path.join(wsDir, 'src') },
    encoding: 'utf8',
    timeout: 30_000,
  });
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Python CLI async def, --version, and --stdout-format (fnetai/cli#253 Phase 1.3)', () => {
  test('generates asyncio.run, --version, --stdout-format, and allow_abbrev=False', () => {
    const dir = makeTempProject({
      'fnode.yml': 'name: py-sample\nversion: "1.2.3"\nfeatures:\n  runtime:\n    type: python\n',
      'src/index.py': 'def default(name="world"):\n    return {"name": name}\n',
    });

    const gen = runFnode(dir, ['build', '--mode', 'file']);
    expect(gen.status).toBe(0);

    const cliPy = fs.readFileSync(path.join(dir, '.workspace', 'src', 'cli', 'index.py'), 'utf8');
    expect(cliPy).toContain('allow_abbrev=False');
    expect(cliPy).toContain('asyncio.run');
    expect(cliPy).toContain('--version');
    expect(cliPy).toContain('--stdout-format');
    expect(cliPy).toContain('"1.2.3"');
  });

  test.if(Boolean(PYTHON_BIN))('handles sync Core, --stdout-format json/pretty, --version, and does not leak CLI flags or abbreviate user flags', () => {
    const dir = makeTempProject({
      'fnode.yml': 'name: py-sync\nversion: "2.3.4"\nfeatures:\n  runtime:\n    type: python\n',
      'src/index.py': 'def default(**kwargs):\n    return {"keys": sorted(kwargs.keys()), "kwargs": kwargs}\n',
    });

    expect(runFnode(dir, ['build', '--mode', 'file']).status).toBe(0);

    // --version prints name + version and does not invoke Core
    const ver = runGeneratedPyCli(dir, ['--version']);
    expect(ver.status).toBe(0);
    expect(ver.stdout.trim()).toBe('py-sync 2.3.4');

    // -V alias works identically
    const verShort = runGeneratedPyCli(dir, ['-V']);
    expect(verShort.status).toBe(0);
    expect(verShort.stdout.trim()).toBe('py-sync 2.3.4');

    // --stdout-format json formats output as valid JSON and does NOT leak into kwargs
    const jsonRun = runGeneratedPyCli(dir, ['--name', 'Ada', '--stdout-format', 'json']);
    expect(jsonRun.status).toBe(0);
    const parsed = JSON.parse(jsonRun.stdout);
    expect(parsed.keys).toEqual(['name']);
    expect(parsed.kwargs).toEqual({ name: 'Ada' });

    // --stdout-format=pretty produces indented JSON and does not leak
    const prettyRun = runGeneratedPyCli(dir, ['--stdout-format=pretty', '--name', 'Grace']);
    expect(prettyRun.status).toBe(0);
    expect(prettyRun.stdout).toContain('\n  ');
    expect(JSON.parse(prettyRun.stdout).kwargs).toEqual({ name: 'Grace' });

    // allow_abbrev=False ensures --ver passes through as a user kwarg instead of triggering --version
    const abbrevRun = runGeneratedPyCli(dir, ['--ver', 'custom', '--stdout-format', 'json']);
    expect(abbrevRun.status).toBe(0);
    expect(JSON.parse(abbrevRun.stdout).kwargs).toEqual({ ver: 'custom' });
  });

  test.if(Boolean(PYTHON_BIN))('awaits async def Core via asyncio.run', () => {
    const dir = makeTempProject({
      'fnode.yml': 'name: py-async\nversion: "0.5.0"\nfeatures:\n  runtime:\n    type: python\n',
      'src/index.py': 'import asyncio\n\nasync def default(name="world"):\n    await asyncio.sleep(0)\n    return {"message": f"Hello, {name}!", "async": True}\n',
    });

    expect(runFnode(dir, ['build', '--mode', 'file']).status).toBe(0);

    const run = runGeneratedPyCli(dir, ['--name', 'Ada', '--stdout-format', 'json']);
    expect(run.status).toBe(0);
    expect(run.stdout).not.toContain('<coroutine object');
    expect(JSON.parse(run.stdout)).toEqual({ message: 'Hello, Ada!', async: true });
  });
});
