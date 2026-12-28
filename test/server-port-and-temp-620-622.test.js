import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  reserveFreePorts,
  parseBoundPort,
  startCliServer,
  waitForServerReady,
  stopServer,
} from './helpers/server-port.js';
import { createTempDirManager } from './helpers/temp-dir.js';

const TMP = createTempDirManager();

async function oldWaitForPort(port, proc, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc && proc.exitCode !== null) {
      throw new Error(`Server exited early with code ${proc.exitCode}`);
    }
    const ok = await new Promise((resolve) => {
      const s = net.connect({ host: '127.0.0.1', port }, () => {
        s.destroy();
        resolve(true);
      });
      s.on('error', () => resolve(false));
    });
    if (ok) return;
    await Bun.sleep(25);
  }
  throw new Error(`Timed out waiting for ${port}`);
}

describe('shared server-port and temp-dir helpers', () => {
  test('reserveFreePorts holds sockets open so all returned ports are distinct', async () => {
    const ports = await reserveFreePorts(8);
    expect(ports).toHaveLength(8);
    expect(new Set(ports).size).toBe(8);
    for (const p of ports) {
      expect(Number.isInteger(p)).toBe(true);
      expect(p).toBeGreaterThan(0);
      expect(p).toBeLessThanOrEqual(65535);
    }
  });

  test('parseBoundPort recognizes all Flownet server startup lines', () => {
    expect(parseBoundPort('HTTP server started on port 41234 (native http)')).toBe(41234);
    expect(parseBoundPort('Webhook server started on port 41235')).toBe(41235);
    expect(parseBoundPort('WebSocket server started on port 41236')).toBe(41236);
    expect(parseBoundPort('Listening on 127.0.0.1:41237')).toBe(41237);
    expect(parseBoundPort('MCP endpoint: http://[::1]:41238/mcp')).toBe(41238);
    expect(parseBoundPort('WebSocket endpoint: ws://127.0.0.1:41239/mcp/ws')).toBe(41239);
    expect(parseBoundPort('unrelated log line')).toBe(null);
  });

  test('two servers forced onto one port: old TCP wait falsely passes, process-bound wait fails with stderr', async () => {
    const dir = TMP.makeDir('fnet-port-collision-proof-');
    const serverScript = path.join(dir, 'srv.js');
    fs.writeFileSync(
      serverScript,
      `import net from 'node:net';
const portIdx = process.argv.indexOf('--cli-port');
const requested = portIdx >= 0 ? Number(process.argv[portIdx + 1]) : 0;
const srv = net.createServer((sock) => sock.end('ok'));
srv.on('error', (err) => {
  console.error('BIND_ERROR:', err.code, err.message);
  process.exit(1);
});
srv.listen(requested, '127.0.0.1', () => {
  console.log('HTTP server started on port ' + srv.address().port + ' (native http)');
});
`,
      'utf8'
    );

    const srvA = await startCliServer(process.execPath, [serverScript]);
    try {
      // Force Server B onto the exact same port as Server A.
      const procBOld = spawn(process.execPath, [serverScript, '--cli-port', String(srvA.port)], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      try {
        // Old TCP-only wait falsely succeeds because Server A answers on srvA.port.
        await expect(oldWaitForPort(srvA.port, procBOld)).resolves.toBeUndefined();
      } finally {
        await stopServer(procBOld);
      }

      const procBNew = spawn(process.execPath, [serverScript, '--cli-port', String(srvA.port)], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      try {
        // Process-bound wait watches Server B's own output & exit and reports EADDRINUSE + stderr.
        await expect(waitForServerReady(procBNew, { port: srvA.port })).rejects.toThrow(/BIND_ERROR: EADDRINUSE/);
      } finally {
        await stopServer(procBNew);
      }
    } finally {
      await srvA.stop();
    }
  }, 20_000);

  test('startCliServer passes --cli-port 0 and fails immediately with output on early exit', async () => {
    const dir = TMP.makeDir('fnet-port-early-exit-');
    const crashScript = path.join(dir, 'crash.js');
    fs.writeFileSync(
      crashScript,
      `console.log('booting...');\nconsole.error('FATAL_BOOT_ERR');\nprocess.exit(2);\n`,
      'utf8'
    );
    await expect(startCliServer(process.execPath, [crashScript])).rejects.toThrow(
      /exited early \(code=2[\s\S]*booting\.\.\.[\s\S]*FATAL_BOOT_ERR/
    );
  }, 15_000);

  test('createTempDirManager cleans directories on explicit cleanup() and on process exit', () => {
    const local = createTempDirManager();
    const d1 = local.makeDir('fnet-tmp-helper-explicit-', { 'a.txt': 'hello' });
    expect(fs.existsSync(path.join(d1, 'a.txt'))).toBe(true);
    local.cleanup();
    expect(fs.existsSync(d1)).toBe(false);

    const helperUrl = path.resolve(import.meta.dir, 'helpers/temp-dir.js');
    const out = spawnSync(
      process.execPath,
      [
        '-e',
        `import { createTempDirManager } from ${JSON.stringify(helperUrl)};
         const m = createTempDirManager();
         const d = m.makeDir('fnet-tmp-helper-exit-');
         console.log(d);`,
      ],
      { encoding: 'utf8', timeout: 10_000 }
    );
    expect(out.status, out.stderr).toBe(0);
    const created = out.stdout.trim();
    expect(created.length).toBeGreaterThan(0);
    expect(path.basename(created).startsWith('fnet-tmp-helper-exit-')).toBe(true);
    expect(fs.existsSync(created)).toBe(false);
  }, 15_000);
});
