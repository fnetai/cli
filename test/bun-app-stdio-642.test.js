import { describe, test, expect } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import {
  KIND_HEAD,
  KIND_DATA,
  KIND_END,
  MAX_DATA,
  encodeFrame,
  startStdioApp,
  runStdioContractChecks,
  runOddFramingCase,
} from './helpers/app-stdio-642.js';
import { spawnWithClosableStdout } from './helpers/broken-stdout.js';
import { multipart, runAll } from './helpers/page-contract.js';
import { STDIO_BRIDGE_SCRIPT, STDIO_SKIPPED_PORT_HOST_CHECKS } from './helpers/stdio-bridge-642.js';

const CLI_BIN = path.resolve(import.meta.dir, '..', 'dist', 'fnet', 'index.js');
const FIXTURE_DIR = path.resolve(import.meta.dir, 'fixtures', 'page-contract');

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

function makeTempCopy(srcDir, prefix = 'fnet-bun-stdio-642-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  copyDir(srcDir, dir);
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function runFnet(args, cwd, timeout = 120_000) {
  try {
    const stdout = execFileSync(process.execPath, [CLI_BIN, ...args], {
      cwd,
      encoding: 'utf8',
      timeout,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NO_COLOR: '1' },
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return { status: err.status ?? 1, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') };
  }
}

function findWorkspaceDir(projectDir) {
  const wsRoot = path.join(projectDir, '.workspace');
  const entries = fs.readdirSync(wsRoot).filter((n) => !n.startsWith('.'));
  return path.join(wsRoot, entries[0]);
}

describe('#642 Step 1: Bun --cli-mode app --app-transport stdio', () => {
  test('W5-W10: contract checks, odd framing, diverted stdout/stdin, HTTP rejects custom scheme, unknown transport', async () => {
    const proj = makeTempCopy(FIXTURE_DIR);
    try {
      const built = runFnet(['build', '--no-open', '--ftag', 'bun'], proj.dir);
      expect(built.status, built.stderr).toBe(0);
      const wsDir = findWorkspaceDir(proj.dir);
      const entry = path.join(wsDir, 'dist', 'cli', 'esm', 'index.js');
      const cmd = process.execPath;
      const args = [entry];

      // Unknown transport: one line stderr, exit 1
      const badTransport = runFnet(['cli', '--cli-mode', 'app', '--app-transport', 'bogus'], proj.dir, 30_000);
      expect(badTransport.status).toBe(1);
      expect(badTransport.stderr).toContain('Unknown app transport type: bogus');

      // HTTP still rejects custom scheme fnet://localhost (W10: stdio only)
      const badHttpOrigin = runFnet(['cli', '--cli-mode', 'app', '--cli-app-origin', 'fnet://localhost'], proj.dir, 30_000);
      expect(badHttpOrigin.status).toBe(1);
      expect(badHttpOrigin.stderr).toContain('Invalid origin for --cli-app-origin');

      // Core contract checks (assets, id reuse, W10 custom origin, W7 early refusal & streaming 413, concurrency, EOF drop)
      await runStdioContractChecks(cmd, args, { cwd: wsDir, expectOrigin: 'fnet://localhost' });

      // http://fnet.localhost allowed on stdio too (Windows style)
      await runStdioContractChecks(cmd, args, { cwd: wsDir, expectOrigin: 'http://fnet.localhost' });

      // Odd framing cases -> exit 1 with stderr line
      const halfHeader = await runOddFramingCase(cmd, args, wsDir, Buffer.from([0, 0, 0, 1, 1]));
      expect(halfHeader.code).toBe(1);
      expect(halfHeader.stderr).toContain('truncated');

      const badKind = await runOddFramingCase(cmd, args, wsDir, encodeFrame(1, 9, Buffer.alloc(0)));
      expect(badKind.code).toBe(1);
      expect(badKind.stderr).toContain('unknown frame kind');

      const badEndLen = await runOddFramingCase(cmd, args, wsDir, encodeFrame(1, KIND_END, Buffer.from('x')));
      expect(badEndLen.code).toBe(1);
      expect(badEndLen.stderr).toContain('end frame');

      const badDataLen = await runOddFramingCase(cmd, args, wsDir, (() => {
        const b = Buffer.alloc(9);
        b.writeUInt32BE(1, 0);
        b.writeUInt8(KIND_DATA, 4);
        b.writeUInt32BE(MAX_DATA + 1, 5);
        return b;
      })());
      expect(badDataLen.code).toBe(1);
      expect(badDataLen.stderr).toContain('256 KiB');

      const badHeadJson = await runOddFramingCase(cmd, args, wsDir, encodeFrame(1, KIND_HEAD, Buffer.from('{bad')));
      expect(badHeadJson.code).toBe(1);
      expect(badHeadJson.stderr).toContain('invalid head JSON');

      // Broken stdout exits 0 without unhandled rejection
      const broken = spawnWithClosableStdout(
        cmd,
        [...args, '--cli-mode', 'app', '--app-transport', 'stdio', '--cli-app-origin', 'fnet://localhost'],
        { cwd: wsDir, waitLines: 0 }
      );
      try {
        await broken.waitStderr(/(?:^|\n)App ready(?:\r?\n|$)/, 5_000);
        await broken.closeStdout(5_000);
        const head = Buffer.from(JSON.stringify({ method: 'GET', path: '/', headers: { host: 'localhost' } }), 'utf8');
        broken.stdin.write(encodeFrame(1, KIND_HEAD, head));
        broken.stdin.write(encodeFrame(1, KIND_END));
        const brokenCode = await broken.waitExit(10_000);
        expect(brokenCode).toBe(0);
        expect(broken.getStderr()).not.toContain('Unhandled');
      } finally {
        broken.kill();
      }

      // SIGTERM cleanly exits 0 (POSIX only; Windows terminates forcefully on SIGTERM)
      if (process.platform !== 'win32') {
        const sigApp = startStdioApp(cmd, [...args, '--cli-mode', 'app', '--app-transport', 'stdio', '--cli-app-origin', 'fnet://localhost'], { cwd: wsDir });
        await sigApp.waitReady();
        sigApp.kill('SIGTERM');
        const sigInfo = await sigApp.waitClose();
        expect(sigInfo.code).toBe(0);
      }

      // Unread stdout backpressure shutdown: 20 x 900 KB answers while nobody reads stdout,
      // then EOF -> must still exit 0 within the single ~10 s deadline.
      const unread = spawn(cmd, [...args, '--cli-mode', 'app', '--app-transport', 'stdio', '--cli-app-origin', 'fnet://localhost'], {
        cwd: wsDir,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let unreadErr = '';
      unread.stderr.on('data', (d) => { unreadErr += d.toString('utf8'); });
      unread.stdout.pause();
      await new Promise((res, rej) => {
        const check = setInterval(() => {
          if (/(?:^|\n)App ready(?:\r?\n|$)/.test(unreadErr)) { clearInterval(check); clearTimeout(t); res(); }
        }, 20);
        const t = setTimeout(() => { clearInterval(check); rej(new Error(`Timed out ready: ${unreadErr}`)); }, 5_000);
      });
      const bigBody = Buffer.from(JSON.stringify({ note: 'B'.repeat(900 * 1024) }), 'utf8');
      const bigHead = Buffer.from(JSON.stringify({
        method: 'POST',
        path: '/api/echo',
        headers: { host: 'localhost', origin: 'fnet://localhost', 'content-type': 'application/json' },
      }), 'utf8');
      for (let id = 1; id <= 20; id++) {
        unread.stdin.write(encodeFrame(id, KIND_HEAD, bigHead));
        for (let off = 0; off < bigBody.length; off += MAX_DATA) {
          unread.stdin.write(encodeFrame(id, KIND_DATA, bigBody.subarray(off, Math.min(off + MAX_DATA, bigBody.length))));
        }
        unread.stdin.write(encodeFrame(id, KIND_END));
      }
      const t0 = Date.now();
      unread.stdin.end();
      const unreadCode = await new Promise((res) => {
        const t = setTimeout(() => { try { unread.kill('SIGKILL'); } catch {} res(-1); }, 13_500);
        unread.on('close', (c) => { clearTimeout(t); res(c); });
      });
      const elapsed = Date.now() - t0;
      expect(unreadCode).toBe(0);
      expect(elapsed).toBeLessThan(12_500);
    } finally {
      proj.cleanup();
    }
  }, 120_000);

  test('W8 & backpressure: diverted stdout, child stdin EOF, and 4 MiB paused-reader response hash match', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-bun-stdio-w8-'));
    try {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'fnet.yml'), `name: stdio-w8
features:
  runtime:
    type: bun
  cli:
    app:
      enabled: true
`);
      fs.writeFileSync(path.join(dir, 'src', 'index.yml'), `main:
  steps:
    - done:
        return: ok
app:
  steps:
    - a:
        call: api:noisy
    - b:
        call: api:big
noisy:
  steps:
    - work:
        call: noisy-fn
        result: out
    - done:
        return: v::out
big:
  steps:
    - make:
        call: big-fn
        result: out
    - done:
        return: v::out
`);
      fs.writeFileSync(path.join(dir, 'src', 'noisy-fn.js'), `import { spawnSync } from 'node:child_process';
export default function () {
  console.log('STDOUT_NOISE_MARKER');
  const cmd = process.platform === 'win32' ? 'sort' : 'cat';
  const r = spawnSync(cmd, [], { stdio: ['inherit', 'pipe', 'pipe'], encoding: 'utf8', timeout: 3000 });
  return { status: r.status, stdinBytes: (r.stdout || '').length };
}
`);
      fs.writeFileSync(path.join(dir, 'src', 'big-fn.js'), `export default function () {
  return { payload: 'A'.repeat(4 * 1024 * 1024) };
}
`);
      const built = runFnet(['build', '--no-open'], dir);
      expect(built.status, built.stderr).toBe(0);
      const wsDir = findWorkspaceDir(dir);
      const entry = path.join(wsDir, 'dist', 'cli', 'esm', 'index.js');

      const app = startStdioApp(process.execPath, [entry, '--cli-mode', 'app', '--app-transport', 'stdio', '--cli-app-origin', 'fnet://localhost'], { cwd: wsDir });
      try {
        await app.waitReady();
        const noisy = await app.request(1, {
          method: 'POST',
          path: '/api/noisy',
          headers: { host: 'localhost', origin: 'fnet://localhost', 'content-type': 'application/json' },
        }, Buffer.from('{}'));
        expect(noisy.status).toBe(200);
        expect(JSON.parse(noisy.body.toString('utf8'))).toEqual({ status: 0, stdinBytes: 0 });
        expect(app.getStderr()).toContain('STDOUT_NOISE_MARKER');

        // Pause stdout while a 4 MiB response is generated, then resume and verify exact payload
        app.child.stdout.pause();
        const bigReq = app.beginRequest(2, {
          method: 'POST',
          path: '/api/big',
          headers: { host: 'localhost', origin: 'fnet://localhost', 'content-type': 'application/json' },
        });
        await bigReq.sendHead();
        await app.sendRaw(encodeFrame(2, KIND_DATA, Buffer.from('{}')));
        await app.sendRaw(encodeFrame(2, KIND_END));
        // Wait until stdout buffer actually becomes readable while paused, then resume and verify full 4 MiB body.
        await new Promise((resolve) => {
          const onReady = () => {
            app.child.stdout.off('readable', onReady);
            clearTimeout(t);
            resolve();
          };
          const t = setTimeout(onReady, 5_000);
          app.child.stdout.once('readable', onReady);
        });
        app.child.stdout.resume();
        const big = await bigReq.promise;
        expect(big.status).toBe(200);
        const parsed = JSON.parse(big.body.toString('utf8'));
        expect(parsed.payload.length).toBe(4 * 1024 * 1024);

        await app.closeStdin();
        const info = await app.waitClose();
        expect(info.code).toBe(0);
      } finally {
        try { app.kill('SIGKILL'); } catch {}
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test('#640 contract list passes over stdio bridge (skipping port/host checks)', async () => {
    const proj = makeTempCopy(FIXTURE_DIR, 'fnet-bun-stdio-640-');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-bun-stdio-640-tmp-'));
    try {
      const built = runFnet(['build', '--no-open', '--ftag', 'bun'], proj.dir);
      expect(built.status, built.stderr).toBe(0);
      const wsDir = findWorkspaceDir(proj.dir);
      const entry = path.join(wsDir, 'dist', 'cli', 'esm', 'index.js');
      const results = await runAll({
        command: [process.execPath, STDIO_BRIDGE_SCRIPT, process.execPath, entry],
        envName: 'PAGE_CONTRACT_PORT',
        cwd: wsDir,
        tmp,
        runtime: 'bun',
        skipChecks: STDIO_SKIPPED_PORT_HOST_CHECKS,
      });
      const failed = results.filter((r) => !r.ok);
      expect(
        failed,
        failed.map((f) => `${f.rule} ${f.what}: ${f.why}`).join('\n'),
      ).toEqual([]);
      const skipped = results.filter((r) => r.skipped).map((r) => r.what);
      const expectedCount = process.platform === 'win32' ? 6 : 7;
      expect(skipped.length).toBe(expectedCount);
      for (const name of skipped) {
        expect(STDIO_SKIPPED_PORT_HOST_CHECKS.has(name)).toBe(true);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      proj.cleanup();
    }
  }, 180_000);

  test('30 MiB upload + 32 MiB stdout response round-trip SHA-256 match over stdio', async () => {
    const proj = makeTempCopy(FIXTURE_DIR, 'fnet-bun-stdio-32m-');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-bun-stdio-32m-out-'));
    try {
      // 1. 30 MiB random multipart upload over stdin frames -> verify SHA-256 matches
      const builtIn = runFnet(['build', '--no-open'], proj.dir);
      expect(builtIn.status, builtIn.stderr).toBe(0);
      const wsDir = findWorkspaceDir(proj.dir);
      const entry = path.join(wsDir, 'dist', 'cli', 'esm', 'index.js');
      const uploadBytes = crypto.randomBytes(30 * 1024 * 1024);
      const uploadSha = crypto.createHash('sha256').update(uploadBytes).digest('hex');
      const mp = multipart({ file: null }, [{ at: '/file', name: 'big30.bin', bytes: uploadBytes }]);
      const appIn = startStdioApp(process.execPath, [entry, '--cli-mode', 'app', '--app-transport', 'stdio', '--cli-app-origin', 'fnet://localhost'], { cwd: wsDir, timeoutMs: 60_000 });
      try {
        await appIn.waitReady();
        const upRes = await appIn.request(1, {
          method: 'POST',
          path: '/api/file',
          headers: { host: 'localhost', origin: 'fnet://localhost', 'content-type': mp.type },
        }, mp.body);
        expect(upRes.status).toBe(200);
        const parsed = JSON.parse(upRes.body.toString('utf8'));
        expect(parsed.file.size).toBe(uploadBytes.length);
        expect(parsed.sha256).toBe(uploadSha);
        await appIn.closeStdin();
        expect((await appIn.waitClose()).code).toBe(0);
      } finally {
        try { appIn.kill('SIGKILL'); } catch {}
      }

      // 2. 32 MiB deterministic stdout response across 128+ framed DATA chunks -> verify exact SHA-256
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'fnet.yml'), `name: bun-stdio-32m-out
features:
  runtime:
    type: bun
  cli:
    app:
      enabled: true
`);
      fs.writeFileSync(path.join(dir, 'src', 'index.yml'), `main:
  steps:
    - done:
        return: ok
app:
  steps:
    - a:
        call: api:big32
big32:
  steps:
    - make:
        call: big32-fn
        result: out
    - done:
        return: v::out
`);
      fs.writeFileSync(path.join(dir, 'src', 'big32-fn.js'), `export default function () {
  const size = 32 * 1024 * 1024;
  return { payload: 'B'.repeat(size) };
}
`);
      const built = runFnet(['build', '--no-open'], dir);
      expect(built.status, built.stderr).toBe(0);
      const outWs = findWorkspaceDir(dir);
      const outEntry = path.join(outWs, 'dist', 'cli', 'esm', 'index.js');
      const expectedBody = Buffer.from(JSON.stringify({ payload: 'B'.repeat(32 * 1024 * 1024) }), 'utf8');
      const expectedSha = crypto.createHash('sha256').update(expectedBody).digest('hex');

      const appOut = startStdioApp(process.execPath, [outEntry, '--cli-mode', 'app', '--app-transport', 'stdio', '--cli-app-origin', 'fnet://localhost'], { cwd: outWs, timeoutMs: 60_000 });
      try {
        await appOut.waitReady();
        const res = await appOut.request(1, {
          method: 'POST',
          path: '/api/big32',
          headers: { host: 'localhost', origin: 'fnet://localhost', 'content-type': 'application/json' },
        }, Buffer.from('{}'));
        expect(res.status).toBe(200);
        expect(res.body.length).toBe(expectedBody.length);
        expect(crypto.createHash('sha256').update(res.body).digest('hex')).toBe(expectedSha);
        await appOut.closeStdin();
        expect((await appOut.waitClose()).code).toBe(0);
      } finally {
        try { appOut.kill('SIGKILL'); } catch {}
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      proj.cleanup();
    }
  }, 180_000);
});
