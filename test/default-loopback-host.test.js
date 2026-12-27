import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import nunjucks from 'nunjucks';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';
import { buildDockerView } from '../src/builder/common/views/docker.js';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(REPO_ROOT, 'src', 'fnode-cli', 'index.js');
const FNET_CLI = path.join(REPO_ROOT, 'src', 'fnet-cli', 'index.js');
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;
const NOTICE = 'listening on all interfaces; use --cli-host 127.0.0.1 or cli.host to restrict';

const tempDirs = [];
function makeTempDir(prefix, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

const CLEANUP_TIMEOUT_MS = 180_000;
afterAll(() => {
  for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
}, CLEANUP_TIMEOUT_MS);

function startServer(cmd, args, { cwd, env, readyRegex, timeoutMs = 10000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let exitCode = null;
    const onDone = () => {
      if (!settled) return;
      // noop
    };
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill('SIGKILL');
        reject(new Error(`Timed out waiting for startup (${cmd} ${args.join(' ')}). stdout=${stdout} stderr=${stderr}`));
      }
    }, timeoutMs);

    const checkReady = () => {
      const m = stdout.match(readyRegex);
      if (m && !settled) {
        settled = true;
        clearTimeout(timer);
        const port = Number(m[1]);
        // Give stderr a brief tick to flush any startup notice emitted right after stdout.
        setTimeout(() => {
          const stop = () => new Promise((res) => {
            if (exitCode !== null) return res({ stdout, stderr });
            child.once('exit', () => res({ stdout, stderr }));
            child.kill('SIGTERM');
            setTimeout(() => {
              if (exitCode === null) child.kill('SIGKILL');
            }, 2000).unref?.();
          });
          resolve({ port, stop, getLogs: () => ({ stdout, stderr }) });
        }, 120);
      }
    };

    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
      checkReady();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
    });
    child.on('exit', (code) => {
      exitCode = code;
      onDone();
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Server exited early (${code}): stdout=${stdout} stderr=${stderr}`));
      }
    });
  });
}

function rawHttpRequest({ port, path: reqPath, method = 'POST', headers = {}, body = '{}' }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method, headers }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c.toString('utf8'); });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('#288: loopback default on create, all-interface stderr notice, and docker --cli-host 0.0.0.0', () => {
  test('fnode create (bun, rust) and fnet create (bun) write s::cli.host: 127.0.0.1', () => {
    const parent = makeTempDir('fnet-288-create-');

    const rBun = spawnSync(process.execPath, [FNODE_CLI, 'create', '--name', 'bun-new', '--runtime', 'bun', '--no-build', '--no-git'], { cwd: parent, encoding: 'utf8' });
    expect(rBun.status).toBe(0);
    expect(fs.readFileSync(path.join(parent, 'bun-new', 'fnode.yml'), 'utf8')).toContain('s::cli.host: 127.0.0.1');

    const rRust = spawnSync(process.execPath, [FNODE_CLI, 'create', '--name', 'rust-new', '--runtime', 'rust', '--no-build', '--no-git'], { cwd: parent, encoding: 'utf8' });
    expect(rRust.status).toBe(0);
    expect(fs.readFileSync(path.join(parent, 'rust-new', 'fnode.yml'), 'utf8')).toContain('s::cli.host: 127.0.0.1');

    const rFlow = spawnSync(process.execPath, [FNET_CLI, 'create', '--name', 'flow-new', '--runtime', 'bun', '--no-build', '--no-git'], { cwd: parent, encoding: 'utf8' });
    expect(rFlow.status).toBe(0);
    expect(fs.readFileSync(path.join(parent, 'flow-new', 'fnet.yml'), 'utf8')).toContain('s::cli.host: 127.0.0.1');
  }, 60_000);

  test('docker deploy dryRun keeps Dockerfile identical without cli.host, emits ENV <BIN>_HOST=0.0.0.0 with cli.host, and keeps default-mode Core clean', async () => {
    // 1. All 4 variants emit no host ENV and keep CMD unchanged when cli.host is unset, and emit ENV <BIN>_HOST=0.0.0.0 when cli.host is set
    for (const variant of ['docker', 'gcloud', 'podman', 'aws']) {
      const tplPath = path.join(REPO_ROOT, 'template', 'deploy', 'to-docker', variant, 'Dockerfile.njk');
      const raw = fs.readFileSync(tplPath, 'utf8');
      const baseAtom = { doc: { features: { cli: { enabled: true } } } };
      const baseCtx = {
        params: { image_base: 'node:22-alpine', scripts: {} },
        config: { scripts: {} },
        atom: baseAtom,
        dockerView: buildDockerView(baseAtom),
      };
      const renderedNoHost = nunjucks.renderString(raw, baseCtx);
      expect(renderedNoHost).toContain('CMD ["npm", "run", "cli" ]');
      expect(renderedNoHost).not.toContain('_HOST=');
      expect(renderedNoHost).not.toContain('--cli-host');

      // When stripped of the conditional block, the template produces the exact same bytes as no-host render
      const mainEquivalent = raw.replace(
        /\{% if dockerView\.bindAllHostEnv %\}[\s\S]*?\{% endif %\}/,
        ''
      );
      expect(renderedNoHost).toBe(nunjucks.renderString(mainEquivalent, baseCtx));

      const withHostAtom = { doc: { features: { cli: { enabled: true, host: '127.0.0.1', serves: { host_env: 'MY_APP_HOST', port_env: 'MY_APP_PORT' } } } } };
      const renderedWithHost = nunjucks.renderString(raw, {
        params: { image_base: 'node:22-alpine', scripts: {} },
        config: { scripts: {} },
        atom: withHostAtom,
        dockerView: buildDockerView(withHostAtom),
      });
      expect(renderedWithHost).toContain('ENV MY_APP_HOST=0.0.0.0');
      expect(renderedWithHost).toContain('CMD ["npm", "run", "cli" ]');
      expect(renderedWithHost).not.toContain('--cli-host');
    }

    // 2. Real fnode deploy --ftag docker (dryRun: true) WITHOUT cli.host -> Dockerfile identical to main, version not bumped
    const legacyDir = makeTempDir('fnet-288-docker-legacy-', {
      'fnode.yml': `name: dock-legacy
features:
  s::runtime.type: bun
  app: false
`,
      'fnet/targets.yaml': `docker-img:
  type: docker
  enabled: true
  dryRun: true
  version: "0.1.0"
  params:
    name: dock-legacy
`,
      'src/index.js': 'export default async (args = {}) => ({ ok: true, args });\n',
    });
    const dLegacy = spawnSync(process.execPath, [FNODE_CLI, 'deploy'], { cwd: legacyDir, encoding: 'utf8' });
    if (dLegacy.status !== 0) throw new Error(`docker legacy deploy failed:\n${dLegacy.stdout}\n${dLegacy.stderr}`);
    const legacyDockerfile = fs.readFileSync(path.join(legacyDir, '.workspace', 'bun', '.out', 'dock-legacy', 'Dockerfile'), 'utf8');
    expect(legacyDockerfile).not.toContain('DOCK_LEGACY_HOST');
    expect(legacyDockerfile).toContain('CMD ["npm", "run", "cli" ]');
    expect(fs.readFileSync(path.join(legacyDir, 'fnet', 'targets.yaml'), 'utf8')).toContain('version: "0.1.0"');

    // 3. Real fnode deploy (dryRun: true) WITH cli.host: 127.0.0.1 -> Dockerfile has ENV DOCK_NEW_HOST=0.0.0.0, CMD unchanged
    const newDir = makeTempDir('fnet-288-docker-new-', {
      'fnode.yml': `name: dock-new
features:
  s::runtime.type: bun
  s::cli.host: 127.0.0.1
  app: false
input:
  type: object
  additionalProperties: false
  properties:
    name:
      type: string
`,
      'fnet/targets.yaml': `docker-img:
  type: docker
  enabled: true
  dryRun: true
  version: "0.1.0"
  params:
    name: dock-new
`,
      'src/index.js': 'export default async (args = {}) => JSON.stringify({ keys: Object.keys(args), args });\n',
    });
    const dNew = spawnSync(process.execPath, [FNODE_CLI, 'deploy'], { cwd: newDir, encoding: 'utf8' });
    if (dNew.status !== 0) throw new Error(`docker new deploy failed:\n${dNew.stdout}\n${dNew.stderr}`);
    const newDockerfile = fs.readFileSync(path.join(newDir, '.workspace', 'bun', '.out', 'dock-new', 'Dockerfile'), 'utf8');
    expect(newDockerfile).toContain('ENV DOCK_NEW_HOST=0.0.0.0');
    expect(newDockerfile).toContain('CMD ["npm", "run", "cli" ]');
    expect(newDockerfile).not.toContain('--cli-host');
    expect(fs.readFileSync(path.join(newDir, 'fnet', 'targets.yaml'), 'utf8')).toContain('version: "0.1.0"');

    // 4. Default mode with DOCK_NEW_HOST=0.0.0.0 in env + additionalProperties: false -> Core receives NO cli-host key and passes validation
    const cliEntry = path.join(newDir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');
    const rDefault = spawnSync(process.execPath, [cliEntry, '--name', 'Ada'], {
      cwd: newDir,
      encoding: 'utf8',
      env: { ...process.env, DOCK_NEW_HOST: '0.0.0.0' },
    });
    expect(rDefault.status).toBe(0);
    const out = JSON.parse(rDefault.stdout.trim());
    expect(out.args).toEqual({ name: 'Ada' });
    expect(out.keys).not.toContain('cli-host');
    expect(out.keys).not.toContain('cli_host');
  }, 60000);

  test('fnet flow project with cli.host: 127.0.0.1 reads <BIN>_HOST env override identically', async () => {
    const dir = makeTempDir('fnet-288-flow-host-', {
      'fnet.yml': `name: flow-host-test
flows: g::file://./src/index.yml
features:
  s::runtime.type: bun
  s::cli.host: 127.0.0.1
  app: false
  cli:
    mcp:
      enabled: true
`,
      'src/index.yml': `main:
  steps:
    - done:
        return:
          ok: true
`,
    });
    const build = spawnSync(process.execPath, [FNET_CLI, 'build'], { cwd: dir, encoding: 'utf8' });
    if (build.status !== 0) throw new Error(`fnet build failed:\n${build.stdout}\n${build.stderr}`);
    const cliEntry = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');

    // Default uses cli.host: 127.0.0.1 silently
    const srvLo = await startServer(process.execPath, [cliEntry, '--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-port', '0'], {
      cwd: dir,
      readyRegex: /Listening on 127\.0\.0\.1:(\d+)/,
    });
    const logsLo = await srvLo.stop();
    expect(logsLo.stderr).not.toContain(NOTICE);

    // FLOW_HOST_TEST_HOST=0.0.0.0 overrides cli.host: 127.0.0.1 silently
    const srvEnv = await startServer(process.execPath, [cliEntry, '--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-port', '0'], {
      cwd: dir,
      env: { FLOW_HOST_TEST_HOST: '0.0.0.0' },
      readyRegex: /Listening on 0\.0\.0\.0:(\d+)/,
    });
    const logsEnv = await srvEnv.stop();
    expect(logsEnv.stderr).not.toContain(NOTICE);
  }, 60000);

  test('Bun existing project without cli.host prints one stderr notice across http, webhook, websocket, and mcp http; silent when host is set', async () => {
    const dir = makeTempDir('fnet-288-bun-legacy-', {
      'fnode.yml': `name: bun-legacy-srv
features:
  s::runtime.type: bun
  app: false
  cli:
    http:
      enabled: true
    webhook:
      enabled: true
    websocket:
      enabled: true
    mcp:
      enabled: true
`,
      'src/index.js': 'export default async (args = {}) => ({ ok: true, args });\n',
    });

    const build = spawnSync(process.execPath, [FNODE_CLI, 'build'], { cwd: dir, encoding: 'utf8' });
    expect(build.status).toBe(0);
    const cliEntry = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');

    const modes = [
      { args: ['--cli-mode', 'http', '--cli-port', '0'], ready: /HTTP server started on port (\d+)/ },
      { args: ['--cli-mode', 'webhook', '--cli-port', '0'], ready: /Webhook server started on port (\d+)/ },
      { args: ['--cli-mode', 'websocket', '--cli-port', '0', '--ws-heartbeat', '0'], ready: /WebSocket server started on port (\d+)/ },
      { args: ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-port', '0'], ready: /Listening on [^:]+:(\d+)/ },
    ];

    for (const m of modes) {
      // Without host: prints exact single-line notice on stderr
      const srvAll = await startServer(process.execPath, [cliEntry, ...m.args], { cwd: dir, readyRegex: m.ready });
      const logsAll = await srvAll.stop();
      expect(logsAll.stderr.trim()).toBe(NOTICE);

      // With explicit --cli-host 127.0.0.1: silent stderr
      const srvLo = await startServer(process.execPath, [cliEntry, ...m.args, '--cli-host', '127.0.0.1'], { cwd: dir, readyRegex: m.ready });
      const logsLo = await srvLo.stop();
      expect(logsLo.stderr).not.toContain(NOTICE);

      // With explicit --cli-host 0.0.0.0 (e.g. container): silent stderr
      const srvZero = await startServer(process.execPath, [cliEntry, ...m.args, '--cli-host', '0.0.0.0'], { cwd: dir, readyRegex: m.ready });
      const logsZero = await srvZero.stop();
      expect(logsZero.stderr).not.toContain(NOTICE);
    }
  }, 60000);

  test('Bun new project with cli.host: 127.0.0.1 binds loopback silently and enables MCP Host guard by default', async () => {
    const dir = makeTempDir('fnet-288-bun-loopback-', {
      'fnode.yml': `name: bun-lo-srv
features:
  s::runtime.type: bun
  s::cli.host: 127.0.0.1
  app: false
  cli:
    http:
      enabled: true
    mcp:
      enabled: true
`,
      'src/index.js': 'export default async (args = {}) => ({ ok: true, args });\n',
    });

    const build = spawnSync(process.execPath, [FNODE_CLI, 'build'], { cwd: dir, encoding: 'utf8' });
    expect(build.status).toBe(0);
    const cliEntry = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');

    // HTTP mode: no stderr notice
    const srvHttp = await startServer(process.execPath, [cliEntry, '--cli-mode', 'http', '--cli-port', '0'], {
      cwd: dir,
      readyRegex: /HTTP server started on port (\d+)/,
    });
    const logsHttp = await srvHttp.stop();
    expect(logsHttp.stderr).not.toContain(NOTICE);

    // MCP HTTP mode: binds 127.0.0.1, no stderr notice, DNS-rebinding Host guard rejects evil.example with 403
    const srvMcp = await startServer(process.execPath, [cliEntry, '--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-port', '0'], {
      cwd: dir,
      readyRegex: /Listening on 127\.0\.0\.1:(\d+)/,
    });
    const res = await rawHttpRequest({
      port: srvMcp.port,
      path: '/mcp',
      headers: {
        Host: 'evil.example',
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
    });
    const logsMcp = await srvMcp.stop();
    expect(res.status).toBe(403);
    expect(logsMcp.stderr).not.toContain(NOTICE);
  }, 60000);

  test.if(HAS_CARGO)('Rust servers print stderr notice only when no host is set, and cli.host: 127.0.0.1 protects MCP HTTP by default', async () => {
    const cargoTarget = resolveTestCargoTargetDir('fnet-288-rust-target-');
    if (cargoTarget.owned) tempDirs.push(cargoTarget.dir);
    const cargoEnv = { ...process.env, CARGO_TARGET_DIR: cargoTarget.dir };

    // 1. Legacy Rust node (no cli.host) with http + webhook + websocket + mcp
    const legacyDir = makeTempDir('fnet-288-rust-legacy-', {
      'fnode.yml': `name: rust-legacy-srv
features:
  s::runtime.type: rust
  cli:
    http:
      enabled: true
    webhook:
      enabled: true
    websocket:
      enabled: true
    mcp:
      enabled: true
`,
      'src/index.rs': `use serde_json::Value;
pub fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    Ok(input)
}
`,
    });

    const buildLegacy = spawnSync(process.execPath, [FNODE_CLI, 'build', '--dev'], { cwd: legacyDir, env: cargoEnv, encoding: 'utf8' });
    if (buildLegacy.status !== 0) throw new Error(`Rust legacy build failed:\n${buildLegacy.stdout}\n${buildLegacy.stderr}`);
    const binExt = process.platform === 'win32' ? '.exe' : '';
    const legacyBin = path.join(legacyDir, '.workspace', 'rust', '.bin', `rust-legacy-srv${binExt}`);

    const modes = [
      { args: ['--cli-mode', 'http', '--cli-port', '0'], ready: /HTTP server started on port (\d+)/ },
      { args: ['--cli-mode', 'webhook', '--cli-port', '0'], ready: /Webhook server started on port (\d+)/ },
      { args: ['--cli-mode', 'websocket', '--cli-port', '0', '--ws-heartbeat', '0'], ready: /WebSocket server started on port (\d+)/ },
      { args: ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-port', '0'], ready: /Listening on [^:]+:(\d+)/ },
    ];

    for (const m of modes) {
      const srvAll = await startServer(legacyBin, m.args, { cwd: legacyDir, readyRegex: m.ready });
      const logsAll = await srvAll.stop();
      expect(logsAll.stderr.trim()).toBe(NOTICE);

      const srvLo = await startServer(legacyBin, [...m.args, '--cli-host', '127.0.0.1'], { cwd: legacyDir, readyRegex: m.ready });
      const logsLo = await srvLo.stop();
      expect(logsLo.stderr).not.toContain(NOTICE);

      const srvZero = await startServer(legacyBin, [...m.args, '--cli-host', '0.0.0.0'], { cwd: legacyDir, readyRegex: m.ready });
      const logsZero = await srvZero.stop();
      expect(logsZero.stderr).not.toContain(NOTICE);
    }

    // 2. New Rust node with s::cli.host: 127.0.0.1
    const loDir = makeTempDir('fnet-288-rust-lo-', {
      'fnode.yml': `name: rust-lo-srv
features:
  s::runtime.type: rust
  s::cli.host: 127.0.0.1
  cli:
    mcp:
      enabled: true
`,
      'src/index.rs': `use serde_json::Value;
pub fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    Ok(input)
}
`,
    });
    const buildLo = spawnSync(process.execPath, [FNODE_CLI, 'build', '--dev'], { cwd: loDir, env: cargoEnv, encoding: 'utf8' });
    if (buildLo.status !== 0) throw new Error(`Rust loopback build failed:\n${buildLo.stdout}\n${buildLo.stderr}`);
    const loBin = path.join(loDir, '.workspace', 'rust', '.bin', `rust-lo-srv${binExt}`);

    const srvMcp = await startServer(loBin, ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-port', '0'], {
      cwd: loDir,
      readyRegex: /Listening on 127\.0\.0\.1:(\d+)/,
    });
    const res = await rawHttpRequest({
      port: srvMcp.port,
      path: '/mcp',
      headers: {
        Host: 'evil.example',
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
    });
    const logsMcp = await srvMcp.stop();
    expect(res.status).toBe(403);
    expect(logsMcp.stderr).not.toContain(NOTICE);
  }, 180000);
});
