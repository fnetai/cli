// #482: the pass-through commands (fnode/fnet cli, npm, bun, cargo, serve, cli:compile, with ...)
// do not declare --ftag, so yargs gives it as a string. withSystemTags spread that string into
// characters ("rust" -> r, u, s, t), and the tag was forwarded to the program as well.
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withSystemTags } from '../src/utils/auto-tags.js';
import { withoutFtag, withoutFworkspace } from '../src/utils/cli-utils.js';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const SYSTEM = [os.platform(), os.arch()];

describe('withSystemTags', () => {
  test('one tag as a string is one tag', () => {
    expect(withSystemTags('rust')).toEqual(['rust', ...SYSTEM]);
  });
  test('a list stays a list', () => {
    expect(withSystemTags(['dev', 'rust'])).toEqual(['dev', 'rust', ...SYSTEM]);
  });
  test('nothing gives the system tags', () => {
    expect(withSystemTags()).toEqual(SYSTEM);
    expect(withSystemTags(undefined)).toEqual(SYSTEM);
    expect(withSystemTags(null)).toEqual(SYSTEM);
    expect(withSystemTags('')).toEqual(SYSTEM);
  });
  test('a number from yargs becomes text', () => {
    expect(withSystemTags(1)).toEqual(['1', ...SYSTEM]);
  });
  test('a system tag said again is not doubled', () => {
    expect(withSystemTags([os.platform()])).toEqual(SYSTEM);
  });
});

describe('withoutFtag', () => {
  test('takes --ftag <tag> and --ftag=<tag> out', () => {
    expect(withoutFtag(['--ftag', 'rust', 'a', '--ftag=dev', '--x', '1'])).toEqual(['a', '--x', '1']);
  });
  test('leaves what follows -- as it was typed', () => {
    expect(withoutFtag(['--ftag', 'rust', '--', '--ftag', 'kept'])).toEqual(['--', '--ftag', 'kept']);
  });
  test('leaves other options that only begin alike', () => {
    expect(withoutFtag(['--ftags', 'x', '--ftagx=1'])).toEqual(['--ftags', 'x', '--ftagx=1']);
  });
  test('a trailing --ftag without a value goes too', () => {
    expect(withoutFtag(['a', '--ftag'])).toEqual(['a']);
  });
});

describe('withoutFworkspace', () => {
  test('takes --fworkspace <name> and --fworkspace=<name> out only before --', () => {
    expect(withoutFworkspace(['--fworkspace', 'alt', '-e', '1', '--fworkspace=b', '--workspace', 'tool-flag', '--', '--fworkspace', 'kept', '--fworkspace=kept2']))
      .toEqual(['-e', '1', '--workspace', 'tool-flag', '--', '--fworkspace', 'kept', '--fworkspace=kept2']);
    expect(withoutFworkspace(['a', '--fworkspace'])).toEqual(['a']);
    expect(withoutFworkspace(['--fworkspace-dir', 'x'])).toEqual(['--fworkspace-dir', 'x']);
  });
});

describe('pass-through commands', () => {
  let nodeDir;
  let flowDir;

  beforeAll(() => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-ftag-'));
    nodeDir = path.join(base, 'node');
    flowDir = path.join(base, 'flow');
    fs.mkdirSync(path.join(nodeDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(nodeDir, '.workspace', 'bun'), { recursive: true });
    fs.writeFileSync(path.join(nodeDir, '.workspace', 'bun', 'package.json'), '{}', 'utf8');
    fs.mkdirSync(path.join(nodeDir, '.workspace', 'rust'), { recursive: true });
    fs.writeFileSync(path.join(nodeDir, '.workspace', 'rust', 'Cargo.toml'), '[package]\nname = "probe"\nversion = "0.1.0"\n', 'utf8');
    fs.writeFileSync(path.join(nodeDir, 'src', 'index.js'), 'export default async () => 1;\n');
    fs.writeFileSync(
      path.join(nodeDir, 'fnode.yml'),
      'name: probe\nfeatures:\n  s::runtime.type: bun\n  t::rust::s::runtime.type: rust\n'
    );
    fs.mkdirSync(path.join(flowDir, '.workspace', 'bun'), { recursive: true });
    fs.writeFileSync(path.join(flowDir, '.workspace', 'bun', 'package.json'), '{}', 'utf8');
    fs.writeFileSync(
      path.join(flowDir, 'fnet.yml'),
      'name: probe\nflows:\n  main:\n    steps:\n      - a:\n          return: 1\nfeatures:\n  s::runtime.type: bun\n'
    );
  });

  afterAll(() => {
    fs.rmSync(path.dirname(nodeDir), { recursive: true, force: true });
  });

  async function run(cli, cwd, args) {
    const entry = path.join(REPO_ROOT, 'src', `${cli}-cli`, 'index.js');
    const proc = Bun.spawn([process.execPath, entry, ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
    const [status, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { status, stdout, stderr };
  }

  const PRINT = 'console.log(JSON.stringify(process.argv.slice(1)))';

  for (const [cli, dir] of [['fnode', () => nodeDir], ['fnet', () => flowDir]]) {
    test(`${cli} bun --ftag rust does not forward the tag`, async () => {
      const r = await run(cli, dir(), ['bun', '--ftag', 'rust', '-e', PRINT, 'extra', '--ftag=dev', '--', '--ftag', 'kept']);
      expect(r.stderr).not.toContain('Script not found');
      expect(r.status).toBe(0);
      expect(JSON.parse(r.stdout.trim().split('\n').pop())).toEqual(['extra', '--ftag', 'kept']);
    }, 60_000);

    test(`${cli} bun --fworkspace strips before -- and leaves --workspace and post--- untouched`, async () => {
      const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-fake-bun-'));
      try {
        const bunShim = path.join(fakeBin, process.platform === 'win32' ? 'bun.cmd' : 'bun');
        if (process.platform === 'win32') {
          fs.writeFileSync(bunShim, '@echo off\r\necho ARGS:%*\r\n', 'utf8');
        } else {
          fs.writeFileSync(bunShim, '#!/bin/sh\necho "ARGS:$*"\n', { mode: 0o755 });
        }
        const entry = path.join(REPO_ROOT, 'src', `${cli}-cli`, 'index.js');
        const env = { ...process.env, PATH: fakeBin + path.delimiter + (process.env.PATH || '') };
        const runShim = async (args) => {
          const proc = Bun.spawn([process.execPath, entry, ...args], { cwd: dir(), env, stdout: 'pipe', stderr: 'pipe' });
          const [status, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
          return { status, stdout: stdout.trim(), stderr };
        };
        const r1 = await runShim(['bun', '--fworkspace', 'bun', '-e', '1', '--workspace', 'mine', '--', '--fworkspace', 'kept']);
        expect({ status: r1.status, stderr: r1.stderr }).toEqual({ status: 0, stderr: '' });
        expect(r1.stdout.replaceAll('"', '')).toBe('ARGS:-e 1 --workspace mine -- --fworkspace kept');
        const r2 = await runShim(['bun', '--fworkspace=bun', 'run', 'x', '--', '--fworkspace=kept']);
        expect({ status: r2.status, stderr: r2.stderr }).toEqual({ status: 0, stderr: '' });
        expect(r2.stdout.replaceAll('"', '')).toBe('ARGS:run x -- --fworkspace=kept');
        const rDup = await runShim(['bun', '--fworkspace', 'bun', '--fworkspace=bun', '-e', '1']);
        expect(rDup.status).not.toBe(0);
        expect(rDup.stderr + rDup.stdout).toMatch(/Invalid --fworkspace/);
      } finally {
        fs.rmSync(fakeBin, { recursive: true, force: true });
      }
    }, 60_000);
  }

  test('fnode with --fworkspace strips --fworkspace before -- and locates config', async () => {
    const r = await run('fnode', nodeDir, ['with', '--fworkspace', 'bun', 'dev', process.execPath, '-e', PRINT, '--', '--fworkspace', 'kept']);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout.trim().split('\n').pop())).toEqual(['--fworkspace', 'kept']);
  }, 60_000);

  test('cargo --workspace and cli --workspace pass straight through without --', async () => {
    const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-fake-cargo-'));
    try {
      const cargoShim = path.join(fakeBin, process.platform === 'win32' ? 'cargo.cmd' : 'cargo');
      if (process.platform === 'win32') {
        fs.writeFileSync(cargoShim, '@echo off\r\necho ARGS:%*\r\n', 'utf8');
      } else {
        fs.writeFileSync(cargoShim, '#!/bin/sh\necho "ARGS:$*"\n', { mode: 0o755 });
      }
      const entry = path.join(REPO_ROOT, 'src', 'fnode-cli', 'index.js');
      const proc = Bun.spawn(
        [process.execPath, entry, 'cargo', 'check', '--workspace', '--release', '--ftag', 'rust'],
        { cwd: nodeDir, env: { ...process.env, PATH: fakeBin + path.delimiter + (process.env.PATH || '') }, stdout: 'pipe', stderr: 'pipe' }
      );
      const [status, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      expect({ status, stderr }).toEqual({ status: 0, stderr: '' });
      expect(stdout.trim().replaceAll('"', '')).toBe('ARGS:check --workspace --release');

      const cliProj = path.join(fakeBin, 'cli-proj');
      fs.mkdirSync(path.join(cliProj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(cliProj, 'fnode.yml'), 'name: ws-arg\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: true\n', 'utf8');
      fs.writeFileSync(path.join(cliProj, 'src', 'index.js'), 'export default async function (args) { return { args }; }\n', 'utf8');
      const rBuild = await run('fnode', cliProj, ['build']);
      expect(rBuild.status).toBe(0);
      const rCli = await run('fnode', cliProj, ['cli', '--workspace', 'mine']);
      expect(rCli.status).toBe(0);
      expect(rCli.stdout).toContain('workspace: "mine"');
    } finally {
      fs.rmSync(fakeBin, { recursive: true, force: true });
    }
  }, 60_000);

  test('fnode context reads a string --ftag as one tag', async () => {
    const { createContext } = await import('../src/fnode-cli/context.js');
    const cwd = process.cwd();
    process.chdir(nodeDir);
    try {
      const context = await createContext({ ftag: 'rust' });
      expect(context.tags).toEqual(['rust', ...SYSTEM]);
      expect(context.project.runtime.type).toBe('rust');
    } finally {
      process.chdir(cwd);
    }
  }, 60_000);
});
