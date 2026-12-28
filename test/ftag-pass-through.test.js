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

  test('single-dash -ftag, -fargs, -fworkspace error on CLI commands and warn on pass-through', async () => {
    for (const cli of ['fnode', 'fnet']) {
      for (const flag of ['-ftag', '-fargs', '-fworkspace', '-ftag=dev']) {
        const expected = flag.split('=')[0].slice(1);
        const r = await run(cli, cli === 'fnode' ? nodeDir : flowDir, ['build', '--mode', 'file', flag, 'dev']);
        expect(r.status).toBe(1);
        expect(r.stderr).toContain(`Use '--${expected}'`);
      }
      const rYml = await run(cli, cli === 'fnode' ? nodeDir : flowDir, ['yml', '-ftag', 'dev']);
      expect(rYml.status).toBe(1);
      expect(rYml.stderr).toContain("Use '--ftag'");
    }

    const rPostDash = await run('fnode', nodeDir, ['bun', '-e', PRINT, '--', '-ftag', 'kept']);
    expect(rPostDash.status).toBe(0);
    expect(rPostDash.stderr).not.toContain('single dash');
    expect(JSON.parse(rPostDash.stdout.trim().split('\n').pop())).toEqual(['-ftag', 'kept']);

    const echoScript = path.join(nodeDir, 'echo-args.js');
    fs.writeFileSync(echoScript, 'console.log(JSON.stringify(process.argv.slice(2)));\n', 'utf8');
    const rPass = await run('fnode', nodeDir, ['bun', echoScript, '-ftag']);
    expect(rPass.status).toBe(0);
    expect(rPass.stderr).toContain("Warning: '-ftag' has a single dash");
    expect(JSON.parse(rPass.stdout.trim().split('\n').pop())).toEqual(['-ftag']);

    const frunEntry = path.join(REPO_ROOT, 'src', 'frun-cli', 'index.js');
    const frunProj = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-frun-dash-'));
    try {
      fs.writeFileSync(path.join(frunProj, 'fnode.yml'), 'name: fd\ncommands:\n  hi:\n    - echo ok\n', 'utf8');
      const proc = Bun.spawn([process.execPath, frunEntry, 'hi', '-ftag'], { cwd: frunProj, stdout: 'pipe', stderr: 'pipe' });
      const [status, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
      expect(status).toBe(0);
      expect(stderr).toContain("Warning: '-ftag' has a single dash");
    } finally {
      fs.rmSync(frunProj, { recursive: true, force: true });
    }
  }, 60_000);

  test('features.cli.fargs: true works on Bun and cli.fargs is refused on Rust unless disabled for Rust', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-fargs-'));
    try {
      // Bun with fargs: true
      const bunDir = path.join(tmp, 'bun');
      fs.mkdirSync(path.join(bunDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(bunDir, 'src', 'index.js'), 'export default async (x) => x;\n', 'utf8');
      fs.writeFileSync(path.join(bunDir, 'fnode.yml'), 'name: b14\nfeatures:\n  cli:\n    fargs: true\n', 'utf8');
      const rb = await run('fnode', bunDir, ['build', '--mode', 'file']);
      expect(rb.status).toBe(0);
      const argsJs = fs.readFileSync(path.join(bunDir, '.workspace', 'bun', 'src', 'default', 'input.args.js'), 'utf8');
      expect(argsJs).toContain('loadFargsInitial');
      expect(argsJs).toMatch(/reservedOptionalOpts:\s*\[[^\]]*["']fargs["'][^\]]*["']ftag["']/);

      // Rust with fargs: true -> refused
      const rustTrue = path.join(tmp, 'rust-true');
      fs.mkdirSync(path.join(rustTrue, 'src'), { recursive: true });
      fs.writeFileSync(path.join(rustTrue, 'src', 'index.rs'), 'pub fn default(v: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> { Ok(v) }\n', 'utf8');
      fs.writeFileSync(path.join(rustTrue, 'fnode.yml'), 'name: b7t\nfeatures:\n  s::runtime.type: rust\n  cli:\n    fargs: true\n', 'utf8');
      const rt = await run('fnode', rustTrue, ['build', '--mode', 'file']);
      expect(rt.status).toBe(1);
      expect(rt.stderr).toContain('cli.fargs');
      expect(rt.stderr).toContain('t::rust::s::features.cli.fargs: false');

      // Rust with fargs: { enabled: true } -> refused
      fs.writeFileSync(path.join(rustTrue, 'fnode.yml'), 'name: b7o\nfeatures:\n  s::runtime.type: rust\n  cli:\n    fargs:\n      enabled: true\n', 'utf8');
      const ro = await run('fnode', rustTrue, ['build', '--mode', 'file']);
      expect(ro.status).toBe(1);
      expect(ro.stderr).toContain('cli.fargs');

      // Rust with fargs: false -> ok
      fs.writeFileSync(path.join(rustTrue, 'fnode.yml'), 'name: b7f\nfeatures:\n  s::runtime.type: rust\n  cli:\n    fargs: false\n', 'utf8');
      const rf = await run('fnode', rustTrue, ['build', '--mode', 'file']);
      expect(rf.status).toBe(0);

      // Dual-runtime opt-out t::rust::s::features.cli.fargs: false -> ok
      fs.writeFileSync(path.join(rustTrue, 'fnode.yml'), 'name: b7d\nfeatures:\n  cli:\n    fargs: true\nt::rust::s::features.runtime.type: rust\nt::rust::s::features.cli.fargs: false\n', 'utf8');
      const rd = await run('fnode', rustTrue, ['build', '--mode', 'file', '--ftag', 'rust']);
      expect(rd.status).toBe(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);
});
