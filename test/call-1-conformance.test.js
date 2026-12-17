import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runCall1Conformance } from './fixtures/call-1-conformance.js';
import { compileBinary, readCompileRecord } from '../src/utils/fbin/compile.js';
import { installBinary } from '../src/utils/fbin/install.js';
import { compilePythonLauncher } from '../src/builder/runtimes/python/api/compile-launcher.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const BUN_INSTALL_CACHE_DIR =
  process.env.BUN_INSTALL_CACHE_DIR || path.join(os.homedir(), '.bun', 'install', 'cache');

const TMP_DIRS = [];
function makeTempDir(prefix, files = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

afterAll(() => {
  for (const d of TMP_DIRS) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe('call/1 protocol conformance: Bun node, Bun flow, #286 stdout diversion & fbin records (#317)', () => {
  test('Bun node passes full call/1 conformance suite and records protocols: ["call/1"] via fnode install', () => {
    const dir = makeTempDir('fnet-call1-bun-node-', {
      'fnode.yml': `name: call1-bun-node
input:
  type: object
  properties:
    mode: { type: string }
    name: { type: string }
    count: { type: integer }
secrets:
  api_key:
    description: API key for conformance tests
features:
  s::runtime.type: bun
`,
      'src/index.js': `export default async function ({ mode = 'echo', name = 'world', count = 0 } = {}, ctx) {
  if (mode === 'echo') return { ok: true, name, count };
  if (mode === 'null_result') return undefined;
  if (mode === 'non_finite') return { n: NaN, inf: Infinity, ninf: -Infinity, arr: [NaN] };
  if (mode === 'noisy') {
    console.log('CORE_STDOUT_NOISE');
    process.stdout.write('RAW_STDOUT_NOISE\\n');
    return { ok: true, name };
  }
  if (mode === 'deep_output') {
    let cur = 'leaf';
    for (let i = 0; i < 150; i += 1) cur = { d: cur };
    return cur;
  }
  if (mode === 'secret_ok') {
    const val = await ctx.secret('api_key');
    return { ok: true, tail: val.slice(-4) };
  }
  if (mode === 'plain_err') {
    throw new Error('plain boom');
  }
  if (mode === 'flow_err') {
    const err = new Error('no matcha');
    err.name = 'item.unknown';
    err.code = 'NOT_ON_MENU';
    err.status = 404;
    throw err;
  }
  if (mode === 'secret_err') {
    const val = await ctx.secret('api_key');
    const err = new Error(\`leaked \${val}\`);
    err.name = \`bad.\${val}\`;
    err.code = \`CODE_\${val}\`;
    err.status = 403;
    throw err;
  }
  if (mode === 'fault') {
    const val = await ctx.secret('api_key');
    throw new TypeError(\`fault \${val}\`);
  }
  return { ok: true, name, count };
}
`,
    });

    const fakeHome = makeTempDir('fnet-call1-bun-home-');
    const buildEnv = { ...process.env, NO_COLOR: '1', BUN_INSTALL_CACHE_DIR, HOME: fakeHome };
    const rBuild = spawnSync('bun', [FNODE_CLI, 'build'], { cwd: dir, env: buildEnv, encoding: 'utf8', timeout: 120_000 });
    if (rBuild.status !== 0) {
      throw new Error(`Bun node build failed:\n${rBuild.stdout}\n${rBuild.stderr}`);
    }

    // Install via fnode install -> writes .fbin.json & binaries.json with protocols: ["call/1"]
    const rInstall = spawnSync('bun', [FNODE_CLI, 'install', '--yes'], { cwd: dir, env: buildEnv, encoding: 'utf8', timeout: 120_000 });
    if (rInstall.status !== 0) {
      throw new Error(`Bun node install failed:\n${rInstall.stdout}\n${rInstall.stderr}`);
    }

    const regPath = path.join(fakeHome, '.fnet', 'metadata', 'binaries.json');
    const reg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    const entry = Object.values(reg.binaries)[0];
    expect(entry.protocols).toEqual(['call/1']);
    expect(entry.runtime).toBe('bun');
    expect(fs.existsSync(entry.path)).toBe(true);

    // Run full shared conformance suite against the compiled & installed binary
    runCall1Conformance({
      runtime: 'bun',
      bin: entry.path,
      cwd: dir,
      baseEnv: { HOME: fakeHome },
    });
  }, 180_000);

  test('Bun flow passes full call/1 conformance suite and records protocols: ["call/1"] via fnet install', () => {
    const dir = makeTempDir('fnet-call1-bun-flow-', {
      'fnet.yml': `name: call1-bun-flow
input:
  type: object
  properties:
    mode: { type: string }
    name: { type: string }
    count: { type: integer }
secrets:
  api_key:
    description: API key for flow conformance tests
features:
  s::runtime.type: bun
`,
      'fnet/flows.yaml': `main:
  params:
    - mode
    - name
    - count
  steps:
    - run_core:
        call: handler
        args:
          mode: v::mode
          name: v::name
          count: v::count
          readSecret: e::() => engine.secret('api_key')
        result: out
    - done:
        return: v::out
`,
      'src/handler.js': `export default async function ({ mode = 'echo', name = 'world', count = 0, readSecret } = {}) {
  if (mode === 'echo') return { ok: true, name, count };
  if (mode === 'null_result') return undefined;
  if (mode === 'non_finite') return { n: NaN, inf: Infinity, ninf: -Infinity, arr: [NaN] };
  if (mode === 'noisy') {
    console.log('CORE_STDOUT_NOISE');
    process.stdout.write('RAW_STDOUT_NOISE\\n');
    return { ok: true, name };
  }
  if (mode === 'deep_output') {
    let cur = 'leaf';
    for (let i = 0; i < 150; i += 1) cur = { d: cur };
    return cur;
  }
  if (mode === 'secret_ok') {
    const val = await readSecret();
    return { ok: true, tail: val.slice(-4) };
  }
  if (mode === 'plain_err') {
    throw new Error('plain boom');
  }
  if (mode === 'flow_err') {
    const err = new Error('no matcha');
    err.name = 'item.unknown';
    err.code = 'NOT_ON_MENU';
    err.status = 404;
    throw err;
  }
  if (mode === 'secret_err') {
    const val = await readSecret();
    const err = new Error(\`leaked \${val}\`);
    err.name = \`bad.\${val}\`;
    err.code = \`CODE_\${val}\`;
    err.status = 403;
    throw err;
  }
  if (mode === 'fault') {
    const val = await readSecret();
    throw new TypeError(\`fault \${val}\`);
  }
  return { ok: true, name, count };
}
`,
    });

    const fakeHome = makeTempDir('fnet-call1-flow-home-');
    const buildEnv = { ...process.env, NO_COLOR: '1', BUN_INSTALL_CACHE_DIR, HOME: fakeHome };
    const rBuild = spawnSync('bun', [FNET_CLI, 'build'], { cwd: dir, env: buildEnv, encoding: 'utf8', timeout: 120_000 });
    if (rBuild.status !== 0) {
      throw new Error(`Bun flow build failed:\n${rBuild.stdout}\n${rBuild.stderr}`);
    }

    const rInstall = spawnSync('bun', [FNET_CLI, 'install', '--yes'], { cwd: dir, env: buildEnv, encoding: 'utf8', timeout: 120_000 });
    if (rInstall.status !== 0) {
      throw new Error(`Bun flow install failed:\n${rInstall.stdout}\n${rInstall.stderr}`);
    }

    const regPath = path.join(fakeHome, '.fnet', 'metadata', 'binaries.json');
    const reg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    const entry = Object.values(reg.binaries)[0];
    expect(entry.protocols).toEqual(['call/1']);
    expect(entry.runtime).toBe('bun');
    expect(fs.existsSync(entry.path)).toBe(true);

    // Run full conformance suite against the compiled & installed Bun flow binary
    runCall1Conformance({
      runtime: 'bun-flow',
      bin: entry.path,
      cwd: dir,
      baseEnv: { HOME: fakeHome },
    });
  }, 180_000);

  test('#286: Bun MCP stdio diverts direct process.stdout.write AND console.log to stderr', () => {
    const dir = makeTempDir('fnet-bun-286-mcp-', {
      'fnode.yml': `name: bun-mcp-286
features:
  s::runtime.type: bun
  cli:
    mcp:
      enabled: true
`,
      'src/index.js': `export default async function ({ name = 'world' } = {}) {
  console.log('MCP_CONSOLE_NOISE');
  process.stdout.write('MCP_RAW_STDOUT_NOISE\\n');
  return { greeting: \`hello \${name}\` };
}
`,
    });
    const buildEnv = { ...process.env, NO_COLOR: '1', BUN_INSTALL_CACHE_DIR };
    const rBuild = spawnSync('bun', [FNODE_CLI, 'build'], { cwd: dir, env: buildEnv, encoding: 'utf8', timeout: 120_000 });
    if (rBuild.status !== 0) {
      throw new Error(`Bun MCP build failed:\n${rBuild.stdout}\n${rBuild.stderr}`);
    }

    const cliScript = path.join(dir, '.workspace', 'dist', 'cli', 'esm', 'index.js');
    const mcpIn = [
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1.0' } },
      }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'bun-mcp-286', arguments: { name: 'Ada' } } }),
    ].join('\n') + '\n';

    const res = spawnSync('bun', [cliScript, '--cli-mode', 'mcp'], {
      cwd: dir,
      env: buildEnv,
      input: mcpIn,
      encoding: 'utf8',
      timeout: 20_000,
    });
    expect(res.status).toBe(0);
    expect(res.stdout).not.toContain('MCP_CONSOLE_NOISE');
    expect(res.stdout).not.toContain('MCP_RAW_STDOUT_NOISE');
    expect(res.stderr).toContain('MCP_CONSOLE_NOISE');
    expect(res.stderr).toContain('MCP_RAW_STDOUT_NOISE');
    const lines = res.stdout.trim().split('\n').map((l) => JSON.parse(l));
    const callReply = lines.find((m) => m.id === 2)?.result;
    expect(callReply?.isError).toBeFalsy();
    expect(JSON.parse(callReply.content[0].text)).toEqual({ greeting: 'hello Ada' });
  }, 180_000);

  test('bare fbin compile omits protocols, while Python compilePythonLauncher writes protocols + relocatable: false and installs cleanly', async () => {
    // 1. Bare fbin compile on an arbitrary script MUST NOT claim protocols: ["call/1"]
    const bareDir = makeTempDir('fnet-bare-fbin-', {
      'script.js': 'console.log("plain script");\n',
    });
    const outFile = path.join(bareDir, 'plain-tool');
    const [compiled] = await compileBinary({
      entry: path.join(bareDir, 'script.js'),
      outfile: outFile,
      cwd: bareDir,
    });
    expect(compiled.record.protocols).toBeUndefined();
    const readRec = await readCompileRecord(compiled.file);
    expect(readRec.protocols).toBeUndefined();

    // 2. Python compilePythonLauncher stages exec launcher + .fbin.json with protocols: ["call/1"], relocatable: false
    const pyWs = makeTempDir('fnet-py-launcher-ws-', {
      'src/cli/index.py': 'print("ok")\n',
      '.conda/bin/python': '#!/bin/sh\nexit 0\n',
    });
    if (process.platform !== 'win32') {
      fs.chmodSync(path.join(pyWs, '.conda', 'bin', 'python'), 0o755);
    } else {
      fs.writeFileSync(path.join(pyWs, '.conda', 'python.exe'), '', 'utf8');
    }

    const staged = await compilePythonLauncher({
      workspaceDir: pyWs,
      binName: 'demo-py',
      projectName: 'demo-py',
      projectVersion: '0.2.0',
    });
    expect(staged.record.protocols).toEqual(['call/1']);
    expect(staged.record.runtime).toBe('python');
    expect(staged.record.relocatable).toBe(false);
    const launcherText = fs.readFileSync(staged.file, 'utf8');
    if (process.platform !== 'win32') {
      expect(launcherText).toContain('exec ');
      expect(launcherText).toContain('PYTHONPATH=');
    } else {
      expect(staged.file.endsWith('.cmd')).toBe(true);
    }

    // Install into an isolated HOME and verify binaries.json propagates protocols, runtime, relocatable
    const prevHome = process.env.HOME;
    const fakeHome = makeTempDir('fnet-py-launcher-home-');
    try {
      process.env.HOME = fakeHome;
      const installed = await installBinary({ source: staged.file, name: 'demo-py', replace: true });
      expect(installed.record.protocols).toEqual(['call/1']);
      expect(installed.record.runtime).toBe('python');
      expect(installed.record.relocatable).toBe(false);
      expect(installed.record.sha256).toBe(staged.record.sha256);
    } finally {
      process.env.HOME = prevHome;
    }
  }, 60_000);
});
