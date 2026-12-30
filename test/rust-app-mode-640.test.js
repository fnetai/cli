import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runAll, ask, multipart, start, stop } from './helpers/page-contract.js';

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

function makeTempCopy(srcDir, prefix = 'fnet-rust-app-640-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  copyDir(srcDir, dir);
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function runFnet(args, cwd, timeout = 240_000) {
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
    return {
      status: err.status ?? 1,
      stdout: String(err.stdout || ''),
      stderr: String(err.stderr || ''),
    };
  }
}

function runCargo(args, cwd, timeout = 240_000) {
  try {
    const stdout = execFileSync('cargo', args, {
      cwd,
      encoding: 'utf8',
      timeout,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NO_COLOR: '1' },
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: String(err.stdout || ''),
      stderr: String(err.stderr || ''),
    };
  }
}

function findWorkspaceDir(projectDir) {
  const wsRoot = path.join(projectDir, '.workspace');
  const entries = fs.readdirSync(wsRoot).filter((n) => !n.startsWith('.'));
  if (entries.length !== 1) {
    throw new Error(`Expected 1 workspace under ${wsRoot}, found ${entries.join(', ')}`);
  }
  return path.join(wsRoot, entries[0]);
}

function findRustBinary(wsDir, binName) {
  for (const profile of ['debug', 'release']) {
    const candidate = path.join(wsDir, 'target', profile, binName);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  const binDir = path.join(wsDir, '.bin');
  if (fs.existsSync(binDir)) {
    for (const e of fs.readdirSync(binDir, { withFileTypes: true })) {
      if (e.isFile() && !e.name.endsWith('.fbin.json')) return path.join(binDir, e.name);
    }
  }
  throw new Error(`Could not locate Rust binary ${binName} under ${wsDir}`);
}

describe('#640 Commit 4: Rust --cli-mode app contract', () => {
  test('page-contract.js passes 100% on compiled Rust binary (with .page/ and workspace deleted) from neutral cwd', async () => {
    const proj = makeTempCopy(FIXTURE_DIR);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-page-contract-rust-'));
    const neutralCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rust-neutral-cwd-'));
    const isolatedBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rust-bin-only-'));
    try {
      const build = runFnet(['build', '--ftag', 'rust'], proj.dir, 240_000);
      expect({ status: build.status, stderr: build.stderr, stdout: build.stdout.slice(-1500) }).toMatchObject({ status: 0 });

      const wsDir = findWorkspaceDir(proj.dir);
      const assetsRs = path.join(wsDir, 'src', 'bin', 'cli_support', 'app_assets.rs');
      expect(fs.existsSync(assetsRs)).toBe(true);
      const assetsContent = fs.readFileSync(assetsRs, 'utf8');
      expect(assetsContent).toContain('include_bytes!(');
      expect(assetsContent).not.toContain('.map');

      let binPath;
      try {
        binPath = findRustBinary(wsDir, 'page-contract');
      } catch {
        const cargo = runCargo(['build', '--bin', 'page-contract'], wsDir, 240_000);
        expect({ status: cargo.status, stderr: cargo.stderr.slice(-2000) }).toMatchObject({ status: 0 });
        binPath = findRustBinary(wsDir, 'page-contract');
      }

      // Copy out and delete the entire workspace (including .page/) to prove include_bytes! embedding.
      const isolatedBin = path.join(isolatedBinDir, path.basename(binPath));
      fs.copyFileSync(binPath, isolatedBin);
      fs.chmodSync(isolatedBin, 0o755);
      proj.cleanup();

      const results = await runAll({
        command: [isolatedBin],
        envName: 'PAGE_CONTRACT_PORT',
        cwd: neutralCwd,
        tmp,
        runtime: 'rust',
      });
      const fails = results.filter((r) => !r.ok);
      if (fails.length > 0) {
        console.log('RUST CONTRACT FAILURES:', fails);
      }
      expect(fails).toEqual([]);
      expect(results.length).toBeGreaterThanOrEqual(90);

      // Own "constructor" slot is allowed (matching Bun); missing "constructor" is still refused.
      const ownCheck = await start([isolatedBin], ['--cli-port', '0'], { cwd: neutralCwd });
      try {
        const okMp = multipart({ constructor: null }, [{ at: '/constructor', name: 'c.txt', bytes: Buffer.from('ok') }]);
        const okRes = await ask(ownCheck.port, { method: 'POST', target: '/api/echo', headers: { 'Content-Type': okMp.type }, body: okMp.body });
        expect(okRes.status).toBe(200);
        expect(JSON.parse(okRes.text).constructor.name).toBe('c.txt');
        const badMp = multipart({}, [{ at: '/constructor', name: 'c.txt', bytes: Buffer.from('no') }]);
        const badRes = await ask(ownCheck.port, { method: 'POST', target: '/api/echo', headers: { 'Content-Type': badMp.type }, body: badMp.body });
        expect(badRes.status).toBe(400);
      } finally {
        await stop(ownCheck);
      }
    } finally {
      proj.cleanup();
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(neutralCwd, { recursive: true, force: true });
      fs.rmSync(isolatedBinDir, { recursive: true, force: true });
    }
  }, 300_000);

  test('dual-mode Rust flow with both cli.a2a and cli.app compiles with zero duplicate symbols', () => {
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rust-dual-640-'));
    try {
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'fnet.yml'), `name: dual-a2a-app
features:
  runtime:
    type: rust
  cli:
    a2a:
      enabled: true
    app:
      enabled: true
`, 'utf8');
      fs.writeFileSync(path.join(proj, 'src', 'index.yml'), `main:
  steps:
    - done:
        return: ok
app:
  steps:
    - ask:
        call: api:ping
ping:
  steps:
    - done:
        return: pong
`, 'utf8');
      const build = runFnet(['build', '--ftag', 'rust'], proj, 240_000);
      expect({ status: build.status, stderr: build.stderr, stdout: build.stdout.slice(-1500) }).toMatchObject({ status: 0 });
      const wsDir = findWorkspaceDir(proj);
      const cargo = runCargo(['check', '--bin', 'dual-a2a-app'], wsDir, 240_000);
      expect({ status: cargo.status, stderr: cargo.stderr.slice(-2000) }).toMatchObject({ status: 0 });
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  }, 300_000);

  test('plain Rust flow without features.cli.app emits no app_assets.rs and no run_app_server', () => {
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rust-no-app-640-'));
    try {
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'fnet.yml'), `name: plain-rust
features:
  runtime:
    type: rust
`, 'utf8');
      fs.writeFileSync(path.join(proj, 'src', 'index.yml'), `main:
  steps:
    - done:
        return: ok
`, 'utf8');
      const build = runFnet(['build', '--ftag', 'rust'], proj, 120_000);
      expect({ status: build.status, stderr: build.stderr }).toMatchObject({ status: 0 });
      const wsDir = findWorkspaceDir(proj);
      expect(fs.existsSync(path.join(wsDir, 'src', 'bin', 'cli_support', 'app_assets.rs'))).toBe(false);
      const cliRs = fs.readFileSync(path.join(wsDir, 'src', 'bin', 'cli.rs'), 'utf8');
      expect(cliRs).not.toContain('run_app_server');
      expect(cliRs).not.toContain('app_assets');
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  }, 180_000);

  test('root signal delegation, bounded deaf exit, and fast half-sent shutdown on standalone root_process', async () => {
    if (process.platform === 'win32') return;
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rust-signals-640-'));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rust-sigmarks-640-'));
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    try {
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'fnet.yml'), `name: sig-coreonly
features:
  runtime:
    type: rust
  cli:
    app:
      enabled: true
`, 'utf8');
      fs.writeFileSync(path.join(proj, 'src', 'index.yml'), `main:
  steps:
    - done:
        return: ok
app:
  steps:
    - a:
        call: api:core-long
    - b:
        call: api:deaf
core-long:
  params:
    - mark
  steps:
    - run:
        call: child
        args:
          mark: v::mark
deaf:
  params:
    - mark
  steps:
    - run:
        call: deaf-core
        args:
          mark: v::mark
`, 'utf8');
      fs.writeFileSync(path.join(proj, 'src', 'child.rs'), `use serde_json::Value;
use std::process::Command;
pub fn default(input: Value) -> Result<Value, String> {
    let mark = input.get("mark").and_then(|v| v.as_str()).unwrap_or("");
    let kid = Command::new("sleep").arg("60").spawn().map_err(|e| e.to_string())?;
    let _ = std::fs::write(mark, kid.id().to_string());
    Ok(Value::Null)
}
`, 'utf8');
      fs.writeFileSync(path.join(proj, 'src', 'deaf-core.rs'), `use serde_json::Value;
use std::time::Duration;
pub fn default(input: Value) -> Result<Value, String> {
    let mark = input.get("mark").and_then(|v| v.as_str()).unwrap_or("");
    let _ = std::fs::write(mark, "1");
    std::thread::sleep(Duration::from_secs(40));
    Ok(Value::Null)
}
`, 'utf8');

      const build = runFnet(['build', '--ftag', 'rust'], proj, 240_000);
      expect({ status: build.status, stderr: build.stderr.slice(-2000) }).toMatchObject({ status: 0 });
      const wsDir = findWorkspaceDir(proj);
      const binPath = findRustBinary(wsDir, 'sig-coreonly');

      const waitMark = async (file) => {
        const until = Date.now() + 5000;
        while (Date.now() < until) {
          if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim()) return fs.readFileSync(file, 'utf8').trim();
          await new Promise((r) => setTimeout(r, 20));
        }
        throw new Error(`mark file did not appear: ${file}`);
      };

      // 1. SIGHUP and SIGQUIT kill bare own-Rust child via standalone root_process.
      for (const sig of ['SIGHUP', 'SIGQUIT']) {
        const mark = path.join(tmp, `kid-${sig}`);
        const p = await start([binPath], ['--cli-port', '0']);
        try {
          ask(p.port, { method: 'POST', target: '/api/core-long', headers: { 'Content-Type': 'application/json' }, body: Buffer.from(JSON.stringify({ mark })) }).catch(() => null);
          const pid = Number(await waitMark(mark));
          const t0 = Date.now();
          p.child.kill(sig);
          const ex = await Promise.race([p.ended, new Promise((r) => setTimeout(() => r(null), 5000))]);
          const elapsed = Date.now() - t0;
          expect(ex).toEqual({ code: null, signal: sig });
          expect(elapsed).toBeLessThan(3000);
          const deadBy = Date.now() + 2000;
          while (Date.now() < deadBy && alive(pid)) {
            await new Promise((r) => setTimeout(r, 20));
          }
          const stillAlive = alive(pid);
          if (stillAlive) { try { process.kill(pid, 'SIGTERM'); } catch {} }
          expect(stillAlive).toBe(false);
        } finally {
          await stop(p);
        }
      }

      // 2. Half-sent header and half-sent body exit promptly on SIGTERM (< 1.5 s).
      for (const [label, payload] of [
        ['half-header', (port) => `POST /api/deaf HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n`],
        ['half-body', (port) => `POST /api/deaf HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\n{"no`],
      ]) {
        const p = await start([binPath], ['--cli-port', '0']);
        const sock = net.connect(p.port, '127.0.0.1');
        sock.on('error', () => {});
        try {
          await new Promise((r) => sock.once('connect', r));
          await new Promise((r) => sock.write(payload(p.port), r));
          const waitEnd = Date.now() + 150;
          while (Date.now() < waitEnd && !p.exit) {
            await new Promise((r) => setTimeout(r, 20));
          }
          const t0 = Date.now();
          p.child.kill('SIGTERM');
          const ex = await Promise.race([p.ended, new Promise((r) => setTimeout(() => r(null), 3000))]);
          const elapsed = Date.now() - t0;
          expect(ex, `${label} exit`).toEqual({ code: 0, signal: null });
          expect(elapsed, `${label} took ${elapsed}ms`).toBeLessThan(1500);
        } finally {
          sock.destroy();
          await stop(p);
        }
      }

      // 3. SIGTERM with deaf blocking Core exits 0 after ~10 s drain (never hangs 20 s).
      {
        const mark = path.join(tmp, 'deaf-SIGTERM');
        const p = await start([binPath], ['--cli-port', '0']);
        try {
          ask(p.port, { method: 'POST', target: '/api/deaf', headers: { 'Content-Type': 'application/json' }, body: Buffer.from(JSON.stringify({ mark })) }).catch(() => null);
          await waitMark(mark);
          const t0 = Date.now();
          p.child.kill('SIGTERM');
          const ex = await Promise.race([p.ended, new Promise((r) => setTimeout(() => r(null), 13_000))]);
          const elapsed = Date.now() - t0;
          expect(ex).toEqual({ code: 0, signal: null });
          expect(elapsed).toBeGreaterThanOrEqual(9500);
          expect(elapsed).toBeLessThan(12_500);
        } finally {
          await stop(p);
        }
      }
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 300_000);
});
