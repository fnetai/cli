import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FNODE_ENTRY = path.join(REPO_ROOT, 'src', 'fnode-cli', 'index.js');
const FNET_ENTRY = path.join(REPO_ROOT, 'src', 'fnet-cli', 'index.js');
const FBIN_ENTRY = path.join(REPO_ROOT, 'src', 'fbin-cli', 'index.js');
const FRUN_ENTRY = path.join(REPO_ROOT, 'src', 'frun-cli', 'index.js');
const FSERVICE_ENTRY = path.join(REPO_ROOT, 'src', 'fservice-cli', 'index.js');

function runCli(entry, args, cwd) {
  return spawnSync(process.execPath, [entry, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 15000,
  });
}

describe('CLI strictCommands enforcement (#371)', () => {
  let tmpDir;
  let fnodeDir;
  let fnetDir;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-cli-371-'));

    fnodeDir = path.join(tmpDir, 'fnode-proj');
    fs.mkdirSync(path.join(fnodeDir, '.workspace'), { recursive: true });
    fs.mkdirSync(path.join(fnodeDir, '.fnet'), { recursive: true });
    fs.writeFileSync(
      path.join(fnodeDir, 'fnode.yml'),
      'name: probe-node\ncommands:\n  hello:\n    - echo HI_FROM_FNODE_RUN\n'
    );
    fs.writeFileSync(path.join(fnodeDir, '.fnet', 'dev.fnet'), 'FOO: bar\n');
    fs.writeFileSync(
      path.join(fnodeDir, '.workspace', 'package.json'),
      JSON.stringify({
        name: 'probe-node',
        scripts: {
          cli: 'bun -e "console.log(\'CLI_ARGS:\' + JSON.stringify(process.argv.slice(2)))"',
        },
      })
    );

    fnetDir = path.join(tmpDir, 'fnet-proj');
    fs.mkdirSync(path.join(fnetDir, '.workspace'), { recursive: true });
    fs.writeFileSync(
      path.join(fnetDir, 'fnet.yml'),
      'name: probe-flow\ncommands:\n  hello:\n    - echo HI_FROM_FNET_RUN\n'
    );
    fs.writeFileSync(
      path.join(fnetDir, '.workspace', 'package.json'),
      JSON.stringify({
        name: 'probe-flow',
        scripts: {
          cli: 'bun -e "console.log(\'CLI_ARGS:\' + JSON.stringify(process.argv.slice(2)))"',
        },
      })
    );
  });

  afterAll(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('unknown and removed subcommands fail with exit code 1 across all CLIs', () => {
    const cases = [
      [FNODE_ENTRY, ['foobar'], /Unknown command: foobar/],
      [FNODE_ENTRY, ['python'], /Unknown command: python/],
      [FNODE_ENTRY, ['pip'], /Unknown command: pip/],
      [FNODE_ENTRY, ['bin'], /Unknown command: bin/],
      [FNODE_ENTRY, ['express', 'foo', 'bar'], /Unknown command: bar/],
      [FNET_ENTRY, ['foobar'], /Unknown command: foobar/],
      [FNET_ENTRY, ['python'], /Unknown command: python/],
      [FNET_ENTRY, ['pip'], /Unknown command: pip/],
      [FNET_ENTRY, ['bin'], /Unknown command: bin/],
      [FNET_ENTRY, ['express', 'foo', 'bar'], /Unknown command: bar/],
      [FBIN_ENTRY, ['foobar'], /Unknown command: foobar/],
      [FSERVICE_ENTRY, ['foobar'], /Unknown argument: foobar/],
    ];

    for (const [entry, args, pattern] of cases) {
      const res = runCli(entry, args, tmpDir);
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(pattern);
    }

    const frunUnknown = runCli(FRUN_ENTRY, ['__nonexistent__'], fnodeDir);
    expect(frunUnknown.status).toBe(1);
    expect(frunUnknown.stderr).toContain("Command group '__nonexistent__' not found");
  });

  test('every documented yargs command and alias accepts --help', () => {
    const fnodeHelpCmds = [
      ['--help'],
      ['create', '--help'],
      ['project', '--help'],
      ['build', '--help'],
      ['build:dev', '--help'],
      ['deploy', '--help'],
      ['file', '--help'],
      ['input', '--help'],
      ['yml', '--help'],
      ['migrate', '--help'],
      ['express', '--help'],
      ['express', 'create', '--help'],
      ['express', 'list', '--help'],
      ['express', 'open', '--help'],
      ['express', 'move', '--help'],
      ['express', 'remove', '--help'],
      ['express', 'enter', '--help'],
      ['cli:install', '--help'],
      ['install', '--help'],
    ];

    const fnetHelpCmds = [...fnodeHelpCmds, ['play', '--help']];

    const fbinHelpCmds = [
      ['--help'],
      ['setup', '--help'],
      ['path', '--help'],
      ['compile', '--help'],
      ['install', '--help'],
      ['uninstall', '--help'],
      ['list', '--help'],
      ['backup', '--help'],
      ['restore', '--help'],
      ['cleanup', '--help'],
    ];

    for (const args of fnodeHelpCmds) {
      const res = runCli(FNODE_ENTRY, args, tmpDir);
      expect(res.status).toBe(0);
    }
    for (const args of fnetHelpCmds) {
      const res = runCli(FNET_ENTRY, args, tmpDir);
      expect(res.status).toBe(0);
    }
    for (const args of fbinHelpCmds) {
      const res = runCli(FBIN_ENTRY, args, tmpDir);
      expect(res.status).toBe(0);
    }
  });

  test('passthrough commands and run <group> preserve unknown options and positional args', () => {
    // fnode/fnet/frun run <group> with extra unknown flags
    const fnodeRun = runCli(FNODE_ENTRY, ['run', 'hello', '--x', '123', '--unknown-flag'], fnodeDir);
    expect(fnodeRun.status).toBe(0);
    expect(fnodeRun.stdout).toContain('HI_FROM_FNODE_RUN');

    const fnetRun = runCli(FNET_ENTRY, ['run', 'hello', '--x', '123', '--unknown-flag'], fnetDir);
    expect(fnetRun.status).toBe(0);
    expect(fnetRun.stdout).toContain('HI_FROM_FNET_RUN');

    const frunOk = runCli(FRUN_ENTRY, ['hello', '--x', '123', '--unknown-flag'], fnodeDir);
    expect(frunOk.status).toBe(0);
    expect(frunOk.stdout).toContain('HI_FROM_FNODE_RUN');

    // run without required <group> fails cleanly
    const fnodeRunMissing = runCli(FNODE_ENTRY, ['run'], fnodeDir);
    expect(fnodeRunMissing.status).toBe(1);
    expect(fnodeRunMissing.stderr).toMatch(/Not enough non-option arguments/);

    // cli passthrough with `-- --foo bar` and subcommand + unknown flag
    const fnodeCliDash = runCli(FNODE_ENTRY, ['cli', '--', '--foo', 'bar'], fnodeDir);
    expect(fnodeCliDash.status).toBe(0);
    expect(fnodeCliDash.stdout).toContain('CLI_ARGS:');

    const fnodeCliSub = runCli(FNODE_ENTRY, ['cli', 'subcmd', '--foo', 'bar'], fnodeDir);
    expect(fnodeCliSub.status).toBe(0);
    expect(fnodeCliSub.stdout).toContain('CLI_ARGS:');

    const fnetCliDash = runCli(FNET_ENTRY, ['cli', '--', '--foo', 'bar'], fnetDir);
    expect(fnetCliDash.status).toBe(0);
    expect(fnetCliDash.stdout).toContain('CLI_ARGS:');

    // runtime & with passthroughs
    const fnodeBun = runCli(FNODE_ENTRY, ['bun', '--version'], fnodeDir);
    expect(fnodeBun.status).toBe(0);
    expect(fnodeBun.stdout.trim()).toMatch(/^\d+\.\d+/);

    const fnetBun = runCli(FNET_ENTRY, ['bun', '--version'], fnetDir);
    expect(fnetBun.status).toBe(0);
    expect(fnetBun.stdout.trim()).toMatch(/^\d+\.\d+/);

    const fnodeWith = runCli(FNODE_ENTRY, ['with', 'dev', 'bun', '--version'], fnodeDir);
    expect(fnodeWith.status).toBe(0);
    expect(fnodeWith.stdout.trim()).toMatch(/^\d+\.\d+/);
  });
});
