import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runCall1Conformance } from './fixtures/call-1-conformance.js';
import { compilePythonLauncher } from '../src/builder/runtimes/python/api/compile-launcher.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const FBIN_CLI = path.join(ROOT, 'src', 'fbin-cli', 'index.js');

const PYTHON_BIN = ['python3', 'python'].find(
  (b) => spawnSync(b, ['--version'], { stdio: 'ignore' }).status === 0,
);
const HAS_CONDA = spawnSync('conda', ['--version'], { stdio: 'ignore' }).status === 0;
const HAS_PREINSTALLED_DEPS = Boolean(
  PYTHON_BIN &&
    spawnSync(PYTHON_BIN, ['-c', 'import yaml, jsonschema'], { stdio: 'ignore' }).status === 0,
);
const CAN_RUN_PYTHON = HAS_CONDA || HAS_PREINSTALLED_DEPS;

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

const PY_CORE_HELPERS = `import asyncio
import sys

print("PY_IMPORT_TIME_NOISE", flush=True)


class DemoFlowError(Exception):
    def __init__(self, message, *, name=None, code=None, status=None):
        super().__init__(message)
        self.name = name
        self.code = code
        self.status = status


def _handle(mode="echo", name="world", count=0, context=None):
    if mode == "echo":
        return {"ok": True, "name": name, "count": count}
    if mode == "null_result":
        return None
    if mode == "non_finite":
        return {"n": float("nan"), "inf": float("inf"), "ninf": float("-inf"), "arr": [float("nan")]}
    if mode == "noisy":
        print("CORE_STDOUT_NOISE", flush=True)
        return {"ok": True, "name": name}
    if mode == "deep_output":
        cur = "leaf"
        for _ in range(150):
            cur = {"d": cur}
        return cur
    if mode == "secret_ok":
        val = context.secret("api_key")
        return {"ok": True, "tail": val[-4:]}
    if mode == "plain_err":
        raise RuntimeError("plain boom")
    if mode == "flow_err":
        raise DemoFlowError("no matcha", name="item.unknown", code="NOT_ON_MENU", status=404)
    if mode == "secret_err":
        val = context.secret("api_key")
        raise DemoFlowError(f"leaked {val}", name=f"bad.{val}", code=f"CODE_{val}", status=403)
    if mode == "fault":
        val = context.secret("api_key")
        raise SystemExit(f"bye {val}")
    if mode == "genexit":
        val = context.secret("api_key")
        raise GeneratorExit(f"gen {val}")
    if mode == "cancelled":
        raise asyncio.CancelledError("self cancelled")
    if mode == "circular":
        d = {}
        d["self"] = d
        return d
    if mode == "tuple_key":
        return {(1, 2): "bad"}
    if mode == "spam_stderr":
        import time
        time.sleep(0.05)
        sys.stderr.write("broken-stderr-line\\n")
        return {"ok": True}
    return {"ok": True, "name": name, "count": count}
`;

function buildPyNode(dir) {
  const args = HAS_PREINSTALLED_DEPS ? [FNODE_CLI, 'build', '--mode', 'file'] : [FNODE_CLI, 'build', '--dev'];
  const res = spawnSync('bun', args, {
    cwd: dir,
    env: { ...process.env, NO_COLOR: '1' },
    encoding: 'utf8',
    timeout: 180_000,
  });
  if (res.status !== 0) {
    throw new Error(`Python build failed:\n${res.stdout}\n${res.stderr}`);
  }
}

describe.skipIf(!CAN_RUN_PYTHON)('call/1 protocol conformance: Python sync & async + launcher (#317)', () => {
  test('sync Python node builds, stages launcher via compilePythonLauncher + installBinary, and passes full conformance suite', async () => {
    const dir = makeTempDir('fnet-call1-py-sync-', {
      'fnode.yml': `name: call1-py-sync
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
  s::runtime.type: python
  runtime:
    typed_flags: true
    validate_input: true
`,
      'src/index.py': `${PY_CORE_HELPERS}

def default(mode="echo", name="world", count=0, context=None, **kwargs):
    return _handle(mode=mode, name=name, count=count, context=context)
`,
    });

    buildPyNode(dir);
    const wsDir = path.join(dir, '.workspace');
    const staged = await compilePythonLauncher({
      workspaceDir: wsDir,
      binName: 'call1-py-sync',
      projectName: 'call1-py-sync',
      projectVersion: '0.1.0',
      pythonExe: HAS_PREINSTALLED_DEPS ? PYTHON_BIN : null,
    });
    expect(staged.record.protocols).toEqual(['call/1']);
    expect(staged.record.runtime).toBe('python');
    expect(staged.record.relocatable).toBe(false);

    const fakeHome = makeTempDir('fnet-call1-py-home-');
    const isolatedEnv = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome };
    const rInst = spawnSync(
      process.execPath,
      [FBIN_CLI, 'install', staged.file, '--name', 'call1-py-sync', '--replace'],
      { env: isolatedEnv, encoding: 'utf8' },
    );
    expect({ status: rInst.status, err: rInst.stderr }).toMatchObject({ status: 0 });
    const reg = JSON.parse(fs.readFileSync(path.join(fakeHome, '.fnet', 'metadata', 'binaries.json'), 'utf8'));
    const rec = reg.binaries['call1-py-sync'] || reg.binaries['call1-py-sync.cmd'];
    expect(rec).toBeDefined();
    expect(rec.path.startsWith(fakeHome)).toBe(true);
    expect(rec.protocols).toEqual(['call/1']);
    expect(rec.runtime).toBe('python');
    expect(rec.relocatable).toBe(false);
    const installedPath = rec.path;

    runCall1Conformance({
      runtime: 'python',
      bin: installedPath,
      cwd: dir,
      baseEnv: { HOME: fakeHome, USERPROFILE: fakeHome },
    });

    // M1: import-time print diverted to stderr, not stdout
    const rImp = spawnSync(installedPath, ['--cli-mode', 'call'], {
      cwd: dir,
      env: isolatedEnv,
      input: '{"mode":"echo","name":"Ada"}\n',
      encoding: 'utf8',
    });
    expect(rImp.status).toBe(0);
    expect(rImp.stdout).not.toContain('PY_IMPORT_TIME_NOISE');
    expect(rImp.stderr).toContain('PY_IMPORT_TIME_NOISE');

    // L-a: --cli-mode call -h and --cli-mode call --cli-mode default do NOT divert stdout to stderr
    const rHelp = spawnSync(installedPath, ['--cli-mode', 'call', '-h'], {
      cwd: dir,
      env: isolatedEnv,
      encoding: 'utf8',
    });
    expect(rHelp.status).toBe(0);
    expect(rHelp.stdout).toContain('Usage:');
    expect(rHelp.stderr).not.toContain('Usage:');

    const rOverride = spawnSync(installedPath, ['--cli-mode', 'call', '--cli-mode', 'default', '--name', 'Ada'], {
      cwd: dir,
      env: isolatedEnv,
      encoding: 'utf8',
    });
    expect(rOverride.status).toBe(0);
    expect(rOverride.stdout).toContain('Ada');
    expect(rOverride.stderr).not.toContain('Ada');

    // M3: unencodable results (circular, tuple_key) & CancelledError emit exit-1 envelopes with exception class name
    for (const [mode, expectedName] of [
      ['circular', 'ValueError'],
      ['tuple_key', 'TypeError'],
      ['cancelled', 'CancelledError'],
    ]) {
      const rM3 = spawnSync(installedPath, ['--cli-mode', 'call'], {
        cwd: dir,
        env: isolatedEnv,
        input: JSON.stringify({ mode }) + '\n',
        encoding: 'utf8',
      });
      expect(rM3.status).toBe(1);
      const envObj = JSON.parse(rM3.stdout.trim());
      expect(envObj.error.name).toBe(expectedName);
    }

    // M3: closed fd 0 gives exit-1 InputError envelope
    if (process.platform !== 'win32') {
      const rClosedIn = spawnSync('sh', ['-c', `"${installedPath}" --cli-mode call 0<&-`], {
        cwd: dir,
        env: isolatedEnv,
        encoding: 'utf8',
      });
      expect(rClosedIn.status).toBe(1);
      const closedEnv = JSON.parse(rClosedIn.stdout.trim());
      expect(closedEnv.error.name).toBe('InputError');

      // L7: broken stderr pipe (reader exits immediately while Core buffers stderr) must NOT give exit 120
      const outFile = path.join(dir, 'l7-out.json');
      const codeFile = path.join(dir, 'l7-code.txt');
      spawnSync(
        'sh',
        [
          '-c',
          `(printf '{"mode":"spam_stderr"}\\n' | "${installedPath}" --cli-mode call 2>&1 1>"${outFile}"; echo $? >"${codeFile}") | true`,
        ],
        { cwd: dir, env: isolatedEnv, encoding: 'utf8' },
      );
      const l7Exit = fs.readFileSync(codeFile, 'utf8').trim();
      expect(l7Exit).not.toBe('120');
      expect(l7Exit).toBe('0');
      expect(JSON.parse(fs.readFileSync(outFile, 'utf8').trim())).toEqual({ ok: true });
    }

    // Cross-runtime Phase 7.2 E2E: Bun flow calls the fbin-installed Python launcher via call: bin:
    const flowEnv = isolatedEnv;
    const flowDir = makeTempDir('fnet-callbin-py-flow-', {
      'fnet.yml': `name: callbin-py-flow
version: "1.0.0"
features:
  runtime:
    type: bun
flows: g::file://./flows.yml
`,
      'flows.yml': `main:
  params:
    - mode: echo
  steps:
    - try_py:
        try:
          call: bin:call1-py-sync
          args: { mode: v::mode, name: "Grace", count: 9 }
          timeout: 30s
          result: out
          return:
            ok: true
            out: v::out
        except:
          return:
            ok: false
            name: e::error.name
            code: e::error.code
            status: e::error.status
            message: e::error.message
`,
    });
    const rFlowBuild = spawnSync(process.execPath, [FNET_CLI, 'build', '--mode', 'file'], {
      cwd: flowDir,
      env: flowEnv,
      encoding: 'utf8',
    });
    expect(rFlowBuild.status).toBe(0);

    const enginePath = path.join(flowDir, '.workspace', 'src', 'default', 'index.js');
    const rFlowRun = spawnSync(
      process.execPath,
      [
        '-e',
        `import Engine from ${JSON.stringify(enginePath)};
         const eng = new Engine();
         const okRes = await eng.run({ mode: 'noisy' });
         const errRes = await eng.run({ mode: 'flow_err' });
         console.log(JSON.stringify({ okRes, errRes }));`,
      ],
      { env: flowEnv, encoding: 'utf8' }
    );
    expect(rFlowRun.status).toBe(0);
    const parsedFlow = JSON.parse(rFlowRun.stdout);
    expect(parsedFlow.okRes).toEqual({ ok: true, out: { ok: true, name: 'Grace' } });
    expect(parsedFlow.errRes).toEqual({
      ok: false,
      name: 'item.unknown',
      code: 'NOT_ON_MENU',
      status: 404,
      message: 'no matcha',
    });
    expect(rFlowRun.stderr).toContain('[try_py] CORE_STDOUT_NOISE');
  }, 180_000);

  test('async Python node passes full conformance suite via installed launcher', async () => {
    const dir = makeTempDir('fnet-call1-py-async-', {
      'fnode.yml': `name: call1-py-async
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
  s::runtime.type: python
  runtime:
    typed_flags: true
    validate_input: true
`,
      'src/index.py': `${PY_CORE_HELPERS}

async def default(mode="echo", name="world", count=0, context=None, **kwargs):
    return _handle(mode=mode, name=name, count=count, context=context)
`,
    });

    buildPyNode(dir);
    const wsDir = path.join(dir, '.workspace');
    const staged = await compilePythonLauncher({
      workspaceDir: wsDir,
      binName: 'call1-py-async',
      projectName: 'call1-py-async',
      projectVersion: '0.1.0',
      pythonExe: HAS_PREINSTALLED_DEPS ? PYTHON_BIN : null,
    });

    const fakeHome = makeTempDir('fnet-call1-py-async-home-');
    runCall1Conformance({
      runtime: 'python',
      bin: staged.file,
      cwd: dir,
      baseEnv: { HOME: fakeHome, USERPROFILE: fakeHome },
    });
  }, 180_000);

  test.skipIf(!HAS_CONDA)('L12/L5: real conda launcher via fnode build + fnode cli:compile + fnode cli:install runs call/1 end-to-end', () => {
    const dir = makeTempDir('fnet-call1-py-conda-', {
      'fnode.yml': `name: call1-py-conda
features:
  s::runtime.type: python
  runtime:
    typed_flags: true
`,
      'src/index.py': `def default(name="world", **kwargs):
    print("CONDA_NOISE")
    return {"via": "conda", "name": name}
`,
    });
    const fakeHome = makeTempDir('fnet-call1-py-conda-home-');
    const env = { ...process.env, NO_COLOR: '1', HOME: fakeHome, USERPROFILE: fakeHome };
    const rBuild = spawnSync('bun', [FNODE_CLI, 'build'], { cwd: dir, env, encoding: 'utf8', timeout: 240_000 });
    expect({ status: rBuild.status, err: rBuild.stderr }).toMatchObject({ status: 0 });
    const rComp = spawnSync('bun', [FNODE_CLI, 'cli:compile'], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 });
    expect({ status: rComp.status, err: rComp.stderr }).toMatchObject({ status: 0 });
    const rInst = spawnSync('bun', [FNODE_CLI, 'cli:install', '--yes'], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 });
    expect({ status: rInst.status, err: rInst.stderr }).toMatchObject({ status: 0 });

    const reg = JSON.parse(fs.readFileSync(path.join(fakeHome, '.fnet', 'metadata', 'binaries.json'), 'utf8'));
    const rec = reg.binaries['call1-py-conda'] || reg.binaries['call1-py-conda.cmd'];
    expect(rec?.path.startsWith(fakeHome)).toBe(true);
    expect(rec?.protocols).toEqual(['call/1']);
    expect(rec?.runtime).toBe('python');
    expect(rec?.relocatable).toBe(false);

    const rCall = spawnSync(rec.path, ['--cli-mode', 'call'], {
      cwd: dir,
      env,
      input: '{"name":"Conda"}\n',
      encoding: 'utf8',
    });
    expect(rCall.status).toBe(0);
    expect(JSON.parse(rCall.stdout.trim())).toEqual({ via: 'conda', name: 'Conda' });
    expect(rCall.stderr).toContain('CONDA_NOISE');
  }, 240_000);
});
