// Spawn a child whose stdout is held by a separate reader process on Unix so closing stdout
// finishes closing the pipe read descriptor BEFORE the caller is told (`__FNET_STDOUT_CLOSED__`).
// On Windows (where `sh` is unavailable), falls back to native `stdout.destroy()` + `close`.
import { spawn } from 'node:child_process';

const READER_SH = `WAIT_LINES="$1"; shift
{ "$@" 3<&- 4>&-; printf '__FNET_EXIT__:%d\\n' "$?" >&4; } | {
  n="$WAIT_LINES"
  while [ "$n" -gt 0 ]; do
    IFS= read -r _ || break
    n=$((n - 1))
  done
  printf '__FNET_READY__\\n' >&4
  IFS= read -r _ <&3 || true
  exec 0<&-
  printf '__FNET_STDOUT_CLOSED__\\n' >&4
}`;

function withDeadline(promise, timeoutMs, onTimeout) {
  let timer;
  const deadline = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      try {
        resolve(onTimeout());
      } catch (err) {
        reject(err);
      }
    }, timeoutMs);
  });
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    deadline,
  ]);
}

function makeStderrTracker(stream) {
  let stderr = '';
  const waiters = new Set();
  const check = () => {
    for (const w of Array.from(waiters)) {
      if (w.pattern.test(stderr)) {
        waiters.delete(w);
        clearTimeout(w.timer);
        w.resolve(stderr);
      }
    }
  };
  stream.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
    check();
  });
  return {
    getStderr: () => stderr,
    waitStderr(pattern, timeoutMs = 5_000) {
      if (pattern.test(stderr)) return Promise.resolve(stderr);
      return new Promise((resolve, reject) => {
        const w = {
          pattern,
          resolve,
          timer: setTimeout(() => {
            waiters.delete(w);
            reject(new Error(`Timed out waiting for stderr matching ${pattern}\nstderr=${stderr}`));
          }, timeoutMs),
        };
        waiters.add(w);
      });
    },
  };
}

export function spawnWithClosableStdout(cmd, args, { cwd, env, waitLines = 0 } = {}) {
  if (process.platform === 'win32') {
    const child = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.on('error', () => {});
    const { getStderr, waitStderr } = makeStderrTracker(child.stderr);

    let lineCount = 0;
    let resolveReady;
    const readyPromise = new Promise((resolve) => {
      resolveReady = resolve;
    });
    if (waitLines <= 0) {
      resolveReady();
    } else {
      child.stdout.on('data', (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        for (let i = 0; i < buf.length; i += 1) {
          if (buf[i] === 0x0a) {
            lineCount += 1;
            if (lineCount >= waitLines) {
              resolveReady();
              break;
            }
          }
        }
      });
    }

    let settled = false;
    const exitListeners = new Set();
    let resolveExit;
    const exitPromise = new Promise((resolve) => {
      resolveExit = resolve;
    });
    const finishExit = (code) => {
      if (settled) return;
      settled = true;
      resolveExit(code);
      for (const fn of Array.from(exitListeners)) {
        exitListeners.delete(fn);
        fn(code);
      }
    };
    child.once('exit', (code, sig) => finishExit(sig || code));

    const kill = () => {
      try { child.kill('SIGKILL'); } catch {}
    };

    return {
      stdin: child.stdin,
      getStderr,
      waitStderr,
      waitStdoutLines(timeoutMs = 10_000) {
        return withDeadline(readyPromise, timeoutMs, () => {
          throw new Error(`Timed out waiting for ${waitLines} stdout line(s)`);
        });
      },
      closeStdout(timeoutMs = 5_000) {
        const closed = new Promise((resolve) => child.stdout.once('close', resolve));
        child.stdout.destroy();
        return withDeadline(closed, timeoutMs, () => {
          throw new Error('Timed out waiting for stdout close');
        });
      },
      waitExit(timeoutMs = 5_000, timeoutErrorMsg) {
        return withDeadline(exitPromise, timeoutMs, () => {
          kill();
          if (timeoutErrorMsg) throw new Error(timeoutErrorMsg);
          return -1;
        });
      },
      onExit(fn) {
        if (settled) {
          exitPromise.then(fn);
          return;
        }
        exitListeners.add(fn);
      },
      kill,
    };
  }

  const p = spawn('sh', ['-c', READER_SH, 'sh', String(waitLines), cmd, ...args], {
    cwd,
    env,
    stdio: ['pipe', 'ignore', 'pipe', 'pipe', 'pipe'],
    detached: true,
  });
  p.stdin.on('error', () => {});
  p.stdio[3].on('error', () => {});
  const { getStderr, waitStderr } = makeStderrTracker(p.stdio[2]);

  let resolveReady;
  const readyPromise = new Promise((resolve) => {
    resolveReady = resolve;
  });
  let resolveClosed;
  const closedPromise = new Promise((resolve) => {
    resolveClosed = resolve;
  });
  let settled = false;
  const exitListeners = new Set();
  let resolveExit;
  const exitPromise = new Promise((resolve) => {
    resolveExit = resolve;
  });
  const finishExit = (code) => {
    if (settled) return;
    settled = true;
    resolveExit(code);
    for (const fn of Array.from(exitListeners)) {
      exitListeners.delete(fn);
      fn(code);
    }
  };

  let ctlBuf = '';
  p.stdio[4].on('data', (chunk) => {
    ctlBuf += chunk.toString('utf8');
    let nl = ctlBuf.indexOf('\n');
    while (nl !== -1) {
      const line = ctlBuf.slice(0, nl).trim();
      ctlBuf = ctlBuf.slice(nl + 1);
      if (line === '__FNET_READY__') {
        resolveReady();
      } else if (line === '__FNET_STDOUT_CLOSED__') {
        resolveClosed();
      } else if (line.startsWith('__FNET_EXIT__:')) {
        const code = Number(line.slice('__FNET_EXIT__:'.length));
        try { p.stdio[3].end(); } catch {}
        finishExit(Number.isFinite(code) ? code : -1);
      }
      nl = ctlBuf.indexOf('\n');
    }
  });
  p.once('exit', () => finishExit(-1));

  const kill = () => {
    try { p.stdio[3].end(); } catch {}
    try { process.kill(-p.pid, 'SIGKILL'); } catch {}
  };

  return {
    stdin: p.stdin,
    getStderr,
    waitStderr,
    waitStdoutLines(timeoutMs = 10_000) {
      return withDeadline(readyPromise, timeoutMs, () => {
        throw new Error(`Timed out waiting for ${waitLines} stdout line(s)`);
      });
    },
    closeStdout(timeoutMs = 5_000) {
      try {
        p.stdio[3].write('\n');
        p.stdio[3].end();
      } catch {}
      return withDeadline(closedPromise, timeoutMs, () => {
        throw new Error('Timed out waiting for reader to close stdout');
      });
    },
    waitExit(timeoutMs = 5_000, timeoutErrorMsg) {
      return withDeadline(exitPromise, timeoutMs, () => {
        kill();
        if (timeoutErrorMsg) throw new Error(timeoutErrorMsg);
        return -1;
      });
    },
    onExit(fn) {
      if (settled) {
        exitPromise.then(fn);
        return;
      }
      exitListeners.add(fn);
    },
    kill,
  };
}
