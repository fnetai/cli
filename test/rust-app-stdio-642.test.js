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

function makeTempCopy(srcDir, prefix = 'fnet-rust-stdio-642-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  copyDir(srcDir, dir);
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function runCmd(cmd, args, cwd, timeout = 240_000) {
  try {
    const stdout = execFileSync(cmd, args, {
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

function findRustBinary(wsDir, binName = 'page-contract') {
  const exe = process.platform === 'win32' ? `${binName}.exe` : binName;
  const targetRoots = [
    process.env.CARGO_TARGET_DIR ? path.resolve(wsDir, process.env.CARGO_TARGET_DIR) : null,
    path.join(wsDir, 'target'),
  ].filter(Boolean);
  for (const targetRoot of targetRoots) {
    for (const profile of ['debug', 'release']) {
      const candidate = path.join(targetRoot, profile, exe);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
  }
  const binDir = path.join(wsDir, '.bin');
  if (fs.existsSync(binDir)) {
    for (const e of fs.readdirSync(binDir, { withFileTypes: true })) {
      if (e.isFile() && !e.name.endsWith('.fbin.json')) return path.join(binDir, e.name);
    }
  }
  throw new Error(`Could not locate compiled Rust binary ${binName} in ${wsDir}`);
}

describe('#642 Step 1: Rust --cli-mode app --app-transport stdio', () => {
  test('W5-W10: contract checks, odd framing, diverted stdout/stdin, HTTP rejects custom scheme, unknown transport', async () => {
    const proj = makeTempCopy(FIXTURE_DIR);
    try {
      const built = runCmd(process.execPath, [CLI_BIN, 'build', '--ftag', 'rust'], proj.dir);
      expect(built.status, built.stderr).toBe(0);
      const wsDir = findWorkspaceDir(proj.dir);
      let bin;
      try {
        bin = findRustBinary(wsDir);
      } catch {
        const cargo = runCmd('cargo', ['build', '--bin', 'page-contract'], wsDir);
        expect(cargo.status, cargo.stderr).toBe(0);
        bin = findRustBinary(wsDir);
      }

      // Unknown transport: one line stderr, exit 1
      const badTransport = runCmd(bin, ['--cli-mode', 'app', '--app-transport', 'bogus'], wsDir, 30_000);
      expect(badTransport.status).toBe(1);
      expect(badTransport.stderr).toContain('Unknown app transport type: bogus');

      // HTTP still rejects custom scheme fnet://localhost (W10: stdio only)
      const badHttpOrigin = runCmd(bin, ['--cli-mode', 'app', '--cli-app-origin', 'fnet://localhost'], wsDir, 30_000);
      expect(badHttpOrigin.status).toBe(1);
      expect(badHttpOrigin.stderr).toContain('Invalid origin for --cli-app-origin');

      // Core contract checks (assets, id reuse, W10 custom origin, W7 early refusal & streaming 413, concurrency, EOF drop)
      await runStdioContractChecks(bin, [], { cwd: wsDir, expectOrigin: 'fnet://localhost' });

      // http://fnet.localhost allowed on stdio too (Windows style)
      await runStdioContractChecks(bin, [], { cwd: wsDir, expectOrigin: 'http://fnet.localhost' });

      // Odd framing cases -> exit 1 with stderr line
      const halfHeader = await runOddFramingCase(bin, [], wsDir, Buffer.from([0, 0, 0, 1, 1]));
      expect(halfHeader.code).toBe(1);
      expect(halfHeader.stderr).toContain('truncated');

      const badKind = await runOddFramingCase(bin, [], wsDir, encodeFrame(1, 9, Buffer.alloc(0)));
      expect(badKind.code).toBe(1);
      expect(badKind.stderr).toContain('unknown frame kind');

      const badEndLen = await runOddFramingCase(bin, [], wsDir, encodeFrame(1, KIND_END, Buffer.from('x')));
      expect(badEndLen.code).toBe(1);
      expect(badEndLen.stderr).toContain('end frame');

      const badDataLen = await runOddFramingCase(bin, [], wsDir, (() => {
        const b = Buffer.alloc(9);
        b.writeUInt32BE(1, 0);
        b.writeUInt8(KIND_DATA, 4);
        b.writeUInt32BE(MAX_DATA + 1, 5);
        return b;
      })());
      expect(badDataLen.code).toBe(1);
      expect(badDataLen.stderr).toContain('256 KiB');

      const badHeadJson = await runOddFramingCase(bin, [], wsDir, encodeFrame(1, KIND_HEAD, Buffer.from('{bad')));
      expect(badHeadJson.code).toBe(1);
      expect(badHeadJson.stderr).toContain('invalid head JSON');

      // Broken stdout exits 0 without panic
      const broken = spawnWithClosableStdout(
        bin,
        ['--cli-mode', 'app', '--app-transport', 'stdio', '--cli-app-origin', 'fnet://localhost'],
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
        expect(broken.getStderr()).not.toContain('panicked');
      } finally {
        broken.kill();
      }

      // SIGTERM cleanly exits 0 (POSIX only; Windows terminates forcefully on SIGTERM)
      if (process.platform !== 'win32') {
        const sigApp = startStdioApp(bin, ['--cli-mode', 'app', '--app-transport', 'stdio', '--cli-app-origin', 'fnet://localhost'], { cwd: wsDir });
        await sigApp.waitReady();
        sigApp.kill('SIGTERM');
        const sigInfo = await sigApp.waitClose();
        expect(sigInfo.code).toBe(0);
      }

      // Unread stdout backpressure shutdown: 20 x 900 KB answers while nobody reads stdout,
      // then EOF -> must still exit 0 within the single ~10 s deadline (never hang on writer_handle.join()).
      const unread = spawn(bin, ['--cli-mode', 'app', '--app-transport', 'stdio', '--cli-app-origin', 'fnet://localhost'], {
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
  }, 240_000);

  test('W8 & backpressure: diverted stdout, child stdin EOF, and 4 MiB paused-reader response', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rust-stdio-w8-'));
    try {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'fnet.yml'), `name: rust-stdio-w8
features:
  runtime:
    type: rust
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
      fs.writeFileSync(path.join(dir, 'src', 'noisy-fn.rs'), `use serde_json::{json, Value};
use std::process::{Command, Stdio};

pub async fn default(_input: Value) -> Result<Value, crate::FlowError> {
    println!("STDOUT_NOISE_MARKER");
    let out = Command::new(if cfg!(windows) { "sort" } else { "cat" })
        .stdin(Stdio::inherit())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| crate::FlowError::new(e.to_string()))?;
    Ok(json!({
        "status": out.status.code().unwrap_or(-1),
        "stdinBytes": out.stdout.len(),
    }))
}
`);
      fs.writeFileSync(path.join(dir, 'src', 'big-fn.rs'), `use serde_json::{json, Value};

pub async fn default(_input: Value) -> Result<Value, crate::FlowError> {
    Ok(json!({ "payload": "A".repeat(4 * 1024 * 1024) }))
}
`);
      const built = runCmd(process.execPath, [CLI_BIN, 'build', '--ftag', 'rust'], dir);
      expect(built.status, built.stderr).toBe(0);
      const wsDir = findWorkspaceDir(dir);
      const cargo = runCmd('cargo', ['build', '--bin', 'rust-stdio-w8'], wsDir);
      expect(cargo.status, cargo.stderr).toBe(0);
      expect(cargo.stderr).not.toContain('warning:');
      const bin = findRustBinary(wsDir, 'rust-stdio-w8');

      const app = startStdioApp(bin, ['--cli-mode', 'app', '--app-transport', 'stdio', '--cli-app-origin', 'fnet://localhost'], { cwd: wsDir });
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

        app.child.stdout.pause();
        const bigReq = app.beginRequest(2, {
          method: 'POST',
          path: '/api/big',
          headers: { host: 'localhost', origin: 'fnet://localhost', 'content-type': 'application/json' },
        });
        await bigReq.sendHead();
        await app.sendRaw(encodeFrame(2, KIND_DATA, Buffer.from('{}')));
        await app.sendRaw(encodeFrame(2, KIND_END));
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
  }, 240_000);

  test('#640 contract list passes over stdio bridge (skipping port/host checks)', async () => {
    const proj = makeTempCopy(FIXTURE_DIR, 'fnet-rust-stdio-640-');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rust-stdio-640-tmp-'));
    try {
      const built = runCmd(process.execPath, [CLI_BIN, 'build', '--ftag', 'rust'], proj.dir);
      expect(built.status, built.stderr).toBe(0);
      const wsDir = findWorkspaceDir(proj.dir);
      let bin;
      try {
        bin = findRustBinary(wsDir);
      } catch {
        const cargo = runCmd('cargo', ['build', '--bin', 'page-contract'], wsDir);
        expect(cargo.status, cargo.stderr).toBe(0);
        bin = findRustBinary(wsDir);
      }
      const results = await runAll({
        command: [process.execPath, STDIO_BRIDGE_SCRIPT, bin],
        envName: 'PAGE_CONTRACT_PORT',
        cwd: wsDir,
        tmp,
        runtime: 'rust',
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
  }, 240_000);

  test('30 MiB upload + 32 MiB stdout response round-trip SHA-256 match over stdio', async () => {
    const proj = makeTempCopy(FIXTURE_DIR, 'fnet-rust-stdio-32m-');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rust-stdio-32m-out-'));
    try {
      const builtIn = runCmd(process.execPath, [CLI_BIN, 'build', '--ftag', 'rust'], proj.dir);
      expect(builtIn.status, builtIn.stderr).toBe(0);
      const wsDir = findWorkspaceDir(proj.dir);
      let bin;
      try {
        bin = findRustBinary(wsDir);
      } catch {
        const cargo = runCmd('cargo', ['build', '--bin', 'page-contract'], wsDir);
        expect(cargo.status, cargo.stderr).toBe(0);
        bin = findRustBinary(wsDir);
      }
      const uploadBytes = crypto.randomBytes(30 * 1024 * 1024);
      const uploadSha = crypto.createHash('sha256').update(uploadBytes).digest('hex');
      const mp = multipart({ file: null }, [{ at: '/file', name: 'big30.bin', bytes: uploadBytes }]);
      const appIn = startStdioApp(bin, ['--cli-mode', 'app', '--app-transport', 'stdio', '--cli-app-origin', 'fnet://localhost'], { cwd: wsDir, timeoutMs: 60_000 });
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

      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'fnet.yml'), `name: rust-stdio-32m-out
features:
  runtime:
    type: rust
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
      fs.writeFileSync(path.join(dir, 'src', 'big32-fn.rs'), `use serde_json::{json, Value};

pub async fn default(_input: Value) -> Result<Value, crate::FlowError> {
    Ok(json!({ "payload": "B".repeat(32 * 1024 * 1024) }))
}
`);
      const built = runCmd(process.execPath, [CLI_BIN, 'build', '--ftag', 'rust'], dir);
      expect(built.status, built.stderr).toBe(0);
      const outWs = findWorkspaceDir(dir);
      const cargo = runCmd('cargo', ['build', '--bin', 'rust-stdio-32m-out'], outWs);
      expect(cargo.status, cargo.stderr).toBe(0);
      expect(cargo.stderr).not.toContain('warning:');
      const outBin = findRustBinary(outWs, 'rust-stdio-32m-out');
      const expectedBody = Buffer.from(JSON.stringify({ payload: 'B'.repeat(32 * 1024 * 1024) }), 'utf8');
      const expectedSha = crypto.createHash('sha256').update(expectedBody).digest('hex');

      const appOut = startStdioApp(outBin, ['--cli-mode', 'app', '--app-transport', 'stdio', '--cli-app-origin', 'fnet://localhost'], { cwd: outWs, timeoutMs: 60_000 });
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
  }, 240_000);
});
