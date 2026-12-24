// frun, fnode and fnet run programs in their place. How they end is how the program ended, and nothing is left
// (fnetai/cli#515; the rules themselves are tested in fnetai/shell-flow).
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { startLocalRegistry } from '../scripts/process-corpus/local-registry.mjs';
import { assertBuiltFlowLocalPackages, assertNotNpmCache } from '../scripts/process-corpus/assert-local-packages.mjs';

const ROOT = path.resolve(import.meta.dir, '..');
const PTY_HELPER = path.join(ROOT, 'scripts', 'process-corpus', 'pty-helper.py');
const cli = (name) => path.join(ROOT, 'src', `${name}-cli`, 'index.js');
const IS_WIN = process.platform === 'win32';
let dir;
let localRegistry = null;
const seen = new Set();

assertNotNpmCache('@fnet/end-tree', cli('fnet'));
assertNotNpmCache('@fnet/shell-flow', cli('frun'));

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

beforeAll(async () => {
  if (IS_WIN) return;
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-ends-')));
  // Says its number and every signal, needs its time to end in order, and ends untidy at a second signal.
  fs.writeFileSync(path.join(dir, 'program.mjs'), `
import fs from 'node:fs';
const [said, ms] = process.argv.slice(2); let heard = 0;
const say = (text) => fs.appendFileSync(said, text + ' ');
for (const name of ['SIGTERM', 'SIGINT']) process.on(name, () => {
  say(name); if (heard++) process.exit(1);
  setTimeout(() => { say('tidy'); process.exit(0); }, Number(ms));
});
say(process.pid); setTimeout(() => process.exit(0), 25000);
`);
  fs.mkdirSync(path.join(dir, 'fnet'));
  fs.writeFileSync(path.join(dir, 'fnet.yml'), `name: ends
features:
  app: false
  runtime:
    type: bun
commands:
  flow:
    - 'true'
    - '"${process.execPath}" "${cli('fnet')}" cli --said ${dir}/said'
`);
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), `main:
  params:
    - said: ""
  steps:
    - s:
        shell:
          commands:
            - e::\`"${process.execPath}" "${dir}/program.mjs" "\${v.said}" 1200; true\`
        result: r
`);
  const etDir = process.env.FNET_LOCAL_END_TREE || path.resolve(ROOT, '..', 'end-tree', '.workspace');
  const sfDir = process.env.FNET_LOCAL_SHELL_FLOW || path.resolve(ROOT, '..', 'shell-flow', '.workspace');
  let buildArgs = [cli('fnet'), 'build'];
  let buildEnv = { ...process.env };
  if (fs.existsSync(path.join(etDir, 'package.json')) && fs.existsSync(path.join(sfDir, 'package.json'))) {
    localRegistry = await startLocalRegistry({ endTreeDir: etDir, shellFlowDir: sfDir });
    const fakeHome = path.join(dir, 'home');
    const bunCache = path.join(dir, 'bun-cache');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(bunCache, { recursive: true });
    buildEnv = localRegistry.envFor(process.env, fakeHome, bunCache);
    buildArgs = ['--preload', localRegistry.preloadPath, ...buildArgs];
  }
  const built = spawnSync(process.execPath, buildArgs, { cwd: dir, env: buildEnv, encoding: 'utf8', timeout: 120_000 });
  expect({ status: built.status, err: built.stderr }).toMatchObject({ status: 0 });
  if (localRegistry) {
    assertBuiltFlowLocalPackages(path.join(dir, '.workspace', 'bun'), {
      expectedEndTree: localRegistry.endTreeVersion,
      expectedShellFlow: localRegistry.shellFlowVersion,
      usesShell: true,
      label: 'cli-ends-with-its-program',
    });
  }
}, 180_000);

afterAll(async () => {
  for (const pid of seen) if (alive(pid)) process.kill(pid, 'SIGKILL');
  if (localRegistry) {
    await localRegistry.close();
    localRegistry = null;
  }
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

async function ends(name, args, act) {
  const said = path.join(dir, 'said');
  fs.rmSync(said, { force: true });
  const run = spawn(process.execPath, [cli(name), ...args], { cwd: dir, stdio: 'ignore', detached: true });
  const over = new Promise((resolve) => run.once('exit', (code, signal) => resolve(signal ?? code)));
  for (let i = 0; i < 400 && !(fs.existsSync(said) && fs.readFileSync(said, 'utf8')); i++) await Bun.sleep(25);
  const pid = Number(fs.readFileSync(said, 'utf8').split(' ')[0]);
  seen.add(pid);
  await act(run, pid);
  const by = await over;
  return { by, left: alive(pid), heard: fs.readFileSync(said, 'utf8').trim().split(' ').slice(1) };
}

describe.skipIf(IS_WIN)('a command that runs a program in its place', () => {
  const cases = { 'fnet cli': ['fnet', () => ['cli', '--said', path.join(dir, 'said')]], 'frun, a group that runs fnet cli': ['frun', () => ['flow']] };
  for (const [what, [name, args]] of Object.entries(cases)) {
    test(`${what}: SIGTERM ends the flow and its program in order, once`, async () => {
      expect(await ends(name, args(), (run) => run.kill('SIGTERM'))).toEqual({ by: 'SIGTERM', left: false, heard: ['SIGTERM', 'tidy'] });
    }, 60_000);

    test(`${what}: one Ctrl+C is one`, async () => {
      const said = path.join(dir, 'said');
      fs.rmSync(said, { force: true });
      const specFile = path.join(dir, `pty-${name}-${Date.now()}.json`);
      fs.writeFileSync(specFile, JSON.stringify({
        cmd: [process.execPath, cli(name), ...args()],
        cwd: dir,
        env: process.env,
        mode: 'terminal',
        marker: `ENDS_${Date.now()}`,
        jobDir: dir,
        action: 'sigint',
        readyFile: said,
        readyTimeoutMs: 8000,
        signalAfterReadyMs: 120,
        timeoutMs: 15_000,
      }), 'utf8');
      const res = spawnSync('python3', [PTY_HELPER, specFile], { encoding: 'utf8', timeout: 25_000 });
      try { fs.rmSync(specFile, { force: true }); } catch {}
      expect(res.status, res.stderr || res.stdout).toBe(0);
      const rep = JSON.parse(res.stdout.trim().split('\n').pop());
      const words = fs.readFileSync(said, 'utf8').trim().split(' ');
      const pid = Number(words[0]);
      seen.add(pid);
      const by = rep.exitCode === 130 ? 'SIGINT' : rep.exitCode;
      expect({ by, left: alive(pid), heard: words.slice(1) }).toEqual({ by: 'SIGINT', left: false, heard: ['SIGINT', 'tidy'] });
    }, 60_000);
  }

  test('ends as its program ended: a code, a signal, or that there is no such program', () => {
    const run = (code) => {
      const { status, signal } = spawnSync(process.execPath, [cli('fnode'), 'bun', '-e', code], { cwd: dir, encoding: 'utf8', timeout: 60_000 });
      return signal ?? status;
    };
    fs.writeFileSync(path.join(dir, 'fnode.yml'), 'name: ends\nfeatures:\n  runtime:\n    type: bun\n');
    expect([run('process.exit(7)'), run('process.kill(process.pid, "SIGKILL")'), run('process.kill(process.pid, "SIGTERM")')]).toEqual([7, 137, 'SIGTERM']);
    const none = spawnSync(process.execPath, [cli('fnode'), 'cdk'], { cwd: dir, encoding: 'utf8', timeout: 60_000, env: { ...process.env, PATH: '/nowhere' } });
    expect({ status: none.status, err: none.stderr.trim() }).toEqual({ status: 1, err: 'cdk was not found. Is it installed, and on the PATH?' });
  }, 120_000);
});

test('a project that was not built says so, not that bun is missing', () => {
  const fresh = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-not-built-')));
  try {
    fs.writeFileSync(path.join(fresh, 'fnode.yml'), 'name: fresh\nfeatures:\n  runtime:\n    type: bun\n');
    const { status, stderr } = spawnSync(process.execPath, [cli('fnode'), 'cli'], { cwd: fresh, encoding: 'utf8', timeout: 60_000 });
    expect({ status, err: stderr.trim() }).toEqual({ status: 1, err: `Workspace "bun" is not built yet. Run 'fnode build' first.` });
  } finally {
    fs.rmSync(fresh, { recursive: true, force: true });
  }
}, 60_000);
