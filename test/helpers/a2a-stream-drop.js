import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const REPO_ROOT = path.resolve(import.meta.dir, '..', '..');
const FNET_BIN = path.join(REPO_ROOT, 'bin', 'fnet');
const isWin = process.platform === 'win32';
const SERVER_STOP_MS = 10_000;
const BUILD_TIMEOUT_MS = 240_000;

async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
    srv.on('error', reject);
  });
}

export async function waitUntil(fn, { timeoutMs = 10_000, intervalMs = 25, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = await fn();
      if (res) return res;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  const suffix = lastErr ? ` (last error: ${lastErr.message || lastErr})` : '';
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms${suffix}`);
}

export function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err?.code === 'ESRCH') return false;
    throw err;
  }
}

export function artifactDataOf(task) {
  const part = task?.artifacts?.[0]?.parts?.[0];
  return part?.data;
}

export function assertNoBunStreamErrors(stderr) {
  expect(stderr).not.toContain('UnhandledPromiseRejection');
  expect(stderr).not.toContain('Controller is already closed');
  expect(stderr).not.toContain('ERR_INVALID_STATE');
}

export function buildRuntimeProject(runtime, { tempDirs, cargoTargetDir = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `fnet-a2a-drop-${runtime}-`));
  if (tempDirs) tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });

  const helperScript = path.join(dir, 'helper-sleep.sh');
  fs.writeFileSync(
    helperScript,
    '#!/bin/sh\necho $$ > "$PID_FILE"\nexec sleep 30\n',
    'utf8',
  );
  fs.chmodSync(helperScript, 0o755);

  const markerScript = path.join(dir, 'write-marker.sh');
  fs.writeFileSync(
    markerScript,
    '#!/bin/sh\nprintf "%s\\n" "$MARKER_NAME" >> "$MARKER_FILE"\n',
    'utf8',
  );
  fs.chmodSync(markerScript, 0o755);

  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: a2a-drop-${runtime}
description: A2A stream disconnect test agent (${runtime})
features:
  s::runtime.type: ${runtime}
  app: false
  print_steps: false
  cli:
    enabled: true
    a2a:
      enabled: true
`,
    'utf8',
  );

  fs.writeFileSync(
    path.join(dir, 'src', 'index.yml'),
    `main:
  agent: Front desk
  steps:
    - call_ok:
        call: ok
        result: res
        return: v::res
ok:
  skill:
    name: Ok
    description: Completes after two sleeps
    tags: [test]
  steps:
    - a: { sleep: 150, assign: [{ a: 1 }] }
    - b: { sleep: 150, assign: [{ b: 2 }] }
    - r: { return: { ok: true } }
quick:
  skill:
    name: Quick
    description: Completes quickly for leak test
    tags: [test]
  steps:
    - a: { sleep: 20, assign: [{ a: 1 }] }
    - r: { return: { ok: true } }
fail:
  skill:
    name: Fail
    description: Fails after two sleeps
    tags: [test]
  steps:
    - a: { sleep: 150, assign: [{ a: 1 }] }
    - b: { sleep: 150, assign: [{ b: 2 }] }
    - boom:
        raise:
          message: "boom"
          code: "A2A_BOOM"
          status: 500
ask:
  skill:
    name: Ask
    description: Sleeps then asks a question
    tags: [test]
  steps:
    - a: { sleep: 150, assign: [{ a: 1 }] }
    - q:
        prompt:
          type: select
          name: choice
          message: "Pick a size"
          choices: [small, large]
        result: ans
    - r: { return: v::ans }
cancel_steps:
  skill:
    name: CancelSteps
    description: Writes step markers separated by sleeps
    tags: [test]
  params:
    - marker_file: ""
  steps:
    - s1:
        shell:
          env:
            MARKER_FILE: v::marker_file
            MARKER_NAME: step1
          commands:
            - 'sh "$A2A_MARKER_SCRIPT"'
    - w1: { sleep: 250, assign: [{ w: 1 }] }
    - s2:
        shell:
          env:
            MARKER_FILE: v::marker_file
            MARKER_NAME: step2
          commands:
            - 'sh "$A2A_MARKER_SCRIPT"'
    - w2: { sleep: 250, assign: [{ w: 2 }] }
    - s3:
        shell:
          env:
            MARKER_FILE: v::marker_file
            MARKER_NAME: step3
          commands:
            - 'sh "$A2A_MARKER_SCRIPT"'
    - r: { return: { done: true } }
shell_sleep:
  skill:
    name: ShellSleep
    description: Spawns a sleeping shell child
    tags: [test]
  params:
    - pid_file: ""
  steps:
    - sh:
        shell:
          env:
            PID_FILE: v::pid_file
          commands:
            - 'sh "$A2A_HELPER_SCRIPT"'
    - r: { return: { done: true } }
`,
    'utf8',
  );

  const buildEnv = cargoTargetDir
    ? { ...process.env, CARGO_TARGET_DIR: cargoTargetDir }
    : { ...process.env };
  const buildRes = spawnSync(process.execPath, [FNET_BIN, 'build'], {
    cwd: dir,
    env: buildEnv,
    encoding: 'utf8',
    timeout: BUILD_TIMEOUT_MS,
  });
  if (buildRes.status !== 0) {
    throw new Error(
      `fnet build failed for ${runtime} (status ${buildRes.status}):\n${buildRes.stdout}\n${buildRes.stderr}`,
    );
  }

  let command;
  let baseArgs;
  if (runtime === 'bun') {
    const cliEntry = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');
    if (!fs.existsSync(cliEntry)) {
      throw new Error(`Missing built Bun CLI entry: ${cliEntry}`);
    }
    command = process.execPath;
    baseArgs = [cliEntry];
  } else {
    const binName = `a2a-drop-${runtime}${isWin ? '.exe' : ''}`;
    const candidates = [
      path.join(dir, '.workspace', 'rust', '.bin', binName),
      ...(cargoTargetDir ? [path.join(cargoTargetDir, 'release', binName)] : []),
      path.join(dir, '.workspace', 'rust', 'target', 'release', binName),
    ];
    const found = candidates.find((p) => fs.existsSync(p));
    if (!found) {
      throw new Error(`Missing built Rust binary. Checked:\n${candidates.join('\n')}`);
    }
    command = found;
    baseArgs = [];
  }

  return { runtime, dir, command, baseArgs, helperScript, markerScript };
}

export async function startServer(built, { verbose = false } = {}) {
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const a2aUrl = `${baseUrl}/a2a`;
  const args = [
    ...built.baseArgs,
    '--cli-mode', 'a2a',
    '--cli-host', '127.0.0.1',
    '--cli-port', String(port),
    ...(verbose ? ['--cli-verbose'] : []),
  ];
  const proc = spawn(built.command, args, {
    cwd: built.dir,
    env: {
      ...process.env,
      A2A_HELPER_SCRIPT: built.helperScript,
      A2A_MARKER_SCRIPT: built.markerScript,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  proc.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
  proc.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  const exitPromise = new Promise((resolve) => proc.once('exit', (code, sig) => resolve({ code, sig })));

  await waitUntil(
    async () => {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        throw new Error(`Server (${built.runtime}) exited early (${proc.exitCode ?? proc.signalCode}):\n${stdout}\n${stderr}`);
      }
      const res = await fetch(`${baseUrl}/.well-known/agent-card.json`);
      return res.ok;
    },
    { timeoutMs: 10_000, intervalMs: 40, label: `${built.runtime} A2A server startup` },
  );

  const stop = async (signal = 'SIGINT') => {
    if (proc.exitCode !== null || proc.signalCode !== null) {
      return { code: proc.exitCode, sig: proc.signalCode, stdout, stderr, elapsedMs: 0 };
    }
    const t0 = Date.now();
    try { proc.kill(signal); } catch {}
    let timer;
    const outcome = await Promise.race([
      exitPromise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), SERVER_STOP_MS);
      }),
    ]);
    clearTimeout(timer);
    if (outcome === null) {
      try { proc.kill('SIGKILL'); } catch {}
      await exitPromise;
      throw new Error(`Server (${built.runtime}) did not exit on ${signal} within ${SERVER_STOP_MS}ms\n${stdout}\n${stderr}`);
    }
    return { ...outcome, stdout, stderr, elapsedMs: Date.now() - t0 };
  };

  const rpc = async (method, params, id = 1) => {
    const res = await fetch(a2aUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    return await res.json();
  };

  const openSse = async (method, params, id = 1) => {
    const ac = new AbortController();
    const res = await fetch(a2aUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'a2a-version': '1.0',
        accept: 'text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      signal: ac.signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`Expected SSE response, got HTTP ${res.status}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const readEvent = async () => {
      while (true) {
        const idx = buf.indexOf('\n\n');
        if (idx >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLine = block.split('\n').find((line) => line.startsWith('data:'));
          if (dataLine) return JSON.parse(dataLine.slice(5).trim());
          continue;
        }
        const { value, done } = await reader.read();
        if (done) return null;
        buf += decoder.decode(value, { stream: true });
      }
    };
    const close = () => {
      try { ac.abort(); } catch {}
      try { reader.cancel().catch(() => {}); } catch {}
    };
    return { readEvent, close };
  };

  const rawPostAndDestroy = async (method, params, id = 1) => {
    const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
        sock.write(
          `POST /a2a HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${port}\r\n` +
          `Content-Type: application/json\r\n` +
          `A2A-Version: 1.0\r\n` +
          `Accept: text/event-stream\r\n` +
          `Content-Length: ${Buffer.byteLength(body)}\r\n` +
          `\r\n${body}`,
        );
      });
      sock.once('data', () => {
        sock.destroy();
        resolve();
      });
      sock.once('end', () => resolve());
      sock.once('error', (err) => {
        if (err?.code === 'ECONNRESET') resolve();
        else reject(err);
      });
      setTimeout(() => { sock.destroy(); resolve(); }, 2000).unref?.();
    });
  };

  const listAllTasks = async () => {
    const tasks = [];
    let pageToken = '';
    for (let page = 0; page < 20; page++) {
      const res = await rpc('ListTasks', {
        pageSize: 100,
        ...(pageToken ? { pageToken } : {}),
      }, 900 + page);
      const batch = res?.result?.tasks || [];
      tasks.push(...batch);
      pageToken = res?.result?.nextPageToken || '';
      if (!pageToken) break;
    }
    return tasks;
  };

  return { port, baseUrl, a2aUrl, proc, stop, rpc, openSse, rawPostAndDestroy, listAllTasks, logs: () => ({ stdout, stderr }) };
}

export function defineA2aStreamDropTests(runtime, { getCargoTargetDir } = {}) {
  const tempDirs = [];
  let built = null;

  describe(`A2A stream disconnect handling (#556, runtime=${runtime})`, () => {
    beforeAll(() => {
      const prebuildRes = spawnSync(process.execPath, ['run', 'build'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      });
      if (prebuildRes.status !== 0) {
        throw new Error(`CLI build failed:\n${prebuildRes.stdout}\n${prebuildRes.stderr}`);
      }
      built = buildRuntimeProject(runtime, {
        tempDirs,
        cargoTargetDir: getCargoTargetDir ? getCargoTargetDir() : null,
      });
    }, BUILD_TIMEOUT_MS);

    afterAll(() => {
      for (const dir of tempDirs) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
      }
    });

    test('(a)-(c), drop at question, drop + CancelTask', async () => {
      const srv = await startServer(built);
      try {
        // (a-ok) SendStreamingMessage dropped after first event -> COMPLETED with artifact
        {
          const s = await srv.openSse('SendStreamingMessage', {
            message: { messageId: `${runtime}-a-ok`, role: 'ROLE_USER', metadata: { skill: 'ok' }, parts: [{ data: {} }] },
          }, 1);
          const first = await s.readEvent();
          const taskId = first.result.task.id;
          s.close();
          const task = await waitUntil(async () => {
            const res = await srv.rpc('GetTask', { id: taskId }, 2);
            return res?.result?.status?.state === 'TASK_STATE_COMPLETED' ? res.result : null;
          }, { timeoutMs: 8000, label: `${runtime} (a-ok) COMPLETED` });
          expect(artifactDataOf(task)).toEqual({ ok: true });
        }

        // (a-fail) SendStreamingMessage dropped after first event on failing flow -> FAILED
        {
          const s = await srv.openSse('SendStreamingMessage', {
            message: { messageId: `${runtime}-a-fail`, role: 'ROLE_USER', metadata: { skill: 'fail' }, parts: [{ data: {} }] },
          }, 3);
          const first = await s.readEvent();
          const taskId = first.result.task.id;
          s.close();
          const task = await waitUntil(async () => {
            const res = await srv.rpc('GetTask', { id: taskId }, 4);
            return res?.result?.status?.state === 'TASK_STATE_FAILED' ? res.result : null;
          }, { timeoutMs: 8000, label: `${runtime} (a-fail) FAILED` });
          expect(task.status.message?.parts?.[0]?.text || '').toContain('boom');
        }

        // (a-early) Raw socket drop right after first chunk -> task still completes
        {
          const beforeIds = new Set((await srv.listAllTasks()).map((t) => t.id));
          await srv.rawPostAndDestroy('SendStreamingMessage', {
            message: { messageId: `${runtime}-a-early`, role: 'ROLE_USER', metadata: { skill: 'ok' }, parts: [{ data: {} }] },
          }, 5);
          const task = await waitUntil(async () => {
            const all = await srv.listAllTasks();
            const added = all.filter((t) => !beforeIds.has(t.id));
            if (added.length === 0) return null;
            if (added[0].status?.state !== 'TASK_STATE_COMPLETED') return null;
            const got = await srv.rpc('GetTask', { id: added[0].id }, 50);
            return got?.result || null;
          }, { timeoutMs: 8000, label: `${runtime} (a-early) COMPLETED` });
          expect(artifactDataOf(task)).toEqual({ ok: true });
        }

        // (b) SubscribeToTask drops while SendStreamingMessage stays open -> first stream finishes normally
        {
          const s1 = await srv.openSse('SendStreamingMessage', {
            message: { messageId: `${runtime}-b`, role: 'ROLE_USER', metadata: { skill: 'ok' }, parts: [{ data: {} }] },
          }, 6);
          const first1 = await s1.readEvent();
          const taskId = first1.result.task.id;
          const s2 = await srv.openSse('SubscribeToTask', { id: taskId }, 7);
          const first2 = await s2.readEvent();
          expect(first2?.result?.task?.id).toBe(taskId);
          s2.close();

          const seen = [];
          while (true) {
            const ev = await s1.readEvent();
            if (!ev) break;
            if (ev.result?.artifactUpdate) seen.push('artifactUpdate');
            if (ev.result?.statusUpdate?.status?.state) seen.push(ev.result.statusUpdate.status.state);
          }
          expect(seen).toContain('artifactUpdate');
          expect(seen).toContain('TASK_STATE_COMPLETED');
          const got = await srv.rpc('GetTask', { id: taskId }, 8);
          expect(got?.result?.status?.state).toBe('TASK_STATE_COMPLETED');
        }

        // (c) Both SendStreamingMessage and SubscribeToTask drop mid-flight -> COMPLETED with artifact
        {
          const s1 = await srv.openSse('SendStreamingMessage', {
            message: { messageId: `${runtime}-c`, role: 'ROLE_USER', metadata: { skill: 'ok' }, parts: [{ data: {} }] },
          }, 9);
          const first1 = await s1.readEvent();
          const taskId = first1.result.task.id;
          const s2 = await srv.openSse('SubscribeToTask', { id: taskId }, 10);
          await s2.readEvent();
          s1.close();
          s2.close();
          const task = await waitUntil(async () => {
            const res = await srv.rpc('GetTask', { id: taskId }, 11);
            return res?.result?.status?.state === 'TASK_STATE_COMPLETED' ? res.result : null;
          }, { timeoutMs: 8000, label: `${runtime} (c) COMPLETED` });
          expect(artifactDataOf(task)).toEqual({ ok: true });
        }

        // Drop while waiting at a question -> answer arrives later and task completes
        {
          const s = await srv.openSse('SendStreamingMessage', {
            message: { messageId: `${runtime}-ask-1`, role: 'ROLE_USER', metadata: { skill: 'ask' }, parts: [{ data: {} }] },
          }, 12);
          const first = await s.readEvent();
          const taskId = first.result.task.id;
          const contextId = first.result.task.contextId;
          s.close();
          await waitUntil(async () => {
            const res = await srv.rpc('GetTask', { id: taskId }, 13);
            return res?.result?.status?.state === 'TASK_STATE_INPUT_REQUIRED';
          }, { timeoutMs: 8000, label: `${runtime} INPUT_REQUIRED after drop` });

          const reply = await srv.rpc('SendMessage', {
            message: {
              messageId: `${runtime}-ask-2`,
              role: 'ROLE_USER',
              taskId,
              contextId,
              parts: [{ data: { choice: 'large' } }],
            },
          }, 14);
          expect(reply?.result?.task?.status?.state).toBe('TASK_STATE_COMPLETED');
          expect(artifactDataOf(reply?.result?.task)).toEqual({ choice: 'large' });
        }

        // Drop followed by CancelTask -> CANCELED and subsequent steps stop
        {
          const markerFile = path.join(built.dir, `markers-${runtime}.log`);
          try { fs.rmSync(markerFile, { force: true }); } catch {}
          const s = await srv.openSse('SendStreamingMessage', {
            message: {
              messageId: `${runtime}-cancel`,
              role: 'ROLE_USER',
              metadata: { skill: 'cancel_steps' },
              parts: [{ data: { marker_file: markerFile } }],
            },
          }, 15);
          const first = await s.readEvent();
          const taskId = first.result.task.id;
          s.close();

          await waitUntil(() => fs.existsSync(markerFile) && fs.readFileSync(markerFile, 'utf8').includes('step1'), {
            timeoutMs: 8000,
            label: `${runtime} step1 marker`,
          });
          const canceled = await srv.rpc('CancelTask', { id: taskId }, 16);
          expect(canceled?.result?.status?.state).toBe('TASK_STATE_CANCELED');

          // Poll past the duration of step2+step3 (~500ms) while confirming markers never advance.
          const settleUntil = Date.now() + 800;
          while (Date.now() < settleUntil) {
            const content = fs.readFileSync(markerFile, 'utf8');
            expect(content).not.toContain('step2');
            expect(content).not.toContain('step3');
            await new Promise((r) => setTimeout(r, 40));
          }
        }
      } finally {
        const stopped = await srv.stop('SIGINT');
        if (runtime === 'bun') assertNoBunStreamErrors(stopped.stderr);
      }
    }, 45_000);

    test('(d) SIGINT with dropped stream and shell: sleep child ends server and child', async () => {
      const srv = await startServer(built);
      const pidFile = path.join(built.dir, `sleep-${runtime}.pid`);
      try { fs.rmSync(pidFile, { force: true }); } catch {}
      let childPid = null;
      try {
        const s = await srv.openSse('SendStreamingMessage', {
          message: {
            messageId: `${runtime}-d`,
            role: 'ROLE_USER',
            metadata: { skill: 'shell_sleep' },
            parts: [{ data: { pid_file: pidFile } }],
          },
        }, 1);
        await s.readEvent();
        await waitUntil(() => fs.existsSync(pidFile) && Number(fs.readFileSync(pidFile, 'utf8').trim()) > 0, {
          timeoutMs: 8000,
          label: `${runtime} shell sleep pid`,
        });
        childPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
        s.close();

        const stopped = await srv.stop('SIGINT');
        if (runtime === 'bun') assertNoBunStreamErrors(stopped.stderr);
        expect(stopped.elapsedMs).toBeLessThan(SERVER_STOP_MS);

        await waitUntil(() => !isPidAlive(childPid), {
          timeoutMs: 5000,
          label: `${runtime} shell sleep child exit`,
        });
      } finally {
        if (childPid && isPidAlive(childPid)) {
          try { process.kill(childPid, 'SIGKILL'); } catch {}
        }
        await srv.stop('SIGKILL').catch(() => {});
      }
    }, 30_000);

    test('leak check: 200 dropped streams leave no WORKING task and exit promptly on SIGINT', async () => {
      const srv = await startServer(built);
      try {
        const total = 200;
        const batchSize = 20;
        for (let offset = 0; offset < total; offset += batchSize) {
          await Promise.all(
            Array.from({ length: batchSize }, async (_, i) => {
              const idx = offset + i;
              const s = await srv.openSse('SendStreamingMessage', {
                message: {
                  messageId: `${runtime}-leak-${idx}`,
                  role: 'ROLE_USER',
                  metadata: { skill: 'quick' },
                  parts: [{ data: {} }],
                },
              }, 1000 + idx);
              await s.readEvent();
              s.close();
            }),
          );
        }

        await waitUntil(async () => {
          const tasks = await srv.listAllTasks();
          if (tasks.length < total) return false;
          const active = tasks.filter(
            (t) => t.status?.state === 'TASK_STATE_WORKING' || t.status?.state === 'TASK_STATE_SUBMITTED',
          );
          return active.length === 0;
        }, { timeoutMs: 20_000, intervalMs: 50, label: `${runtime} 200 dropped streams settled` });

        const stopped = await srv.stop('SIGINT');
        if (runtime === 'bun') assertNoBunStreamErrors(stopped.stderr);
        expect(stopped.elapsedMs).toBeLessThan(2000);
      } finally {
        await srv.stop('SIGKILL').catch(() => {});
      }
    }, 45_000);
  });
}
