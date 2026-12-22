// A step that ends its children must look at a list of processes read AFTER the event it reacts to (#515).
// It used to share a list whose reading had started before: a background process was then still listed under
// its old parent, or a step that had just started was not listed at all, and nothing was ended.
// The window is a few milliseconds on a quiet machine; `helpers/process-table.js` makes it wide.
import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const TABLE = path.join(import.meta.dir, 'helpers', 'process-table.js');
const IS_WIN = process.platform === 'win32';
const HAS_PYTHON3 = !IS_WIN && spawnSync('python3', ['--version'], { stdio: 'ignore', timeout: 20_000 }).status === 0;

const dirs = [];
const strays = new Set();
afterAll(() => {
  for (const pid of strays) {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
  for (const dir of dirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

function buildFlow(name, flows) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `fnet-515-${name}-`)));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, 'fnet'));
  fs.writeFileSync(path.join(dir, 'fnet.yml'), `name: ${name}\nfeatures:\n  runtime:\n    type: bun\n`);
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flows);
  const built = spawnSync(process.execPath, [FNET_CLI, 'build'], { cwd: dir, encoding: 'utf8', timeout: 120_000 });
  expect({ status: built.status, err: built.stderr }).toMatchObject({ status: 0 });
  return { dir, entry: path.join(dir, '.workspace', 'dist', 'cli', 'esm', 'index.js') };
}

const isAlive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
async function endsWithin(pid, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!isAlive(pid)) return true;
    await Bun.sleep(25);
  }
  strays.add(pid);
  return false;
}

// Runs a flow in a terminal of its own and presses Ctrl+C for its whole group, but so that the children
// have it 5 ms before the flow: the flow then hears first that its step ended, and only then the signal.
// Ends with 75 when this machine was too busy to do it within 30 ms: the flow rightly takes that for a step
// somebody else has ended.
const CTRL_C = `
import os, pty, select, signal, subprocess, sys, time
pid_file, delay, argv = sys.argv[1], float(sys.argv[2]) / 1000, sys.argv[3:]
flow, fd = pty.fork()
if flow == 0:
    os.execv(argv[0], argv)
said = b""
def drain():
    global said
    r, _, _ = select.select([fd], [], [], 0.005)
    if r:
        try: said += os.read(fd, 65536)
        except OSError: pass
end = time.time() + 15
while time.time() < end and not (os.path.exists(pid_file) and os.path.getsize(pid_file)): drain()
at = time.time() + delay
while time.time() < at: drain()
group = subprocess.run(["pgrep", "-g", str(flow)], capture_output=True, text=True).stdout.split()
began = time.monotonic()
for one in group:
    if int(one) != flow:
        try: os.kill(int(one), signal.SIGINT)
        except OSError: pass
time.sleep(0.005)
os.kill(flow, signal.SIGINT)
busy = time.monotonic() - began > 0.03
code = 124
while time.time() < end:
    drain()
    gone, status = os.waitpid(flow, os.WNOHANG)
    if gone:
        code = 128 + os.WTERMSIG(status) if os.WIFSIGNALED(status) else os.WEXITSTATUS(status)
        break
else:
    os.kill(flow, signal.SIGKILL)
sys.stdout.buffer.write(said)
sys.exit(75 if busy else code)
`;

const CTRL_C_FLOW = `main:
  params:
    - pid_file: ""
  steps:
    - s:
        pipeline: sh
        args:
          - -c
          # exec: the job is the sleep itself and holds nothing of the step, as under dash.
          - '(trap "" HUP; exec sleep 60 </dev/null >/dev/null 2>&1) & printf "%s" "$!" > "$1.tmp"; mv "$1.tmp" "$1"; sleep 60'
          - _
          - v::pid_file
        result: out
`;

async function ctrlC({ dir, entry }, delay, table) {
  for (let i = 0; ; i++) {
    const pidFile = path.join(dir, `job-${delay}-${i}.pid`);
    const run = spawnSync(
      'python3',
      ['-c', CTRL_C, pidFile, String(delay), process.execPath, '--preload', TABLE, entry, '--pid_file', pidFile],
      { cwd: dir, encoding: 'utf8', timeout: 30_000, env: { ...process.env, ...table } }
    );
    const job = Number(fs.readFileSync(pidFile, 'utf8'));
    const ended = await endsWithin(job, 3000);
    if (run.status === 75 && i < 5) continue;
    expect({ delay, status: run.status, err: run.stderr }).toMatchObject({ delay, status: 130 });
    expect(job).toBeGreaterThan(1);
    return { ended, said: run.stdout };
  }
}

describe('a pipeline: step ends its children by a fresh list of processes (#515)', () => {
  test.skipIf(!HAS_PYTHON3)('Ctrl+C leaves no background process: while a list is read, and when only the last look finds it', async () => {
    const flow = buildFlow('old-list-ctrl-c', CTRL_C_FLOW);
    const left = [];
    for (const delay of [90, 110, 130, 150, 170, 190]) {
      if (!(await ctrlC(flow, delay, { FNET_TEST_TABLE_LATE_MS: '150' })).ended) left.push(delay);
    }
    expect(left).toEqual([]);

    // The step's own scans do not show the job: what is left is the look right before the flow ends.
    expect((await ctrlC(flow, 60, { FNET_TEST_TABLE_NO_ORPHANS: '1' })).ended).toBe(true);

    // Without any list the job cannot be found, and that is said once.
    const { said } = await ctrlC(flow, 60, { FNET_TEST_TABLE_NONE: '1' });
    expect(said.match(/unable to walk descendant processes/g)).toHaveLength(1);
  }, 180_000);

  test.skipIf(IS_WIN)('a step whose time is over while a list is being read is ended', async () => {
    const { dir, entry } = buildFlow('old-list-timeout', `main:
  steps:
    - both:
        parallel:
          - other:
              pipeline: sleep
              args: ["1"]
              format: text
              result: a
          # Ends just before "short" starts, so that its own list is being read then, too.
          - first:
              try:
                pipeline: sleep
                args: ["60"]
                format: text
                timeout: 120ms
              except:
                assign:
                  - ended: true
          - late:
              steps:
                - pause:
                    assign:
                      - n: 1
                    sleep: 130
                - short:
                    try:
                      pipeline: sleep
                      args: ["60"]
                      format: text
                      timeout: 20ms
                    except:
                      return:
                        code: e::error.code
`);
    // Before the fix the step was never signalled and the flow went on until this time was over.
    const run = spawnSync(process.execPath, ['--preload', TABLE, entry, '--stdout-format', 'json'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 12_000,
      env: { ...process.env, FNET_TEST_TABLE_LATE_MS: '150' },
    });
    expect({ signal: run.signal, status: run.status, err: run.stderr }).toMatchObject({ signal: null, status: 0 });
  }, 60_000);

  test.skipIf(IS_WIN)('many steps that end at once share their lists', async () => {
    const steps = 30;
    const branches = Array.from({ length: steps }, (_, i) => `          - b${i}:
              try:
                pipeline: sleep
                args: ["60"]
                format: text
                timeout: 400ms
              except:
                assign:
                  - ended: true
`).join('');
    const { dir, entry } = buildFlow('old-list-many', `main:\n  steps:\n    - all:\n        parallel:\n${branches}`);
    const log = path.join(dir, 'lists');
    const run = spawnSync(process.execPath, ['--preload', TABLE, entry], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, FNET_TEST_TABLE_LATE_MS: '30', FNET_TEST_TABLE_LOG: log },
    });
    expect({ signal: run.signal, status: run.status, err: run.stderr }).toMatchObject({ signal: null, status: 0 });
    // A list for each step would be 30 and more.
    expect(fs.readFileSync(log, 'utf8').trim().split('\n').length).toBeLessThan(steps / 2);
  }, 60_000);
});
