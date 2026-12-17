import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runCall1Conformance } from './fixtures/call-1-conformance.js';
import { compilePythonLauncher } from '../src/builder/runtimes/python/api/compile-launcher.js';
import { installBinary } from '../src/utils/fbin/install.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');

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

const PY_CORE_HELPERS = `class DemoFlowError(Exception):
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

    const prevHome = process.env.HOME;
    const fakeHome = makeTempDir('fnet-call1-py-home-');
    let installedPath;
    try {
      process.env.HOME = fakeHome;
      const installed = await installBinary({ source: staged.file, name: 'call1-py-sync', replace: true });
      expect(installed.record.protocols).toEqual(['call/1']);
      expect(installed.record.runtime).toBe('python');
      expect(installed.record.relocatable).toBe(false);
      installedPath = installed.path;
    } finally {
      process.env.HOME = prevHome;
    }

    runCall1Conformance({
      runtime: 'python',
      bin: installedPath,
      cwd: dir,
      baseEnv: { HOME: fakeHome },
    });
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
      baseEnv: { HOME: fakeHome },
    });
  }, 180_000);
});
