import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runCall1Conformance } from './fixtures/call-1-conformance.js';
import { compileBinary, readCompileRecord } from '../src/utils/fbin/compile.js';
import { compilePythonLauncher } from '../src/builder/runtimes/python/api/compile-launcher.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const FBIN_CLI = path.join(ROOT, 'src', 'fbin-cli', 'index.js');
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

  test('#286: Bun MCP stdio diverts direct process.stdout.write, console.log/count, and fs.writeSync(1) to stderr', () => {
    const dir = makeTempDir('fnet-bun-286-mcp-', {
      'fnode.yml': `name: bun-mcp-286
features:
  s::runtime.type: bun
  cli:
    mcp:
      enabled: true
`,
      'src/index.js': `import fs from 'node:fs';
console.log('MCP_IMPORT_TIME_NOISE');
export default async function ({ name = 'world' } = {}) {
  console.log('MCP_CONSOLE_NOISE');
  console.count('MCP_COUNT_NOISE');
  fs.writeSync(1, 'MCP_FS_FD1_NOISE\\n');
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
    for (const noise of ['MCP_IMPORT_TIME_NOISE', 'MCP_CONSOLE_NOISE', 'MCP_COUNT_NOISE', 'MCP_FS_FD1_NOISE', 'MCP_RAW_STDOUT_NOISE']) {
      expect(res.stdout).not.toContain(noise);
      expect(res.stderr).toContain(noise);
    }
    const lines = res.stdout.trim().split('\n').map((l) => JSON.parse(l));
    const callReply = lines.find((m) => m.id === 2)?.result;
    expect(callReply?.isError).toBeFalsy();
    expect(JSON.parse(callReply.content[0].text)).toEqual({ greeting: 'hello Ada' });
  }, 180_000);

  test('H3/M1/L8: Bun fd-level diversion catches import-time prints, console.count/group/trace, fs.writeSync(1), Bun.write, child stdout, process.stdout.end, failed write -> exit 2, and uncaughtException', () => {
    const dir = makeTempDir('fnet-bun-h3-divert-', {
      'fnode.yml': `name: bun-h3-divert
secrets:
  api_key:
    description: Secret for uncaught redaction test
features:
  s::runtime.type: bun
`,
      'src/index.js': `import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
console.log('IMPORT_TIME_PRINT');
export default async function ({ mode = 'divert_all' } = {}, ctx) {
  if (mode === 'uncaught') {
    const sec = await ctx.secret('api_key');
    setTimeout(() => { throw new Error('async boom ' + sec); }, 10);
    await new Promise(() => {});
  }
  if (mode === 'big') {
    await new Promise((r) => setTimeout(r, 100));
    return { pad: 'X'.repeat(200_000) };
  }
  console.count('H3_COUNT');
  console.group('H3_GROUP');
  console.log('H3_IN_GROUP');
  console.groupEnd();
  console.trace('H3_TRACE');
  fs.writeSync(1, 'H3_FS_FD1\\n');
  if (typeof Bun !== 'undefined') await Bun.write(Bun.stdout, 'H3_BUN_WRITE\\n');
  if (process.platform !== 'win32') {
    spawnSync('sh', ['-c', 'echo H3_CHILD_STDOUT'], { stdio: 'inherit' });
    // M-C: Verify FD_CLOEXEC closed the duplicated protocol stdout fd in spawned children.
    spawnSync('sh', ['-c', 'for fd in 3 4 5 6 7 8 9 10 11 12; do printf "CHILD_FD_LEAK\\n" >&$fd 2>/dev/null; done'], { stdio: 'inherit' });
  }
  process.stdout.end('H3_STDOUT_END\\n');
  return { ok: true, mode };
}
`,
    });
    const buildEnv = { ...process.env, NO_COLOR: '1', BUN_INSTALL_CACHE_DIR };
    const rBuild = spawnSync('bun', [FNODE_CLI, 'build'], { cwd: dir, env: buildEnv, encoding: 'utf8', timeout: 120_000 });
    expect({ status: rBuild.status, err: rBuild.stderr }).toMatchObject({ status: 0 });
    const cliScript = path.join(dir, '.workspace', 'dist', 'cli', 'esm', 'index.js');

    // 1. All stdout side channels diverted to stderr; stdout has ONLY the JSON result
    const rDivert = spawnSync('bun', [cliScript, '--cli-mode', 'call'], {
      cwd: dir,
      env: buildEnv,
      input: '{"mode":"divert_all"}\n',
      encoding: 'utf8',
    });
    expect(rDivert.status).toBe(0);
    expect(JSON.parse(rDivert.stdout.trim())).toEqual({ ok: true, mode: 'divert_all' });
    for (const tok of ['IMPORT_TIME_PRINT', 'H3_COUNT', 'H3_GROUP', 'H3_TRACE', 'H3_FS_FD1', 'H3_BUN_WRITE', 'H3_STDOUT_END']) {
      expect(rDivert.stdout).not.toContain(tok);
      expect(rDivert.stderr).toContain(tok);
    }
    if (process.platform !== 'win32') {
      expect(rDivert.stdout).not.toContain('H3_CHILD_STDOUT');
      expect(rDivert.stderr).toContain('H3_CHILD_STDOUT');
      expect(rDivert.stdout).not.toContain('CHILD_FD_LEAK');
      expect(rDivert.stderr).not.toContain('FD_CLOEXEC did not stick');
    }

    // 2. Uncaught exception emits redacted exit-1 envelope while result not yet written (L8)
    const rUncaught = spawnSync('bun', [cliScript, '--cli-mode', 'call'], {
      cwd: dir,
      env: { ...buildEnv, API_KEY: 'sk-uncaught-secret-4242' },
      input: '{"mode":"uncaught"}\n',
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(rUncaught.status).toBe(1);
    const uncaughtEnv = JSON.parse(rUncaught.stdout.trim());
    expect(uncaughtEnv.error.message).toContain('[secret api_key]');
    expect(rUncaught.stdout).not.toContain('sk-uncaught-secret-4242');

    // 3. Broken stdout pipe (EPIPE on protocol write) exits 2 — never exit 0 (H3)
    if (process.platform !== 'win32') {
      const codeFile = path.join(dir, 'h3-epipe-code.txt');
      spawnSync(
        'sh',
        ['-c', `(printf '{"mode":"big"}\\n' | bun "${cliScript}" --cli-mode call; echo $? >"${codeFile}") | head -c 1 >/dev/null`],
        { cwd: dir, env: buildEnv, encoding: 'utf8' }
      );
      expect(fs.readFileSync(codeFile, 'utf8').trim()).toBe('2');
    }
  }, 180_000);

  test('H1/L5/L6/L9: bare fbin omits protocols; cli:compile/cli:install/install use project name & in-process fbin; Python launcher missing .conda exits 126', async () => {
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

    // Install via subprocess with isolated HOME/USERPROFILE (H1: never mutate real ~/.fnet)
    const fakeHome = makeTempDir('fnet-py-launcher-home-');
    const isolatedEnv = { ...process.env, NO_COLOR: '1', HOME: fakeHome, USERPROFILE: fakeHome, BUN_INSTALL_CACHE_DIR };
    const rInst = spawnSync('bun', [FBIN_CLI, 'install', staged.file, '--name', 'demo-py', '--replace'], {
      env: isolatedEnv,
      encoding: 'utf8',
    });
    expect({ status: rInst.status, err: rInst.stderr }).toMatchObject({ status: 0 });
    const reg = JSON.parse(fs.readFileSync(path.join(fakeHome, '.fnet', 'metadata', 'binaries.json'), 'utf8'));
    const rec = reg.binaries['demo-py'] || reg.binaries['demo-py.cmd'];
    expect(rec).toBeDefined();
    expect(rec.path.startsWith(fakeHome)).toBe(true);
    expect(rec.protocols).toEqual(['call/1']);
    expect(rec.runtime).toBe('python');
    expect(rec.relocatable).toBe(false);
    expect(rec.sha256).toBe(staged.record.sha256);

    // L9: removing .conda after staging causes the launcher to print "run `fnode build`" and exit 126
    fs.rmSync(path.join(pyWs, '.conda'), { recursive: true, force: true });
    const rNoConda = spawnSync(rec.path, ['--cli-mode', 'call'], {
      env: isolatedEnv,
      input: '{}\n',
      encoding: 'utf8',
      shell: process.platform === 'win32',
    });
    expect(rNoConda.status).toBe(126);
    expect(rNoConda.stderr).toContain('run `fnode build`');

    // L5 (#323) & L6: folder name != project name -> fnode cli:compile + cli:install + install all use project name & in-process fbin
    const nameDir = makeTempDir('fnet-folder-differs-', {
      'fnode.yml': `name: proj-canonical
version: "1.0.0"
features:
  s::runtime.type: bun
`,
      'src/index.js': 'export default async ({ n = 1 } = {}) => ({ n });\n',
    });
    expect(spawnSync('bun', [FNODE_CLI, 'build'], { cwd: nameDir, env: isolatedEnv, encoding: 'utf8' }).status).toBe(0);
    // Put a broken decoy `fbin` first on PATH to prove fnode cli:compile & cli:install run in-process (L6)
    const decoyBinDir = makeTempDir('fnet-decoy-fbin-');
    const decoyFbin = path.join(decoyBinDir, process.platform === 'win32' ? 'fbin.cmd' : 'fbin');
    fs.writeFileSync(decoyFbin, process.platform === 'win32' ? '@echo DECOY_FBIN 1>&2\r\n@exit /b 99\r\n' : '#!/bin/sh\necho DECOY_FBIN >&2\nexit 99\n');
    if (process.platform !== 'win32') fs.chmodSync(decoyFbin, 0o755);
    const decoyEnv = { ...isolatedEnv, PATH: `${decoyBinDir}${path.delimiter}${isolatedEnv.PATH}` };

    const rCompile = spawnSync('bun', [FNODE_CLI, 'cli:compile'], { cwd: nameDir, env: decoyEnv, encoding: 'utf8' });
    expect({ status: rCompile.status, out: rCompile.stdout, err: rCompile.stderr }).toMatchObject({ status: 0 });
    const stagedBin = path.join(nameDir, '.workspace', '.bin', `proj-canonical${process.platform === 'win32' ? '.exe' : ''}`);
    expect(fs.existsSync(stagedBin)).toBe(true);
    const stagedSidecar = JSON.parse(fs.readFileSync(`${stagedBin}.fbin.json`, 'utf8'));
    expect(stagedSidecar.protocols).toEqual(['call/1']);
    expect(stagedSidecar.runtime).toBe('bun');

    const rCliInst = spawnSync('bun', [FNODE_CLI, 'cli:install'], { cwd: nameDir, env: decoyEnv, input: '', encoding: 'utf8' });
    expect({ status: rCliInst.status, out: rCliInst.stdout, err: rCliInst.stderr }).toMatchObject({ status: 0 });
    // M-D: non-interactive re-install via `cli:install` (without --yes) replaces existing binary without prompting
    const rCliReinst = spawnSync('bun', [FNODE_CLI, 'cli:install'], { cwd: nameDir, env: decoyEnv, input: '', encoding: 'utf8' });
    expect({ status: rCliReinst.status, out: rCliReinst.stdout, err: rCliReinst.stderr }).toMatchObject({ status: 0 });
    const reg2 = JSON.parse(fs.readFileSync(path.join(fakeHome, '.fnet', 'metadata', 'binaries.json'), 'utf8'));
    const rec2 = reg2.binaries['proj-canonical'] || reg2.binaries['proj-canonical.exe'];
    expect(rec2?.path.startsWith(fakeHome)).toBe(true);
    expect(rec2?.protocols).toEqual(['call/1']);

    // L-h: bin-system.js & service-system.js honor HOME/USERPROFILE via the same env-first helper as registry.js
    const rHomeHelper = spawnSync(
      'bun',
      [
        '-e',
        `import bs from ${JSON.stringify(path.join(ROOT, 'src/utils/bin-system.js'))};
import ss from ${JSON.stringify(path.join(ROOT, 'src/utils/service-system.js'))};
console.log(JSON.stringify({ bin: bs.getBinDirectory(), meta: bs.getMetadataDirectory(), svc: ss.getServicesDirectory(), svcMeta: ss.getServiceMetadataDirectory() }));`,
      ],
      { env: isolatedEnv, encoding: 'utf8' },
    );
    expect({ status: rHomeHelper.status, err: rHomeHelper.stderr }).toMatchObject({ status: 0 });
    const dirs = JSON.parse(rHomeHelper.stdout.trim());
    expect(dirs.bin.startsWith(fakeHome)).toBe(true);
    expect(dirs.meta.startsWith(fakeHome)).toBe(true);
    expect(dirs.svc.startsWith(fakeHome)).toBe(true);
    expect(dirs.svcMeta.startsWith(fakeHome)).toBe(true);

    // `fnode install` also names the binary after `name: proj-canonical` (not folder `fnet-folder-differs-...`)
    const rDirectInst = spawnSync('bun', [FNODE_CLI, 'install', '--yes'], { cwd: nameDir, env: decoyEnv, encoding: 'utf8' });
    expect({ status: rDirectInst.status, out: rDirectInst.stdout, err: rDirectInst.stderr }).toMatchObject({ status: 0 });
    expect(rDirectInst.stdout).toContain('Using binary name: proj-canonical');
  }, 180_000);

  test('#330 L-b & L-i: JS fallback writes call/1 stdout under Node and cli:compile/install honor features.cli.folder', () => {
    const fakeHome = makeTempDir('fnet-330-home-');
    const env = { ...process.env, NO_COLOR: '1', HOME: fakeHome, USERPROFILE: fakeHome, BUN_INSTALL_CACHE_DIR };

    // L-i: custom features.cli.folder without explicit output.file
    const nodeDir = makeTempDir('fnet-330-folder-', {
      'fnode.yml': `name: custom-folder-node
version: "1.0.0"
features:
  s::runtime.type: bun
  s::cli.folder: custom-cli
`,
      'src/index.js': `import fs from 'node:fs';
export default async function ({ name = 'world', fail = false } = {}) {
  console.log('NODE_CONSOLE_LOG');
  process.stdout.write('NODE_STDOUT_WRITE\\n');
  fs.writeSync(1, 'NODE_FS_WRITE_1\\n');
  if (fail) {
    const e = new Error('boom from fallback');
    e.name = 'FallbackError';
    e.code = 'FB_ERR';
    e.status = 422;
    throw e;
  }
  return { ok: true, name };
}
`,
    });

    const rBuild = spawnSync('bun', [FNODE_CLI, 'build'], { cwd: nodeDir, env, encoding: 'utf8', timeout: 120_000 });
    expect({ status: rBuild.status, err: rBuild.stderr }).toMatchObject({ status: 0 });
    const customCliEntry = path.join(nodeDir, '.workspace', 'dist', 'cli', 'custom-cli', 'index.js');
    expect(fs.existsSync(customCliEntry)).toBe(true);

    const rCompile = spawnSync('bun', [FNODE_CLI, 'cli:compile'], { cwd: nodeDir, env, encoding: 'utf8', timeout: 120_000 });
    expect({ status: rCompile.status, out: rCompile.stdout, err: rCompile.stderr }).toMatchObject({ status: 0 });

    const rInstall = spawnSync('bun', [FNODE_CLI, 'install', '--yes'], { cwd: nodeDir, env, encoding: 'utf8', timeout: 120_000 });
    expect({ status: rInstall.status, out: rInstall.stdout, err: rInstall.stderr }).toMatchObject({ status: 0 });
    const reg = JSON.parse(fs.readFileSync(path.join(fakeHome, '.fnet', 'metadata', 'binaries.json'), 'utf8'));
    const rec = reg.binaries['custom-folder-node'] || reg.binaries['custom-folder-node.exe'];
    expect(rec?.protocols).toEqual(['call/1']);
    expect(rec?.runtime).toBe('bun');

    // L-b: Run the Bun-built CLI under Node (non-FFI JS fallback path in divert.js)
    const hasNode = spawnSync('node', ['--version'], { stdio: 'ignore' }).status === 0;
    if (hasNode) {
      const rOk = spawnSync('node', [customCliEntry, '--cli-mode', 'call'], {
        cwd: nodeDir,
        env,
        input: '{"name":"Ada"}',
        encoding: 'utf8',
        timeout: 20_000,
      });
      expect({ status: rOk.status, out: rOk.stdout, err: rOk.stderr }).toMatchObject({ status: 0 });
      expect(rOk.stdout).toBe('{"ok":true,"name":"Ada"}\n');
      expect(rOk.stderr).toContain('NODE_CONSOLE_LOG');
      expect(rOk.stderr).toContain('NODE_STDOUT_WRITE');
      expect(rOk.stderr).toContain('NODE_FS_WRITE_1');
      expect(rOk.stderr).not.toContain('{"ok":true');

      const rErr = spawnSync('node', [customCliEntry, '--cli-mode', 'call'], {
        cwd: nodeDir,
        env,
        input: '{"fail":true}',
        encoding: 'utf8',
        timeout: 20_000,
      });
      expect(rErr.status).toBe(1);
      expect(JSON.parse(rErr.stdout.trim())).toEqual({
        error: { message: 'boom from fallback', name: 'FallbackError', code: 'FB_ERR', status: 422 },
      });

      // Also test Bun flow divert.js fallback under Node
      const flowDir = makeTempDir('fnet-330-flow-node-', {
        'fnet.yml': `name: fallback-flow
features:
  s::runtime.type: bun
  print_steps: false
`,
        'fnet/flows.yaml': `main:
  params:
    - name: world
  steps:
    - noisy:
        assign:
          - ignored: e::(console.log('FLOW_CONSOLE_LOG'), true)
    - done:
        return:
          ok: true
          name: v::name
`,
      });
      const rFlowBuild = spawnSync('bun', [FNET_CLI, 'build'], { cwd: flowDir, env, encoding: 'utf8', timeout: 120_000 });
      expect({ status: rFlowBuild.status, err: rFlowBuild.stderr }).toMatchObject({ status: 0 });
      const flowCliEntry = path.join(flowDir, '.workspace', 'dist', 'cli', 'esm', 'index.js');
      const rFlowNode = spawnSync('node', [flowCliEntry, '--cli-mode', 'call'], {
        cwd: flowDir,
        env,
        input: '{"name":"Grace"}',
        encoding: 'utf8',
        timeout: 20_000,
      });
      expect({ status: rFlowNode.status, out: rFlowNode.stdout, err: rFlowNode.stderr }).toMatchObject({ status: 0 });
      expect(rFlowNode.stdout).toBe('{"ok":true,"name":"Grace"}\n');
      expect(rFlowNode.stderr).toContain('FLOW_CONSOLE_LOG');
    }
  }, 180_000);
});
