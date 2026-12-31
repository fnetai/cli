import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { compileBinary } from '../src/utils/fbin/compile.js';
import { buildMcpCompileConfig } from '../src/utils/fbin/mcp-shim.js';

const FBIN_BIN = path.resolve(import.meta.dir, '..', 'dist', 'fbin', 'index.js');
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

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

describe('#650 PR 1: --aot (X5-X8)', () => {
  test('X6: compileBinary refuses non-host target when aot: true, naming the target', async () => {
    const dir = mkTemp('fnet-650-aot-x6-');
    try {
      const entry = path.join(dir, 'index.js');
      fs.writeFileSync(entry, 'console.log("hi");\n');
      const nonHost = process.platform === 'linux' ? 'bun-darwin-arm64' : 'bun-linux-x64';
      await expect(
        compileBinary({ entry, outfile: path.join(dir, 'out'), targets: [nonHost], aot: true, trim: false })
      ).rejects.toThrow(nonHost);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('buildMcpCompileConfig forwards aot, autoloadDotenv, and define', () => {
    const cfg = buildMcpCompileConfig({
      entry: '/a/index.js',
      outfile: '/a/out',
      target: { host: true, os: 'darwin', name: 'bun-darwin-arm64' },
      aot: true,
      autoloadDotenv: true,
      define: { __FNET_VERSION__: '"2.0.0"' },
    });
    expect(cfg.compile.aot).toBe(true);
    expect(cfg.compile.autoloadDotenv).toBe(true);
    expect(cfg.define).toEqual({ __FNET_VERSION__: '"2.0.0"' });
  });

  test('X5 & X7: fbin compile --aot builds runnable binary, records aot: true, and keeps .env autoload', () => {
    const dir = mkTemp('fnet-650-aot-fbin-');
    try {
      fs.writeFileSync(path.join(dir, 'index.js'), 'console.log(process.env.AOT_DOTENV_KEY || "MISSING");\n');
      fs.writeFileSync(path.join(dir, '.env'), 'AOT_DOTENV_KEY=loaded-from-env\n');
      const exeExt = process.platform === 'win32' ? '.exe' : '';
      const out = path.join(dir, `aot-tool${exeExt}`);
      const res = runCli(FBIN_BIN, ['compile', './index.js', '-o', out, '--aot', '--no-trim', '-y'], dir);
      expect(res.status, res.stdout + res.stderr).toBe(0);

      const rec = JSON.parse(fs.readFileSync(`${out}.fbin.json`, 'utf8'));
      expect(rec.aot).toBe(true);
      expect(rec.sourcemap).toBe(false);
      expect(res.stderr + res.stdout).not.toMatch(/sourcemap.*no effect/i);

      const run = spawnSync(out, [], { cwd: dir, encoding: 'utf8' });
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout.trim()).toBe('loaded-from-env');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test('review #8: --aot with --no-trim preserves bunfig.toml autoload (unlike --trim)', () => {
    const buildDir = mkTemp('fnet-650-aot-bunfig-build-');
    const emptyRunDir = mkTemp('fnet-650-aot-bunfig-empty-');
    const badBunfigDir = mkTemp('fnet-650-aot-bunfig-bad-');
    try {
      fs.writeFileSync(path.join(buildDir, 'index.js'), 'console.log("ran");\n');
      fs.writeFileSync(path.join(badBunfigDir, 'bunfig.toml'), '[[[ invalid toml\n');

      const exeExt = process.platform === 'win32' ? '.exe' : '';
      const outNoTrim = path.join(buildDir, `aot-notrim${exeExt}`);
      const resNoTrim = runCli(FBIN_BIN, ['compile', './index.js', '-o', outNoTrim, '--aot', '--no-trim', '-y'], buildDir);
      expect(resNoTrim.status, resNoTrim.stdout + resNoTrim.stderr).toBe(0);
      expect(resNoTrim.stderr + resNoTrim.stdout).not.toMatch(/sourcemap.*no effect/i);

      const recNoTrim = JSON.parse(fs.readFileSync(`${outNoTrim}.fbin.json`, 'utf8'));
      expect(recNoTrim.sourcemap).toBe(false);
      expect(recNoTrim.autoload?.bunfig).toBe('on (preserved with --aot)');

      const cleanRun = spawnSync(outNoTrim, [], { cwd: emptyRunDir, encoding: 'utf8' });
      expect(cleanRun.status, cleanRun.stderr).toBe(0);
      expect(cleanRun.stdout.trim()).toBe('ran');

      const badRunNoTrim = spawnSync(outNoTrim, [], { cwd: badBunfigDir, encoding: 'utf8' });
      expect(badRunNoTrim.status).not.toBe(0);
      expect(badRunNoTrim.stderr + badRunNoTrim.stdout).toMatch(/bunfig\.toml/i);

      const outTrim = path.join(buildDir, `aot-trim${exeExt}`);
      const resTrim = runCli(FBIN_BIN, ['compile', './index.js', '-o', outTrim, '--aot', '-y'], buildDir);
      expect(resTrim.status, resTrim.stdout + resTrim.stderr).toBe(0);

      const recTrim = JSON.parse(fs.readFileSync(`${outTrim}.fbin.json`, 'utf8'));
      expect(recTrim.autoload?.bunfig).toBe('bun default with --trim (off)');

      const badRunTrim = spawnSync(outTrim, [], { cwd: badBunfigDir, encoding: 'utf8' });
      expect(badRunTrim.status, badRunTrim.stderr).toBe(0);
      expect(badRunTrim.stdout.trim()).toBe('ran');
    } finally {
      fs.rmSync(buildDir, { recursive: true, force: true });
      fs.rmSync(emptyRunDir, { recursive: true, force: true });
      fs.rmSync(badBunfigDir, { recursive: true, force: true });
    }
  }, 120_000);

  test('Bun MCP server compiled with features.cli.aot: true + binary version define answers initialize with bumped version', async () => {
    const proj = mkTemp('fnet-650-aot-mcp-');
    const unpackDir = mkTemp('fnet-650-aot-mcp-unpack-');
    try {
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'src', 'index.js'), 'export default async function ({ x = 1 } = {}) { return { doubled: x * 2 }; }\n');
      fs.writeFileSync(path.join(proj, 'fnode.yml'), `name: b650-aot-mcp
version: 1.0.0
features:
  runtime:
    type: bun
  cli:
    enabled: true
    aot: true
    trim: false
    mcp:
      enabled: true
targets:
  rel:
    type: binary
    enabled: true
    version: 5.0.0
`);
      const dep = runCli(FNODE_BIN, ['deploy'], proj);
      expect(dep.status, dep.stdout + dep.stderr).toBe(0);

      const ws = path.join(proj, '.workspace', fs.readdirSync(path.join(proj, '.workspace'))[0]);
      const outDir = path.join(ws, '.out', 'b650-aot-mcp-binary');
      const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
      expect(manifest.aot).toBe(true);
      expect(manifest.version).toBe('5.0.1');

      const archivePath = path.join(outDir, manifest.artifacts[0].archive);
      const untar = archivePath.endsWith('.zip')
        ? spawnSync('tar', ['-xf', archivePath, '-C', unpackDir], { encoding: 'utf8' })
        : spawnSync('tar', ['-xzf', archivePath, '-C', unpackDir], { encoding: 'utf8' });
      expect(untar.status, untar.stderr).toBe(0);
      const exe = path.join(unpackDir, process.platform === 'win32' ? 'b650-aot-mcp.exe' : 'b650-aot-mcp');

      const initMsg = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } },
      }) + '\n';
      const r = spawnSync(exe, ['--cli-mode', 'mcp', '--mcp-transport', 'stdio'], {
        cwd: unpackDir,
        input: initMsg,
        encoding: 'utf8',
        timeout: 20_000,
      });
      const firstLine = (r.stdout || '').split('\n').find((l) => l.trim().startsWith('{'));
      expect(firstLine, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`).toBeTruthy();
      const parsed = JSON.parse(firstLine);
      expect(parsed.result?.serverInfo?.version).toBe('5.0.1');
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
      fs.rmSync(unpackDir, { recursive: true, force: true });
    }
  }, 180_000);

  test('fnet window:compile forwards features.cli.aot only in the compile path', () => {
    const winIndexSrc = fs.readFileSync(path.resolve(import.meta.dir, '..', 'src', 'builder', 'common', 'window', 'index.js'), 'utf8');
    const devStart = winIndexSrc.indexOf('if (!compile)');
    const compileStart = winIndexSrc.indexOf('const triple = await getHostTargetTriple();');
    expect(devStart).toBeGreaterThan(-1);
    expect(compileStart).toBeGreaterThan(devStart);
    expect(winIndexSrc.slice(devStart, compileStart)).not.toContain('aot');
    expect(winIndexSrc.slice(compileStart)).toContain('const aot = parsed?.features?.cli?.aot === true;');
    expect(winIndexSrc.slice(compileStart)).toContain('aot,');

    const winRunSrc = fs.readFileSync(path.resolve(import.meta.dir, '..', 'src', 'builder', 'common', 'window', 'run.js'), 'utf8');
    expect(winRunSrc).toContain('aot: aot === true');
  });

  test.skipIf(process.platform === 'win32')('Bun flow compiled with aot: true serves app page and ends shell process tree on SIGTERM and SIGINT', async () => {
    const proj = mkTemp('fnet-650-aot-tree-');
    try {
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'fnet.yml'), `name: b650-aot-tree
version: 1.0.0
features:
  runtime:
    type: bun
  cli:
    enabled: true
    aot: true
    trim: false
    app:
      enabled: true
`);
      const pidFile1 = path.join(proj, 'kid1.pid');
      const pidFile2 = path.join(proj, 'kid2.pid');
      fs.writeFileSync(path.join(proj, 'src', 'index.yml'), `main:
  steps:
    - hold:
        shell: "sleep 60 & echo $! > ${pidFile1}; sleep 60 & echo $! > ${pidFile2}; wait"
app:
  steps:
    - p:
        call: api:ping
ping:
  steps:
    - done:
        return: pong
`);
      const build = runCli(FNET_BIN, ['build', '--mode', 'build'], proj);
      expect(build.status, build.stdout + build.stderr).toBe(0);
      const comp = runCli(FNET_BIN, ['cli:compile'], proj);
      expect(comp.status, comp.stdout + comp.stderr).toBe(0);

      const ws = path.join(proj, '.workspace', fs.readdirSync(path.join(proj, '.workspace'))[0]);
      const exe = path.join(ws, '.bin', 'b650-aot-tree');
      expect(fs.existsSync(exe)).toBe(true);

      // App page check
      const srv = await new Promise((resolve, reject) => {
        const p = spawn(exe, ['--cli-mode', 'app', '--cli-port', '0'], { cwd: ws, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        let err = '';
        const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} reject(new Error(out + err)); }, 15_000);
        p.stdout.on('data', (d) => {
          out += d.toString();
          const m = /App ready at (http:\/\/127\.0\.0\.1:\d+\/)/.exec(out);
          if (m) { clearTimeout(t); resolve({ p, url: m[1], origin: m[1].replace(/\/$/, '') }); }
        });
        p.stderr.on('data', (d) => { err += d.toString(); });
      });
      try {
        const api = await fetch(`${srv.origin}/api/ping`, {
          method: 'POST',
          headers: { origin: srv.origin, 'content-type': 'application/json' },
          body: '{}',
        });
        expect(api.status).toBe(200);
        expect(await api.json()).toBe('pong');
      } finally {
        srv.p.kill('SIGTERM');
        await new Promise((r) => srv.p.once('exit', r));
      }

      // Process tree (two children) ended by SIGTERM and SIGINT
      for (const sig of ['SIGTERM', 'SIGINT']) {
        fs.rmSync(pidFile1, { force: true });
        fs.rmSync(pidFile2, { force: true });
        const p = spawn(exe, [], { cwd: ws, stdio: ['ignore', 'pipe', 'pipe'] });
        const kidPids = [];
        for (let i = 0; i < 60; i++) {
          if (fs.existsSync(pidFile1) && fs.existsSync(pidFile2)) {
            const v1 = Number(fs.readFileSync(pidFile1, 'utf8').trim());
            const v2 = Number(fs.readFileSync(pidFile2, 'utf8').trim());
            if (v1 > 0 && v2 > 0) { kidPids.push(v1, v2); break; }
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        expect(kidPids.length).toBe(2);
        for (const kidPid of kidPids) expect(isPidAlive(kidPid)).toBe(true);
        p.kill(sig);
        await new Promise((r) => p.once('exit', r));
        for (const kidPid of kidPids) {
          let alive = true;
          for (let i = 0; i < 40; i++) {
            if (!isPidAlive(kidPid)) { alive = false; break; }
            await new Promise((r) => setTimeout(r, 100));
          }
          expect(alive, `child ${kidPid} survived ${sig}`).toBe(false);
        }
      }
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  }, 180_000);

  test('type: binary honors params.aot: false opt-out and names it on cross-target AOT refusal', () => {
    const proj = mkTemp('fnet-650-aot-optout-');
    try {
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'src', 'index.js'), 'export default async function () { return { ok: true }; }\n');
      const nonHost = process.platform === 'linux' ? 'darwin-arm64' : 'linux-x64';
      fs.writeFileSync(path.join(proj, 'fnode.yml'), `name: b650-aot-optout
version: 1.0.0
features:
  runtime:
    type: bun
  cli:
    enabled: true
    aot: true
    trim: false
targets:
  rel:
    type: binary
    enabled: true
    dryRun: true
    params:
      targets:
        - ${nonHost}
`);
      const refused = runCli(FNODE_BIN, ['deploy'], proj);
      expect(refused.status).toBe(1);
      expect(refused.stderr + refused.stdout).toContain('params.aot: false');

      fs.writeFileSync(path.join(proj, 'fnode.yml'), `name: b650-aot-optout
version: 1.0.0
features:
  runtime:
    type: bun
  cli:
    enabled: true
    aot: true
    trim: false
targets:
  rel:
    type: binary
    enabled: true
    dryRun: true
    params:
      aot: false
      targets:
        - ${nonHost}
`);
      const ok = runCli(FNODE_BIN, ['deploy'], proj);
      expect(ok.status, ok.stdout + ok.stderr).toBe(0);
      const ws = path.join(proj, '.workspace', fs.readdirSync(path.join(proj, '.workspace'))[0]);
      const man = JSON.parse(fs.readFileSync(path.join(ws, '.out', 'b650-aot-optout-binary', 'manifest.json'), 'utf8'));
      expect(man.aot).toBeUndefined();
      expect(man.profile).toBe('bun');
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  }, 180_000);
});
