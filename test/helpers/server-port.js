import net from 'node:net';
import { spawn } from 'node:child_process';

const DEFAULT_WAIT_TIMEOUT_MS = 15_000;
const BOUND_PORT_PATTERNS = [
  /HTTP server started on port (\d+)/,
  /Webhook server started on port (\d+)/,
  /WebSocket server started on port (\d+)/,
  /Listening on (?:\[[^\]]+\]|[^:\s]+):(\d+)/,
  /http:\/\/(?:\[[^\]]+\]|[^:\s]+):(\d+)/,
  /ws:\/\/(?:\[[^\]]+\]|[^:\s]+):(\d+)/,
];

/**
 * Extract the bound port from Flownet CLI server startup output, or return null.
 */
export function parseBoundPort(text) {
  const s = String(text || '');
  for (const re of BOUND_PORT_PATTERNS) {
    const m = s.match(re);
    if (m) {
      const port = Number(m[1]);
      if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
    }
  }
  return null;
}

/**
 * Reserve `count` distinct localhost TCP ports while holding ALL sockets open
 * until every port is chosen, then close them all before returning.
 */
export async function reserveFreePorts(count = 1, host = '127.0.0.1') {
  if (!Number.isInteger(count) || count < 1) {
    throw new Error(`reserveFreePorts expects a positive integer, got ${count}`);
  }
  const servers = [];
  const ports = [];
  try {
    for (let i = 0; i < count; i++) {
      const srv = net.createServer();
      srv.unref();
      await new Promise((resolve, reject) => {
        srv.once('error', reject);
        srv.listen(0, host, resolve);
      });
      servers.push(srv);
      ports.push(srv.address().port);
    }
  } finally {
    await Promise.all(
      servers.map((srv) => new Promise((resolve) => srv.close(() => resolve())))
    );
  }
  return ports;
}

/**
 * Reserve a single ephemeral localhost TCP port.
 */
export async function reserveFreePort(host = '127.0.0.1') {
  return (await reserveFreePorts(1, host))[0];
}

/**
 * Synchronously reserve `count` distinct localhost TCP ports using Bun.serve,
 * holding ALL sockets open simultaneously until every port is chosen.
 */
export function reserveFreePortsSync(count = 1, hostname = '127.0.0.1') {
  if (!Number.isInteger(count) || count < 1) {
    throw new Error(`reserveFreePortsSync expects a positive integer, got ${count}`);
  }
  const servers = [];
  const ports = [];
  try {
    for (let i = 0; i < count; i++) {
      const srv = Bun.serve({ port: 0, hostname, fetch: () => new Response('') });
      servers.push(srv);
      ports.push(srv.port);
    }
  } finally {
    for (const srv of servers) {
      try { srv.stop(true); } catch {}
    }
  }
  return ports;
}

/**
 * Synchronously reserve a single ephemeral localhost TCP port.
 */
export function reserveFreePortSync(hostname = '127.0.0.1') {
  return reserveFreePortsSync(1, hostname)[0];
}

/**
 * Attach UTF-8 stdout/stderr capture listeners to a spawned process.
 */
export function captureProcessOutput(proc) {
  let stdout = '';
  let stderr = '';
  if (proc?.stdout) proc.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
  if (proc?.stderr) proc.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  return {
    stdout: () => stdout,
    stderr: () => stderr,
    combined: () => `${stdout}${stderr}`,
    formatOutput: () => {
      const parts = [];
      if (stdout.trim()) parts.push(`stdout:\n${stdout.trimEnd()}`);
      if (stderr.trim()) parts.push(`stderr:\n${stderr.trimEnd()}`);
      return parts.length > 0 ? parts.join('\n') : '(no server output)';
    },
  };
}

/**
 * Gracefully stop a spawned server process (SIGTERM, then SIGKILL after `timeoutMs`).
 */
export async function stopServer(proc, timeoutMs = 1500) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  try { proc.kill('SIGTERM'); } catch {}
  await Promise.race([
    new Promise((resolve) => proc.once('exit', resolve)),
    new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) {
          try { proc.kill('SIGKILL'); } catch {}
        }
        resolve();
      }, timeoutMs);
      timer.unref?.();
    }),
  ]);
}

/**
 * Process-bound readiness wait.
 *
 * - Default (`readyPattern` is a RegExp or null): waits for THIS process's own stdout/stderr
 *   to match `readyPattern` (or `parseBoundPort`), so another server already bound to the
 *   same port can never cause a false positive.
 * - `readyPattern === false`: polls TCP `127.0.0.1:${port}` for silent non-Flownet servers,
 *   still failing immediately if THIS process exits and printing its captured output.
 */
export async function waitForServerReady(
  proc,
  {
    port = null,
    host = '127.0.0.1',
    readyPattern = null,
    out = null,
    timeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
  } = {}
) {
  const captured = out || captureProcessOutput(proc);
  const formatExit = (code, signal) => (
    `Server process exited early (code=${code ?? proc?.exitCode}, signal=${signal ?? proc?.signalCode})\n${captured.formatOutput()}`
  );

  if (proc && (proc.exitCode !== null || proc.signalCode !== null)) {
    throw new Error(formatExit(proc.exitCode, proc.signalCode));
  }

  if (readyPattern === false) {
    if (!Number.isInteger(port) || port <= 0) {
      throw new Error('waitForServerReady requires `port` when readyPattern is false');
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (proc && (proc.exitCode !== null || proc.signalCode !== null)) {
        throw new Error(formatExit(proc.exitCode, proc.signalCode));
      }
      const ok = await new Promise((resolve) => {
        const s = net.connect({ host, port });
        s.once('connect', () => { s.destroy(); resolve(true); });
        s.once('error', () => resolve(false));
      });
      if (ok) {
        if (proc && (proc.exitCode !== null || proc.signalCode !== null)) {
          throw new Error(formatExit(proc.exitCode, proc.signalCode));
        }
        return port;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`Timed out waiting for ${host}:${port} after ${timeoutMs}ms\n${captured.formatOutput()}`);
  }

  return await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      proc?.off?.('exit', onExit);
      proc?.off?.('error', onErr);
      proc?.stdout?.off?.('data', onData);
      proc?.stderr?.off?.('data', onData);
      if (err) reject(err);
      else resolve(value);
    };

    const check = () => {
      const text = captured.combined();
      if (readyPattern instanceof RegExp) {
        const m = text.match(readyPattern);
        if (m) {
          const parsed = m[1] !== undefined && /^\d+$/.test(m[1]) ? Number(m[1]) : (port ?? parseBoundPort(text));
          finish(null, parsed);
        }
        return;
      }
      const parsed = parseBoundPort(text);
      if (parsed !== null) finish(null, parsed);
    };

    const onData = () => check();
    const onExit = (code, signal) => finish(new Error(formatExit(code, signal)));
    const onErr = (err) => finish(new Error(`Server process failed to start: ${err?.message || err}\n${captured.formatOutput()}`));
    const timer = setTimeout(() => {
      finish(new Error(`Timed out waiting for server startup after ${timeoutMs}ms\n${captured.formatOutput()}`));
    }, timeoutMs);
    timer.unref?.();

    proc?.stdout?.on?.('data', onData);
    proc?.stderr?.on?.('data', onData);
    proc?.once?.('exit', onExit);
    proc?.once?.('error', onErr);
    check();
  });
}

/**
 * Spawn a Flownet CLI server with `--cli-port 0` (unless `args` already sets a port or
 * `portArg` is null), wait for THIS process to print its bound port, and fail immediately
 * with full stdout/stderr if it exits early.
 */
export async function startCliServer(
  cmd,
  args = [],
  {
    cwd = undefined,
    env = process.env,
    timeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
    readyPattern = null,
    portArg = '--cli-port',
  } = {}
) {
  const hasExplicitPort = args.some((a) => a === portArg || (portArg && a.startsWith(`${portArg}=`)));
  const fullArgs = portArg && !hasExplicitPort ? [...args, portArg, '0'] : [...args];
  const proc = spawn(cmd, fullArgs, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = captureProcessOutput(proc);
  let port;
  try {
    port = await waitForServerReady(proc, { readyPattern, out, timeoutMs });
  } catch (err) {
    await stopServer(proc);
    throw err;
  }
  return {
    proc,
    port,
    stdout: out.stdout,
    stderr: out.stderr,
    combined: out.combined,
    formatOutput: out.formatOutput,
    stop: () => stopServer(proc),
  };
}
