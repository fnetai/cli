import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  computePythonCliMeta,
  assertSafePythonMcpPin,
  PYTHON_MCP_VERSION,
} from '../src/builder/api/init-features/python.js';
import { mergePythonDependencies } from '../src/builder/common/python-requirements.js';
import deployToPypi from '../src/builder/deploy/pypi/index.js';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(REPO_ROOT, 'src', 'fnode-cli', 'index.js');

function findPython() {
  for (const bin of ['python3', 'python']) {
    const r = spawnSync(bin, ['--version'], { encoding: 'utf8' });
    if (r.status === 0) return bin;
  }
  return null;
}

const PYTHON_BIN = findPython();
const HAS_MCP = Boolean(
  PYTHON_BIN &&
  spawnSync(PYTHON_BIN, ['-c', 'import mcp.server, mcp.types, jsonschema'], { stdio: 'ignore' }).status === 0
);
const HAS_CONDA = spawnSync('conda', ['--version'], { stdio: 'ignore' }).status === 0;

const TMP_DIRS = [];
function makeTempDir(prefix, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_DIRS.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

afterAll(() => {
  for (const d of TMP_DIRS) fs.rmSync(d, { recursive: true, force: true });
});

function runFnode(cwd, args, envExtra = {}) {
  return spawnSync(process.execPath, [FNODE_CLI, ...args], {
    cwd,
    env: { ...process.env, ...envExtra },
    encoding: 'utf8',
    timeout: 240_000,
  });
}

function runMcpBatch(pyBin, cliFile, wsSrc, lines, { args = ['--cli-mode', 'mcp'], timeout = 20_000, cwd } = {}) {
  const input = lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + (lines.length ? '\n' : '');
  const res = spawnSync(pyBin, [cliFile, ...args], {
    cwd,
    env: { ...process.env, PYTHONPATH: wsSrc },
    input,
    encoding: 'utf8',
    timeout,
  });
  const messages = (res.stdout || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', messages };
}

function openMcpSession(pyBin, cliFile, wsSrc, { args = ['--cli-mode', 'mcp'], cwd } = {}) {
  const child = spawn(pyBin, [cliFile, ...args], {
    cwd,
    env: { ...process.env, PYTHONPATH: wsSrc },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  let stderr = '';
  const queue = [];
  const waiters = [];

  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const parsed = JSON.parse(line);
      if (waiters.length > 0) {
        waiters.shift().resolve(parsed);
      } else {
        queue.push(parsed);
      }
    }
  });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });

  const nextMessage = (timeoutMs = 8000) => {
    if (queue.length > 0) return Promise.resolve(queue.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.resolve === wrappedResolve);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for MCP message. stderr=${stderr}`));
      }, timeoutMs);
      const wrappedResolve = (val) => { clearTimeout(timer); resolve(val); };
      waiters.push({ resolve: wrappedResolve });
    });
  };

  const sendRaw = (line) => { child.stdin.write(line + '\n'); };
  const send = (obj) => sendRaw(JSON.stringify(obj));

  const close = async () => {
    try { child.stdin.end(); } catch {}
    await new Promise((resolve) => {
      const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 3000);
      child.once('exit', () => { clearTimeout(t); resolve(); });
    });
    return { stderr };
  };

  return { child, send, sendRaw, nextMessage, close, getStderr: () => stderr };
}

describe('Phase 6.4a: Python --cli-mode mcp (stdio): gating, pin floor, resources & build-time validation', () => {
  test('mcp==2.3.0 is strictly gated, stdio-only omits h11/websockets, pin floor refuses <2.0.0, and to-pyip pins & resources match', async () => {
    // 1. Plain & WS-only omit mcp
    const plainMeta = computePythonCliMeta({ name: 'plain', features: { runtime: { type: 'python' } } });
    expect(plainMeta.mcpEnabled).toBe(false);
    expect(plainMeta.requiredPackages).toEqual([]);

    const wsOnlyMeta = computePythonCliMeta({
      name: 'ws-only',
      features: { runtime: { type: 'python' }, cli: { websocket: { enabled: true } } },
    });
    expect(wsOnlyMeta.mcpEnabled).toBe(false);
    expect(wsOnlyMeta.requiredPackages.some((p) => p.package === 'mcp')).toBe(false);

    // 2. MCP-only pins mcp==2.3.0 and omits h11, websockets, and extra jsonschema
    const mcpOnlyMeta = computePythonCliMeta({
      name: 'mcp-only',
      features: { runtime: { type: 'python' }, cli: { mcp: { enabled: true } } },
    });
    expect(mcpOnlyMeta.mcpEnabled).toBe(true);
    expect(mcpOnlyMeta.anyServerEnabled).toBe(false);
    expect(mcpOnlyMeta.availableModes).toEqual(['default', 'mcp']);
    expect(mcpOnlyMeta.requiredPackages).toEqual([{ package: 'mcp', version: PYTHON_MCP_VERSION }]);

    // 3. Pin floor enforcement: refuse unpinned / <2.0.0 / prerelease <2.0.0; allow >=2.0.0 / ==2.3.0 / ~=2.3.0
    for (const bad of [
      [{ package: 'mcp' }],
      [{ package: 'mcp', version: '1.26.0' }],
      ['mcp<2.0.0'],
      ['mcp<=1.9.9'],
      ['mcp>=1.5.0'],
      ['mcp==2.0.0a1'],
      ['mcp!=1.0.0'],
    ]) {
      expect(() => assertSafePythonMcpPin(bad)).toThrow(/mcp>=2\.0\.0/);
    }
    for (const ok of [
      [{ package: 'mcp', version: '2.3.0' }],
      ['mcp>=2.0.0'],
      ['mcp~=2.3.0'],
      ['mcp==2.3.0'],
    ]) {
      expect(() => assertSafePythonMcpPin(ok)).not.toThrow();
    }

    // User pin >=2.0.0 is respected by mergePythonDependencies
    const merged = mergePythonDependencies(['mcp>=2.1.0'], [], mcpOnlyMeta.requiredPackages);
    expect(merged.setupDependencies.map((d) => d.requirement)).toEqual(['mcp>=2.1.0']);

    // 4. Plain generated CLI omits MCP symbols completely
    const plainDir = makeTempDir('fnet-py64a-plain-', {
      'fnode.yml': `name: plain-py\nfeatures:\n  s::runtime.type: python\n`,
      'src/index.py': `def default(**kwargs):\n    return kwargs\n`,
    });
    const plainBuild = runFnode(plainDir, ['build', '--mode', 'file']);
    expect(plainBuild.status).toBe(0);
    const plainCli = fs.readFileSync(path.join(plainDir, '.workspace', 'src', 'cli', 'index.py'), 'utf8');
    expect(plainCli).not.toContain('_run_mcp_server');
    expect(plainCli).not.toContain('--mcp-transport');
    expect(plainCli).not.toContain('_flownet_stdio_server');

    // 5. cli.mcp.resources: true auto-enables MCP mode, embeds resources, and stages identically in to-pyip
    const resDir = makeTempDir('fnet-py64a-resauto-', {
      'fnode.yml': `name: resauto-mcp
input:
  type: object
  properties:
    name: { type: string }
features:
  s::runtime.type: python
  cli:
    mcp:
      resources: true
`,
      'readme.md': `# resauto-mcp\n\nAuto-enabled Python MCP resources fixture.\n`,
      'src/index.py': `def default(name="world"):\n    return {"name": name}\n`,
    });
    const resBuild = runFnode(resDir, ['build', '--mode', 'file']);
    expect(resBuild.status).toBe(0);
    const resCli = fs.readFileSync(path.join(resDir, '.workspace', 'src', 'cli', 'index.py'), 'utf8');
    expect(resCli).toContain('_MCP_PROJECT_RESOURCES');
    expect(resCli).toContain('flownet://resauto-mcp/readme');
    expect(resCli).toContain('flownet://resauto-mcp/input');
    expect(resCli).toContain('Auto-enabled Python MCP resources fixture.');

    // Verify to-pyip dryRun parity (setup.py pins mcp==2.3.0 without h11/websockets, and CLI embeds resources)
    const pyipRes = await deployToPypi({
      atom: {
        doc: {
          name: 'resauto-mcp',
          input: { type: 'object', properties: { name: { type: 'string' } } },
          features: {
            runtime: { type: 'python' },
            cli: { enabled: true, mcp: { enabled: true, resources: true } },
            mcp_project_resources: [
              {
                kind: 'readme',
                name: 'project-readme',
                uri: 'flownet://resauto-mcp/readme',
                metadata: { title: 'Readme', description: 'What resauto-mcp is and how it is used.', mimeType: 'text/markdown' },
              },
              {
                kind: 'input',
                name: 'project-input',
                uri: 'flownet://resauto-mcp/input',
                metadata: { title: 'Input schema', description: 'The arguments the project takes, as a JSON schema.', mimeType: 'application/schema+json' },
              },
            ],
          },
        },
      },
      target: { name: 'pypi', version: '0.1.0', dryRun: true, params: { name: 'resauto_mcp' } },
      projectDir: path.join(resDir, '.workspace'),
      context: { tags: [] },
      yamlTarget: { set() {} },
      dependencies: [],
    });
    const stagedSetup = fs.readFileSync(path.join(pyipRes.deployer.outDir, 'setup.py'), 'utf8');
    expect(stagedSetup).toContain(`"mcp==${PYTHON_MCP_VERSION}"`);
    expect(stagedSetup).not.toContain('h11');
    expect(stagedSetup).not.toContain('websockets');
    const stagedCli = fs.readFileSync(path.join(pyipRes.deployer.outDir, 'resauto_mcp', 'cli', 'index.py'), 'utf8');
    expect(stagedCli).toContain('flownet://resauto-mcp/readme');
    expect(stagedCli).toContain('Auto-enabled Python MCP resources fixture.');
  });

  test('build-time validation rejects invalid cli.mcp.tool.annotations and cli.mcp.tool.output', () => {
    const badAnnDir = makeTempDir('fnet-py64a-badann-', {
      'fnode.yml': `name: bad-ann
features:
  s::runtime.type: python
  cli:
    mcp:
      enabled: true
      tool:
        annotations: "invalid"
`,
      'src/index.py': `def default(**kwargs):\n    return kwargs\n`,
    });
    const badAnnRes = runFnode(badAnnDir, ['build', '--mode', 'file']);
    expect(badAnnRes.status).not.toBe(0);
    expect(`${badAnnRes.stdout}${badAnnRes.stderr}`).toContain('must be a map');

    const missingOutDir = makeTempDir('fnet-py64a-noout-', {
      'fnode.yml': `name: missing-out
features:
  s::runtime.type: python
  cli:
    mcp:
      enabled: true
      tool:
        output: true
`,
      'src/index.py': `def default(**kwargs):\n    return kwargs\n`,
    });
    const missingOutRes = runFnode(missingOutDir, ['build', '--mode', 'file']);
    expect(missingOutRes.status).not.toBe(0);
    expect(`${missingOutRes.stdout}${missingOutRes.stderr}`).toContain('project file has none');

    const nonObjOutDir = makeTempDir('fnet-py64a-nonobjout-', {
      'fnode.yml': `name: nonobj-out
features:
  s::runtime.type: python
  cli:
    mcp:
      enabled: true
      tool:
        output:
          type: string
`,
      'src/index.py': `def default(**kwargs):\n    return kwargs\n`,
    });
    const nonObjOutRes = runFnode(nonObjOutDir, ['build', '--mode', 'file']);
    expect(nonObjOutRes.status).not.toBe(0);
    expect(`${nonObjOutRes.stdout}${nonObjOutRes.stderr}`).toContain('must be a JSON schema of an object');
  });
});

describe.skipIf(!(HAS_MCP || HAS_CONDA))('Phase 6.4a: Python --cli-mode mcp (stdio): runtime behavior', () => {
  let mcpPyBin;
  let syncDir;
  let syncWsSrc;
  let syncCliFile;

  test('builds sync MCP node (with schemas, structuredContent, annotations, and resources)', () => {
    syncDir = makeTempDir('fnet-py64a-sync-', {
      'fnode.yml': `name: mcp-sync-demo
version: 1.2.3
description: Sync MCP test node
input:
  type: object
  required: [name]
  properties:
    name: { type: string }
    count: { type: integer, minimum: 1, default: 2 }
    email: { type: string, format: email }
    mode: { type: string }
output:
  type: object
  required: [greeting, count]
  properties:
    greeting: { type: string }
    count: { type: integer }
features:
  s::runtime.type: python
  s::runtime.typed_flags: true
  cli:
    mcp:
      enabled: true
      name: custom-sync-server
      resources: true
      tool:
        name: greet_user
        title: "Greet User"
        description: "Greets a user with structured output"
        annotations:
          readOnlyHint: true
          idempotentHint: true
        output: true
`,
      'readme.md': `# mcp-sync-demo\n\nSync MCP test node documentation.\n`,
      'src/index.py': `class DemoFlowError(Exception):
    def __init__(self, message, *, name=None, code=None, status=None):
        super().__init__(message)
        self.message = message
        self.name = name
        self.code = code
        self.status = status


def default(name="world", count=0, email=None, mode="ok", **kwargs):
    if mode == "noisy":
        print("NOISY_STDOUT_LINE_SHOULD_GO_TO_STDERR", flush=True)
        return {"greeting": f"Hi, {name}!", "count": count if count else 1}
    if mode == "non_object":
        return "not-an-object"
    if mode == "bad_output_schema":
        return {"greeting": "missing-count"}
    if mode == "flow_error_full":
        raise DemoFlowError("Menu item missing", name="item.unknown", code="NOT_ON_MENU", status=404)
    if mode == "flow_error_generic_name":
        raise DemoFlowError("Generic named error", name="Error", code="E_GENERIC")
    if mode == "flow_error_plain":
        raise DemoFlowError("Plain failure")
    if mode == "crash":
        raise RuntimeError("sync core exploded")
    if mode == "echo_transport":
        t = kwargs.get("mcp-transport", "none")
        return {"greeting": str(t), "count": 1}
    if mode == "nan_value":
        return {"greeting": "nan-test", "count": 1, "extra": float("nan")}
    if mode == "surrogate_ok":
        return {"greeting": "ok \\ud800 İstanbul 🚀", "count": 1}
    if mode == "surrogate_err":
        raise RuntimeError("bad \\ud800 err")
    return {"greeting": f"Hello, {name}!", "count": count}
`,
    });
    const res = runFnode(syncDir, ['build', ...(HAS_MCP ? ['--mode', 'file'] : [])]);
    if (res.status !== 0) {
      throw new Error(`Python sync MCP build failed:\n${res.stdout}\n${res.stderr}`);
    }
    syncWsSrc = path.join(syncDir, '.workspace', 'src');
    syncCliFile = path.join(syncWsSrc, 'cli', 'index.py');
    const condaPy = path.join(syncDir, '.workspace', '.conda', process.platform === 'win32' ? 'python.exe' : path.join('bin', 'python'));
    mcpPyBin = HAS_MCP ? PYTHON_BIN : condaPy;
    expect(fs.existsSync(syncCliFile)).toBe(true);
    if (!HAS_MCP) {
      expect(fs.existsSync(condaPy)).toBe(true);
      const setupPy = fs.readFileSync(path.join(syncDir, '.workspace', 'setup.py'), 'utf8');
      expect(setupPy).toContain(`"mcp==${PYTHON_MCP_VERSION}"`);
    }
  }, 240_000);

  test('--help, default-mode --mcp-transport passthrough, unsupported transport, bare flag, and empty EOF', () => {
    const help = spawnSync(mcpPyBin, [syncCliFile, '--help'], {
      cwd: syncDir,
      env: { ...process.env, PYTHONPATH: syncWsSrc },
      encoding: 'utf8',
    });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('mcp');
    expect(help.stdout).toContain('--mcp-transport <type>');

    // In default mode, --mcp-transport passes through to Core input unchanged.
    const passthrough = spawnSync(
      mcpPyBin,
      [syncCliFile, '--name', 'Ada', '--mode', 'echo_transport', '--mcp-transport', 'custom-val', '--stdout-format', 'json'],
      { cwd: syncDir, env: { ...process.env, PYTHONPATH: syncWsSrc }, encoding: 'utf8' }
    );
    expect(passthrough.status).toBe(0);
    expect(JSON.parse(passthrough.stdout)).toEqual({ greeting: 'custom-val', count: 1 });

    // Unsupported MCP transport exits 1 with Bun-compatible message.
    const badTransport = spawnSync(
      mcpPyBin,
      [syncCliFile, '--cli-mode', 'mcp', '--mcp-transport', 'grpc'],
      { cwd: syncDir, env: { ...process.env, PYTHONPATH: syncWsSrc }, encoding: 'utf8' }
    );
    expect(badTransport.status).toBe(1);
    expect(badTransport.stderr).toContain('Unknown MCP transport type: grpc');
    expect(badTransport.stderr).toContain('Supported types: stdio');

    // Bare --mcp-transport fails cleanly.
    const bareTransport = spawnSync(
      mcpPyBin,
      [syncCliFile, '--cli-mode', 'mcp', '--mcp-transport'],
      { cwd: syncDir, env: { ...process.env, PYTHONPATH: syncWsSrc }, encoding: 'utf8' }
    );
    expect(bareTransport.status).toBe(1);
    expect(bareTransport.stderr).toContain('Missing value for --mcp-transport');

    // Empty stdin EOF exits 0 cleanly.
    const eof = runMcpBatch(mcpPyBin, syncCliFile, syncWsSrc, [], { cwd: syncDir });
    expect(eof.status).toBe(0);
    expect(eof.messages).toEqual([]);
  });

  test('initialize, tools/list, tools/call (valid, no-defaults, validation, structuredContent, FlowError _meta, exception, stdout redirect, NaN, progressToken)', () => {
    const res = runMcpBatch(
      mcpPyBin,
      syncCliFile,
      syncWsSrc,
      [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'greet_user', arguments: { name: 'Ada' }, _meta: { progressToken: 'tok-1' } } },
        { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'greet_user', arguments: { count: 0 } } },
        { jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'greet_user', arguments: { name: 'Ada', email: 'not-an-email' } } },
        { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'unknown_tool', arguments: {} } },
        { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'greet_user', arguments: { name: 'Ada', mode: 'non_object' } } },
        { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'greet_user', arguments: { name: 'Ada', mode: 'bad_output_schema' } } },
        { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'greet_user', arguments: { name: 'Ada', mode: 'flow_error_full' } } },
        { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'greet_user', arguments: { name: 'Ada', mode: 'flow_error_generic_name' } } },
        { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'greet_user', arguments: { name: 'Ada', mode: 'flow_error_plain' } } },
        { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'greet_user', arguments: { name: 'Ada', mode: 'crash' } } },
        { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'greet_user', arguments: { name: 'Grace', mode: 'noisy' } } },
        { jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'greet_user', arguments: { name: 'Ada', mode: 'nan_value' } } },
        { jsonrpc: '2.0', id: 15, method: 'tools/call', params: { name: 'greet_user', arguments: { name: 'Ada', mode: 'surrogate_ok' } } },
        { jsonrpc: '2.0', id: 16, method: 'tools/call', params: { name: 'greet_user', arguments: { name: 'Ada', mode: 'surrogate_err' } } },
      ],
      { cwd: syncDir }
    );

    expect(res.status).toBe(0);
    const byId = (id) => res.messages.find((m) => m.id === id);

    // 1. initialize (advertises listChanged: true on tools and resources)
    const init = byId(1)?.result;
    expect(init.protocolVersion).toBe('2025-06-18');
    expect(init.serverInfo).toMatchObject({ name: 'custom-sync-server', version: '1.2.3' });
    expect(init.capabilities.tools).toEqual({ listChanged: true });
    expect(init.capabilities.resources).toMatchObject({ listChanged: true });

    // 2. tools/list
    const tools = byId(2)?.result?.tools;
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      name: 'greet_user',
      title: 'Greet User',
      description: 'Greets a user with structured output',
      annotations: { readOnlyHint: true, idempotentHint: true },
    });
    expect(tools[0].inputSchema.required).toEqual(['name']);
    expect(tools[0].outputSchema.required).toEqual(['greeting', 'count']);

    // 3. valid tools/call: schema defaults are NOT injected (count stays absent -> 0 in Core), progressToken accepted
    const ok = byId(3)?.result;
    expect(ok.isError).toBeUndefined();
    expect(ok.structuredContent).toEqual({ greeting: 'Hello, Ada!', count: 0 });
    expect(JSON.parse(ok.content[0].text)).toEqual({ greeting: 'Hello, Ada!', count: 0 });

    // 4. invalid args (missing name & count < 1) -> Bun Ajv text format ("data<path> <msg>, ...")
    const invalidMulti = byId(4)?.result;
    expect(invalidMulti.isError).toBe(true);
    expect(invalidMulti.content[0].text).toContain('Input validation error: Invalid arguments for tool greet_user: ');
    expect(invalidMulti.content[0].text).toContain('data/count must be >= 1');
    expect(invalidMulti.content[0].text).toContain("data must have required property 'name'");

    // 13. invalid email format -> isError: true with Bun format
    const invalidEmail = byId(13)?.result;
    expect(invalidEmail.isError).toBe(true);
    expect(invalidEmail.content[0].text).toBe('Input validation error: Invalid arguments for tool greet_user: data/email must match format "email"');

    // 5. unknown tool -> JSON-RPC -32602
    const unk = byId(5)?.error;
    expect(unk.code).toBe(-32602);
    expect(unk.message).toContain('unknown_tool');

    // 6. non-object result with outputSchema -> isError: true
    const nonObj = byId(6)?.result;
    expect(nonObj.isError).toBe(true);
    expect(nonObj.content[0].text).toContain('and its output is an object');

    // 7. output violating outputSchema -> isError: true with Bun format
    const badOut = byId(7)?.result;
    expect(badOut.isError).toBe(true);
    expect(badOut.content[0].text).toBe("Output validation error: Invalid structured content for tool greet_user: data must have required property 'count'");

    // 8. FlowError with full facts -> _meta['ai.flownet/error']
    const feFull = byId(8)?.result;
    expect(feFull.isError).toBe(true);
    expect(feFull.content[0].text).toBe('Error: Menu item missing');
    expect(feFull._meta).toEqual({
      'ai.flownet/error': { name: 'item.unknown', code: 'NOT_ON_MENU', status: 404 },
    });

    // 9. FlowError with name: "Error" omits name but keeps code
    const feGen = byId(9)?.result;
    expect(feGen.isError).toBe(true);
    expect(feGen._meta).toEqual({
      'ai.flownet/error': { code: 'E_GENERIC' },
    });

    // 10. Plain FlowError without facts omits _meta completely
    const fePlain = byId(10)?.result;
    expect(fePlain.isError).toBe(true);
    expect(fePlain.content[0].text).toBe('Error: Plain failure');
    expect(fePlain._meta).toBeUndefined();

    // 11. RuntimeError caught and returned as isError: true, server stays alive for #12
    const crashed = byId(11)?.result;
    expect(crashed.isError).toBe(true);
    expect(crashed.content[0].text).toContain('sync core exploded');

    // 12. Noisy print() went to stderr (Unix) and stdout remained clean JSON-RPC
    const noisy = byId(12)?.result;
    expect(noisy.isError).toBeUndefined();
    expect(noisy.structuredContent).toEqual({ greeting: 'Hi, Grace!', count: 1 });
    if (process.platform !== 'win32') {
      expect(res.stderr).toContain('NOISY_STDOUT_LINE_SHOULD_GO_TO_STDERR');
      expect(res.stdout).not.toContain('NOISY_STDOUT_LINE_SHOULD_GO_TO_STDERR');
    }

    // 14. NaN sanitized cleanly to null in both content text and structuredContent
    const nanRes = byId(14)?.result;
    expect(nanRes.isError).toBeUndefined();
    expect(nanRes.structuredContent).toEqual({ greeting: 'nan-test', count: 1, extra: null });
    expect(JSON.parse(nanRes.content[0].text)).toEqual({ greeting: 'nan-test', count: 1, extra: null });

    // 15 & 16. Lone surrogates in both success and error replies are escaped (\ud800) without crashing pydantic_core, while normal Unicode stays UTF-8
    const surrOk = byId(15)?.result;
    expect(surrOk.isError).toBeUndefined();
    expect(surrOk.structuredContent).toEqual({ greeting: 'ok \ud800 İstanbul 🚀', count: 1 });
    expect(JSON.parse(surrOk.content[0].text)).toEqual({ greeting: 'ok \ud800 İstanbul 🚀', count: 1 });
    expect(res.stdout).toContain('İstanbul 🚀');
    const surrErr = byId(16)?.result;
    expect(surrErr.isError).toBe(true);
    expect(surrErr.content[0].text).toBe('Error: bad \ud800 err');
  });

  test('resources/list, resources/read (readme & input), unknown URI error, and protocolVersion 2024-11-05', () => {
    const res = runMcpBatch(
      mcpPyBin,
      syncCliFile,
      syncWsSrc,
      [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'old', version: '1.0' } } },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'resources/list', params: {} },
        { jsonrpc: '2.0', id: 6, method: 'resources/templates/list', params: {} },
        { jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'flownet://mcp-sync-demo/readme' } },
        { jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'flownet://mcp-sync-demo/input' } },
        { jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'flownet://mcp-sync-demo/does-not-exist' } },
      ],
      { cwd: syncDir }
    );

    expect(res.status).toBe(0);
    const byId = (id) => res.messages.find((m) => m.id === id);

    expect(byId(1)?.result?.protocolVersion).toBe('2024-11-05');

    const resources = byId(2)?.result?.resources || [];
    expect(resources.map((r) => r.uri)).toEqual([
      'flownet://mcp-sync-demo/readme',
      'flownet://mcp-sync-demo/input',
    ]);

    const readme = byId(3)?.result?.contents?.[0];
    expect(readme.uri).toBe('flownet://mcp-sync-demo/readme');
    expect(readme.mimeType).toBe('text/markdown');
    expect(readme.text).toContain('mcp-sync-demo');

    const inputRes = byId(4)?.result?.contents?.[0];
    expect(inputRes.uri).toBe('flownet://mcp-sync-demo/input');
    expect(inputRes.mimeType).toBe('application/schema+json');
    expect(JSON.parse(inputRes.text).required).toEqual(['name']);

    const missing = byId(5)?.error;
    expect(missing.code).toBe(-32602);
    expect(missing.message).toBe('Resource not found: flownet://mcp-sync-demo/does-not-exist');
    expect(missing.data).toEqual({ uri: 'flownet://mcp-sync-demo/does-not-exist' });

    // resources/templates/list returns empty list matching Bun & Rust (Inspector calls this whenever resources are advertised)
    expect(byId(6)?.result).toEqual({ resourceTemplates: [] });
  });

  test('malformed JSON-RPC lines, batches, non-2.0, invalid params/id silently dropped; lossy UTF-8; 17 MiB id-first & id-last cap', async () => {
    const sess = openMcpSession(mcpPyBin, syncCliFile, syncWsSrc, { cwd: syncDir });
    try {
      sess.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'malformed', version: '1.0' } } });
      const init = await sess.nextMessage();
      expect(init.id).toBe(1);
      sess.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

      // All of these must be silently dropped (no -32600 without id)
      sess.sendRaw('{not valid json');
      sess.sendRaw('{"foo":"bar"}');
      sess.sendRaw('[{"jsonrpc":"2.0","id":99,"method":"ping"}]');
      sess.sendRaw('{"jsonrpc":"1.0","id":10,"method":"ping"}');
      sess.sendRaw('{"jsonrpc":"2.0","id":11}');
      sess.sendRaw('{"jsonrpc":"2.0","id":14,"method":"tools/list","params":"x"}');
      sess.sendRaw('{"jsonrpc":"2.0","id":null,"method":"ping"}');
      sess.sendRaw('{"jsonrpc":"2.0","id":true,"method":"ping"}');
      sess.sendRaw('{"jsonrpc":"2.0","id":18446744073709551615,"method":"ping"}');
      sess.sendRaw('{"jsonrpc":"2.0","id":15,"method":"tools/call","params":{"name":"greet_user","arguments":{"name":"x","count":NaN}}}');
      // Drop lines carrying both method and result (or method and error)
      sess.sendRaw('{"jsonrpc":"2.0","id":16,"method":"ping","result":{}}');
      sess.sendRaw('{"jsonrpc":"2.0","id":17,"method":"ping","error":{"code":-32000,"message":"x"}}');

      // Float integer ids (5.0 -> 5, 1e3 -> 1000) are accepted and normalized to integers matching Bun
      sess.sendRaw('{"jsonrpc":"2.0","id":5.0,"method":"ping"}');
      const floatId1 = await sess.nextMessage();
      expect(floatId1.id).toBe(5);
      expect(floatId1.result).toEqual({});

      sess.sendRaw('{"jsonrpc":"2.0","id":1e3,"method":"ping"}');
      const floatId2 = await sess.nextMessage();
      expect(floatId2.id).toBe(1000);
      expect(floatId2.result).toEqual({});

      // Invalid UTF-8 bytes are decoded lossily to U+FFFD and answered cleanly (matching Bun & Rust)
      sess.child.stdin.write(Buffer.concat([
        Buffer.from('{"jsonrpc":"2.0","id":88,"method":"tools/call","params":{"name":"greet_user","arguments":{"name":"Bad'),
        Buffer.from([0xff, 0xfe]),
        Buffer.from('"}}}\n'),
      ]));
      const utf8Reply = await sess.nextMessage();
      expect(utf8Reply.id).toBe(88);
      expect(utf8Reply.result?.structuredContent?.greeting).toBe('Hello, Bad\uFFFD\uFFFD!');

      // Over-cap (> 16 MiB) request fails fast with -32600 "Request too large" + id + stderr notice, keeping session alive.
      // Test BOTH id-first and id-last layouts at 17 MiB (with nested "id" inside params ignored & escaped quotes in padding).
      const bigPad = 'a'.repeat(17 * 1024 * 1024);
      sess.sendRaw(`{"jsonrpc":"2.0","id":77,"method":"tools/call","params":{"name":"greet_user","arguments":{"name":"${bigPad}"}}}`);
      const tooLargeFirst = await sess.nextMessage(10_000);
      expect(tooLargeFirst).toEqual({
        jsonrpc: '2.0',
        id: 77,
        error: { code: -32600, message: 'Request too large' },
      });

      sess.sendRaw(`{"method":"tools/call","params":{"id":999,"name":"greet_user","arguments":{"name":"x\\\\\\"${bigPad}"}},"jsonrpc":"2.0","id":78}`);
      const tooLargeLast = await sess.nextMessage(10_000);
      expect(tooLargeLast).toEqual({
        jsonrpc: '2.0',
        id: 78,
        error: { code: -32600, message: 'Request too large' },
      });
      expect(sess.getStderr()).toContain('16 MiB');

      // The very next message on stdout must be the reply to id: 2 (nothing leaked from bad lines)
      sess.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'greet_user', arguments: { name: 'AfterBad' } } });
      const reply = await sess.nextMessage();
      expect(reply.id).toBe(2);
      expect(reply.result?.structuredContent).toEqual({ greeting: 'Hello, AfterBad!', count: 0 });
    } finally {
      await sess.close();
    }
  }, 30_000);

  test('node without input: serves default inputSchema with required:[] and /input resource', () => {
    const noInputDir = makeTempDir('fnet-py64a-noinput-', {
      'fnode.yml': `name: noinput-mcp
features:
  s::runtime.type: python
  cli:
    mcp:
      enabled: true
      resources: true
`,
      'readme.md': `# noinput-mcp\n`,
      'src/index.py': `def default(**kwargs):\n    return kwargs\n`,
    });
    const build = runFnode(noInputDir, ['build', '--mode', 'file']);
    expect(build.status).toBe(0);
    const wsSrc = path.join(noInputDir, '.workspace', 'src');
    const cliFile = path.join(wsSrc, 'cli', 'index.py');

    // Also verify legacy untyped --help advertises mcp and --mcp-transport
    const help = spawnSync(mcpPyBin, [cliFile, '--help'], {
      cwd: noInputDir,
      env: { ...process.env, PYTHONPATH: wsSrc },
      encoding: 'utf8',
    });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('mcp');
    expect(help.stdout).toContain('--mcp-transport <type>');

    const res = runMcpBatch(
      mcpPyBin,
      cliFile,
      wsSrc,
      [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        { jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'flownet://noinput-mcp/input' } },
      ],
      { cwd: noInputDir }
    );
    expect(res.status).toBe(0);
    const byId = (id) => res.messages.find((m) => m.id === id);
    expect(byId(2)?.result?.tools?.[0]?.inputSchema).toEqual({ type: 'object', properties: {}, required: [] });
    expect(JSON.parse(byId(3)?.result?.contents?.[0]?.text)).toEqual({ type: 'object', properties: {}, required: [] });
  });

  test('async MCP node (without resources): no resources capability (-32601), notifications/cancelled, and exception recovery', async () => {
    const asyncDir = makeTempDir('fnet-py64a-async-', {
      'fnode.yml': `name: mcp-async-demo
features:
  s::runtime.type: python
  cli:
    mcp:
      enabled: true
`,
      'src/index.py': `import asyncio

async def default(name="world", sleep_ms=None, crash=False):
    if crash:
        raise RuntimeError("async core exploded")
    if sleep_ms is not None:
        await asyncio.sleep(sleep_ms / 1000.0)
    return {"ok": True, "name": name}
`,
    });
    const build = runFnode(asyncDir, ['build', '--mode', 'file']);
    expect(build.status).toBe(0);
    const wsSrc = path.join(asyncDir, '.workspace', 'src');
    const cliFile = path.join(wsSrc, 'cli', 'index.py');

    const sess = openMcpSession(mcpPyBin, cliFile, wsSrc, { args: ['--cli_mode', 'mcp'], cwd: asyncDir });
    try {
      sess.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'async-test', version: '1.0' } } });
      const init = await sess.nextMessage();
      expect(init.result.capabilities.resources).toBeUndefined();
      sess.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

      // resources/list is -32601 when resources are not configured
      sess.send({ jsonrpc: '2.0', id: 2, method: 'resources/list', params: {} });
      const noRes = await sess.nextMessage();
      expect(noRes.error?.code).toBe(-32601);

      // Start a 10s async call, then cancel it immediately and issue a fast call
      const t0 = Date.now();
      sess.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'mcp-async-demo', arguments: { sleep_ms: 10000 } } });
      await new Promise((r) => setTimeout(r, 80));
      sess.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 3, reason: 'client cancelled' } });
      sess.send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'mcp-async-demo', arguments: { name: 'FastAfterCancel' } } });
      const fast = await sess.nextMessage(4000);
      expect(fast.id).toBe(4);
      expect(JSON.parse(fast.result.content[0].text)).toEqual({ ok: true, name: 'FastAfterCancel' });
      expect(Date.now() - t0).toBeLessThan(3000);

      // Async exception is caught and server stays alive
      sess.send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'mcp-async-demo', arguments: { crash: true } } });
      const crashed = await sess.nextMessage();
      expect(crashed.id).toBe(5);
      expect(crashed.result.isError).toBe(true);
      expect(crashed.result.content[0].text).toContain('async core exploded');

      sess.send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'mcp-async-demo', arguments: { name: 'StillAlive' } } });
      const alive = await sess.nextMessage();
      expect(alive.id).toBe(6);
      expect(JSON.parse(alive.result.content[0].text)).toEqual({ ok: true, name: 'StillAlive' });
    } finally {
      await sess.close();
    }
  }, 30_000);

  test('#309 review regressions: sys.path preload + lazy sibling + secrets.py, closed stderr (2>&-), quoted required property, SystemExit containment, built-in .name ignored, explicit jsonschema pin', () => {
    // 1. Custom entry with load-time sibling `secrets.py`, lazy sibling `lazy_helper.py`, quoted required property `it's`, SystemExit, and built-in AttributeError/ImportError/NameError
    const dir = makeTempDir('fnet-py64a-review-', {
      'fnode.yml': `name: mcp-review-reg
entry: src/custom_entry.py
input:
  type: object
  required: ["it's"]
  properties:
    "it's": { type: string }
    mode: { type: string }
features:
  s::runtime.type: python
  runtime:
    validate_input: true
  cli:
    mcp:
      enabled: true
`,
      'src/secrets.py': `raise RuntimeError("stdlib secrets was shadowed by sibling secrets.py!")\n`,
      'src/helper.py': `HELPER_MARKER = "from-local-helper"\n`,
      'src/lazy_helper.py': `LAZY_MARKER = "from-local-lazy-helper"\n`,
      'src/custom_entry.py': `import sys
import helper

def default(**kwargs):
    mode = kwargs.get("mode", "ok")
    if mode == "lazy":
        import lazy_helper
        print("NOISY_WITH_CLOSED_STDERR")
        return {"helper": helper.HELPER_MARKER, "lazy": lazy_helper.LAZY_MARKER}
    if mode == "sysexit":
        sys.exit(2)
    if mode == "attr_err":
        x = object()
        return x.missing_attr_xyz
    if mode == "import_err":
        import nonexistent_pkg_xyz_9999  # noqa: F401
    if mode == "name_err":
        return undefined_var_xyz_9999  # noqa: F821
    return {"ok": kwargs.get("it's")}
`,
    });
    const build = runFnode(dir, ['build', '--mode', 'file']);
    expect(build.status).toBe(0);
    const wsSrc = path.join(dir, '.workspace', 'src');
    const cliFile = path.join(wsSrc, 'cli', 'index.py');

    // Explicit jsonschema==4.26.0 pin even when validate_input is NOT set (MCP schema validation alone)
    const mcpSchemaOnlyDir = makeTempDir('fnet-py64a-jspin-', {
      'fnode.yml': `name: mcp-jspin
input:
  type: object
  required: ["it's"]
  properties:
    "it's": { type: string }
features:
  s::runtime.type: python
  cli:
    mcp:
      enabled: true
targets:
  pypi:
    type: pypi
    enabled: true
    dryRun: true
    params:
      name: mcp_jspin_pkg
`,
      'src/index.py': `def default(**kwargs):\n    return kwargs\n`,
    });
    expect(runFnode(mcpSchemaOnlyDir, ['build', '--mode', 'file']).status).toBe(0);
    const meta = computePythonCliMeta({
      name: 'mcp-jspin',
      input: { type: 'object', required: ["it's"], properties: { "it's": { type: 'string' } } },
      features: { cli: { mcp: { enabled: true } } },
    });
    expect(meta.requiredPackages).toEqual(
      expect.arrayContaining([
        { package: 'jsonschema', version: '4.26.0' },
        { package: 'mcp', version: '2.3.0' },
      ])
    );

    // Default mode required property with single quote ("it's") prints the property name, not the list
    const rDefault = spawnSync(mcpPyBin, [cliFile], {
      cwd: dir,
      env: { ...process.env, PYTHONPATH: wsSrc },
      encoding: 'utf8',
    });
    expect(rDefault.status).toBe(1);
    expect(rDefault.stderr).toContain("must have required property 'it's'");
    expect(rDefault.stderr).not.toContain("[\"it's\"]");

    // MCP mode: preload works despite sibling secrets.py, lazy sibling resolves locally,
    // quoted required property, SystemExit contained, built-in AttributeError/ImportError/NameError omit bogus .name
    const res = runMcpBatch(
      mcpPyBin,
      cliFile,
      wsSrc,
      [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'reg', version: '1.0' } } },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mcp-review-reg', arguments: { "it's": 'yes', mode: 'lazy' } } },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'mcp-review-reg', arguments: {} } },
        { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'mcp-review-reg', arguments: { "it's": 'yes', mode: 'sysexit' } } },
        { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'mcp-review-reg', arguments: { "it's": 'yes', mode: 'attr_err' } } },
        { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'mcp-review-reg', arguments: { "it's": 'yes', mode: 'import_err' } } },
        { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'mcp-review-reg', arguments: { "it's": 'yes', mode: 'name_err' } } },
        { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'mcp-review-reg', arguments: { "it's": 'still-alive' } } },
      ],
      { cwd: dir }
    );
    expect(res.status).toBe(0);
    const byId = (id) => res.messages.find((m) => m.id === id);

    // Load-time + lazy siblings both resolved locally while sibling secrets.py never shadowed stdlib!
    expect(JSON.parse(byId(2)?.result?.content?.[0]?.text)).toEqual({
      helper: 'from-local-helper',
      lazy: 'from-local-lazy-helper',
    });

    // Quoted required property in MCP mode
    const badReq = byId(3)?.result;
    expect(badReq.isError).toBe(true);
    expect(badReq.content[0].text).toBe("Input validation error: Invalid arguments for tool mcp-review-reg: data must have required property 'it's'");

    // SystemExit(2) turned into tool error without killing the server, and without bogus _meta.code
    const sysExitRes = byId(4)?.result;
    expect(sysExitRes.isError).toBe(true);
    expect(sysExitRes.content[0].text).toBe('Error: 2');
    expect(sysExitRes._meta).toBeUndefined();

    // AttributeError / ImportError / NameError do NOT leak built-in .name into _meta['ai.flownet/error']
    for (const errId of [5, 6, 7]) {
      const errRes = byId(errId)?.result;
      expect(errRes.isError).toBe(true);
      expect(errRes._meta).toBeUndefined();
    }

    // Server stayed alive after SystemExit & built-in exceptions
    expect(JSON.parse(byId(8)?.result?.content?.[0]?.text)).toEqual({ ok: 'still-alive' });

    // Closed stderr (2>&-) on Unix: printing Core succeeds and zero prints leak onto protocol stdout
    if (process.platform !== 'win32') {
      const closedInput = [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'closed', version: '1.0' } } }),
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mcp-review-reg', arguments: { "it's": 'yes', mode: 'lazy' } } }),
      ].join('\n') + '\n';
      const closedRes = spawnSync(
        '/bin/sh',
        ['-c', `exec "$1" "$2" --cli-mode mcp 2>&-`, '--', mcpPyBin, cliFile],
        {
          cwd: dir,
          env: { ...process.env, PYTHONPATH: wsSrc },
          input: closedInput,
          encoding: 'utf8',
          timeout: 15_000,
        }
      );
      expect(closedRes.status).toBe(0);
      expect(closedRes.stdout).not.toContain('NOISY_WITH_CLOSED_STDERR');
      const lines = closedRes.stdout.trim().split('\n').map((l) => JSON.parse(l));
      const lazyReply = lines.find((m) => m.id === 2)?.result;
      expect(lazyReply.isError).toBeUndefined();
      expect(JSON.parse(lazyReply.content[0].text)).toEqual({
        helper: 'from-local-helper',
        lazy: 'from-local-lazy-helper',
      });
    }
  });
});
