import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');

function buildPromptFlow() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-605-'));
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    'name: prompt-signal-605\nfeatures:\n  runtime:\n    type: bun\n  cli:\n    enabled: true\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'fnet', 'flows.yaml'),
    `main:
  steps:
    - ask:
        call: npm:@fnet/prompt
        args:
          type: input
          message: "Your name?"
        result: answer
    - done:
        return: v::answer
`,
    'utf8'
  );
  const res = spawnSync(process.execPath, [FNET_CLI, 'build'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (res.status !== 0) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new Error(`fnet build failed:\n${res.stdout}\n${res.stderr}`);
  }
  return dir;
}

describe('terminal prompt: and engine.ask listen to Engine signal without parallel cancel: true (#605)', () => {
  test('engine.ask aborts immediately on external signal via raceSignal without cancel: true', async () => {
    const dir = buildPromptFlow();
    try {
      const ws = path.join(dir, '.workspace', 'bun');
      const driver = path.join(ws, 'ask-driver.mjs');
      fs.writeFileSync(
        driver,
        `import Engine from './dist/default/esm/index.js';
const ac = new AbortController();
const engine = new Engine({
  signal: ac.signal,
  ask: () => new Promise(() => {}),
});
const t0 = Date.now();
setTimeout(() => ac.abort(), 80);
try {
  await engine.run();
  console.log(JSON.stringify({ threw: false }));
} catch (err) {
  console.log(JSON.stringify({ threw: true, code: err?.code, elapsedMs: Date.now() - t0 }));
}
`,
        'utf8'
      );
      const r = spawnSync(process.execPath, [driver], { cwd: ws, encoding: 'utf8', timeout: 15_000 });
      expect(r.status, r.stderr).toBe(0);
      const out = JSON.parse(r.stdout.trim());
      expect(out.threw).toBe(true);
      expect(out.code).toBe('RUN_STOPPED');
      expect(out.elapsedMs).toBeLessThan(2000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test('real PTY: open terminal prompt aborts immediately on Engine signal, restores termios and cursor, and leaks no listener on normal answer', () => {
    const dir = buildPromptFlow();
    try {
      const ws = path.join(dir, '.workspace', 'bun');
      const ptyPy = path.join(dir, 'pty-check.py');
      const driverAbort = path.join(ws, 'pty-abort.mjs');
      const driverAnswer = path.join(ws, 'pty-answer.mjs');

      fs.writeFileSync(
        driverAbort,
        `import Engine from './dist/default/esm/index.js';
const ac = new AbortController();
const engine = new Engine({ signal: ac.signal });
const t0 = Date.now();
setTimeout(() => ac.abort(), 250);
try {
  await engine.run();
  console.log('RESULT=' + JSON.stringify({ threw: false }));
} catch (err) {
  console.log('RESULT=' + JSON.stringify({ threw: true, code: err?.code, name: err?.name, elapsedMs: Date.now() - t0 }));
}
`,
        'utf8'
      );

      fs.writeFileSync(
        driverAnswer,
        `import Engine from './dist/default/esm/index.js';
const ac = new AbortController();
let added = 0;
let removed = 0;
const origAdd = ac.signal.addEventListener.bind(ac.signal);
const origRem = ac.signal.removeEventListener.bind(ac.signal);
ac.signal.addEventListener = (t, fn, opts) => { if (t === 'abort') added++; return origAdd(t, fn, opts); };
ac.signal.removeEventListener = (t, fn, opts) => { if (t === 'abort') removed++; return origRem(t, fn, opts); };
const engine = new Engine({ signal: ac.signal });
const val = await engine.run();
console.log('RESULT=' + JSON.stringify({ val, added, removed }));
`,
        'utf8'
      );

      fs.writeFileSync(
        ptyPy,
        `import json, os, pty, select, subprocess, sys, termios, time

def run_case(cmd, send_after=None, send_bytes=b""):
    master, slave = pty.openpty()
    before = termios.tcgetattr(slave)
    proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, close_fds=True)
    os.close(slave)
    buf = b""
    sent = False
    t0 = time.monotonic()
    while True:
        if send_after is not None and not sent and (time.monotonic() - t0) >= send_after:
            os.write(master, send_bytes)
            sent = True
        r, _, _ = select.select([master], [], [], 0.05)
        if r:
            try:
                chunk = os.read(master, 4096)
                if chunk:
                    buf += chunk
            except OSError:
                break
        if proc.poll() is not None:
            while True:
                r, _, _ = select.select([master], [], [], 0.05)
                if not r:
                    break
                try:
                    chunk = os.read(master, 4096)
                    if not chunk:
                        break
                    buf += chunk
                except OSError:
                    break
            break
        if time.monotonic() - t0 > 10:
            proc.kill()
            break
    # Check termios via a fresh check isn't possible after slave closed; check before exit in another case.
    os.close(master)
    return proc.returncode, buf.decode("utf-8", errors="replace"), before

# Case 1: abort while prompt is open (keep a slave dup open to inspect termios after exit)
def run_abort_check_termios(cmd):
    master, slave = pty.openpty()
    check_fd = os.dup(slave)
    before = termios.tcgetattr(check_fd)
    proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, close_fds=True)
    os.close(slave)
    buf = b""
    t0 = time.monotonic()
    while proc.poll() is None and time.monotonic() - t0 < 10:
        r, _, _ = select.select([master], [], [], 0.05)
        if r:
            try:
                chunk = os.read(master, 4096)
                if chunk:
                    buf += chunk
            except OSError:
                break
    after = termios.tcgetattr(check_fd)
    os.close(check_fd)
    os.close(master)
    return proc.returncode, buf.decode("utf-8", errors="replace"), before == after

rc1, out1, same_termios = run_abort_check_termios([sys.argv[1], sys.argv[2]])
rc2, out2, _ = run_case([sys.argv[1], sys.argv[3]], send_after=0.35, send_bytes=b"Ada\\r")
print(json.dumps({"rc1": rc1, "out1": out1, "sameTermios": same_termios, "rc2": rc2, "out2": out2}))
`,
        'utf8'
      );

      const py = spawnSync('python3', [ptyPy, process.execPath, driverAbort, driverAnswer], {
        cwd: ws,
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(py.status, py.stderr).toBe(0);
      const data = JSON.parse(py.stdout.trim());
      expect(data.rc1).toBe(0);
      expect(data.sameTermios).toBe(true);
      // If cursor was hidden (\x1b[?25l), it must be restored (\x1b[?25h) after abort.
      if (data.out1.includes('\x1b[?25l')) {
        expect(data.out1.lastIndexOf('\x1b[?25h')).toBeGreaterThan(data.out1.lastIndexOf('\x1b[?25l'));
      }
      const m1 = data.out1.match(/RESULT=(\{[^\r\n]+\})/);
      expect(m1, data.out1).toBeTruthy();
      const r1 = JSON.parse(m1[1]);
      expect(r1.threw).toBe(true);
      expect(r1.elapsedMs).toBeLessThan(3000);

      expect(data.rc2).toBe(0);
      const m2 = data.out2.match(/RESULT=(\{[^\r\n]+\})/);
      expect(m2, data.out2).toBeTruthy();
      const r2 = JSON.parse(m2[1]);
      expect(r2.val).toEqual({ input: 'Ada' });
      expect(r2.removed).toBe(r2.added);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
