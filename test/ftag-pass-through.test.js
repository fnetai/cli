// #482: the pass-through commands (fnode/fnet cli, npm, bun, cargo, serve, cli:compile, with ...)
// do not declare --ftag, so yargs gives it as a string. withSystemTags spread that string into
// characters ("rust" -> r, u, s, t), and the tag was forwarded to the program as well.
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withSystemTags } from '../src/utils/auto-tags.js';
import { withoutFtag, withoutWorkspace } from '../src/utils/cli-utils.js';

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

describe('withoutWorkspace', () => {
  test('takes --workspace <name> and --workspace=<name> out only before --', () => {
    expect(withoutWorkspace(['--workspace', 'alt', '-e', '1', '--workspace=b', '--', '--workspace', 'kept', '--workspace=kept2']))
      .toEqual(['-e', '1', '--', '--workspace', 'kept', '--workspace=kept2']);
    expect(withoutWorkspace(['a', '--workspace'])).toEqual(['a']);
    expect(withoutWorkspace(['--workspace-dir', 'x'])).toEqual(['--workspace-dir', 'x']);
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

    test(`${cli} bun --workspace strips before -- and keeps after --`, async () => {
      const r1 = await run(cli, dir(), ['bun', '--workspace', 'bun', '-e', PRINT, 'ok', '--', '--workspace', 'kept']);
      expect(r1.status).toBe(0);
      expect(JSON.parse(r1.stdout.trim().split('\n').pop())).toEqual(['ok', '--workspace', 'kept']);
      const r2 = await run(cli, dir(), ['bun', '--workspace=bun', '-e', PRINT, 'ok', '--', '--workspace=kept']);
      expect(r2.status).toBe(0);
      expect(JSON.parse(r2.stdout.trim().split('\n').pop())).toEqual(['ok', '--workspace=kept']);
      const rDup = await run(cli, dir(), ['bun', '--workspace', 'bun', '--workspace=bun', '-e', PRINT]);
      expect(rDup.status).not.toBe(0);
      expect(rDup.stderr + rDup.stdout).toMatch(/Invalid --workspace/);
    }, 60_000);
  }

  test('fnode with --workspace strips --workspace before -- and locates config', async () => {
    const r = await run('fnode', nodeDir, ['with', '--workspace', 'bun', 'dev', process.execPath, '-e', PRINT, '--', '--workspace', 'kept']);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout.trim().split('\n').pop())).toEqual(['--workspace', 'kept']);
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
