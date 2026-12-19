import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FNODE_ENTRY = path.join(REPO_ROOT, 'src', 'fnode-cli', 'index.js');
const FNET_ENTRY = path.join(REPO_ROOT, 'src', 'fnet-cli', 'index.js');
const FBIN_ENTRY = path.join(REPO_ROOT, 'src', 'fbin-cli', 'index.js');
const FRUN_ENTRY = path.join(REPO_ROOT, 'src', 'frun-cli', 'index.js');
const FSERVICE_ENTRY = path.join(REPO_ROOT, 'src', 'fservice-cli', 'index.js');

const TEST_TIMEOUT = 60_000;
const SPAWN_CONCURRENCY = 8;

async function runCli(entry, args, cwd) {
  const proc = Bun.spawn([process.execPath, entry, ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const timer = setTimeout(() => {
    try {
      proc.kill();
    } catch {}
  }, 15_000);
  try {
    const [status, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { status, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

async function runPool(items, worker, concurrency = SPAWN_CONCURRENCY) {
  const results = new Array(items.length);
  let next = 0;
  const lanes = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: lanes }, async () => {
      while (next < items.length) {
        const idx = next++;
        results[idx] = await worker(items[idx]);
      }
    })
  );
  return results;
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

  test(
    'unknown and removed subcommands fail with exit code 1 across all CLIs',
    async () => {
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

      const results = await runPool(cases, ([entry, args]) => runCli(entry, args, tmpDir));
      for (let i = 0; i < cases.length; i++) {
        const [, , pattern] = cases[i];
        expect(results[i].status).toBe(1);
        expect(results[i].stderr).toMatch(pattern);
      }

      const frunUnknown = await runCli(FRUN_ENTRY, ['__nonexistent__'], fnodeDir);
      expect(frunUnknown.status).toBe(1);
      expect(frunUnknown.stderr).toContain("Command group '__nonexistent__' not found");
    },
    TEST_TIMEOUT
  );

  test(
    'every documented yargs command and alias accepts --help',
    async () => {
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

      const allCmds = [
        ...fnodeHelpCmds.map((args) => [FNODE_ENTRY, args]),
        ...fnetHelpCmds.map((args) => [FNET_ENTRY, args]),
        ...fbinHelpCmds.map((args) => [FBIN_ENTRY, args]),
      ];

      const results = await runPool(allCmds, ([entry, args]) => runCli(entry, args, tmpDir));
      for (const res of results) {
        expect(res.status).toBe(0);
      }
    },
    TEST_TIMEOUT
  );

  test(
    'passthrough commands and run <group> preserve unknown options and positional args',
    async () => {
      const checks = [
        // fnode/fnet/frun run <group> with extra unknown flags
        [FNODE_ENTRY, ['run', 'hello', '--x', '123', '--unknown-flag'], fnodeDir, 0, 'stdout', 'HI_FROM_FNODE_RUN'],
        [FNET_ENTRY, ['run', 'hello', '--x', '123', '--unknown-flag'], fnetDir, 0, 'stdout', 'HI_FROM_FNET_RUN'],
        [FRUN_ENTRY, ['hello', '--x', '123', '--unknown-flag'], fnodeDir, 0, 'stdout', 'HI_FROM_FNODE_RUN'],
        // run without required <group> fails cleanly
        [FNODE_ENTRY, ['run'], fnodeDir, 1, 'stderr', /Not enough non-option arguments/],
        // cli passthrough with `-- --foo bar` and subcommand + unknown flag
        [FNODE_ENTRY, ['cli', '--', '--foo', 'bar'], fnodeDir, 0, 'stdout', 'CLI_ARGS:'],
        [FNODE_ENTRY, ['cli', 'subcmd', '--foo', 'bar'], fnodeDir, 0, 'stdout', 'CLI_ARGS:'],
        [FNET_ENTRY, ['cli', '--', '--foo', 'bar'], fnetDir, 0, 'stdout', 'CLI_ARGS:'],
        // runtime & with passthroughs
        [FNODE_ENTRY, ['bun', '--version'], fnodeDir, 0, 'stdout', /^\d+\.\d+/],
        [FNET_ENTRY, ['bun', '--version'], fnetDir, 0, 'stdout', /^\d+\.\d+/],
        [FNODE_ENTRY, ['with', 'dev', 'bun', '--version'], fnodeDir, 0, 'stdout', /^\d+\.\d+/],
      ];

      const results = await runPool(checks, ([entry, args, cwd]) => runCli(entry, args, cwd));
      for (let i = 0; i < checks.length; i++) {
        const [, , , expectedStatus, stream, expected] = checks[i];
        expect(results[i].status).toBe(expectedStatus);
        if (expected instanceof RegExp) {
          expect(results[i][stream].trim()).toMatch(expected);
        } else {
          expect(results[i][stream]).toContain(expected);
        }
      }
    },
    TEST_TIMEOUT
  );
});
