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
let abortedAt = 0;
process.on('SIGUSR1', () => {
  abortedAt = Date.now();
  ac.abort();
});
const engine = new Engine({ signal: ac.signal });
try {
  await engine.run();
  console.log('RESULT=' + JSON.stringify({ threw: false, elapsedMs: abortedAt ? Date.now() - abortedAt : -1 }));
} catch (err) {
  console.log('RESULT=' + JSON.stringify({ threw: true, code: err?.code, name: err?.name, elapsedMs: abortedAt ? Date.now() - abortedAt : -1 }));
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
        `import json, os, pty, select, signal, subprocess, sys, termios, time

PROMPT_TEXT = b"Your name?"

def drain_master(master, buf):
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
    return buf

def wait_for_exit(proc):
    try:
        return proc.wait(timeout=5), False
    except subprocess.TimeoutExpired:
        proc.kill()
        return proc.wait(timeout=5), True

def run_case(cmd, wait_for=None, send_bytes=b"", send_delay=0.05, timeout=15):
    master, slave = pty.openpty()
    proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, close_fds=True)
    os.close(slave)
    buf = b""
    ready_at = None
    sent = False
    timed_out = False
    t0 = time.monotonic()
    while True:
        if not sent and wait_for is not None:
            if ready_at is None and wait_for in buf:
                ready_at = time.monotonic()
            if ready_at is not None and (time.monotonic() - ready_at) >= send_delay:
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
            buf = drain_master(master, buf)
            break
        if time.monotonic() - t0 > timeout:
            timed_out = True
            proc.kill()
            break
    buf = drain_master(master, buf)
    rc, wait_timed_out = wait_for_exit(proc)
    os.close(master)
    return rc, buf.decode("utf-8", errors="replace"), (timed_out or wait_timed_out)

# Case 1: abort while prompt is open (keep a slave dup open to inspect termios after exit)
def run_abort_check_termios(cmd, wait_for=PROMPT_TEXT, signal_delay=0.05, timeout=15):
    master, slave = pty.openpty()
    check_fd = os.dup(slave)
    before = termios.tcgetattr(check_fd)
    proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, close_fds=True)
    os.close(slave)
    buf = b""
    ready_at = None
    signaled = False
    timed_out = False
    t0 = time.monotonic()
    while True:
        if not signaled and wait_for is not None:
            if ready_at is None and wait_for in buf:
                ready_at = time.monotonic()
            if ready_at is not None and (time.monotonic() - ready_at) >= signal_delay:
                proc.send_signal(signal.SIGUSR1)
                signaled = True
        r, _, _ = select.select([master], [], [], 0.05)
        if r:
            try:
                chunk = os.read(master, 4096)
                if chunk:
                    buf += chunk
            except OSError:
                break
        if proc.poll() is not None:
            buf = drain_master(master, buf)
            break
        if time.monotonic() - t0 > timeout:
            timed_out = True
            proc.kill()
            break
    buf = drain_master(master, buf)
    rc, wait_timed_out = wait_for_exit(proc)
    after = termios.tcgetattr(check_fd)
    os.close(check_fd)
    os.close(master)
    return rc, buf.decode("utf-8", errors="replace"), before == after, (timed_out or wait_timed_out), signaled

rc1, out1, same_termios, timed_out1, signaled = run_abort_check_termios([sys.argv[1], sys.argv[2]], wait_for=PROMPT_TEXT)
rc2, out2, timed_out2 = run_case([sys.argv[1], sys.argv[3]], wait_for=PROMPT_TEXT, send_bytes=b"Ada\\r")
print(json.dumps({
    "rc1": rc1,
    "out1": out1,
    "sameTermios": same_termios,
    "timedOut1": timed_out1,
    "signaled": signaled,
    "rc2": rc2,
    "out2": out2,
    "timedOut2": timed_out2,
}))
`,
        'utf8'
      );

      const py = spawnSync('python3', [ptyPy, process.execPath, driverAbort, driverAnswer], {
        cwd: ws,
        encoding: 'utf8',
        timeout: 60_000,
      });
      expect(py.status, py.stderr).toBe(0);
      const data = JSON.parse(py.stdout.trim());
      expect(data.signaled, data.out1).toBe(true);
      expect(data.timedOut1, data.out1).toBe(false);
      expect(data.out1).toContain('Your name?');
      expect(data.rc1, data.out1).toBe(0);
      expect(data.sameTermios, data.out1).toBe(true);
      // If cursor was hidden (\x1b[?25l), it must be restored (\x1b[?25h) after abort.
      if (data.out1.includes('\x1b[?25l')) {
        expect(data.out1.lastIndexOf('\x1b[?25h')).toBeGreaterThan(data.out1.lastIndexOf('\x1b[?25l'));
      }
      const m1 = data.out1.match(/RESULT=(\{[^\r\n]+\})/);
      expect(m1, data.out1).toBeTruthy();
      const r1 = JSON.parse(m1[1]);
      expect(r1.threw).toBe(true);
      expect(r1.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(r1.elapsedMs).toBeLessThan(5000);

      expect(data.timedOut2, data.out2).toBe(false);
      expect(data.out2).toContain('Your name?');
      expect(data.rc2, data.out2).toBe(0);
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
