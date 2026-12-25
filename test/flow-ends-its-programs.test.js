// Moments in which a flow is easily left with a program of its own, for both runtimes (#515): a signal while a step
// starts, `exit:` in a fork, an error beside a running branch. The rest is measured by scripts/process-corpus.
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const FNET_CLI = path.resolve(import.meta.dir, '..', 'src', 'fnet-cli', 'index.js');
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;
const IS_WIN = process.platform === 'win32';
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-ends-its-')));
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-ends-its-target-');
afterAll(() => {
  if (!IS_WIN) end(); // all tests here are skipped on Windows, and it has no pgrep
  for (const dir of CARGO_TARGET.owned ? [root, CARGO_TARGET.dir] : [root]) fs.rmSync(dir, { recursive: true, force: true });
});

// What is left once in hundreds of runs is found by more of them: FNET_TEST_ROUNDS=600
const ROUNDS = Number(process.env.FNET_TEST_ROUNDS || 24);

// Its path is in the command line of every program, and so are they found.
const program = path.join(root, 'program.sh');
const PROGRAM = '#!/bin/sh\nexec -a "$0 $1" /bin/sleep 30\n';
const left = () => spawnSync('pgrep', ['-f', `${program} `], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean).map(Number);
function end() {
  for (const pid of left()) {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
}
// A step says that it is there by a file.
const said = path.join(root, 'said');
async function longAfterItSaid(ms) {
  const age = () => { try { return Date.now() - fs.statSync(said).mtimeMs; } catch { return -1; } };
  const until = Date.now() + 8000;
  while (age() < ms && Date.now() < until) await Bun.sleep(20);
}
async function leftAfter(ms) {
  const until = Date.now() + ms;
  while (left().length > 0 && Date.now() < until) await Bun.sleep(50);
  const some = left().length;
  end();
  return some;
}

const flows = {
  many: `main:
  steps:
    - s:
        shell:
          commands:
            - parallel:
${Array.from({ length: 24 }, (_, i) => `                - "${program} ${i}; true"\n`).join('')}`,
  exitinfork: `main:
  steps:
    - s:
        shell:
          commands:
            - fork:
                - "${program} fork; true"
                - steps: ["sleep 0.3", { exit: 3 }]
            - "${program} main; true"
`,
  exitatonce: `main:
  steps:
    - s:
        shell:
          commands:
            - fork: [{ exit: 4 }]
            - "${program} main; true"
`,
  leaves: `main:
  steps:
    - s:
        shell:
          commands: ["${program} back & true", "sleep 0.5"]
    - done:
        return: ok
`,
  stubborn: `main:
  steps:
    - s:
        shell:
          commands: ["(trap '' TERM; exec ${program} back) & true", "sleep 0.5; touch ${said}"]
    - done:
        return: ok
`,
  exitsitself: `main:
  steps:
    - s:
        shell:
          commands: ["(trap '' TERM; exec ${program} back) & true", "touch ${said}"]
    - both:
        parallel:
          - x:
              assign:
                - never: "e::{ tokio::time::sleep(std::time::Duration::from_millis(1500)).await; if true { std::process::exit(9) }; 1 }"
          - y:
              shell: { commands: ["sleep 3"] }
`,
  between: `main:
  steps:
    - s:
        shell:
          commands:
            - "${program} back & true"
            - steps: ["touch ${said}; false"]
              retry: { attempts: 2, delay: 8000 }
`,
  goeson: `main:
  steps:
    - both:
        parallel:
          - x:
              try:
                pipeline: sh
                args: ["-c", "${program} first; true"]
                format: text
              except:
                steps:
                  - next:
                      pipeline: sh
                      args: ["-c", "${program} next; true"]
                      format: text
          - y:
              pipeline: sh
              args: ["-c", "sleep 0.5; exit 4"]
              format: text
`,
  fails: `main:
  steps:
    - both:
        parallel:
          - runs:
              pipeline: sh
              args: ["-c", "${program} runs; true"]
              format: text
          - fails:
              pipeline: sh
              args: ["-c", "sleep 0.5; exit 4"]
              format: text
`,
  exitwithpipeline: `main:
  steps:
    - both:
        parallel:
          - x:
              shell:
                commands:
                  - sleep 0.5
                  - exit: 4
          - y:
              pipeline: sh
              args: ["-c", "${program} pipe; sleep 3; true"]
              format: text
`,
  exitwithcallbin: `main:
  steps:
    - both:
        parallel:
          - x:
              shell:
                commands:
                  - sleep 0.5
                  - exit: 4
          - y:
              call: bin:fnet-cb-helper
              args:
                tag: callbin
`,
  exitintry: `main:
  steps:
    - s:
        try:
          shell:
            commands:
              - fork:
                  - steps:
                      - sleep: 0.2
                      - exit: 4
              - "${program} main; true"
        except:
          pipeline: sh
          args: ["-c", "touch ${said}; ${program} except; true"]
          format: text
`,
};

function build(runtime, name) {
  const dir = path.join(root, `${runtime}-${name}`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'fnet.yml'), `name: ${runtime}-${name}\nfeatures:\n  app: false\n  runtime:\n    type: ${runtime}\n  cli:\n    pipeline:\n      enabled: true\n`);
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flows[name]);
  const run = (command, args, cwd) => {
    const { status, stdout, stderr } = spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 300_000, env: { ...process.env, CARGO_TARGET_DIR: CARGO_TARGET.dir } });
    expect({ status, said: status === 0 ? '' : `${stdout}\n${stderr}` }).toEqual({ status: 0, said: '' });
  };
  run(process.execPath, [FNET_CLI, 'build', ...(runtime === 'rust' ? ['--mode', 'file'] : [])], dir);
  const workspace = path.join(dir, '.workspace', runtime);
  if (runtime === 'bun') return [process.execPath, path.join(workspace, 'dist', 'cli', 'esm', 'index.js')];
  run('cargo', ['build'], workspace);
  return [path.join(CARGO_TARGET.dir, 'debug', `rust-${name}`)];
}

for (const runtime of ['bun', 'rust']) {
  describe.skipIf(IS_WIN || (runtime === 'rust' && !HAS_CARGO))(`${runtime}: nothing is left`, () => {
    const built = {};
    beforeAll(() => {
      fs.writeFileSync(program, PROGRAM.replace('#!/bin/sh', '#!/bin/bash'), { mode: 0o755 });
      const binsDir = path.join(root, 'cb-home', '.fnet', 'bin');
      const metaDir = path.join(root, 'cb-home', '.fnet', 'metadata');
      fs.mkdirSync(binsDir, { recursive: true });
      fs.mkdirSync(metaDir, { recursive: true });
      const helperPath = path.join(binsDir, 'fnet-cb-helper');
      fs.writeFileSync(
        helperPath,
        `#!/bin/sh\ncat >/dev/null\nexec ${program} callbin\n`,
        { mode: 0o755 }
      );
      const sha256 = crypto.createHash('sha256').update(fs.readFileSync(helperPath)).digest('hex');
      fs.writeFileSync(
        path.join(metaDir, 'binaries.json'),
        JSON.stringify({ binaries: { 'fnet-cb-helper': { path: helperPath, protocols: ['call/1'], sha256 } } }, null, 2),
        'utf8'
      );
      for (const name of Object.keys(flows)) if (runtime === 'rust' || name !== 'exitsitself') built[name] = build(runtime, name);
    }, 600_000);
    const start = (name, args = [], extraEnv = {}) => {
      fs.rmSync(said, { force: true });
      const baseEnv = name === 'exitwithcallbin'
        ? { ...process.env, HOME: path.join(root, 'cb-home'), USERPROFILE: path.join(root, 'cb-home') }
        : process.env;
      const child = spawn(built[name][0], [...built[name].slice(1), ...args], {
        stdio: ['pipe', 'ignore', 'ignore'],
        detached: true,
        env: { ...baseEnv, ...extraEnv },
      });
      child.stdin.on('error', () => {});
      child.stdin.end('{}');
      const over = Promise.race([
        new Promise((resolve) => child.once('exit', (code, signal) => resolve(signal ?? code))),
        Bun.sleep(9000).then(() => { child.kill('SIGKILL'); return 'never'; }),
      ]);
      return { child, over };
    };

    test('of a signal while programs are being started', async () => {
      const seen = [];
      for (let i = 0; i < ROUNDS; i++) {
        const { child, over } = start('many');
        await Bun.sleep((runtime === 'rust' ? 2 : 25) + (i % 24) * 0.7);
        child.kill('SIGTERM');
        seen.push([await over, await leftAfter(400)]);
      }
      expect(seen.filter(([by, some]) => by !== 'SIGTERM' || some > 0)).toEqual([]);
    }, 180_000 + ROUNDS * 2_000);

    test('of `exit:` in a fork', async () => {
      const { over } = start('exitinfork');
      expect([await over, await leftAfter(1000)]).toEqual([3, 0]);
    }, 30_000);

    test('of what a command left in the background, by a signal while no command runs', async () => {
      const seen = [];
      for (const sig of ['SIGTERM', 'SIGINT']) {
        const { child, over } = start('between');
        await longAfterItSaid(500); // the command is done, and the next one comes after eight seconds
        const before = left().length;
        child.kill(sig);
        seen.push([before, await over, await leftAfter(500)]);
      }
      expect(seen).toEqual([[1, 'SIGTERM', 0], [1, 'SIGINT', 0]]);
    }, 60_000);

    test('when nobody reads the output any more', async () => {
      const seen = [];
      for (const [args, input] of [[[], '{}'], [['--cli-mode', 'pipeline'], '{}\n{}\n'], [['--cli-mode', 'call'], '{}']]) {
        const child = spawn(built.leaves[0], [...built.leaves.slice(1), ...args], { stdio: ['pipe', 'pipe', 'ignore'], detached: true });
        child.stdin.on('error', () => {});
        child.stdin.end(input);
        child.stdout.destroy();
        const over = new Promise((resolve) => child.once('exit', resolve));
        const until = Date.now() + 5000;
        while (left().length === 0 && Date.now() < until) await Bun.sleep(20);
        const before = left().length > 0;
        await Promise.race([over, Bun.sleep(9000)]);
        seen.push([args.at(-1), before, await leftAfter(500)]);
      }
      expect(seen).toEqual([[undefined, true, 0], ['pipeline', true, 0], ['call', true, 0]]);
    }, 60_000);

    test('a signal while the flow is ending what is left counts, and is how it ends', async () => {
      const { child, over } = start('stubborn');
      await longAfterItSaid(500);
      child.kill('SIGTERM');
      expect([await over, await leftAfter(500)]).toEqual(['SIGTERM', 0]);
    }, 30_000);

    // In Bun `process.exit` blocks the one thread there is
    test.if(runtime === 'rust')('when code of the flow exits on a thread of its own, also while a signal is ending it', async () => {
      const seen = [];
      const tmpDir = fs.mkdtempSync(path.join(root, 'speaking-'));
      const speaking = () => fs.readdirSync(tmpDir).filter((one) => one.startsWith('fnet-ending-')).length;
      for (const [first, second] of [[null], ['SIGTERM'], ['SIGINT', 'SIGINT']]) {
        const { child, over } = start('exitsitself', [], { TMPDIR: tmpDir });
        await longAfterItSaid(600);
        const began = Date.now();
        if (first) process.kill(-child.pid, first);
        await longAfterItSaid(2200); // meanwhile the flow has called `exit`
        if (second) process.kill(-child.pid, second);
        const by = await over;
        const ms = Date.now() - began;
        seen.push([by, second ? ms < 2500 : !first || (ms > 4500 && ms < 5900), await leftAfter(500)]);
      }
      expect(seen).toEqual([[9, true, 0], ['SIGTERM', true, 0], ['SIGINT', true, 0]]);
      expect(speaking()).toBe(0);
    }, 60_000);

    test('of a command that is about to start when a fork exits, and of a step that would go on after an error', async () => {
      const seen = [];
      for (const [name, code, rounds] of [['exitatonce', 4, ROUNDS], ['goeson', 1, 6]]) {
        for (let i = 0; i < rounds; i++) {
          const { over } = start(name);
          const by = await over;
          const some = await leftAfter(700);
          if (by !== code || some > 0) seen.push([name, by, some]);
        }
      }
      expect(seen).toEqual([]);
    }, 90_000 + ROUNDS * 2_000);

    for (const mode of [[], ['--cli-mode', 'pipeline', '--pipeline-mode', 'full']]) {
      test(`of a branch that runs while another fails the flow ${mode.join(' ')}`, async () => {
        const { over } = start('fails', mode);
        expect([await over, await leftAfter(1000)]).toEqual([1, 0]);
      }, 30_000);
    }

    test('of `exit:` in shell: beside pipeline: (two copies of end-tree)', async () => {
      const { over } = start('exitwithpipeline');
      expect([await over, await leftAfter(1000)]).toEqual([4, 0]);
    }, 30_000);

    test('of `exit:` in shell: beside call: bin: (two copies of end-tree)', async () => {
      const { over } = start('exitwithcallbin');
      expect([await over, await leftAfter(1000)]).toEqual([4, 0]);
    }, 30_000);

    test('of `exit:` in fork wrapped by try/except (except does not run)', async () => {
      const { over } = start('exitintry');
      expect([await over, await leftAfter(1000), fs.existsSync(said)]).toEqual([4, 0, false]);
    }, 30_000);
  });
}
