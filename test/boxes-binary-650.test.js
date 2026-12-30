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

describe('#650 PR 1 (Bun): type: binary, X2 version, X4a copy, and review fixes', () => {
  test('Bun node: binary target bumps version (beating nearby package.json), includes copy file, checks dryRun & homebrew libexec formula', () => {
    const proj = mkTemp('fnet-650-bun-node-');
    const unpackDir = mkTemp('fnet-650-bun-node-unpack-');
    const fakePkgDir = mkTemp('fnet-650-bun-node-fakepkg-');
    try {
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.mkdirSync(path.join(proj, 'data'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'data', 'hello.txt'), 'copied-bun-node');
      fs.mkdirSync(path.join(proj, '.config'), { recursive: true });
      fs.writeFileSync(path.join(proj, '.config', 'c.json'), '{"hidden":true}');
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
        - src: ./.config/c.json
          dest: ./.config
targets:
  rel:
    type: binary
    enabled: true
    dryRun: true
    version: 2.3.4
    params:
      homebrew: true
`);
      const dry = runCli(FNODE_BIN, ['deploy'], proj);
      expect(dry.status, dry.stdout + dry.stderr).toBe(0);
      expect(fs.readFileSync(path.join(proj, 'fnode.yml'), 'utf8')).toContain('version: 2.3.4');
      const ws = findWorkspace(proj);
      expect(fs.existsSync(path.join(ws, '.bin'))).toBe(false);

      // X4a: homebrew formula with non-page copied files uses explicit top-level entries (including dotfiles) in libexec.
      const formulaPath = path.join(ws, '.out', 'b650-bun-node-binary', 'Formula', 'b650-bun-node.rb');
      const formula = fs.readFileSync(formulaPath, 'utf8');
      expect(formula).toContain('libexec.install "b650-bun-node", ".config", "data"');
      expect(formula).not.toContain('Dir["*"]');
      expect(formula).toContain('bin.write_exec_script libexec/"b650-bun-node"');
      expect(formula).not.toContain('bin.install "b650-bun-node"');

      // Run the two-line exec wrapper equivalent on Unix so process.execPath points to libexec/.
      if (process.platform !== 'win32') {
        const prefix = mkTemp('fnet-650-hb-exec-');
        try {
          const libexec = path.join(prefix, 'libexec');
          const binDir = path.join(prefix, 'bin');
          fs.mkdirSync(libexec, { recursive: true });
          fs.mkdirSync(binDir, { recursive: true });
          const dryMan = JSON.parse(fs.readFileSync(path.join(ws, '.out', 'b650-bun-node-binary', 'manifest.json'), 'utf8'));
          unpackArchive(path.join(ws, '.out', 'b650-bun-node-binary', dryMan.artifacts[0].archive), libexec);
          const wrapper = path.join(binDir, 'b650-bun-node');
          fs.writeFileSync(wrapper, `#!/bin/bash\nexec "${path.join(libexec, 'b650-bun-node')}" "$@"\n`, { mode: 0o755 });
          const wr = runExe(wrapper, ['--name', 'brew', '--stdout-format', 'json'], prefix);
          expect(wr.status, wr.stderr).toBe(0);
          expect(JSON.parse(wr.stdout)).toEqual({ msg: 'hi brew', copied: 'copied-bun-node' });
        } finally {
          fs.rmSync(prefix, { recursive: true, force: true });
        }
      }

      fs.writeFileSync(
        path.join(proj, 'fnode.yml'),
        fs.readFileSync(path.join(proj, 'fnode.yml'), 'utf8').replace('    dryRun: true\n', '').replace('    params:\n      homebrew: true\n', '')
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

  test('review #1: copied file colliding with program name (case-insensitive) is refused', () => {
    const proj = mkTemp('fnet-650-rev1-');
    try {
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'src', 'index.js'), 'export default () => ({ ok: true });\n');
      fs.writeFileSync(path.join(proj, 'src', 'LABC'), 'not-a-binary');
      fs.writeFileSync(path.join(proj, 'fnode.yml'), `name: labc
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
        - src: ./src/LABC
          dest: .
targets:
  rel:
    type: binary
    enabled: true
    dryRun: true
`);
      const r = runCli(FNODE_BIN, ['deploy'], proj);
      expect(r.status).toBe(1);
      expect(r.stderr + r.stdout).toMatch(/LABC/i);
      expect(r.stderr + r.stdout).toMatch(/collid|same name|program/i);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  }, 120_000);

  test('review #2: in-project symlink is dereferenced into archive; escaping symlink and ../ dest are refused', () => {
    const proj = mkTemp('fnet-650-rev2-');
    const outsideDir = mkTemp('fnet-650-rev2-out-');
    const unpackDir = mkTemp('fnet-650-rev2-unpack-');
    try {
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.mkdirSync(path.join(proj, 'data'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'src', 'index.js'), 'export default () => ({ ok: true });\n');
      fs.writeFileSync(path.join(proj, 'data', 'real.txt'), 'from-inside-link');
      fs.symlinkSync(path.join(proj, 'data', 'real.txt'), path.join(proj, 'data', 'link.txt'));
      fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'outside');
      fs.symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(proj, 'data', 'escape.txt'));

      // (a) In-project symlink -> dereferenced real file in archive
      fs.writeFileSync(path.join(proj, 'fnode.yml'), `name: b650-rev2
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
        - src: ./data/link.txt
          dest: ./data
targets:
  rel:
    type: binary
    enabled: true
    dryRun: true
`);
      const ok = runCli(FNODE_BIN, ['deploy'], proj);
      expect(ok.status, ok.stdout + ok.stderr).toBe(0);
      const ws = findWorkspace(proj);
      const outDir = path.join(ws, '.out', 'b650-rev2-binary');
      const man = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
      unpackArchive(path.join(outDir, man.artifacts[0].archive), unpackDir);
      const unpackedLink = path.join(unpackDir, 'data', 'link.txt');
      expect(fs.existsSync(unpackedLink)).toBe(true);
      expect(fs.lstatSync(unpackedLink).isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(unpackedLink, 'utf8')).toBe('from-inside-link');

      // (b) Out-of-project symlink -> refused naming path
      fs.writeFileSync(path.join(proj, 'fnode.yml'), fs.readFileSync(path.join(proj, 'fnode.yml'), 'utf8').replace('link.txt', 'escape.txt'));
      const esc = runCli(FNODE_BIN, ['deploy'], proj);
      expect(esc.status).toBe(1);
      expect(esc.stderr + esc.stdout).toContain('escape.txt');

      // (c) dest escaping folder (../beside) -> refused naming ../beside
      fs.writeFileSync(path.join(proj, 'fnode.yml'), fs.readFileSync(path.join(proj, 'fnode.yml'), 'utf8').replace('escape.txt', 'real.txt').replace('dest: ./data', 'dest: ../beside'));
      const badDest = runCli(FNODE_BIN, ['deploy'], proj);
      expect(badDest.status).toBe(1);
      expect(badDest.stderr + badDest.stdout).toContain('../beside');
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
      fs.rmSync(unpackDir, { recursive: true, force: true });
    }
  }, 180_000);

  test('review #3: binary target uses resolveProjectBinName (npm::bin wins over project name)', () => {
    const proj = mkTemp('fnet-650-rev3-');
    const unpackDir = mkTemp('fnet-650-rev3-unpack-');
    try {
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'src', 'index.js'), 'export default () => ({ ok: true });\n');
      fs.writeFileSync(path.join(proj, 'fnode.yml'), `name: b650-projname
npm::bin: labtool
version: 1.0.0
features:
  runtime:
    type: bun
  cli:
    enabled: true
    trim: false
targets:
  rel:
    type: binary
    enabled: true
    dryRun: true
`);
      const r = runCli(FNODE_BIN, ['deploy'], proj);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      const ws = findWorkspace(proj);
      const outDir = path.join(ws, '.out', 'labtool-binary');
      const man = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
      expect(man.bin).toBe('labtool');
      expect(man.artifacts[0].archive).toContain('labtool-');
      unpackArchive(path.join(outDir, man.artifacts[0].archive), unpackDir);
      expect(fs.existsSync(path.join(unpackDir, process.platform === 'win32' ? 'labtool.exe' : 'labtool'))).toBe(true);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
      fs.rmSync(unpackDir, { recursive: true, force: true });
    }
  }, 120_000);

  test('review #4: scoped name "@lab/bun-node" and bad params.bin are refused before compiling via checkName', () => {
    const proj = mkTemp('fnet-650-rev4-');
    try {
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'src', 'index.js'), 'export default () => ({ ok: true });\n');
      fs.writeFileSync(path.join(proj, 'fnode.yml'), `name: "@lab/bun-node"
version: 1.0.0
features:
  runtime:
    type: bun
  cli:
    enabled: true
    trim: false
targets:
  rel:
    type: binary
    enabled: true
    dryRun: true
`);
      const r1 = runCli(FNODE_BIN, ['deploy'], proj);
      expect(r1.status).toBe(1);
      expect(r1.stderr + r1.stdout).toContain("cannot be a binary's name");
      expect(r1.stderr + r1.stdout).not.toContain('tar: Failed to open');

      fs.writeFileSync(path.join(proj, 'fnode.yml'), `name: b650-ok
version: 1.0.0
features:
  runtime:
    type: bun
  cli:
    enabled: true
    trim: false
targets:
  rel:
    type: binary
    enabled: true
    dryRun: true
    params:
      bin: "../bad"
`);
      const r2 = runCli(FNODE_BIN, ['deploy'], proj);
      expect(r2.status).toBe(1);
      expect(r2.stderr + r2.stdout).toContain("cannot be a binary's name");
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  }, 120_000);

  test('review #6: Bun binary uses resolveCliEntry (custom features.cli.folder)', () => {
    const proj = mkTemp('fnet-650-rev6-');
    const unpackDir = mkTemp('fnet-650-rev6-unpack-');
    try {
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'src', 'index.js'), 'export default () => ({ customFolder: true });\n');
      fs.writeFileSync(path.join(proj, 'fnode.yml'), `name: b650-rev6
version: 1.0.0
features:
  runtime:
    type: bun
  cli:
    enabled: true
    trim: false
    folder: custom
targets:
  rel:
    type: binary
    enabled: true
    dryRun: true
`);
      const r = runCli(FNODE_BIN, ['deploy'], proj);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      const ws = findWorkspace(proj);
      const outDir = path.join(ws, '.out', 'b650-rev6-binary');
      const man = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
      unpackArchive(path.join(outDir, man.artifacts[0].archive), unpackDir);
      const exe = path.join(unpackDir, process.platform === 'win32' ? 'b650-rev6.exe' : 'b650-rev6');
      const call = runExe(exe, ['--stdout-format', 'json'], unpackDir);
      expect(call.status, call.stderr).toBe(0);
      expect(JSON.parse(call.stdout)).toEqual({ customFolder: true });
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
      fs.rmSync(unpackDir, { recursive: true, force: true });
    }
  }, 120_000);

  test('review #7: unversioned Bun MCP and A2A report 0.1.0 matching --version (not 0.0.1)', async () => {
    // 1. Unversioned Bun node MCP
    const mProj = mkTemp('fnet-650-rev7-mcp-');
    try {
      fs.mkdirSync(path.join(mProj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(mProj, 'src', 'index.js'), 'export default () => ({ ok: true });\n');
      fs.writeFileSync(path.join(mProj, 'fnode.yml'), `name: b650-rev7-mcp
features:
  runtime:
    type: bun
  cli:
    enabled: true
    mcp:
      enabled: true
`);
      const b = runCli(FNODE_BIN, ['build'], mProj);
      expect(b.status, b.stdout + b.stderr).toBe(0);
      const ws = findWorkspace(mProj);
      const entry = path.join(ws, 'dist', 'cli', 'esm', 'index.js');
      const initMsg = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } },
      }) + '\n';
      const rMcp = spawnSync(process.execPath, [entry, '--cli-mode', 'mcp', '--mcp-transport', 'stdio'], {
        cwd: ws,
        input: initMsg,
        encoding: 'utf8',
        timeout: 20_000,
      });
      const line = (rMcp.stdout || '').split('\n').find((l) => l.trim().startsWith('{'));
      expect(line, rMcp.stderr).toBeTruthy();
      expect(JSON.parse(line).result?.serverInfo?.version).toBe('0.1.0');
    } finally {
      fs.rmSync(mProj, { recursive: true, force: true });
    }

    // 2. Unversioned Bun flow A2A
    const aProj = mkTemp('fnet-650-rev7-a2a-');
    try {
      fs.mkdirSync(path.join(aProj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(aProj, 'fnet.yml'), `name: b650-rev7-a2a
features:
  runtime:
    type: bun
  cli:
    enabled: true
    a2a:
      enabled: true
`);
      fs.writeFileSync(path.join(aProj, 'src', 'index.yml'), `main:
  skill:
    description: test skill
  steps:
    - done:
        return: ok
`);
      const b = runCli(FNET_BIN, ['build'], aProj);
      expect(b.status, b.stdout + b.stderr).toBe(0);
      const ws = findWorkspace(aProj);
      const entry = path.join(ws, 'dist', 'cli', 'esm', 'index.js');
      const a2a = await new Promise((resolve, reject) => {
        const p = spawn(process.execPath, [entry, '--cli-mode', 'a2a', '--cli-port', '0', '--cli-host', '127.0.0.1'], {
          cwd: ws,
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
        const card = await (await fetch(`${a2a.base}/.well-known/agent-card.json`)).json();
        expect(card.version).toBe('0.1.0');
      } finally {
        await stopProc(a2a.p);
      }
    } finally {
      fs.rmSync(aProj, { recursive: true, force: true });
    }
  }, 180_000);

  test('copied folder refuses secrets and repo metadata (allows .env.example, explicit src, and ! exclusion)', () => {
    const proj = mkTemp('fnet-650-copy-secrets-');
    const unpackDir = mkTemp('fnet-650-copy-secrets-unpack-');
    try {
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.mkdirSync(path.join(proj, 'data', '.git'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'src', 'index.js'), 'export default () => ({ ok: true });\n');
      fs.writeFileSync(path.join(proj, 'data', 'ok.txt'), 'hello');
      fs.writeFileSync(path.join(proj, 'data', '.env.example'), 'FOO=bar');
      fs.writeFileSync(path.join(proj, 'data', '.env'), 'SECRET=1');
      fs.writeFileSync(path.join(proj, 'data', '.env.local'), 'SECRET=2');
      fs.writeFileSync(path.join(proj, 'data', 'npm.fnet'), 'token: secret');
      fs.writeFileSync(path.join(proj, 'data', '.npmrc'), '//reg/:_authToken=x');
      fs.writeFileSync(path.join(proj, 'data', '.git', 'HEAD'), 'ref: refs/heads/main\n');

      for (const [name, excludeRest] of [
        ['.env', ['!data/.env.local', '!data/npm.fnet', '!data/.npmrc', '!data/.git']],
        ['.env.local', ['!data/.env', '!data/npm.fnet', '!data/.npmrc', '!data/.git']],
        ['npm.fnet', ['!data/.env', '!data/.env.local', '!data/.npmrc', '!data/.git']],
        ['.npmrc', ['!data/.env', '!data/.env.local', '!data/npm.fnet', '!data/.git']],
        ['.git', ['!data/.env', '!data/.env.local', '!data/npm.fnet', '!data/.npmrc']],
      ]) {
        const srcList = ['./data', ...excludeRest].map((s) => `          - "${s}"`).join('\n');
        fs.writeFileSync(path.join(proj, 'fnode.yml'), `name: b650-sec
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
        - src:
${srcList}
          dest: .
targets:
  rel:
    type: binary
    enabled: true
    dryRun: true
`);
        const r = runCli(FNODE_BIN, ['deploy'], proj);
        expect(r.status).toBe(1);
        const out = r.stderr + r.stdout;
        expect(out).toContain(`data/${name}`);
        expect(out).toContain('!');
        // No bundled stack dump / duplicate message on user refusal.
        expect(out).not.toContain('Error during deployment for type "binary":');
        expect(out).not.toContain('// @bun');
        expect(out.split(`refuses 'data/${name}'`).length - 1).toBe(1);
      }

      // Excluding all blocked entries allows .env.example + ok.txt; explicit src ships .env by user choice.
      fs.writeFileSync(path.join(proj, 'fnode.yml'), `name: b650-sec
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
        - src:
            - ./data
            - "!data/.env"
            - "!data/.env.local"
            - "!data/npm.fnet"
            - "!data/.npmrc"
            - "!data/.git"
          dest: .
        - src: ./data/.env
          dest: ./explicit
targets:
  rel:
    type: binary
    enabled: true
    dryRun: true
`);
      const ok = runCli(FNODE_BIN, ['deploy'], proj);
      expect(ok.status, ok.stdout + ok.stderr).toBe(0);
      const ws = findWorkspace(proj);
      const outDir = path.join(ws, '.out', 'b650-sec-binary');
      const man = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
      unpackArchive(path.join(outDir, man.artifacts[0].archive), unpackDir);
      expect(fs.existsSync(path.join(unpackDir, 'data', 'ok.txt'))).toBe(true);
      expect(fs.existsSync(path.join(unpackDir, 'data', '.env.example'))).toBe(true);
      expect(fs.existsSync(path.join(unpackDir, 'data', '.env'))).toBe(false);
      expect(fs.existsSync(path.join(unpackDir, 'data', 'npm.fnet'))).toBe(false);
      expect(fs.existsSync(path.join(unpackDir, 'explicit', '.env'))).toBe(true);

      // Wildcard matches are not named by the user, so the same check applies.
      fs.writeFileSync(path.join(proj, 'fnode.yml'), `name: b650-sec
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
        - src: ./data/*
          dest: .
targets:
  rel:
    type: binary
    enabled: true
    dryRun: true
`);
      const globNoDot = runCli(FNODE_BIN, ['deploy'], proj);
      expect(globNoDot.status).toBe(1);
      expect(globNoDot.stderr + globNoDot.stdout).toContain('data/npm.fnet');

      fs.writeFileSync(path.join(proj, 'fnode.yml'), `name: b650-sec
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
        - src: ./data/*
          dot: true
          dest: .
targets:
  rel:
    type: binary
    enabled: true
    dryRun: true
`);
      const globDot = runCli(FNODE_BIN, ['deploy'], proj);
      expect(globDot.status).toBe(1);
      expect(globDot.stderr + globDot.stdout).toContain('data/.env');
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
      fs.rmSync(unpackDir, { recursive: true, force: true });
    }
  }, 180_000);

  test('ancestor symlink cycle in copied folder is refused cleanly naming the path', () => {
    const proj = mkTemp('fnet-650-copy-cycle-');
    try {
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.mkdirSync(path.join(proj, 'data'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'src', 'index.js'), 'export default () => ({ ok: true });\n');
      fs.symlinkSync('.', path.join(proj, 'data', 'self'));
      fs.writeFileSync(path.join(proj, 'fnode.yml'), `name: b650-cycle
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
        - src: ./data
          dest: .
targets:
  rel:
    type: binary
    enabled: true
    dryRun: true
`);
      const r = runCli(FNODE_BIN, ['deploy'], proj);
      expect(r.status).toBe(1);
      const out = r.stderr + r.stdout;
      expect(out).toContain('data/self');
      expect(out).toMatch(/cycle/i);
      expect(out).not.toContain('Error during deployment for type "binary":');
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  }, 120_000);

  test('#3003 #1 & #2 (Bun): page copy refuses .env, allows ! exclusion, serves in-project symlink 200, and refuses escaping symlink', async () => {
    const proj = mkTemp('fnet-3003-bun-page-copy-');
    const outside = mkTemp('fnet-3003-bun-outside-');
    try {
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.mkdirSync(path.join(proj, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'real.txt'), 'linked-inside-bun', 'utf8');
      fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside', 'utf8');
      fs.writeFileSync(path.join(proj, 'assets', '.env'), 'SECRET=1\n', 'utf8');
      fs.writeFileSync(path.join(proj, 'assets', 'ok.txt'), 'ok', 'utf8');
      fs.symlinkSync(path.join('..', 'real.txt'), path.join(proj, 'assets', 'link.txt'));
      fs.writeFileSync(path.join(proj, 'src', 'index.yml'), `main:\n  steps:\n    - done:\n        return: ok\napp:\n  steps:\n    - done:\n        return: ok\n`);

      // 1. .env inside page copy folder is refused at build time
      fs.writeFileSync(path.join(proj, 'fnet.yml'), `name: p3003-bun-page
version: 1.0.0
features:
  runtime:
    type: bun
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
      fs.writeFileSync(path.join(proj, 'fnet.yml'), `name: p3003-bun-page
version: 1.0.0
features:
  runtime:
    type: bun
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
targets:
  rel:
    type: binary
    enabled: true
    dryRun: true
`);
      const okDep = runCli(FNET_BIN, ['deploy'], proj);
      expect(okDep.status, okDep.stdout + okDep.stderr).toBe(0);
      const ws = findWorkspace(proj);
      const outDir = path.join(ws, '.out', 'p3003-bun-page-binary');
      const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
      const unpackDir = mkTemp('fnet-3003-bun-unpack-');
      try {
        unpackArchive(path.join(outDir, manifest.artifacts[0].archive), unpackDir);
        const exe = path.join(unpackDir, process.platform === 'win32' ? 'p3003-bun-page.exe' : 'p3003-bun-page');
        const srv = await startAppAndReadUrl(exe, unpackDir);
        try {
          const resLink = await fetch(`${srv.origin}/assets/link.txt`);
          expect(resLink.status).toBe(200);
          expect(await resLink.text()).toBe('linked-inside-bun');
          const resEnv = await fetch(`${srv.origin}/assets/.env`);
          expect(resEnv.status).toBe(404);
        } finally {
          await stopProc(srv.proc);
        }
      } finally {
        fs.rmSync(unpackDir, { recursive: true, force: true });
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
  }, 120_000);
});
