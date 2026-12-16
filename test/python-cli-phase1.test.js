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
  test('generates asyncio.run, --version, --stdout-format, inspect.signature check, and allow_abbrev=False', () => {
    const dir = makeTempProject({
      'fnode.yml': 'name: py-sample\nversion: "1.2.3"\nfeatures:\n  runtime:\n    type: python\n',
      'src/index.py': 'def default(name="world"):\n    return {"name": name}\n',
    });

    const gen = runFnode(dir, ['build', '--mode', 'file']);
    expect(gen.status).toBe(0);

    const cliPy = fs.readFileSync(path.join(dir, '.workspace', 'src', 'cli', 'index.py'), 'utf8');
    expect(cliPy).toContain('allow_abbrev=False');
    expect(cliPy).toContain('inspect.signature');
    expect(cliPy).toContain('asyncio.run');
    expect(cliPy).toContain('--version');
    expect(cliPy).toContain('--stdout-format');
    expect(cliPy).not.toContain('"-V"');
    expect(cliPy).toContain('"1.2.3"');
  });

  test.if(Boolean(PYTHON_BIN))('handles --version, --stdout-format json/pretty/unknown/missing, UTF-8, and preserves flag-like values & -Verbose', () => {
    const dir = makeTempProject({
      'fnode.yml': 'name: py-sync\nversion: "2.3.4"\nfeatures:\n  runtime:\n    type: python\n',
      'src/index.py': 'def default(**kwargs):\n    return {"keys": sorted(kwargs.keys()), "kwargs": kwargs}\n',
    });

    expect(runFnode(dir, ['build', '--mode', 'file']).status).toBe(0);

    // --version prints name + version and does not invoke Core
    const ver = runGeneratedPyCli(dir, ['--version']);
    expect(ver.status).toBe(0);
    expect(ver.stdout.trim()).toBe('py-sync 2.3.4');

    // -V is NOT reserved: -Verbose 1, --name -V, --name -Vx, --name --version all reach the Core
    for (const [args, expected] of [
      [['-Verbose', '1', '--stdout-format', 'json'], { Verbose: '1' }],
      [['--name', '-V', '--stdout-format', 'json'], { name: '-V' }],
      [['--name', '-Vx', '--stdout-format', 'json'], { name: '-Vx' }],
      [['--name', '--version', '--stdout-format', 'json'], { name: '--version' }],
      [['--ver', 'custom', '--stdout-format', 'json'], { ver: 'custom' }],
    ]) {
      const r = runGeneratedPyCli(dir, args);
      expect(r.status).toBe(0);
      expect(JSON.parse(r.stdout).kwargs).toEqual(expected);
    }

    // --stdout-format json emits indented raw UTF-8 JSON (matching Bun) and does not leak
    const jsonRun = runGeneratedPyCli(dir, ['--name', 'Gültekin', '--stdout-format', 'json']);
    expect(jsonRun.status).toBe(0);
    expect(jsonRun.stdout).toContain('\n  ');
    expect(jsonRun.stdout).toContain('Gültekin');
    expect(JSON.parse(jsonRun.stdout).keys).toEqual(['name']);

    // --stdout-format=pretty works identically
    const prettyRun = runGeneratedPyCli(dir, ['--stdout-format=pretty', '--name', 'Grace']);
    expect(prettyRun.status).toBe(0);
    expect(JSON.parse(prettyRun.stdout).kwargs).toEqual({ name: 'Grace' });

    // Unknown --stdout-format value falls back to default print(result) with exit 0 (matching Bun)
    const xmlRun = runGeneratedPyCli(dir, ['--name', 'Ada', '--stdout-format', 'xml']);
    expect(xmlRun.status).toBe(0);
    expect(xmlRun.stdout).toContain("'name': 'Ada'");

    // Missing --stdout-format value falls back to default print(result) with exit 0 (not exit 2)
    const emptyFmt = runGeneratedPyCli(dir, ['--name', 'Ada', '--stdout-format']);
    expect(emptyFmt.status).toBe(0);
    expect(emptyFmt.stdout).toContain("'name': 'Ada'");
  });

  test.if(Boolean(PYTHON_BIN))('passes --version and --stdout-format through to Core when explicitly declared in signature', () => {
    const dir = makeTempProject({
      'fnode.yml': 'name: py-declared\nversion: "9.9.9"\nfeatures:\n  runtime:\n    type: python\n',
      'src/index.py': 'def default(version="0", stdout_format="raw"):\n    return f"core:{version}:{stdout_format}"\n',
    });

    expect(runFnode(dir, ['build', '--mode', 'file']).status).toBe(0);

    const r = runGeneratedPyCli(dir, ['--version', '42', '--stdout-format', 'xml']);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('core:42:xml');

    const rEq = runGeneratedPyCli(dir, ['--version=7', '--stdout-format=csv']);
    expect(rEq.status).toBe(0);
    expect(rEq.stdout.trim()).toBe('core:7:csv');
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
