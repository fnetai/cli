import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const FNODE_BIN = path.resolve(import.meta.dir, '..', 'dist', 'fnode', 'index.js');
const FNET_BIN = path.resolve(import.meta.dir, '..', 'dist', 'fnet', 'index.js');

function mkTemp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCli(bin, args, cwd, { timeout = 240_000, env = {} } = {}) {
  const r = spawnSync(process.execPath, [bin, ...args], {
    cwd,
    encoding: 'utf8',
    timeout,
    env: { ...process.env, NO_COLOR: '1', ...env },
  });
  return { status: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function runExe(exe, args, cwd, { timeout = 20_000, env = {} } = {}) {
  const r = spawnSync(exe, args, {
    cwd,
    encoding: 'utf8',
    timeout,
    env: { ...process.env, NO_COLOR: '1', ...env },
  });
  return { status: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function findWorkspace(projDir) {
  const root = path.join(projDir, '.workspace');
  const dirs = fs.readdirSync(root);
  return path.join(root, dirs[0]);
}

function unpackArchive(archivePath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const r = archivePath.endsWith('.zip')
    ? spawnSync('tar', ['-xf', archivePath, '-C', destDir], { encoding: 'utf8' })
    : spawnSync('tar', ['-xzf', archivePath, '-C', destDir], { encoding: 'utf8' });
  expect(r.status, r.stderr || r.stdout).toBe(0);
}

function startAppAndReadUrl(exe, cwd, extraArgs = []) {
  return new Promise((resolve, reject) => {
    const proc = spawn(exe, ['--cli-mode', 'app', '--cli-port', '0', ...extraArgs], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NO_COLOR: '1' },
    });
    let out = '';
    let err = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { proc.kill('SIGKILL'); } catch {}
        reject(new Error(`Timed out waiting for App ready.\nstdout:\n${out}\nstderr:\n${err}`));
      }
    }, 20_000);
    proc.stdout.on('data', (d) => {
      out += d.toString();
      const m = /App ready at (http:\/\/127\.0\.0\.1:\d+\/)/.exec(out);
      if (m && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ proc, url: m[1], origin: m[1].replace(/\/$/, '') });
      }
    });
    proc.stderr.on('data', (d) => { err += d.toString(); });
    proc.on('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`App exited early (${code}).\nstdout:\n${out}\nstderr:\n${err}`));
      }
    });
  });
}

async function stopProc(proc) {
  if (proc.exitCode !== null) return;
  try { proc.kill('SIGTERM'); } catch {}
  await new Promise((resolve) => {
    const t = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch {}
      resolve();
    }, 8_000);
    proc.once('exit', () => { clearTimeout(t); resolve(); });
  });
}

describe('#650 PR 1 (Rust): type: binary on Rust flows & nodes, X2, X4a, X16', () => {
  test('Rust flow with page + include_str! sibling asset + copy file: fnet deploy runs binary and refuses npm/crates/atom (X16)', async () => {
    const proj = mkTemp('fnet-650-rust-flow-');
    const unpackDir = mkTemp('fnet-650-rust-flow-unpack-');
    try {
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.mkdirSync(path.join(proj, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'assets', 'side.txt'), 'copied-rust-flow');
      fs.writeFileSync(path.join(proj, 'src', 'embedded.txt'), 'from-include-str');
      fs.writeFileSync(path.join(proj, 'src', 'greet-fn.rs'), `use serde_json::{json, Value};

const EMBEDDED: &str = include_str!("embedded.txt");

pub async fn default(input: Value) -> Result<Value, crate::FlowError> {
    let msg = input.get("msg").and_then(|v| v.as_str()).unwrap_or("");
    Ok(json!({ "msg": msg, "embedded": EMBEDDED.trim() }))
}
`);
      fs.writeFileSync(path.join(proj, 'src', 'index.yml'), `main:
  steps:
    - done:
        return: ok
app:
  steps:
    - ask:
        call: api:greet
        args:
          msg: hi
greet:
  params:
    - msg
  steps:
    - run:
        call: greet-fn
        args:
          msg: v::msg
        result: out
    - done:
        return: v::out
`);
      for (const badType of ['npm', 'crates', 'atom']) {
        const extra = badType === 'atom' ? '\n    params:\n      name: "@s/n"' : '';
        fs.writeFileSync(path.join(proj, 'fnet.yml'), `name: b650-rust-flow
version: 1.0.0
features:
  runtime:
    type: rust
  cli:
    enabled: true
    trim: false
    app:
      enabled: true
targets:
  bad:
    type: ${badType}
    enabled: true${extra}
`);
        const bad = runCli(FNET_BIN, ['deploy', '--ftag', 'rust'], proj);
        expect(bad.status).toBe(1);
        expect(bad.stderr + bad.stdout).toContain(badType);
      }

      fs.writeFileSync(path.join(proj, 'fnet.yml'), `name: b650-rust-flow
version: 1.0.0
features:
  runtime:
    type: rust
  cli:
    enabled: true
    trim: false
    app:
      enabled: true
  copy:
    enabled: true
    options:
      targets:
        - src: ./assets/side.txt
          dest: ./assets
targets:
  rel:
    type: binary
    enabled: true
    version: 4.2.0
`);
      const dep = runCli(FNET_BIN, ['deploy', '--ftag', 'rust'], proj);
      expect(dep.status, dep.stdout + dep.stderr).toBe(0);
      expect(fs.readFileSync(path.join(proj, 'fnet.yml'), 'utf8')).toContain('version: 4.2.1');

      const ws = findWorkspace(proj);
      const outDir = path.join(ws, '.out', 'b650-rust-flow-binary');
      const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
      expect(manifest.runtime).toBe('rust');
      expect(manifest.version).toBe('4.2.1');
      unpackArchive(path.join(outDir, manifest.artifacts[0].archive), unpackDir);
      const exe = path.join(unpackDir, process.platform === 'win32' ? 'b650-rust-flow.exe' : 'b650-rust-flow');
      expect(fs.readFileSync(path.join(unpackDir, 'assets', 'side.txt'), 'utf8')).toBe('copied-rust-flow');

      const ver = runExe(exe, ['--version'], unpackDir);
      expect(ver.status, ver.stderr).toBe(0);
      expect(ver.stdout.trim()).toBe('b650-rust-flow 4.2.1');

      const srv = await startAppAndReadUrl(exe, unpackDir);
      try {
        const html = await fetch(srv.url);
        expect(html.status).toBe(200);
        const api = await fetch(`${srv.origin}/api/greet`, {
          method: 'POST',
          headers: { origin: srv.origin, 'content-type': 'application/json' },
          body: JSON.stringify({ msg: 'rust-box' }),
        });
        expect(api.status).toBe(200);
        expect(await api.json()).toEqual({ msg: 'rust-box', embedded: 'from-include-str' });
      } finally {
        await stopProc(srv.proc);
      }
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
      fs.rmSync(unpackDir, { recursive: true, force: true });
    }
  }, 240_000);

  test('Rust node MCP reports bumped binary version via Cargo.toml -> VERSION -> MCP_SERVER_VERSION (X2)', () => {
    const rProj = mkTemp('fnet-650-rust-mcp-ver-');
    const rUnpack = mkTemp('fnet-650-rust-mcp-unpack-');
    try {
      fs.mkdirSync(path.join(rProj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(rProj, 'fnode.yml'), `name: b650-rust-mcp
version: 1.0.0
features:
  runtime:
    type: rust
  cli:
    enabled: true
    trim: false
    mcp:
      enabled: true
targets:
  rel:
    type: binary
    enabled: true
    version: 6.2.0
`);
      fs.writeFileSync(path.join(rProj, 'src', 'index.rs'), `use serde_json::{json, Value};
pub fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    Ok(json!({ "ok": true, "v": env!("CARGO_PKG_VERSION"), "in": input }))
}
`);
      const rDep = runCli(FNODE_BIN, ['deploy', '--ftag', 'rust'], rProj);
      expect(rDep.status, rDep.stdout + rDep.stderr).toBe(0);
      const rWs = findWorkspace(rProj);
      const rOut = path.join(rWs, '.out', 'b650-rust-mcp-binary');
      const rManifest = JSON.parse(fs.readFileSync(path.join(rOut, 'manifest.json'), 'utf8'));
      expect(rManifest.version).toBe('6.2.1');
      unpackArchive(path.join(rOut, rManifest.artifacts[0].archive), rUnpack);
      const rExe = path.join(rUnpack, process.platform === 'win32' ? 'b650-rust-mcp.exe' : 'b650-rust-mcp');

      const initMsg = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } },
      }) + '\n';
      const rMcp = spawnSync(rExe, ['--cli-mode', 'mcp', '--mcp-transport', 'stdio'], {
        cwd: rUnpack,
        input: initMsg,
        encoding: 'utf8',
        timeout: 20_000,
      });
      const rLine = (rMcp.stdout || '').split('\n').find((l) => l.trim().startsWith('{'));
      expect(rLine, `stdout:\n${rMcp.stdout}\nstderr:\n${rMcp.stderr}`).toBeTruthy();
      expect(JSON.parse(rLine).result?.serverInfo?.version).toBe('6.2.1');

      const rCall = runExe(rExe, ['--stdout-format', 'json'], rUnpack);
      expect(rCall.status, rCall.stderr).toBe(0);
      expect(JSON.parse(rCall.stdout).v).toBe('6.2.1');
    } finally {
      fs.rmSync(rProj, { recursive: true, force: true });
      fs.rmSync(rUnpack, { recursive: true, force: true });
    }
  }, 240_000);

  test('review #5: Rust flow with module in src/target/ builds and runs from binary archive', () => {
    const proj = mkTemp('fnet-650-rust-target-mod-');
    const unpackDir = mkTemp('fnet-650-rust-target-unpack-');
    try {
      fs.mkdirSync(path.join(proj, 'src', 'target'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'src', 'target', 'helper.rs'), `use serde_json::{json, Value};
pub async fn default(input: Value) -> Result<Value, crate::FlowError> {
    let msg = input.get("msg").and_then(|v| v.as_str()).unwrap_or("");
    Ok(json!({ "fromTargetDir": msg }))
}
`);
      fs.writeFileSync(path.join(proj, 'src', 'index.yml'), `main:
  params:
    - msg
  steps:
    - run:
        call: src:target/helper
        args:
          msg: v::msg
        result: out
    - done:
        return: v::out
`);
      fs.writeFileSync(path.join(proj, 'fnet.yml'), `name: b650-target-mod
version: 1.0.0
features:
  runtime:
    type: rust
  cli:
    enabled: true
    trim: false
targets:
  rel:
    type: binary
    enabled: true
    dryRun: true
    version: 1.0.0
`);
      const dep = runCli(FNET_BIN, ['deploy', '--ftag', 'rust'], proj);
      expect(dep.status, dep.stdout + dep.stderr).toBe(0);
      const ws = findWorkspace(proj);
      const outDir = path.join(ws, '.out', 'b650-target-mod-binary');
      const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
      unpackArchive(path.join(outDir, manifest.artifacts[0].archive), unpackDir);
      const exe = path.join(unpackDir, process.platform === 'win32' ? 'b650-target-mod.exe' : 'b650-target-mod');
      const call = runExe(exe, ['--msg', 'works', '--stdout-format', 'json'], unpackDir);
      expect(call.status, call.stderr).toBe(0);
      expect(JSON.parse(call.stdout)).toEqual({ fromTargetDir: 'works' });
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
      fs.rmSync(unpackDir, { recursive: true, force: true });
    }
  }, 240_000);

  test('Rust node with scoped name and npm::bin keeps crate archive name (ignores npm::bin)', () => {
    const proj = mkTemp('fnet-650-rust-npmbin-');
    const unpackDir = mkTemp('fnet-650-rust-npmbin-unpack-');
    try {
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'src', 'index.rs'), `use serde_json::{json, Value};

pub fn default(_input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    Ok(json!({ "ok": true }))
}
`);
      fs.writeFileSync(path.join(proj, 'fnode.yml'), `name: "@lab/rusty"
npm::bin: rtool
version: 1.0.0
features:
  runtime:
    type: rust
  cli:
    enabled: true
    trim: false
targets:
  rel:
    type: binary
    enabled: true
    dryRun: true
`);
      const dep = runCli(FNODE_BIN, ['deploy'], proj);
      expect(dep.status, dep.stdout + dep.stderr).toBe(0);
      const ws = findWorkspace(proj);
      const outDir = path.join(ws, '.out', 'lab-rusty-binary');
      expect(fs.existsSync(path.join(ws, '.out', 'rtool-binary'))).toBe(false);
      const man = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
      expect(man.bin).toBe('lab-rusty');
      expect(man.artifacts[0].archive).toContain('lab-rusty-');
      unpackArchive(path.join(outDir, man.artifacts[0].archive), unpackDir);
      expect(fs.existsSync(path.join(unpackDir, process.platform === 'win32' ? 'lab-rusty.exe' : 'lab-rusty'))).toBe(true);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
      fs.rmSync(unpackDir, { recursive: true, force: true });
    }
  }, 240_000);

  test('#3003 #1 & #2 (Rust): page copy refuses .env, allows ! exclusion, serves in-project symlink 200, and refuses escaping symlink', async () => {
    const proj = mkTemp('fnet-3003-rust-page-copy-');
    const outside = mkTemp('fnet-3003-rust-outside-');
    try {
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.mkdirSync(path.join(proj, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'real.txt'), 'linked-inside-rust', 'utf8');
      fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside', 'utf8');
      fs.writeFileSync(path.join(proj, 'assets', '.env'), 'SECRET=1\n', 'utf8');
      fs.writeFileSync(path.join(proj, 'assets', 'ok.txt'), 'ok', 'utf8');
      fs.symlinkSync(path.join('..', 'real.txt'), path.join(proj, 'assets', 'link.txt'));
      fs.writeFileSync(path.join(proj, 'src', 'index.yml'), `main:\n  steps:\n    - done:\n        return: ok\napp:\n  steps:\n    - done:\n        return: ok\n`);

      // 1. .env inside page copy folder is refused at build time
      fs.writeFileSync(path.join(proj, 'fnet.yml'), `name: p3003-rust-page
version: 1.0.0
features:
  runtime:
    type: rust
  cli:
    enabled: true
    trim: false
    app:
      enabled: true
  copy:
    enabled: true
    options:
      targets:
        - src: ./assets
          dest: ./dist/app/esm
`);
      const badEnv = runCli(FNET_BIN, ['build'], proj);
      expect(badEnv.status).toBe(1);
      expect(badEnv.stderr + badEnv.stdout).toContain('.env');

      // 2. Excluding .env with ! allows build and embeds in-project symlink assets/link.txt -> 200
      fs.writeFileSync(path.join(proj, 'fnet.yml'), `name: p3003-rust-page
version: 1.0.0
features:
  runtime:
    type: rust
  cli:
    enabled: true
    trim: false
    app:
      enabled: true
  copy:
    enabled: true
    options:
      targets:
        - src:
            - ./assets
            - "!./assets/.env"
          dest: ./dist/app/esm
`);
      const okBuild = runCli(FNET_BIN, ['build'], proj);
      expect(okBuild.status, okBuild.stdout + okBuild.stderr).toBe(0);
      const ws = findWorkspace(proj);
      const exe = path.join(ws, '.bin', process.platform === 'win32' ? 'p3003-rust-page.exe' : 'p3003-rust-page');
      const srv = await startAppAndReadUrl(exe, proj);
      try {
        const resLink = await fetch(`${srv.origin}/assets/link.txt`);
        expect(resLink.status).toBe(200);
        expect(await resLink.text()).toBe('linked-inside-rust');
        const resEnv = await fetch(`${srv.origin}/assets/.env`);
        expect(resEnv.status).toBe(404);
      } finally {
        await stopProc(srv.proc);
      }

      // 3. Escaping symlink inside copied page folder is refused by path
      fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(proj, 'assets', 'escape.txt'));
      const badEsc = runCli(FNET_BIN, ['build'], proj);
      expect(badEsc.status).toBe(1);
      expect(badEsc.stderr + badEsc.stdout).toContain('escape.txt');
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  }, 240_000);
});
