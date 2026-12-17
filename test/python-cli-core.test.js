import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import deployToPypi from '../src/builder/deploy/pypi/index.js';
import { computePythonCliMeta } from '../src/builder/api/init-features/python.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const PYTHON_BIN = ['python3', 'python'].find(
  bin => spawnSync(bin, ['--version'], { stdio: 'ignore' }).status === 0
);

const TMP_DIRS = [];
function makeTempDir(prefix, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_DIRS.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function runPyCli(projectDir, args = [], extraEnv = {}) {
  const wsSrc = path.join(projectDir, '.workspace', 'src');
  const cliFile = path.join(wsSrc, 'cli', 'index.py');
  return spawnSync(PYTHON_BIN, [cliFile, ...args], {
    cwd: projectDir,
    encoding: 'utf8',
    env: { ...process.env, PYTHONPATH: wsSrc, ...extraEnv },
  });
}

const SAMPLE_SCHEMA_YAML = `input:
  type: object
  $defs:
    Email:
      type: string
      description: "Contact email address"
  required: [name]
  properties:
    name:
      type: string
      description: "Caller name"
    count:
      type: integer
      default: 1
      description: "Item count"
    ratio:
      type: number
    flag:
      type: boolean
    role:
      type: string
      enum: [user, admin]
      description: "Access role"
    email:
      $ref: "#/$defs/Email"
    tags:
      type: array
      items:
        type: string
    user:
      type: object
      properties:
        id:
          type: integer
          description: "User id"
`;

const SAMPLE_CORE_PY = `from cli._flownet import FlowError

def default(name="world", count=1, flag=False, fail=False, **kwargs):
    if fail in (True, "true", "True", "1"):
        raise FlowError("The counter has no matcha", name="item.unknown", code="NOT_ON_MENU", status=404)
    out = {
        "name": name,
        "nameType": type(name).__name__,
        "count": count,
        "countType": type(count).__name__,
        "flag": flag,
        "flagType": type(flag).__name__,
    }
    for k, v in kwargs.items():
        out[k] = v
    return out
`;

describe('Phase 6.1a: Python CLI FlowError, typed_flags, --help, --json, and to-pyip dedup (#253)', () => {
  test('fnode create --runtime python writes s::runtime.typed_flags: true', () => {
    const parent = makeTempDir('fnet-py-create-');
    const r = spawnSync(
      process.execPath,
      [FNODE_CLI, 'create', '--name', 'py-fresh', '--runtime', 'python', '--no-build', '--no-git'],
      { cwd: parent, encoding: 'utf8' }
    );
    expect(r.status).toBe(0);
    const yml = fs.readFileSync(path.join(parent, 'py-fresh', 'fnode.yml'), 'utf8');
    expect(yml).toContain('s::runtime.type: python');
    expect(yml).toContain('s::runtime.typed_flags: true');
  });

  test('FlowError lives inside package namespace (cli/_flownet.py), prints clean stderr, and supports FLOWNET_TRACEBACK=1', () => {
    if (!PYTHON_BIN) return;

    const dir = makeTempDir('fnet-py-err-', {
      'fnode.yml': 'name: py-err-test\nfeatures:\n  s::runtime.type: python\n  s::runtime.typed_flags: true\n',
      'src/index.py': SAMPLE_CORE_PY,
    });
    const build = spawnSync(process.execPath, [FNODE_CLI, 'build', '--mode', 'file'], { cwd: dir, encoding: 'utf8' });
    expect(build.status).toBe(0);

    // No top-level fnode_runtime.py — module is package-local under cli/_flownet.py
    expect(fs.existsSync(path.join(dir, '.workspace', 'src', 'fnode_runtime.py'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.workspace', 'src', 'cli', '_flownet.py'))).toBe(true);

    // Clean stderr without traceback by default
    const rErr = runPyCli(dir, ['--name', 'Ada', '--fail', 'true']);
    expect(rErr.status).toBe(1);
    expect(rErr.stderr.trim()).toBe('Error: The counter has no matcha');
    expect(rErr.stderr).not.toContain('Traceback (most recent call last)');

    // Opt-in full traceback via FLOWNET_TRACEBACK=1
    const rTb = runPyCli(dir, ['--name', 'Ada', '--fail', 'true'], { FLOWNET_TRACEBACK: '1' });
    expect(rTb.status).toBe(1);
    expect(rTb.stderr).toContain('Traceback (most recent call last)');
    expect(rTb.stderr).toContain('The counter has no matcha');

    // BrokenPipeError (EPIPE) exits 0 quietly with no stderr noise
    if (process.platform !== 'win32') {
      const wsSrc = path.join(dir, '.workspace', 'src');
      const cliFile = path.join(wsSrc, 'cli', 'index.py');
      const epipeCmd = `PYTHONPATH="${wsSrc}" "${PYTHON_BIN}" "${cliFile}" --name "${'x'.repeat(200000)}" --stdout-format json 2>"${path.join(dir, 'epipe.err')}" | head -c 1 >/dev/null; echo $?`;
      const rPipe = spawnSync('sh', ['-c', epipeCmd], { encoding: 'utf8' });
      expect(rPipe.status).toBe(0);
      expect(fs.readFileSync(path.join(dir, 'epipe.err'), 'utf8').trim()).toBe('');
    }
  });

  test('legacy projects without typed_flags: true preserve raw string flags and allow positional args', () => {
    if (!PYTHON_BIN) return;

    const dir = makeTempDir('fnet-py-legacy-flags-', {
      'fnode.yml': `name: py-legacy\nfeatures:\n  s::runtime.type: python\n${SAMPLE_SCHEMA_YAML}`,
      'src/index.py': `def default(name="world", count="1", **kwargs):
    return {"name": name, "count": count, "countType": type(count).__name__, "extra": kwargs}
`,
    });
    const build = spawnSync(process.execPath, [FNODE_CLI, 'build', '--mode', 'file'], { cwd: dir, encoding: 'utf8' });
    expect(build.status).toBe(0);

    // --count 5 stays string "5" when typed_flags is off
    const r = runPyCli(dir, ['--name', 'Ada', '--count', '5', '--stdout-format', 'json']);
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.count).toBe('5');
    expect(out.countType).toBe('str');

    // Flag-like value after --name stays a value
    const rVal = runPyCli(dir, ['--name', '--version', '--stdout-format', 'json']);
    expect(rVal.status).toBe(0);
    expect(JSON.parse(rVal.stdout).name).toBe('--version');

    // --help still works from input: schema even when typed_flags is off
    const rHelp = runPyCli(dir, ['--help']);
    expect(rHelp.status).toBe(0);
    expect(rHelp.stdout).toContain('--name <string> (required)');
    expect(rHelp.stdout).toContain('Caller name');
    expect(rHelp.stdout).toContain('[default: 1]');
    expect(rHelp.stdout).toContain('[enum: "user", "admin"]');
    expect(rHelp.stdout).toContain('--user.id <integer>');
    expect(rHelp.stdout).toContain('Contact email address');
  });

  test('typed_flags: true coerces schema types, handles --no-flag, repeats, nested dots, and refuses positional args', () => {
    if (!PYTHON_BIN) return;

    const dir = makeTempDir('fnet-py-typed-', {
      'fnode.yml': `name: py-typed\nfeatures:\n  s::runtime.type: python\n  s::runtime.typed_flags: true\n${SAMPLE_SCHEMA_YAML}`,
      'src/index.py': SAMPLE_CORE_PY,
    });
    const build = spawnSync(process.execPath, [FNODE_CLI, 'build', '--mode', 'file'], { cwd: dir, encoding: 'utf8' });
    expect(build.status).toBe(0);

    // String stays string ("007"), int -> int (3), float -> float (1.5), bare --flag -> True, dotted user.id -> int, array repeats
    const r = runPyCli(dir, [
      '--name', '007',
      '--count', '3',
      '--ratio', '1.5',
      '--flag',
      '--user.id', '7',
      '--tags', 'alpha',
      '--tags', 'beta',
      '--stdout-format', 'json',
    ]);
    expect(r.status).toBe(0);
    const o = JSON.parse(r.stdout);
    expect(o.name).toBe('007');
    expect(o.nameType).toBe('str');
    expect(o.count).toBe(3);
    expect(o.countType).toBe('int');
    expect(o.ratio).toBe(1.5);
    expect(o.flag).toBe(true);
    expect(o.flagType).toBe('bool');
    expect(o.user).toEqual({ id: 7 });
    expect(o.tags).toEqual(['alpha', 'beta']);

    // Single value for array-typed flag wraps as list, negative integer parses cleanly, --no-flag sets False
    const r2 = runPyCli(dir, ['--name', 'true', '--count', '-5', '--no-flag', '--tags', 'solo', '--stdout-format', 'json']);
    expect(r2.status).toBe(0);
    const o2 = JSON.parse(r2.stdout);
    expect(o2.name).toBe('true');
    expect(o2.count).toBe(-5);
    expect(o2.flag).toBe(false);
    expect(o2.tags).toEqual(['solo']);

    // Unexpected positional argument refused cleanly
    const rPos = runPyCli(dir, ['stray-arg']);
    expect(rPos.status).toBe(1);
    expect(rPos.stderr.trim()).toBe('Error: Unexpected positional argument: stray-arg');

    // Invalid integer rejected cleanly
    const rBadInt = runPyCli(dir, ['--name', 'Ada', '--count', 'not-an-int']);
    expect(rBadInt.status).toBe(1);
    expect(rBadInt.stderr).toContain('Error: Invalid integer value for --count');
  });

  test('--json deep-merges with CLI flags, lets --help/--version win, and steps aside if Core or schema declares json', () => {
    if (!PYTHON_BIN) return;

    const dir = makeTempDir('fnet-py-json-', {
      'fnode.yml': `name: py-json\nversion: "1.2.3"\nfeatures:\n  s::runtime.type: python\n  s::runtime.typed_flags: true\n${SAMPLE_SCHEMA_YAML}`,
      'src/index.py': SAMPLE_CORE_PY,
    });
    const build = spawnSync(process.execPath, [FNODE_CLI, 'build', '--mode', 'file'], { cwd: dir, encoding: 'utf8' });
    expect(build.status).toBe(0);

    // Deep-merge --json < CLI flags
    const r = runPyCli(dir, [
      '--json', '{"name":"Grace","count":2,"user":{"id":1,"role":"ops"}}',
      '--user.id', '7',
      '--stdout-format', 'json',
    ]);
    expect(r.status).toBe(0);
    const o = JSON.parse(r.stdout);
    expect(o.name).toBe('Grace');
    expect(o.count).toBe(2);
    expect(o.user).toEqual({ id: 7, role: 'ops' });

    // --help and --version win even with malformed --json
    const rHelp = runPyCli(dir, ['--json', '{bad', '--help']);
    expect(rHelp.status).toBe(0);
    expect(rHelp.stdout).toContain('Usage: py-json');

    const rVer = runPyCli(dir, ['--json', '{bad', '-V']);
    expect(rVer.status).toBe(0);
    expect(rVer.stdout.trim()).toBe('py-json 1.2.3');

    // Invalid --json fails cleanly
    const rBad = runPyCli(dir, ['--json', '{not-json']);
    expect(rBad.status).toBe(1);
    expect(rBad.stderr).toContain('Error: Invalid JSON for --json:');

    // Non-object --json with CLI flags warns on stderr and uses CLI flags
    const rNonObj = runPyCli(dir, ['--json', '[1,2,3]', '--name', 'Ada', '--stdout-format', 'json']);
    expect(rNonObj.status).toBe(0);
    expect(rNonObj.stderr).toContain('Warning: --json value is not a JSON object');
    expect(JSON.parse(rNonObj.stdout).name).toBe('Ada');

    // Core declaring a `json` parameter receives `--json` directly without hijacking
    const dirOwnJson = makeTempDir('fnet-py-own-json-', {
      'fnode.yml': 'name: py-own-json\nfeatures:\n  s::runtime.type: python\n',
      'src/index.py': 'def default(json="none"):\n    return {"received": json}\n',
    });
    expect(spawnSync(process.execPath, [FNODE_CLI, 'build', '--mode', 'file'], { cwd: dirOwnJson }).status).toBe(0);
    const rOwn = runPyCli(dirOwnJson, ['--json', 'raw-val', '--stdout-format', 'json']);
    expect(rOwn.status).toBe(0);
    expect(JSON.parse(rOwn.stdout)).toEqual({ received: 'raw-val' });
  });

  test('to-pyip (type: pypi dryRun) ships the shared CLI + package-local _flownet.py with identical behavior and no collision', async () => {
    if (!PYTHON_BIN) return;

    const doc = {
      name: 'sample_py_pkg',
      features: { runtime: { type: 'python', typed_flags: true }, cli: { enabled: true } },
      input: {
        type: 'object',
        required: ['name'],
        properties: {
          name: { type: 'string', description: 'Caller name' },
          count: { type: 'integer', default: 1, description: 'Item count' },
          flag: { type: 'boolean' },
          user: { type: 'object', properties: { id: { type: 'integer', description: 'User id' } } },
        },
      },
    };

    const dir = makeTempDir('fnet-pypi-shared-cli-', {
      'src/default/index.py': `def default(name="world", count=1, flag=False, fail=False, **kwargs):
    if fail in (True, "true", "True", "1"):
        raise RuntimeError("PyPI boom")
    return {"name": name, "count": count, "flag": flag, "user": kwargs.get("user")}
`,
    });

    const res = await deployToPypi({
      atom: { doc, pythonCli: computePythonCliMeta(doc) },
      target: { name: 'py_pub', type: 'pypi', enabled: true, dryRun: true, version: '0.4.0', params: { name: 'pkg_alpha' } },
      onProgress: () => {},
      projectDir: dir,
      dependencies: [{ package: 'h11', version: '0.16.0' }],
      context: { tags: [], project: { projectDir: dir } },
      yamlTarget: { set: () => {} },
    });
    expect(res.deployer.dryRun).toBe(true);

    const outDir = path.join(dir, '.out', 'pkg_alpha');
    expect(fs.existsSync(path.join(outDir, 'pkg_alpha', '_flownet.py'))).toBe(true);
    expect(fs.existsSync(path.join(outDir, 'fnode_runtime.py'))).toBe(false);

    // Run staged PyPI package CLI directly with PYTHONPATH=outDir
    const runPkg = (args) => spawnSync(
      PYTHON_BIN,
      ['-c', 'import sys; from pkg_alpha.cli import main; sys.argv = ["pkg_alpha"] + sys.argv[1:]; main()', ...args],
      { cwd: outDir, encoding: 'utf8', env: { ...process.env, PYTHONPATH: outDir } }
    );

    const rVer = runPkg(['--version']);
    expect(rVer.status).toBe(0);
    expect(rVer.stdout.trim()).toBe('pkg_alpha 0.4.1');

    const rHelp = runPkg(['--help']);
    expect(rHelp.status).toBe(0);
    expect(rHelp.stdout).toContain('--name <string> (required)');
    expect(rHelp.stdout).toContain('--user.id <integer>');

    const rRun = runPkg(['--json', '{"name":"Ada","user":{"id":1,"role":"ops"}}', '--user.id', '9', '--count', '4', '--flag', '--stdout-format', 'json']);
    expect(rRun.status).toBe(0);
    expect(JSON.parse(rRun.stdout)).toEqual({ name: 'Ada', count: 4, flag: true, user: { id: 9, role: 'ops' } });

    const rErr = runPkg(['--name', 'Ada', '--fail', 'true']);
    expect(rErr.status).toBe(1);
    expect(rErr.stderr.trim()).toBe('Error: PyPI boom');
    expect(rErr.stderr).not.toContain('Traceback');

    // Package exports FlowError under its own namespace
    const rImport = spawnSync(
      PYTHON_BIN,
      ['-c', 'from pkg_alpha import FlowError; e = FlowError("x", code="E1", status=400); print(e.code, e.status)'],
      { cwd: outDir, encoding: 'utf8', env: { ...process.env, PYTHONPATH: outDir } }
    );
    expect(rImport.status).toBe(0);
    expect(rImport.stdout.trim()).toBe('E1 400');
  });
});
