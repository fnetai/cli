import { describe, test, expect } from 'bun:test';
import crypto from 'node:crypto';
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

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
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
    const onData = (d) => {
      const s = d.toString();
      out += s;
      const m = /App ready at (http:\/\/127\.0\.0\.1:\d+\/)/.exec(out);
      if (m && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ proc, url: m[1], origin: m[1].replace(/\/$/, '') });
      }
    };
    proc.stdout.on('data', onData);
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

describe('#650 PR 1: type: binary across all 4 project kinds, X2 version, X4a copy, X16 Rust flow deploy', () => {
  test('Bun node: binary target bumps version (beating nearby package.json), includes copy file, checks dryRun & homebrew refusal', () => {
    const proj = mkTemp('fnet-650-bun-node-');
    const unpackDir = mkTemp('fnet-650-bun-node-unpack-');
    const fakePkgDir = mkTemp('fnet-650-bun-node-fakepkg-');
    try {
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.mkdirSync(path.join(proj, 'data'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'data', 'hello.txt'), 'copied-bun-node');
      fs.writeFileSync(path.join(proj, 'src', 'index.js'), `
        import fs from 'node:fs';
        import path from 'node:path';
        export default async function ({ name = 'world' } = {}) {
          const p = path.join(path.dirname(process.execPath), 'data', 'hello.txt');
          const copied = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
          return { msg: 'hi ' + name, copied };
        }
      `);
      fs.writeFileSync(path.join(proj, 'fnode.yml'), `name: b650-bun-node
version: 1.0.0
features:
  runtime:
    type: bun
  cli:
    enabled: true
    trim: false
  copy:
    enabled: true
    options:
      targets:
        - src: ./data/hello.txt
          dest: ./data
targets:
  rel:
    type: binary
    enabled: true
    version: 2.3.4
`);
      // First verify X4a: homebrew + non-page copy is refused before building
      fs.writeFileSync(path.join(proj, 'fnode.yml'), fs.readFileSync(path.join(proj, 'fnode.yml'), 'utf8') + '    params:\n      homebrew: true\n');
      const refused = runCli(FNODE_BIN, ['deploy'], proj);
      expect(refused.status).toBe(1);
      expect(refused.stderr + refused.stdout).toMatch(/homebrew/i);

      // Remove homebrew and verify dryRun bumps nothing and leaves .bin untouched
      fs.writeFileSync(
        path.join(proj, 'fnode.yml'),
        fs.readFileSync(path.join(proj, 'fnode.yml'), 'utf8').replace('    params:\n      homebrew: true\n', '') + '    dryRun: true\n'
      );
      const dry = runCli(FNODE_BIN, ['deploy'], proj);
      expect(dry.status, dry.stdout + dry.stderr).toBe(0);
      expect(fs.readFileSync(path.join(proj, 'fnode.yml'), 'utf8')).toContain('version: 2.3.4');
      const ws = findWorkspace(proj);
      expect(fs.existsSync(path.join(ws, '.bin'))).toBe(false);

      // Live deploy -> bumps target.version to 2.3.5
      fs.writeFileSync(
        path.join(proj, 'fnode.yml'),
        fs.readFileSync(path.join(proj, 'fnode.yml'), 'utf8').replace('    dryRun: true\n', '')
      );
      const live = runCli(FNODE_BIN, ['deploy'], proj);
      expect(live.status, live.stdout + live.stderr).toBe(0);
      expect(fs.readFileSync(path.join(proj, 'fnode.yml'), 'utf8')).toContain('version: 2.3.5');

      const outDir = path.join(ws, '.out', 'b650-bun-node-binary');
      const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
      expect(manifest.runtime).toBe('bun');
      expect(manifest.version).toBe('2.3.5');
      expect(manifest.artifacts).toHaveLength(1);
      const art = manifest.artifacts[0];
      const archivePath = path.join(outDir, art.archive);
      expect(sha256File(archivePath)).toBe(art.sha256);
      expect(fs.readFileSync(path.join(outDir, 'checksums.txt'), 'utf8')).toContain(`${art.sha256}  ${art.archive}`);

      unpackArchive(archivePath, unpackDir);
      const exe = path.join(unpackDir, process.platform === 'win32' ? 'b650-bun-node.exe' : 'b650-bun-node');
      expect(fs.existsSync(exe)).toBe(true);
      expect(fs.readFileSync(path.join(unpackDir, 'data', 'hello.txt'), 'utf8')).toBe('copied-bun-node');

      // Distracting package.json near cwd must lose to __FNET_VERSION__
      fs.writeFileSync(path.join(fakePkgDir, 'package.json'), JSON.stringify({ name: 'trap', version: '0.0.9' }));
      const ver = runExe(exe, ['--version'], fakePkgDir);
      expect(ver.status, ver.stderr).toBe(0);
      expect(ver.stdout.trim()).toBe('2.3.5');

      const call = runExe(exe, ['--name', 'Ada', '--stdout-format', 'json'], fakePkgDir);
      expect(call.status, call.stderr).toBe(0);
      expect(JSON.parse(call.stdout)).toEqual({ msg: 'hi Ada', copied: 'copied-bun-node' });
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
      fs.rmSync(unpackDir, { recursive: true, force: true });
      fs.rmSync(fakePkgDir, { recursive: true, force: true });
    }
  }, 180_000);

  test('Bun flow with page: binary target embeds page, bumps version, and serves /api/echo', async () => {
    const proj = mkTemp('fnet-650-bun-flow-');
    const unpackDir = mkTemp('fnet-650-bun-flow-unpack-');
    try {
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'fnet.yml'), `name: b650-bun-flow
version: 1.0.0
features:
  runtime:
    type: bun
  cli:
    enabled: true
    trim: false
    app:
      enabled: true
targets:
  rel:
    type: binary
    enabled: true
    version: 3.1.0
`);
      fs.writeFileSync(path.join(proj, 'src', 'index.yml'), `main:
  steps:
    - done:
        return: ok
app:
  steps:
    - ping:
        call: api:echo
        args:
          msg: hi
echo:
  params:
    - msg
  steps:
    - done:
        return: 'e::\`echo:\${v.msg}\`'
`);
      const dep = runCli(FNET_BIN, ['deploy'], proj);
      expect(dep.status, dep.stdout + dep.stderr).toBe(0);
      expect(fs.readFileSync(path.join(proj, 'fnet.yml'), 'utf8')).toContain('version: 3.1.1');

      const ws = findWorkspace(proj);
      const outDir = path.join(ws, '.out', 'b650-bun-flow-binary');
      const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
      expect(manifest.version).toBe('3.1.1');
      unpackArchive(path.join(outDir, manifest.artifacts[0].archive), unpackDir);
      const exe = path.join(unpackDir, process.platform === 'win32' ? 'b650-bun-flow.exe' : 'b650-bun-flow');

      const ver = runExe(exe, ['--version'], unpackDir);
      expect(ver.status, ver.stderr).toBe(0);
      expect(ver.stdout.trim()).toBe('3.1.1');

      const srv = await startAppAndReadUrl(exe, unpackDir);
      try {
        const html = await fetch(srv.url);
        expect(html.status).toBe(200);
        const api = await fetch(`${srv.origin}/api/echo`, {
          method: 'POST',
          headers: { origin: srv.origin, 'content-type': 'application/json' },
          body: JSON.stringify({ msg: 'box' }),
        });
        expect(api.status).toBe(200);
        expect(await api.json()).toBe('echo:box');
      } finally {
        await stopProc(srv.proc);
      }
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
      fs.rmSync(unpackDir, { recursive: true, force: true });
    }
  }, 180_000);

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
      // X16: refused targets stop before any target runs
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

      // Now deploy type: binary with non-page copy file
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

  test('Rust node MCP and Bun flow A2A both report the bumped binary version (X2)', async () => {
    // 1. Rust node MCP serverInfo.version follows Cargo.toml -> VERSION -> MCP_SERVER_VERSION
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

      // Core reading env!("CARGO_PKG_VERSION") directly also sees the bumped version.
      const rCall = runExe(rExe, ['--stdout-format', 'json'], rUnpack);
      expect(rCall.status, rCall.stderr).toBe(0);
      expect(JSON.parse(rCall.stdout).v).toBe('6.2.1');
    } finally {
      fs.rmSync(rProj, { recursive: true, force: true });
      fs.rmSync(rUnpack, { recursive: true, force: true });
    }

    // 2. Bun flow A2A agent card version follows __FNET_VERSION__
    const aProj = mkTemp('fnet-650-bun-a2a-ver-');
    const aUnpack = mkTemp('fnet-650-bun-a2a-unpack-');
    try {
      fs.mkdirSync(path.join(aProj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(aProj, 'fnet.yml'), `name: b650-bun-a2a
version: 1.0.0
features:
  runtime:
    type: bun
  cli:
    enabled: true
    trim: false
    a2a:
      enabled: true
targets:
  rel:
    type: binary
    enabled: true
    version: 7.0.0
`);
      fs.writeFileSync(path.join(aProj, 'src', 'index.yml'), `main:
  skill:
    description: test skill
  steps:
    - done:
        return: ok
`);
      const aDep = runCli(FNET_BIN, ['deploy'], aProj);
      expect(aDep.status, aDep.stdout + aDep.stderr).toBe(0);
      const aWs = findWorkspace(aProj);
      const aOut = path.join(aWs, '.out', 'b650-bun-a2a-binary');
      const aManifest = JSON.parse(fs.readFileSync(path.join(aOut, 'manifest.json'), 'utf8'));
      expect(aManifest.version).toBe('7.0.1');
      unpackArchive(path.join(aOut, aManifest.artifacts[0].archive), aUnpack);
      const aExe = path.join(aUnpack, process.platform === 'win32' ? 'b650-bun-a2a.exe' : 'b650-bun-a2a');

      const a2a = await new Promise((resolve, reject) => {
        const p = spawn(aExe, ['--cli-mode', 'a2a', '--cli-port', '0', '--cli-host', '127.0.0.1'], {
          cwd: aUnpack,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let buf = '';
        const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} reject(new Error(buf)); }, 15_000);
        const check = (d) => {
          buf += d.toString();
          const m = /http:\/\/127\.0\.0\.1:(\d+)/.exec(buf);
          if (m) { clearTimeout(t); resolve({ p, base: `http://127.0.0.1:${m[1]}` }); }
        };
        p.stdout.on('data', check);
        p.stderr.on('data', check);
      });
      try {
        const cardRes = await fetch(`${a2a.base}/.well-known/agent-card.json`);
        expect(cardRes.status).toBe(200);
        const card = await cardRes.json();
        expect(card.version).toBe('7.0.1');
      } finally {
        await stopProc(a2a.p);
      }
    } finally {
      fs.rmSync(aProj, { recursive: true, force: true });
      fs.rmSync(aUnpack, { recursive: true, force: true });
    }
  }, 240_000);
});
