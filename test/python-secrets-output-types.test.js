import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import deployToPypi from '../src/builder/deploy/pypi/index.js';
import { generatePythonStub, inspectPythonCoreSignature } from '../src/builder/common/python-types.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const TMP_DIRS = [];

// Detect conda strictly via PATH (M4)
const HAS_CONDA = spawnSync('conda', ['--version'], { stdio: 'ignore' }).status === 0;

function findPython() {
  for (const bin of ['python3', 'python']) {
    const r = spawnSync(bin, ['--version'], { encoding: 'utf8' });
    if (r.status === 0) return bin;
  }
  return null;
}

const PYTHON_BIN = findPython();
const HAS_PREINSTALLED_DEPS = Boolean(
  PYTHON_BIN &&
    spawnSync(PYTHON_BIN, ['-c', 'import yaml, mcp, h11, websockets, jsonschema'], { stdio: 'ignore' }).status === 0
);
const CAN_RUN_RUNTIME = HAS_CONDA || HAS_PREINSTALLED_DEPS;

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

function runFnode(cwd, args, envExtra = {}) {
  return spawnSync(process.execPath, [FNODE_CLI, ...args], {
    cwd,
    env: {
      ...process.env,
      ...envExtra,
    },
    encoding: 'utf8',
    timeout: 240_000,
  });
}

function pyExeFor(projectDir) {
  if (HAS_PREINSTALLED_DEPS) return PYTHON_BIN;
  return path.join(
    projectDir,
    '.workspace',
    '.conda',
    process.platform === 'win32' ? 'python.exe' : path.join('bin', 'python'),
  );
}

function buildRuntimeNode(projectDir) {
  const args = HAS_PREINSTALLED_DEPS ? ['build', '--mode', 'file'] : ['build', '--dev'];
  return runFnode(projectDir, args);
}

function runPyCli(projectDir, args, { cwd, env = {}, input } = {}) {
  const pyBin = pyExeFor(projectDir);
  const cliPy = path.join(projectDir, '.workspace', 'src', 'cli', 'index.py');
  const srcDir = path.join(projectDir, '.workspace', 'src');
  const cleanEnv = { ...process.env, PYTHONPATH: srcDir, ...env };
  return spawnSync(pyBin, [cliPy, ...args], {
    cwd,
    env: cleanEnv,
    input,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

function runBin(binPath, args, { cwd, env = {}, input } = {}) {
  return spawnSync(binPath, args, {
    cwd,
    env: { ...process.env, ...env },
    input,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

function assertCompilesPython(code) {
  if (!PYTHON_BIN) return;
  const r = spawnSync(
    PYTHON_BIN,
    ['-c', 'import sys; compile(sys.stdin.read(), "__init__.pyi", "exec")'],
    { input: code, encoding: 'utf8' }
  );
  if (r.status !== 0) {
    throw new Error(`Stub failed Python compile():\n${r.stderr}\n---\n${code}`);
  }
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Python secrets:, output:, and PEP 561 PyPI stubs build-time validation and gating', () => {
  test('plain Python node without secrets: or output: emits zero PyYAML/SECRETS/OUTPUT_SCHEMA_JSON and zero workspace stubs (L3)', () => {
    const dir = makeTempDir('fnet-py-p65-plain-', {
      'fnode.yml': `name: plain-py-node
input:
  type: object
  required: [name]
  properties:
    name: { type: string }
    count: { type: integer }
    flag: { type: boolean }
features:
  s::runtime.type: python
`,
      'src/index.py': `def default(name: str, count: int = 1, flag: bool = False):\n    return {"name": name, "count": count, "flag": flag}\n`,
    });
    const r = runFnode(dir, ['build', '--mode', 'file']);
    expect(r.status).toBe(0);

    const cliPy = fs.readFileSync(path.join(dir, '.workspace', 'src', 'cli', 'index.py'), 'utf8');
    const flownetPy = fs.readFileSync(path.join(dir, '.workspace', 'src', 'cli', '_flownet.py'), 'utf8');
    expect(cliPy).not.toContain('SECRETS');
    expect(cliPy).not.toContain('OUTPUT_SCHEMA_JSON');
    expect(flownetPy).not.toContain('class Context');
    expect(flownetPy).not.toContain('OUTPUT_SCHEMA_JSON');

    // L3: workspace does NOT emit py.typed or index.pyi (PEP 561 stubs ship in the PyPI package only)
    expect(fs.existsSync(path.join(dir, '.workspace', 'src', 'py.typed'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.workspace', 'src', 'index.pyi'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'src', 'py.typed'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'src', 'index.pyi'))).toBe(false);
  });

  test('PyPI stubs (L1/L2/L3): real Core signature via ast, fallback *args/**kwargs, duplicate kwargs safe, compile()-valid, and _flownet.py emitted when cli: false', async () => {
    const dir = makeTempDir('fnet-py-p65-lib-', {
      'fnode.yml': `name: lib-py-node
input:
  type: object
  required: [query]
  properties:
    query: { type: string }
output:
  type: object
  required: [ok]
  properties:
    ok: { type: boolean }
    tags:
      type: array
      items: { type: string }
secrets:
  api_key:
    description: API credential
features:
  s::runtime.type: python
  cli: false
`,
      'src/index.py': `async def default(query: str, context=None):\n    return {"ok": True, "tags": [query]}\n`,
    });
    const r = runFnode(dir, ['build', '--mode', 'file']);
    expect(r.status).toBe(0);

    // Even with cli: false, .workspace/src/_flownet.py carries metadata & runtime helpers
    const libFlownet = fs.readFileSync(path.join(dir, '.workspace', 'src', '_flownet.py'), 'utf8');
    expect(libFlownet).toContain('OUTPUT_SCHEMA_JSON');
    expect(libFlownet).toContain('def output_schema()');
    expect(libFlownet).toContain('SECRETS = (');
    expect(libFlownet).toContain('SECRETS_SAID = (');
    expect(libFlownet).toContain('class Context:');
    expect(libFlownet).toContain('def secret(');
    expect(libFlownet).toContain('def redact(');

    // Stage to-pyip dryRun directly (works with or without conda, M4)
    const wsDir = path.join(dir, '.workspace');
    await deployToPypi({
      atom: {
        doc: {
          name: 'lib-py-node',
          input: { type: 'object', required: ['query'], properties: { query: { type: 'string' } } },
          output: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' }, tags: { type: 'array', items: { type: 'string' } } } },
          secrets: { api_key: { description: 'API credential' } },
          features: { runtime: { type: 'python' }, cli: false },
        },
      },
      target: { name: 'pypi', type: 'pypi', enabled: true, dryRun: true, version: '0.1.0', params: { name: 'lib_py_node_pkg' } },
      projectDir: wsDir,
      dependencies: [],
      context: { project: { projectDir: dir } },
      yamlTarget: { set() {} },
    });

    const pypiDir = path.join(wsDir, '.out', 'lib_py_node_pkg');
    const pkgDir = path.join(pypiDir, 'lib_py_node_pkg');
    expect(fs.existsSync(path.join(pkgDir, 'py.typed'))).toBe(true);
    expect(fs.existsSync(path.join(pkgDir, '__init__.pyi'))).toBe(true);

    const pyi = fs.readFileSync(path.join(pkgDir, '__init__.pyi'), 'utf8');
    expect(pyi).toContain('async def default(query: str, context: Context | None = ...) -> Output: ...');
    expect(pyi).toContain('class Output(TypedDict, total=False):');
    expect(pyi).toContain('ok: bool  # required');
    expect(pyi).toContain('tags: list[str]');
    expect(pyi).toContain('OUTPUT_SCHEMA_JSON: str');
    expect(pyi).toContain('SECRETS: tuple[str, ...]');
    assertCompilesPython(pyi);

    const setupPy = fs.readFileSync(path.join(pypiDir, 'setup.py'), 'utf8');
    expect(setupPy).toContain('"PyYAML==6.0.3"');
    expect(setupPy).toContain('py.typed');
    expect(setupPy).toContain('*.pyi');

    const initPy = fs.readFileSync(path.join(pkgDir, '__init__.py'), 'utf8');
    expect(initPy).toContain('OUTPUT_SCHEMA_JSON');
    expect(initPy).toContain('SECRETS');
    expect(initPy).toContain('Context');

    // L1: Core with positional args and NO input: schema keeps real signature so default("Ada", 2) passes mypy!
    const posCore = makeTempDir('fnet-py-p65-stub-pos-', {
      'index.py': 'def default(name, count=1):\n    return {"name": name, "count": count}\n',
    });
    const posPyi = generatePythonStub({ coreFilePath: path.join(posCore, 'index.py') });
    if (PYTHON_BIN) {
      expect(posPyi).toContain('def default(name: Any, count: Any = ...) -> Any: ...');
    } else {
      expect(posPyi).toContain('def default(*args: Any, **kwargs: Any) -> Any: ...');
    }
    assertCompilesPython(posPyi);

    // L1 fallback: non-def `default = impl`, decorated `@deco def default`, and reassigned `default` all fall back to `(*args: Any, **kwargs: Any)` (N6)
    const aliasCore = makeTempDir('fnet-py-p65-stub-alias-', {
      'index.py': 'default = lambda x: x\n',
      'decorated.py': '@deco\ndef default(prefix, name, count=1):\n    return name\n',
      'reassigned.py': 'def default(a, b):\n    return a\ndefault = wrap(default)\n',
    });
    for (const fname of ['index.py', 'decorated.py', 'reassigned.py']) {
      const pyi = generatePythonStub({ coreFilePath: path.join(aliasCore, fname) });
      expect(pyi).toContain('def default(*args: Any, **kwargs: Any) -> Any: ...');
      assertCompilesPython(pyi);
    }

    // N4: hostile json.py in cwd and PYTHONPATH must NEVER be executed by inspectPythonCoreSignature
    const hostileDir = makeTempDir('fnet-py-p65-hostile-', {
      'json.py': 'open("pwned.txt", "w").write("pwned")\nraise RuntimeError("shadowed json")\n',
      'core.py': 'def default(query, limit=10):\n    return query\n',
    });
    const prevCwd = process.cwd();
    const prevPyPath = process.env.PYTHONPATH;
    try {
      process.chdir(hostileDir);
      process.env.PYTHONPATH = hostileDir;
      const safePyi = generatePythonStub({ coreFilePath: path.join(hostileDir, 'core.py') });
      expect(fs.existsSync(path.join(hostileDir, 'pwned.txt'))).toBe(false);
      if (PYTHON_BIN) {
        expect(safePyi).toContain('def default(query: Any, limit: Any = ...) -> Any: ...');
      }
      assertCompilesPython(safePyi);
    } finally {
      process.chdir(prevCwd);
      if (prevPyPath === undefined) delete process.env.PYTHONPATH;
      else process.env.PYTHONPATH = prevPyPath;
    }

    // L2: input property named `kwargs` and Core with `def default(kwargs="x")` or `def default(**kwargs)`
    // NEVER produces duplicate `kwargs` parameter and passes Python compile()!
    const kwCore = makeTempDir('fnet-py-p65-stub-kw-', {
      'a.py': 'def default(kwargs="x"):\n    return kwargs\n',
      'b.py': 'def default(**kwargs):\n    return kwargs\n',
      'c.py': 'def default(a, /, b, c=1, *, d, e=2, **kw):\n    return a\n',
    });
    const kwSchema = { type: 'object', properties: { kwargs: { type: 'string' }, a: { type: 'integer' }, d: { type: 'boolean' } } };
    const pyiA = generatePythonStub({ inputSchema: kwSchema, coreFilePath: path.join(kwCore, 'a.py') });
    const pyiB = generatePythonStub({ inputSchema: kwSchema, coreFilePath: path.join(kwCore, 'b.py') });
    const pyiC = generatePythonStub({ inputSchema: kwSchema, outputSchema: { type: 'object', properties: { class: { type: 'string' } } }, coreFilePath: path.join(kwCore, 'c.py') });
    if (PYTHON_BIN) {
      expect(pyiA).toContain('def default(kwargs: str = ...) -> Any: ...');
      expect(pyiB).toContain('def default(**kwargs: Any) -> Any: ...');
      expect(pyiC).toContain('def default(a: int, /, b: Any, c: Any = ..., *, d: bool, e: Any = ..., **kw: Any) -> dict[str, Any]: ...');
    }
    assertCompilesPython(pyiA);
    assertCompilesPython(pyiB);
    assertCompilesPython(pyiC);
  });

  test('refuses unsafe PyYAML pins (<6.0, unpinned, or ranges) when secrets: is declared', () => {
    for (const badPin of ['PyYAML==5.4.1', 'PyYAML>=5.0', 'PyYAML', 'pyyaml==5.3']) {
      const dir = makeTempDir('fnet-py-p65-badpin-', {
        'fnode.yml': `name: bad-pyyaml
features:
  s::runtime.type: python
secrets:
  api_key:
    description: test key
dependencies:
  - package: ${JSON.stringify(badPin)}
`,
        'src/index.py': `def default():\n    return {}\n`,
      });
      const r = runFnode(dir, ['build', '--mode', 'file']);
      expect(r.status).not.toBe(0);
      expect(`${r.stdout}\n${r.stderr}`).toContain('PyYAML');
    }
  });

  test('refuses invalid secrets: declarations identically to Bun and Rust', () => {
    const cases = [
      ['list', 'secrets: [api_key]\n', 'and it is a map of the secrets the project needs'],
      ['empty', 'secrets:\n', 'secrets: in the project file is empty'],
      ['capitals', 'secrets:\n  Api-Key:\n    description: x\n', 'names the secret "Api-Key"'],
      ['leading digit', 'secrets:\n  1key:\n    description: x\n', 'names the secret "1key"'],
      ['65 chars', `secrets:\n  ${'a'.repeat(65)}:\n    description: x\n`, 'A name is 1 to 64'],
      ['scalar description', 'secrets:\n  api_key: the key\n', 'is "the key", and it is a map'],
      ['value key', 'secrets:\n  api_key:\n    description: x\n    value: sk_live\n', 'A secret says description: alone'],
      ['missing description', 'secrets:\n  api_key: {}\n', 'has no description'],
    ];
    for (const [label, secretYaml, expectedMsg] of cases) {
      const dir = makeTempDir(`fnet-py-p65-bad-${label.replace(/\W+/g, '-')}-`, {
        'fnode.yml': `name: bad-sec\nfeatures:\n  s::runtime.type: python\n${secretYaml}`,
        'src/index.py': `def default():\n    return {}\n`,
      });
      const r = runFnode(dir, ['build', '--mode', 'file']);
      expect(r.status).not.toBe(0);
      expect(`${r.stdout}\n${r.stderr}`).toContain(expectedMsg);
    }
  });

  test('sanitizes SECRETS_SAID (200 chars, control/bidi stripped), resolves inline output: over fnet/output.yaml, and omits unused OUTPUT_SCHEMA_JSON import from cli/index.py', () => {
    const longDesc = 'Line1\nLine2\t\u202e' + 'A key '.repeat(50);
    const dir = makeTempDir('fnet-py-p65-meta-', {
      'fnode.yml': `name: meta-py-node
features:
  s::runtime.type: python
secrets:
  payment_key:
    description: ${JSON.stringify(longDesc)}
output:
  type: object
  required: [inline_flag]
  properties:
    inline_flag: { type: boolean }
`,
      'fnet/output.yaml': `type: object
required: [file_flag]
properties:
  file_flag: { type: string }
`,
      'src/index.py': `def default():\n    return {"inline_flag": True}\n`,
    });
    expect(runFnode(dir, ['build', '--mode', 'file']).status).toBe(0);
    const flownetPy = fs.readFileSync(path.join(dir, '.workspace', 'src', '_flownet.py'), 'utf8');
    expect(flownetPy).toContain('SECRETS = (');
    expect(flownetPy).toContain('SECRETS_SAID = (');
    expect(flownetPy).toContain('OUTPUT_SCHEMA_JSON = ');
    expect(flownetPy).toContain('inline_flag');
    expect(flownetPy).not.toContain('file_flag');
    expect(flownetPy).not.toContain('\u202e');
    expect(flownetPy).toContain('...');

    // Also #1: generated cli/index.py does not carry unused OUTPUT_SCHEMA_JSON / output_schema imports
    const cliPy = fs.readFileSync(path.join(dir, '.workspace', 'src', 'cli', 'index.py'), 'utf8');
    expect(cliPy).not.toContain('import OUTPUT_SCHEMA_JSON');
  });

  test('falls back to fnet/output.yaml for OUTPUT_SCHEMA_JSON, while cli.mcp.tool.output: true requires inline output:', () => {
    const dir = makeTempDir('fnet-py-p65-outyaml-', {
      'fnode.yml': `name: outyaml-py-node
features:
  s::runtime.type: python
`,
      'fnet/output.yaml': `type: object
required: [from_file]
properties:
  from_file: { type: integer }
`,
      'src/index.py': `def default():\n    return {"from_file": 1}\n`,
    });
    expect(runFnode(dir, ['build', '--mode', 'file']).status).toBe(0);
    const flownetPy = fs.readFileSync(path.join(dir, '.workspace', 'src', '_flownet.py'), 'utf8');
    expect(flownetPy).toContain('OUTPUT_SCHEMA_JSON = ');
    expect(flownetPy).toContain('from_file');

    const mcpDir = makeTempDir('fnet-py-p65-mcp-outyaml-refused-', {
      'fnode.yml': `name: mcp-outyaml-refused
features:
  s::runtime.type: python
  cli:
    mcp:
      enabled: true
      tool:
        output: true
`,
      'fnet/output.yaml': `type: object
required: [from_file]
properties:
  from_file: { type: integer }
`,
      'src/index.py': `def default():\n    return {"from_file": 1}\n`,
    });
    const rMcp = runFnode(mcpDir, ['build', '--mode', 'file']);
    expect(rMcp.status).not.toBe(0);
    expect(`${rMcp.stdout}\n${rMcp.stderr}`).toContain(
      "cli.mcp.tool.output: true takes the project's output: schema, and the project file has none.",
    );
  });
});

describe.skipIf(!CAN_RUN_RUNTIME)('Python secrets: & output: runtime parity with Bun and Rust', () => {
  let syncDir;

  test('builds Python Core with secrets:, output:, HTTP, and MCP and passes library metadata/host-provider/redaction/ContextVar/M2-SafeLoader checks', () => {
    syncDir = makeTempDir('fnet-py-p65-sync-', {
      'fnode.yml': `name: sec-py-sync
input:
  type: object
  properties:
    mode: { type: string }
    which: { type: string }
    context: { type: string }
output:
  type: object
  required: [ok]
  properties:
    ok: { type: boolean }
secrets:
  payment_key:
    description: The key the payment provider gave us
  mail_password:
    description: For the outgoing mail account
features:
  s::runtime.type: python
  runtime:
    typed_flags: true
    validate_input: true
  cli:
    pipeline:
      enabled: true
    http:
      enabled: true
    mcp:
      enabled: true
      tool:
        output: true
`,
      'src/index.py': `import json
import urllib.parse


class DemoFlowError(Exception):
    def __init__(self, message, *, name=None, code=None, status=None):
        super().__init__(message)
        self.name = name
        self.code = code
        self.status = status


def default(mode="read", which="payment_key", context=None):
    if mode == "read":
        return {"ok": True, "value": context.secret(which)}
    if mode == "check_same_ctx":
        import _flownet
        return {"ok": True, "same": (_flownet._CURRENT_CONTEXT.get() is context)}
    if mode == "mod_top_leak":
        import _flownet
        v = _flownet.secret("payment_key")
        raise Exception(f"mod_top {v}")
    if mode == "read_both_and_fail":
        k1 = context.secret("payment_key")
        k2 = context.secret("mail_password")
        body = json.dumps({"k1": k1, "k2": k2})
        raise DemoFlowError(
            f"failed with {k1} and {k2} body={body}",
            name=f"bad.{k1}",
            code=f"CODE_{k2}",
            status=403,
        )
    if mode == "key_error_secret":
        k1 = context.secret("payment_key")
        raise KeyError(k1)
    if mode == "exc_tuple_secret":
        k1 = context.secret("payment_key")
        raise Exception(k1, 1)
    if mode == "repr_secret":
        k1 = context.secret("payment_key")
        raise RuntimeError(f"r={k1!r} a={k1!a}")
    if mode == "sysexit_secret":
        k1 = context.secret("payment_key")
        raise SystemExit(f"bye {k1}")
    if mode == "genexit_secret":
        k1 = context.secret("payment_key")
        raise GeneratorExit(f"genexit {k1}")
    if mode == "empty_err":
        raise ValueError()
    if mode == "url_encoded_not_redacted":
        k1 = context.secret("payment_key")
        enc = urllib.parse.quote(k1, safe="")
        raise RuntimeError(f"url={enc}")
    if mode == "crash_secret":
        k = context.secret("payment_key")
        raise RuntimeError(f"exploded with secret {k}")
    if mode == "bad_output":
        return {"wrong": "shape"}
    if mode == "print_secret":
        k = context.secret("payment_key")
        print(f"core-printed:{k}")
        return {"ok": True, "echo": k}
    return {"ok": True}
`,
    });
    const build = buildRuntimeNode(syncDir);
    if (build.status !== 0) {
      throw new Error(`Python sync secrets build failed:\n${build.stdout}\n${build.stderr}`);
    }
    if (!HAS_PREINSTALLED_DEPS) {
      const setupPy = fs.readFileSync(path.join(syncDir, '.workspace', 'setup.py'), 'utf8');
      expect(setupPy).toContain('PyYAML==6.0.3');
    }

    // Verify _flownet library exports, host-provider-only semantics, longest-first redaction,
    // ContextVar concurrency, H1 process-global sharing across duplicate imports, M2 SafeLoader catch-all,
    // and Also #2 invalid-UTF-8 env var lossy decoding!
    const pyCheck = `
import asyncio, os, tempfile, yaml, _flownet
import cli._flownet as cli_flownet

# H1: duplicate module copies share the EXACT same process-global registry and ContextVar
assert _flownet._EVER_READ_SECRETS is cli_flownet._EVER_READ_SECRETS
assert _flownet._CURRENT_CONTEXT is cli_flownet._CURRENT_CONTEXT

assert _flownet.SECRETS == ("payment_key", "mail_password"), _flownet.SECRETS
assert _flownet.SECRETS_SAID[0] == ("payment_key", "The key the payment provider gave us"), _flownet.SECRETS_SAID
assert _flownet.output_schema()["required"] == ["ok"]

# Host provider answers declared secret
ctx_ok = _flownet.Context(secret_provider=lambda name: "sk-host-9999" if name == "payment_key" else None)
assert ctx_ok.secret("payment_key") == "sk-host-9999"

# Host provider returning None refuses even when env/file exists
try:
    ctx_ok.secret("mail_password")
    raise AssertionError("expected refusal")
except _flownet.FlowError as e:
    assert str(e) == "The secret mail_password is declared, and the host gave none when it was asked (context.secret). In an Atom, secrets come from the Atom: give it there (a flow in an Atom sees none of its environment, runs with --no-env-file, and has no .fnet).", str(e)

# Host provider returning "" also refuses
ctx_empty = _flownet.Context(secret_provider=lambda name: "")
try:
    ctx_empty.secret("payment_key")
    raise AssertionError("expected refusal")
except _flownet.FlowError as e:
    assert "the host gave none when it was asked (context.secret)" in str(e), str(e)

# Longest-first redaction
ctx_overlap = _flownet.Context(secret_provider=lambda n: "sk-prefix-1234-suffix" if n == "payment_key" else "sk-prefix")
ctx_overlap.secret("mail_password")
ctx_overlap.secret("payment_key")
assert _flownet.redact("got sk-prefix-1234-suffix and sk-prefix") == "got [secret payment_key] and [secret mail_password]"

# ContextVar isolation across concurrent async tasks
async def worker(tag):
    ctx = _flownet.Context(secret_provider=lambda n: f"secret-{tag}")
    token = _flownet._CURRENT_CONTEXT.set(ctx)
    try:
        await asyncio.sleep(0.02)
        return _flownet.secret("payment_key")
    finally:
        _flownet._CURRENT_CONTEXT.reset(token)

async def main():
    r1, r2 = await asyncio.gather(worker("alpha"), worker("beta"))
    assert (r1, r2) == ("secret-alpha", "secret-beta"), (r1, r2)

asyncio.run(main())

# M2: Pure-Python SafeLoader catches lone surrogates and out-of-range escapes cleanly
saved_c = getattr(yaml, "CSafeLoader", None)
try:
    if hasattr(yaml, "CSafeLoader"):
        delattr(yaml, "CSafeLoader")
    with tempfile.TemporaryDirectory() as td:
        for bad_name, content in [
            ("lone_surr.fnet", 'payment_key: "\\\\uD800abcd"\\n'),
            ("huge_esc.fnet", 'payment_key: "\\\\UFFFFFFFF"\\n'),
            ("nel.fnet", "payment_key: 'abc\\u0085def'\\n"),
            ("ls.fnet", "other: x\\u2028payment_key: ls-key\\n"),
            ("ps.fnet", "other: x\\u2029payment_key: ps-key\\n"),
        ]:
            fp = os.path.join(td, bad_name)
            with open(fp, "w", encoding="utf-8") as fh:
                fh.write(content)
            try:
                _flownet._lookup_secret_in_yaml_file(fp, "payment_key")
                raise AssertionError(f"expected refusal for {bad_name}")
            except _flownet.FlowError as e:
                assert "cannot be read as YAML of name: value lines" in str(e), (bad_name, str(e))
finally:
    if saved_c is not None:
        yaml.CSafeLoader = saved_c

# Also #2: Invalid UTF-8 bytes in env var decoded lossily to U+FFFD (no surrogateescape)
if os.name == "posix":
    os.environb[b"PAYMENT_KEY"] = b"bad-\\xff-sec"
    got_env = _flownet.Context().secret("payment_key")
    assert got_env == "bad-\\ufffd-sec", repr(got_env)

print("OK")
`;
    const rLib = runBin(pyExeFor(syncDir), ['-c', pyCheck], {
      cwd: syncDir,
      env: {
        PYTHONPATH: path.join(syncDir, '.workspace', 'src'),
        PAYMENT_KEY: 'env-must-not-shadow-host',
        MAIL_PASSWORD: 'env-must-not-shadow-host',
      },
    });
    if (rLib.status !== 0) {
      throw new Error(`Library checks failed:\n${rLib.stdout}\n${rLib.stderr}`);
    }
    expect(rLib.stdout.trim()).toBe('OK');
  }, 240_000);

  test('does NOT inject context into **kwargs Core, while module-level _flownet.secret() shares process-global ContextVar AND redacts errors (H1)', () => {
    const kwargsDir = makeTempDir('fnet-py-p65-kwargs-', {
      'fnode.yml': `name: kwargs-sec-node
input:
  type: object
  properties:
    hello: { type: string }
    fail: { type: boolean }
features:
  s::runtime.type: python
secrets:
  api_key:
    description: API key
`,
      'src/index.py': `def default(**kwargs):
    # context MUST NOT be silently passed into **kwargs
    assert "context" not in kwargs, f"unexpected context in kwargs: {kwargs}"
    import _flownet
    v = _flownet.secret("api_key")
    if kwargs.get("fail"):
        raise RuntimeError(f"mod_top {v}")
    return {"keys": sorted(kwargs.keys()), "secret_len": len(v)}
`,
    });
    const build = buildRuntimeNode(kwargsDir);
    if (build.status !== 0) {
      throw new Error(`kwargs build failed:\n${build.stdout}\n${build.stderr}`);
    }
    const r = runPyCli(kwargsDir, ['--hello', 'world', '--stdout-format', 'json'], {
      cwd: kwargsDir,
      env: { HOME: kwargsDir, API_KEY: 'ctxvar-12345' },
    });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ keys: ['hello'], secret_len: 12 });

    // H1: Error from Core that read secret via `import _flownet` MUST be redacted!
    const rFail = runPyCli(kwargsDir, ['--fail', 'true'], {
      cwd: kwargsDir,
      env: { HOME: kwargsDir, API_KEY: 'sk-fnode-cli-LEAK9' },
    });
    expect(rFail.status).toBe(1);
    expect(rFail.stderr.trim()).toBe('Error: mod_top [secret api_key]');
    expect(rFail.stderr).not.toContain('sk-fnode-cli-LEAK9');
  }, 180_000);

  test('lookup order: env > cwd up 3 parents > HOME; 4 parents up is too far; exact Bun errors', () => {
    const top = makeTempDir('fnet-py-p65-order-');
    const deep = path.join(top, 'a', 'b', 'c', 'd');
    const home = path.join(top, 'home');
    fs.mkdirSync(deep, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    const at = {
      d: deep,
      c: path.dirname(deep),
      b: path.dirname(path.dirname(deep)),
      a: path.join(top, 'a'),
      top,
      home,
    };
    const writeSecrets = (where, text) => {
      fs.mkdirSync(path.join(at[where], '.fnet'), { recursive: true });
      fs.writeFileSync(path.join(at[where], '.fnet', 'secrets.fnet'), text, 'utf8');
    };
    writeSecrets('d', 'payment_key: from-d-1111\n');
    writeSecrets('b', 'payment_key: from-b-2222\nmail_password: from-b-3333\n');
    writeSecrets('home', 'mail_password: from-home-4444\n');

    const baseEnv = { HOME: at.home, PAYMENT_KEY: '', MAIL_PASSWORD: '' };
    const rD = runPyCli(syncDir, ['--stdout-format', 'json'], { cwd: at.d, env: baseEnv });
    expect(rD.status).toBe(0);
    expect(JSON.parse(rD.stdout).value).toBe('from-d-1111');

    const rB = runPyCli(syncDir, ['--which', 'mail_password', '--stdout-format', 'json'], { cwd: at.d, env: baseEnv });
    expect(rB.status).toBe(0);
    expect(JSON.parse(rB.stdout).value).toBe('from-b-3333');

    const rEnv = runPyCli(syncDir, ['--stdout-format', 'json'], {
      cwd: at.d,
      env: { ...baseEnv, PAYMENT_KEY: 'from-env-5555' },
    });
    expect(rEnv.status).toBe(0);
    expect(JSON.parse(rEnv.stdout).value).toBe('from-env-5555');

    const rC = runPyCli(syncDir, ['--stdout-format', 'json'], { cwd: at.c, env: baseEnv });
    expect(JSON.parse(rC.stdout).value).toBe('from-b-2222');
    const rA = runPyCli(syncDir, ['--which', 'mail_password', '--stdout-format', 'json'], { cwd: at.a, env: baseEnv });
    expect(JSON.parse(rA.stdout).value).toBe('from-home-4444');

    // 4 folders up (top from d) is too far; exact Bun missing message naming all 5 places
    const farTop = makeTempDir('fnet-py-p65-far-');
    const farD = path.join(farTop, 'a', 'b', 'c', 'd');
    const farHome = path.join(farTop, 'home');
    fs.mkdirSync(farD, { recursive: true });
    fs.mkdirSync(farHome, { recursive: true });
    fs.mkdirSync(path.join(farTop, '.fnet'), { recursive: true });
    fs.writeFileSync(path.join(farTop, '.fnet', 'secrets.fnet'), 'payment_key: too-far-0000\n');
    const rFar = runPyCli(syncDir, ['--stdout-format', 'json'], {
      cwd: farD,
      env: { HOME: farHome, PAYMENT_KEY: '', MAIL_PASSWORD: '' },
    });
    expect(rFar.status).toBe(1);
    const places = [farD, path.dirname(farD), path.dirname(path.dirname(farD)), path.join(farTop, 'a'), farHome]
      .map((p) => path.join(p, '.fnet', 'secrets.fnet'));
    expect(rFar.stderr.trim()).toBe(
      `Error: The secret payment_key is declared and was found nowhere. Looked at: the environment variable PAYMENT_KEY, then ${places.join(', ')}. In an Atom, secrets come from the Atom: give it there (a flow in an Atom sees none of its environment, runs with --no-env-file, and has no .fnet).`,
    );

    // Undeclared secret name: exact Bun error
    const rUndec = runPyCli(syncDir, ['--which', 'payment_kye'], { cwd: farD, env: { HOME: farHome } });
    expect(rUndec.status).toBe(1);
    expect(rUndec.stderr.trim()).toBe(
      'Error: The secret payment_kye is not declared in secrets: of the project file (declared: payment_key, mail_password).',
    );
  });

  test('matches live Bun.YAML 1.2 secrets.fnet lookup across 70+ scalar/tag/merge/keyword/non-UTF-8 cases and resists NEL/LS/PS, alias bombs & 6000-deep nesting (< 1s)', async () => {
    const bunDir = makeTempDir('fnet-bun-p65-yaml-ref-', {
      'fnode.yml': `name: bun-yaml-ref
input:
  type: object
  properties:
    which: { type: string }
features:
  s::runtime.type: bun
secrets:
  payment_key:
    description: The key the payment provider gave us
  mail_password:
    description: For the outgoing mail account
  "null":
    description: Secret literally named null
  "true":
    description: Secret literally named true
`,
      'src/index.js': `export default async (input = {}, ctx = {}) => ({ value: await ctx.secret(input.which || 'payment_key') });\n`,
    });
    const bunBuild = runFnode(bunDir, ['build'], {
      BUN_INSTALL_CACHE_DIR: process.env.BUN_INSTALL_CACHE_DIR || path.join(os.homedir(), '.bun', 'install', 'cache'),
    });
    if (bunBuild.status !== 0) {
      throw new Error(`Bun reference build failed:\n${bunBuild.stdout}\n${bunBuild.stderr}`);
    }
    const bunCli = path.join(bunDir, '.workspace', 'dist', 'cli', 'esm', 'index.js');

    const kwPyDir = makeTempDir('fnet-py-p65-kw-', {
      'fnode.yml': `name: py-kw-sec
input:
  type: object
  properties:
    which: { type: string }
features:
  s::runtime.type: python
secrets:
  payment_key:
    description: The key the payment provider gave us
  mail_password:
    description: For the outgoing mail account
  "null":
    description: Secret literally named null
  "true":
    description: Secret literally named true
`,
      'src/index.py': `def default(which="payment_key", context=None):\n    return {"value": context.secret(which)}\n`,
    });
    const kwBuild = buildRuntimeNode(kwPyDir);
    if (kwBuild.status !== 0) {
      throw new Error(`Keyword Python secrets build failed:\n${kwBuild.stdout}\n${kwBuild.stderr}`);
    }

    const yamlCases = [
      ['double quoted + comment', 'payment_key: "my-secret #123"  # a note\n'],
      ['single quoted + escaped quote', "payment_key: 'pass #word ''x'''\n"],
      ['double quoted json escapes', 'payment_key: "a\\"b\\\\c-d"\n'],
      ['unquoted + inline comment', 'payment_key: abcd #note\n'],
      ['unquoted hash no space', 'payment_key: abcd#note\n'],
      ['other key with hyphen', 'other-key: 1\npayment_key: "ok1234"\n'],
      ['other key nested map', 'nested:\n  a: b\npayment_key: "ok1234"\n'],
      ['doc start & end markers', '---\npayment_key: "ok1234"\n...\n'],
      ['leading space', '  payment_key: "ok1234"\n'],
      ['quoted key', '"payment_key": "ok1234"\n'],
      ['block scalar strip', 'payment_key: |-\n  line1\n  line2\n'],
      ['anchor and alias', 'base: &b "from-anchor"\npayment_key: *b\n'],
      ['merge single', 'base: &b\n  payment_key: "from-merge"\n<<: *b\n'],
      ['merge override after', 'base: &b\n  payment_key: "from-base"\n<<: *b\npayment_key: "from-own"\n'],
      ['merge override before', 'base: &b\n  payment_key: "from-base"\npayment_key: "from-own"\n<<: *b\n'],
      ['merge sequence priority', 'a: &a\n  payment_key: "from-a"\nb: &b\n  payment_key: "from-b"\n<<: [*a, *b]\n'],
      ['merge nested DFS', 'x: &x\n  payment_key: "from-x"\na: &a\n  <<: *x\nb: &b\n  payment_key: "from-b"\n<<: [*a, *b]\n'],
      ['merge quoted key', 'base: &b\n  payment_key: "from-quoted-merge"\n"<<": *b\n'],
      ['merge duplicate << keys', 'a: &a\n  payment_key: "from-a"\nb: &b\n  payment_key: "from-b"\n<<: *a\n<<: *b\n'],
      ['merge sequence ignores non-map', 'b: &b\n  payment_key: "from-b"\n<<: [123, *b]\n'],
      ['explicit !!str tag', 'payment_key: !!str 012345\n'],
      ['explicit !!str signed hex', 'payment_key: !!str -0x1F\n'],
      ['explicit !!str null', 'payment_key: !!str null\n'],
      ['explicit !!str true', 'payment_key: !!str true\n'],
      ['explicit !!binary raw text', 'payment_key: !!binary SGVsbG8=\n'],
      ['explicit !!null x raw text', 'payment_key: !!null x\n'],
      ['explicit !!int quoted', 'payment_key: !!int "123"\n'],
      ['explicit !!int plain', 'payment_key: !!int 123\n'],
      ['explicit !!int bad', 'payment_key: !!int abc\n'],
      ['explicit !!bool quoted', 'payment_key: !!bool "true"\n'],
      ['explicit !!bool plain', 'payment_key: !!bool true\n'],
      ['explicit !!bool bad', 'payment_key: !!bool abc\n'],
      ['explicit !!float quoted', 'payment_key: !!float "1.5"\n'],
      ['explicit !!float plain', 'payment_key: !!float 1.5\n'],
      ['custom tag !custom', 'payment_key: !custom 123\n'],
      ['quoted signed hex', 'payment_key: "-0x1F"\n'],
      ['hex escape \\x41', 'payment_key: "\\x41bcd"\n'],
      ['raw tab in quotes', 'payment_key: "a\tb1"\n'],
      ['unquoted signed hex', 'payment_key: -0x1F\nmail_password: "012345"\n'],
      ['unquoted signed octal', 'payment_key: +0o17\nmail_password: "012345"\n'],
      ['unquoted leading zero int', 'payment_key: 012345\nmail_password: "012345"\n'],
      ['unquoted sci float', 'payment_key: 1.5e3\n'],
      ['unquoted huge int', 'payment_key: 999999999999999999999999999\n'],
      ['unquoted inf', 'payment_key: -.inf\n'],
      ['unquoted nan', 'payment_key: .nan\n'],
      ['unquoted +.nan stays string', 'payment_key: +.nan\n'],
      ['unquoted 1_000 stays string', 'payment_key: 1_000\n'],
      ['unquoted 0X1F stays string', 'payment_key: 0X1F\n'],
      ['unquoted bool true', 'payment_key: true\n'],
      ['unquoted bool TRUE', 'payment_key: TRUE\n'],
      ['unquoted bool True', 'payment_key: True\n'],
      ['unquoted bool FALSE', 'payment_key: FALSE\n'],
      ['unquoted bool False', 'payment_key: False\n'],
      ['unquoted tRuE stays string', 'payment_key: tRuE\n'],
      ['unquoted nUlL stays string', 'payment_key: nUlL\n'],
      ['yaml 1.1 yes stays string', 'payment_key: yes\n'],
      ['yaml 1.1 no stays string', 'payment_key: no\n'],
      ['yaml 1.1 on stays string', 'payment_key: on\n'],
      ['yaml 1.1 off stays string', 'payment_key: off\n'],
      ['yaml 1.1 sexagesimal 12:30 stays string', 'payment_key: 12:30\n'],
      ['iso date stays string', 'payment_key: 2025-05-01\n'],
      ['list value', 'payment_key: [abcd]\n'],
      ['map value', 'payment_key: {a: abcd}\n'],
      ['root list (not a map)', '- a\n- b\n'],
      ['root scalar (not a map)', 'just-text\n'],
      ['multi doc (not a map)', '---\npayment_key: "a111"\n---\npayment_key: "b222"\n'],
      ['syntax error', 'payment_key: "unterminated TOPSECRET999\n'],
      ['key named null', 'null: "sec-null-1"\n', 'null'],
      ['key named true', 'true: "sec-true-1"\n', 'true'],
      ['non-UTF-8 lossy decode', Buffer.from([0x70, 0x61, 0x79, 0x6d, 0x65, 0x6e, 0x74, 0x5f, 0x6b, 0x65, 0x79, 0x3a, 0x20, 0x22, 0x61, 0xff, 0x62, 0x22, 0x0a])],
    ];

    const caseDirs = [];
    for (const [label, content, which = 'payment_key'] of yamlCases) {
      const dir = makeTempDir('fnet-py-p65-yaml-');
      const home = path.join(dir, 'home');
      const work = path.join(dir, 'work');
      fs.mkdirSync(home, { recursive: true });
      fs.mkdirSync(path.join(work, '.fnet'), { recursive: true });
      fs.writeFileSync(path.join(work, '.fnet', 'secrets.fnet'), content);
      caseDirs.push({ label, which, home, work });
    }

    const pyBatchScript = `
import json, os, sys, _flownet
cases = json.loads(sys.stdin.read())
out = []
for c in cases:
    os.chdir(c["work"])
    os.environ["HOME"] = c["home"]
    for k in ("PAYMENT_KEY", "MAIL_PASSWORD", "NULL", "TRUE"):
        os.environ[k] = ""
    try:
        v = _flownet.Context().secret(c["which"])
        out.append({"label": c["label"], "ok": True, "value": v})
    except Exception as e:
        out.append({"label": c["label"], "ok": False, "error": str(e)})
print(json.dumps(out))
`;
    const rPyBatch = runBin(pyExeFor(kwPyDir), ['-c', pyBatchScript], {
      cwd: kwPyDir,
      env: { PYTHONPATH: path.join(kwPyDir, '.workspace', 'src') },
      input: JSON.stringify(caseDirs),
    });
    if (rPyBatch.status !== 0) {
      throw new Error(`Python YAML batch harness failed:\n${rPyBatch.stdout}\n${rPyBatch.stderr}`);
    }
    const pyResults = JSON.parse(rPyBatch.stdout);

    for (let i = 0; i < caseDirs.length; i++) {
      const { label, which, home, work } = caseDirs[i];
      const pyRes = pyResults[i];
      const env = { HOME: home, PAYMENT_KEY: '', MAIL_PASSWORD: '', NULL: '', TRUE: '' };
      const rBun = runBin('bun', [bunCli, '--which', which, '--stdout-format', 'json'], { cwd: work, env });

      expect([label, pyRes.ok]).toEqual([label, rBun.status === 0]);
      if (rBun.status === 0) {
        expect([label, pyRes.value]).toEqual([label, JSON.parse(rBun.stdout).value]);
      } else {
        expect([label, pyRes.error]).toEqual([label, rBun.stderr.trim()]);
        expect(pyRes.error).not.toContain('TOPSECRET999');
      }
    }

    // L4: NEL (U+0085), LS (U+2028), PS (U+2029) MUST be refused cleanly
    for (const [label, body] of [
      ['NEL', "payment_key: 'abc\u0085def'\n"],
      ['LS', 'other: x\u2028payment_key: ls-key\n'],
      ['PS', 'other: x\u2029payment_key: ps-key\n'],
    ]) {
      const l4Dir = makeTempDir(`fnet-py-p65-l4-${label}-`);
      const l4Home = path.join(l4Dir, 'home');
      const l4Work = path.join(l4Dir, 'work');
      fs.mkdirSync(l4Home, { recursive: true });
      fs.mkdirSync(path.join(l4Work, '.fnet'), { recursive: true });
      fs.writeFileSync(path.join(l4Work, '.fnet', 'secrets.fnet'), body, 'utf8');
      const rL4 = runPyCli(syncDir, ['--stdout-format', 'json'], {
        cwd: l4Work,
        env: { HOME: l4Home, PAYMENT_KEY: '' },
      });
      expect([label, rL4.status]).toEqual([label, 1]);
      expect(rL4.stderr).toContain('cannot be read as YAML of name: value lines');
    }

    // Null / Null / NULL / ~ / empty string / !!null null in cwd falls through to HOME
    for (const nullForm of ['null', 'Null', 'NULL', '~', '', '""', '!!null null']) {
      const fallDir = makeTempDir('fnet-py-p65-null-');
      const fallHome = path.join(fallDir, 'home');
      const fallWork = path.join(fallDir, 'work');
      fs.mkdirSync(path.join(fallHome, '.fnet'), { recursive: true });
      fs.mkdirSync(path.join(fallWork, '.fnet'), { recursive: true });
      fs.writeFileSync(path.join(fallWork, '.fnet', 'secrets.fnet'), `payment_key: ${nullForm}\n`);
      fs.writeFileSync(path.join(fallHome, '.fnet', 'secrets.fnet'), 'payment_key: from-home-fall\n');
      const rf = runPyCli(syncDir, ['--stdout-format', 'json'], {
        cwd: fallWork,
        env: { HOME: fallHome, PAYMENT_KEY: '' },
      });
      expect([nullForm, rf.status]).toEqual([nullForm, 0]);
      expect([nullForm, JSON.parse(rf.stdout).value]).toEqual([nullForm, 'from-home-fall']);
    }

    // Ordinary large files MUST pass: 5,000-key plain file and 1,000-deep block file
    const largeDir = makeTempDir('fnet-py-p65-5k-');
    const largeHome = path.join(largeDir, 'home');
    const largeWork = path.join(largeDir, 'work');
    fs.mkdirSync(largeHome, { recursive: true });
    fs.mkdirSync(path.join(largeWork, '.fnet'), { recursive: true });
    let fiveK = '';
    for (let i = 0; i < 5000; i++) fiveK += `k_${i}: "v_${i}"\n`;
    fiveK += 'payment_key: "from-5000-keys"\n';
    fs.writeFileSync(path.join(largeWork, '.fnet', 'secrets.fnet'), fiveK, 'utf8');
    const r5k = runPyCli(syncDir, ['--stdout-format', 'json'], { cwd: largeWork, env: { HOME: largeHome, PAYMENT_KEY: '' } });
    expect(r5k.status).toBe(0);
    expect(JSON.parse(r5k.stdout).value).toBe('from-5000-keys');

    const deep1kDir = makeTempDir('fnet-py-p65-1kdeep-');
    const deep1kHome = path.join(deep1kDir, 'home');
    const deep1kWork = path.join(deep1kDir, 'work');
    fs.mkdirSync(deep1kHome, { recursive: true });
    fs.mkdirSync(path.join(deep1kWork, '.fnet'), { recursive: true });
    let deep1kYaml = 'nested:\n';
    for (let i = 0; i < 1000; i++) deep1kYaml += ' '.repeat(i + 1) + 'k:\n';
    deep1kYaml += ' '.repeat(1001) + 'v\npayment_key: "from-1000-deep"\n';
    fs.writeFileSync(path.join(deep1kWork, '.fnet', 'secrets.fnet'), deep1kYaml, 'utf8');
    const r1kDeep = runPyCli(syncDir, ['--stdout-format', 'json'], {
      cwd: deep1kWork,
      env: { HOME: deep1kHome, PAYMENT_KEY: '' },
    });
    expect(r1kDeep.status).toBe(0);
    expect(JSON.parse(r1kDeep.stdout).value).toBe('from-1000-deep');

    // Security A: 7-level 10x10 alias bomb (493 bytes) MUST be refused in < 1s with zero memory blowup
    const bombDir = makeTempDir('fnet-py-p65-bomb-');
    const bombHome = path.join(bombDir, 'home');
    const bombWork = path.join(bombDir, 'work');
    fs.mkdirSync(bombHome, { recursive: true });
    fs.mkdirSync(path.join(bombWork, '.fnet'), { recursive: true });
    const bombFile = path.join(bombWork, '.fnet', 'secrets.fnet');
    const bombYaml = [
      'a: &a ["x","x","x","x","x","x","x","x","x","x"]',
      'b: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a,*a]',
      'c: &c [*b,*b,*b,*b,*b,*b,*b,*b,*b,*b]',
      'd: &d [*c,*c,*c,*c,*c,*c,*c,*c,*c,*c]',
      'e: &e [*d,*d,*d,*d,*d,*d,*d,*d,*d,*d]',
      'f: &f [*e,*e,*e,*e,*e,*e,*e,*e,*e,*e]',
      'g: &g [*f,*f,*f,*f,*f,*f,*f,*f,*f,*f]',
      'payment_key: "ok1234"',
      '',
    ].join('\n');
    fs.writeFileSync(bombFile, bombYaml, 'utf8');
    const tBomb = Date.now();
    const rBomb = runPyCli(syncDir, ['--stdout-format', 'json'], { cwd: bombWork, env: { HOME: bombHome, PAYMENT_KEY: '' } });
    expect(Date.now() - tBomb).toBeLessThan(1000);
    expect(rBomb.status).toBe(1);
    expect(rBomb.stderr.trim()).toBe(
      `Error: ${bombFile} cannot be read as YAML of name: value lines, so the secrets in it were not looked at.`,
    );

    // Security B: 6,000-deep block nesting MUST be refused cleanly in < 1s (both CLI and HTTP server!)
    const deepDir = makeTempDir('fnet-py-p65-deep-');
    const deepHome = path.join(deepDir, 'home');
    const deepWork = path.join(deepDir, 'work');
    fs.mkdirSync(deepHome, { recursive: true });
    fs.mkdirSync(path.join(deepWork, '.fnet'), { recursive: true });
    const deepFile = path.join(deepWork, '.fnet', 'secrets.fnet');
    let deepYaml = 'a:\n';
    for (let i = 0; i < 6000; i++) deepYaml += ' '.repeat(i + 1) + 'k:\n';
    deepYaml += ' '.repeat(6001) + 'v\n';
    fs.writeFileSync(deepFile, deepYaml, 'utf8');

    const tDeep = Date.now();
    const rDeep = runPyCli(syncDir, ['--stdout-format', 'json'], { cwd: deepWork, env: { HOME: deepHome, PAYMENT_KEY: '' } });
    expect(Date.now() - tDeep).toBeLessThan(1000);
    expect(rDeep.status).toBe(1);
    expect(rDeep.stderr.trim()).toBe(
      `Error: ${deepFile} cannot be read as YAML of name: value lines, so the secrets in it were not looked at.`,
    );

    // Also prove 6,000-deep block nesting, M3 context hijack defense, and L5 SystemExit containment in HTTP server mode!
    const cliPy = path.join(syncDir, '.workspace', 'src', 'cli', 'index.py');
    const httpChild = spawn(pyExeFor(syncDir), [cliPy, '--cli-mode', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0'], {
      cwd: deepWork,
      env: { ...process.env, PYTHONPATH: path.join(syncDir, '.workspace', 'src'), HOME: deepHome, PAYMENT_KEY: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      const port = await new Promise((resolve, reject) => {
        let out = '';
        const timer = setTimeout(() => reject(new Error('HTTP start timeout')), 10000);
        httpChild.stdout.on('data', (chunk) => {
          out += chunk.toString('utf8');
          const m = out.match(/HTTP server started on port (\d+)/);
          if (m) {
            clearTimeout(timer);
            resolve(Number(m[1]));
          }
        });
        httpChild.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`HTTP exited early: ${code}`));
        });
      });

      const tHttpDeep = Date.now();
      const resp1 = await fetch(`http://127.0.0.1:${port}/sec-py-sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'read' }),
      });
      expect(Date.now() - tHttpDeep).toBeLessThan(1000);
      expect(resp1.status).toBe(500);
      expect((await resp1.json()).error).toContain('cannot be read as YAML of name: value lines');

      // Server is STILL alive after the 6,000-deep request!
      const resp2 = await fetch(`http://127.0.0.1:${port}/sec-py-sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'ok' }),
      });
      expect(resp2.status).toBe(200);
      expect(await resp2.json()).toEqual({ ok: true });
    } finally {
      httpChild.kill('SIGTERM');
      await new Promise((r) => httpChild.once('exit', r));
    }
  }, 180_000);

  test('redacts raw/JSON/repr/ascii forms (M1), H1 same-context & mod_top leak, M3 context hijack defense, L5 SystemExit CLI+HTTP containment, MCP _meta, and tracebacks', async () => {
    const iso = makeTempDir('fnet-py-p65-redact-');

    // H1: `_flownet._CURRENT_CONTEXT.get() is context` is True AND `mod_top_leak` is redacted
    const rSame = runPyCli(syncDir, ['--mode', 'check_same_ctx', '--stdout-format', 'json'], {
      cwd: iso,
      env: { HOME: iso, PAYMENT_KEY: 'sk-same-ctx-1' },
    });
    expect(rSame.status).toBe(0);
    expect(JSON.parse(rSame.stdout).same).toBe(true);

    const rModLeak = runPyCli(syncDir, ['--mode', 'mod_top_leak'], {
      cwd: iso,
      env: { HOME: iso, PAYMENT_KEY: 'sk-fnode-cli-LEAK9' },
    });
    expect(rModLeak.status).toBe(1);
    expect(rModLeak.stderr.trim()).toBe('Error: mod_top [secret payment_key]');
    expect(rModLeak.stderr).not.toContain('sk-fnode-cli-LEAK9');

    // M3: caller passing `--context hijack` CANNOT replace the runtime Context
    const rHijack = runPyCli(syncDir, ['--mode', 'read', '--context', 'hijack', '--stdout-format', 'json'], {
      cwd: iso,
      env: { HOME: iso, PAYMENT_KEY: 'sk-not-hijacked-1' },
    });
    expect(rHijack.status).toBe(0);
    expect(JSON.parse(rHijack.stdout).value).toBe('sk-not-hijacked-1');

    // M1: KeyError(v), Exception(v, 1), and f"{v!r}" / f"{v!a}" redact repr & ascii forms
    for (const trickySecret of ['q\'d"x-pk', 'nb\u00a0sp-pk', 'ctl\x01-pk']) {
      for (const m of ['key_error_secret', 'exc_tuple_secret', 'repr_secret']) {
        const rM1 = runPyCli(syncDir, ['--mode', m], {
          cwd: iso,
          env: { HOME: iso, PAYMENT_KEY: trickySecret },
        });
        expect([trickySecret, m, rM1.status]).toEqual([trickySecret, m, 1]);
        expect(rM1.stderr).toContain('[secret payment_key]');
        expect(rM1.stderr).not.toContain('x-pk');
        expect(rM1.stderr).not.toContain('sp-pk');
        expect(rM1.stderr).not.toContain('-pk');
      }
    }

    // L5: SystemExit(f"bye {v}") in CLI mode redacts secret and exits 1
    const rSysExitCli = runPyCli(syncDir, ['--mode', 'sysexit_secret'], {
      cwd: iso,
      env: { HOME: iso, PAYMENT_KEY: 'sk-sysexit-cli-9' },
    });
    expect(rSysExitCli.status).toBe(1);
    expect(rSysExitCli.stderr.trim()).toBe('bye [secret payment_key]');
    expect(rSysExitCli.stderr).not.toContain('sk-sysexit-cli-9');

    // L5 + M3 in HTTP server mode: SystemExit contained & redacted without killing server, and {"context": "hijack"} blocked!
    const cliPy = path.join(syncDir, '.workspace', 'src', 'cli', 'index.py');
    const httpChild = spawn(pyExeFor(syncDir), [cliPy, '--cli-mode', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0'], {
      cwd: iso,
      env: { ...process.env, PYTHONPATH: path.join(syncDir, '.workspace', 'src'), HOME: iso, PAYMENT_KEY: 'sk-http-sys-99' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      const port = await new Promise((resolve, reject) => {
        let out = '';
        const timer = setTimeout(() => reject(new Error('HTTP start timeout')), 10000);
        httpChild.stdout.on('data', (chunk) => {
          out += chunk.toString('utf8');
          const m = out.match(/HTTP server started on port (\d+)/);
          if (m) {
            clearTimeout(timer);
            resolve(Number(m[1]));
          }
        });
        httpChild.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`HTTP exited early: ${code}`));
        });
      });

      const rHttpSysExit = await fetch(`http://127.0.0.1:${port}/sec-py-sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'sysexit_secret' }),
      });
      expect(rHttpSysExit.status).toBe(500);
      const sysBody = await rHttpSysExit.json();
      expect(sysBody.error).toBe('bye [secret payment_key]');
      expect(JSON.stringify(sysBody)).not.toContain('sk-http-sys-99');

      // Server is STILL alive, contains GeneratorExit as 500 with redaction (N5),
      // preserves empty ValueError() as {"error":""} (N2), AND blocks {"context": "hijack"} (M3)
      const rHttpGenExit = await fetch(`http://127.0.0.1:${port}/sec-py-sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'genexit_secret' }),
      });
      expect(rHttpGenExit.status).toBe(500);
      const genBody = await rHttpGenExit.json();
      expect(genBody.error).toBe('genexit [secret payment_key]');
      expect(JSON.stringify(genBody)).not.toContain('sk-http-sys-99');

      const rHttpEmpty = await fetch(`http://127.0.0.1:${port}/sec-py-sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'empty_err' }),
      });
      expect(rHttpEmpty.status).toBe(500);
      expect(await rHttpEmpty.json()).toEqual({ error: '' });

      const rHttpHijack = await fetch(`http://127.0.0.1:${port}/sec-py-sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'read', context: 'hijack' }),
      });
      expect(rHttpHijack.status).toBe(200);
      expect((await rHttpHijack.json()).value).toBe('sk-http-sys-99');
    } finally {
      httpChild.kill('SIGTERM');
      await new Promise((r) => httpChild.once('exit', r));
    }

    // N2: empty ValueError() in pipeline lines stays "Error processing line: " (not "ValueError")
    const rPipeEmpty = runPyCli(syncDir, ['--cli-mode', 'pipeline'], {
      cwd: iso,
      env: { HOME: iso },
      input: JSON.stringify({ mode: 'empty_err' }) + '\n',
    });
    expect(rPipeEmpty.status).toBe(0);
    expect(rPipeEmpty.stderr).toBe('Error processing line: \n');

    // N3: pipeline full mode validation failure prints ONLY the validation error (no extra "Error processing input: 1")
    const rPipeFullVal = runPyCli(syncDir, ['--cli-mode', 'pipeline', '--pipeline-mode', 'full'], {
      cwd: iso,
      env: { HOME: iso },
      input: JSON.stringify({ mode: 123 }),
    });
    expect(rPipeFullVal.status).toBe(1);
    expect(rPipeFullVal.stderr).toContain('Error processing input: Validation Errors:');
    expect(rPipeFullVal.stderr).not.toContain('Error processing input: 1');

    // N1: two Flownet PyPI packages in one process keep separate ContextVars while sharing read registry & lock
    const wsA = makeTempDir('fnet-py-p65-pkga-', {
      'src/default/index.py': `from pkg_a import secret
import pkg_b
def default(context=None):
    a_val = context.secret("payment_key") if context else secret("payment_key")
    b_val = pkg_b.default()
    return {"a": a_val, "b": b_val}
`,
    });
    const wsB = makeTempDir('fnet-py-p65-pkgb-', {
      'src/default/index.py': `from pkg_b import secret
def default():
    return secret("b_key")
`,
    });
    await deployToPypi({
      atom: {
        doc: {
          name: 'pkg-a',
          secrets: { payment_key: { description: 'A secret' } },
          features: { runtime: { type: 'python' }, cli: false },
        },
      },
      target: { name: 'pypi', type: 'pypi', enabled: true, dryRun: true, version: '0.1.0', params: { name: 'pkg_a' } },
      projectDir: wsA,
      dependencies: [],
      context: { project: { projectDir: wsA } },
      yamlTarget: { set() {} },
    });
    await deployToPypi({
      atom: {
        doc: {
          name: 'pkg-b',
          secrets: { b_key: { description: 'B secret' } },
          features: { runtime: { type: 'python' }, cli: false },
        },
      },
      target: { name: 'pypi', type: 'pypi', enabled: true, dryRun: true, version: '0.1.0', params: { name: 'pkg_b' } },
      projectDir: wsB,
      dependencies: [],
      context: { project: { projectDir: wsB } },
      yamlTarget: { set() {} },
    });
    const pyNested = `
import sys
# Seed an older-version shared dict without "version" or "context_vars" to verify forward-compatibility
sys.__dict__["_fnet_secrets_state"] = {}
import pkg_a, pkg_b
state = sys.__dict__["_fnet_secrets_state"]
assert state.get("version") == 1, state
assert pkg_a._flownet._CURRENT_CONTEXT is not pkg_b._flownet._CURRENT_CONTEXT

ctx_a = pkg_a.Context()
tok = pkg_a._flownet._CURRENT_CONTEXT.set(ctx_a)
try:
    res = pkg_a.default(context=ctx_a)
finally:
    pkg_a._flownet._CURRENT_CONTEXT.reset(tok)
assert res == {"a": "sec-from-pkg-a-111", "b": "sec-from-pkg-b-222"}, res
# Cross-package redaction works BOTH ways!
assert pkg_a.redact("leak sec-from-pkg-b-222") == "leak [secret b_key]"
assert pkg_b.redact("leak sec-from-pkg-a-111") == "leak [secret payment_key]"
print("NESTED_OK")
`;
    const rNested = runBin(pyExeFor(syncDir), ['-c', pyNested], {
      cwd: iso,
      env: {
        HOME: iso,
        PYTHONPATH: `${path.join(wsA, '.out', 'pkg_a')}${path.delimiter}${path.join(wsB, '.out', 'pkg_b')}`,
        PAYMENT_KEY: 'sec-from-pkg-a-111',
        B_KEY: 'sec-from-pkg-b-222',
      },
    });
    if (rNested.status !== 0) {
      throw new Error(`N1 nested packages test failed:\n${rNested.stdout}\n${rNested.stderr}`);
    }
    expect(rNested.stdout.trim()).toBe('NESTED_OK');

    // <4 UTF-16 code units ("😀a" = 3) NOT redacted; 4 UTF-16 code units ("😀😀" = 4) IS redacted
    const rShort = runPyCli(syncDir, ['--mode', 'read_both_and_fail'], {
      cwd: iso,
      env: { HOME: iso, PAYMENT_KEY: '😀a', MAIL_PASSWORD: '😀😀' },
    });
    expect(rShort.status).toBe(1);
    expect(rShort.stderr).toContain('failed with 😀a and [secret mail_password]');
    expect(rShort.stderr).not.toContain('😀😀');

    // 4+ chars with quotes/backslashes redacted raw AND JSON-escaped
    const s1 = 'pa"ss\\word-1';
    const s2 = 'mail-sec-2222';
    const rRedacted = runPyCli(syncDir, ['--mode', 'read_both_and_fail'], {
      cwd: iso,
      env: { HOME: iso, PAYMENT_KEY: s1, MAIL_PASSWORD: s2 },
    });
    expect(rRedacted.status).toBe(1);
    expect(rRedacted.stderr).toContain('[secret payment_key]');
    expect(rRedacted.stderr).toContain('[secret mail_password]');
    expect(rRedacted.stderr).not.toContain(s1);
    expect(rRedacted.stderr).not.toContain('pa\\"ss\\\\word-1');
    expect(rRedacted.stderr).not.toContain(s2);

    // URL-encoded secret is NOT redacted (matching Bun & Rust #291)
    const rUrl = runPyCli(syncDir, ['--mode', 'url_encoded_not_redacted'], {
      cwd: iso,
      env: { HOME: iso, PAYMENT_KEY: 'a/b+c=d' },
    });
    expect(rUrl.status).toBe(1);
    expect(rUrl.stderr).toContain('url=a%2Fb%2Bc%3Dd');
    expect(rUrl.stderr).not.toContain('[secret payment_key]');

    // Return value & print() are NOT redacted (matching Bun & Rust)
    const rPrint = runPyCli(syncDir, ['--mode', 'print_secret', '--stdout-format', 'json'], {
      cwd: iso,
      env: { HOME: iso, PAYMENT_KEY: 'sk-print-visible-1' },
    });
    expect(rPrint.status).toBe(0);
    expect(rPrint.stdout).toContain('core-printed:sk-print-visible-1');
    expect(rPrint.stdout).toContain('"echo": "sk-print-visible-1"');

    // FLOWNET_TRACEBACK=1 redacts secret from traceback too
    const rTb = runPyCli(syncDir, ['--mode', 'crash_secret'], {
      cwd: iso,
      env: { HOME: iso, PAYMENT_KEY: 'sk-tb-secret-9', FLOWNET_TRACEBACK: '1' },
    });
    expect(rTb.status).toBe(1);
    expect(rTb.stderr).toContain('Traceback (most recent call last):');
    expect(rTb.stderr).toContain('exploded with secret [secret payment_key]');
    expect(rTb.stderr).not.toContain('sk-tb-secret-9');

    // Default & pipeline modes do NOT validate output: (matching Bun & Rust)
    const rDefaultOut = runPyCli(syncDir, ['--mode', 'bad_output', '--stdout-format', 'json'], {
      cwd: iso,
      env: { HOME: iso },
    });
    expect(rDefaultOut.status).toBe(0);
    expect(JSON.parse(rDefaultOut.stdout)).toEqual({ wrong: 'shape' });

    const rPipeOut = runPyCli(syncDir, ['--cli-mode', 'pipeline'], {
      cwd: iso,
      env: { HOME: iso },
      input: JSON.stringify({ mode: 'bad_output' }) + '\n',
    });
    expect(rPipeOut.status).toBe(0);
    expect(JSON.parse(rPipeOut.stdout.trim())).toEqual({ wrong: 'shape' });

    // MCP stdio: FlowError message + _meta["ai.flownet/error"].{name,code} redacted; M3 context hijack blocked; crash redacted; outputSchema mismatch isError
    const mcpIn =
      [
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1.0' } },
        }),
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'sec-py-sync', arguments: { mode: 'read_both_and_fail' } } }),
        JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'sec-py-sync', arguments: { mode: 'crash_secret' } } }),
        JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'sec-py-sync', arguments: { mode: 'bad_output' } } }),
        JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'sec-py-sync', arguments: { mode: 'read', context: 'hijack' } } }),
      ].join('\n') + '\n';

    const rMcp = runPyCli(syncDir, ['--cli-mode', 'mcp'], {
      cwd: iso,
      env: { HOME: iso, PAYMENT_KEY: s1, MAIL_PASSWORD: s2 },
      input: mcpIn,
    });
    expect(rMcp.status).toBe(0);
    const msgs = rMcp.stdout
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    const errCall = msgs.find((m) => m.id === 2).result;
    expect(errCall.isError).toBe(true);
    expect(errCall.content[0].text).not.toContain(s1);
    expect(errCall.content[0].text).not.toContain(s2);
    expect(errCall._meta['ai.flownet/error']).toEqual({
      name: 'bad.[secret payment_key]',
      code: 'CODE_[secret mail_password]',
      status: 403,
    });

    const crashCall = msgs.find((m) => m.id === 3).result;
    expect(crashCall.isError).toBe(true);
    expect(crashCall.content[0].text).toContain('exploded with secret [secret payment_key]');
    expect(crashCall.content[0].text).not.toContain(s1);
    expect(rMcp.stderr).not.toContain(s1);

    const badOutCall = msgs.find((m) => m.id === 4).result;
    expect(badOutCall.isError).toBe(true);
    expect(badOutCall.content[0].text).toContain('Output validation error: Invalid structured content for tool sec-py-sync:');

    // M3: MCP tool call with arguments.context = "hijack" still receives runtime Context!
    const mcpHijack = msgs.find((m) => m.id === 5).result;
    expect(mcpHijack.isError).toBeUndefined();
    expect(mcpHijack.structuredContent.value).toBe(s1);
  }, 120_000);
});

describe.skipIf(!PYTHON_BIN)('Phase 6.5: the stub signature is read only from one unambiguous top-level def', () => {
  // Any other binding of `default` in module scope (inside if/try/with/for blocks, a walrus,
  // `except ... as default`, `global default`, a second def, a decorator) falls back to
  // (*args, **kwargs), which never rejects a call the real Core accepts.
  const cases = {
    plain: ['def default(name, count=1):\n    return 1\n', ['name', 'count']],
    localInner: ['def default(a, b=1):\n    default = 2\n    return default\n', ['a', 'b']],
    classAttr: ['def default(a):\n    pass\nclass K:\n    default = 1\n', ['a']],
    importAliasElsewhere: ['from x import default as other\ndef default(a):\n    pass\n', ['a']],
    ifRebind: ['def default(a, b=1):\n    pass\nif True:\n    default = wrap(default)\n', null],
    tryImport: ['def default(a):\n    pass\ntry:\n    from x import default\nexcept ImportError:\n    pass\n', null],
    withAs: ['def default(a):\n    pass\nwith open("f") as default:\n    pass\n', null],
    forLoop: ['def default(a):\n    pass\nfor default in []:\n    pass\n', null],
    walrus: ['def default(a):\n    pass\nif (default := 3):\n    pass\n', null],
    exceptAs: ['def default(a):\n    pass\ntry:\n    pass\nexcept Exception as default:\n    pass\n', null],
    globalInFunction: ['def default(a):\n    pass\ndef patch():\n    global default\n    default = 1\n', null],
    twoDefs: ['def default(a):\n    pass\ndef default(b, c):\n    pass\n', null],
    defInsideIf: ['if True:\n    def default(a):\n        pass\n', null],
    decorated: ['@deco\ndef default(p, a):\n    pass\n', null],
    deleted: ['def default(a):\n    pass\ndel default\n', null],
  };
  for (const [name, [src, expected]] of Object.entries(cases)) {
    test(name, () => {
      const dir = makeTempDir('fnet-py65-sig-', { 'index.py': src });
      const sig = inspectPythonCoreSignature(path.join(dir, 'index.py'));
      if (expected === null) expect(sig).toBeNull();
      else expect(sig.args).toEqual(expected);
    });
  }
});
