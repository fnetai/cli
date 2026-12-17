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

// Core uses duck-typed exception attributes (no Flownet import needed — works in workspace & PyPI).
const SAMPLE_CORE_PY = `class MenuError(Exception):
    def __init__(self, message):
        super().__init__(message)
        self.name = "item.unknown"
        self.code = "NOT_ON_MENU"
        self.status = 404

def default(name="world", count=1, flag=False, fail=False, **kwargs):
    if fail in (True, "true", "True", "1"):
        raise MenuError("The counter has no matcha")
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

// Exact baseline Python CLI from origin/main (before PR 6.1a) to verify 37-case parity on non-typed projects.
const BASE_MAIN_CLI_PY = `from default.index import default
import argparse, asyncio, inspect, json

NAME = "py-parity"
VERSION = "1.0.0"

def _declared_params(fn):
    try:
        return {
            p.name for p in inspect.signature(fn).parameters.values()
            if p.kind in (inspect.Parameter.POSITIONAL_OR_KEYWORD, inspect.Parameter.KEYWORD_ONLY)
        }
    except (TypeError, ValueError):
        return set()

def main():
    declared = _declared_params(default)
    cli_handles_version = "version" not in declared
    cli_handles_stdout_format = "stdout_format" not in declared
    parser = argparse.ArgumentParser(description=NAME, allow_abbrev=False, epilog="CLI options: --version, --stdout-format json|pretty")
    _, unknown_args = parser.parse_known_args()
    kwargs = {}
    stdout_format = None
    i = 0
    while i < len(unknown_args):
        arg = unknown_args[i]
        if cli_handles_version and arg == "--version":
            print(f"{NAME} {VERSION}")
            return
        if cli_handles_stdout_format and arg == "--stdout-format":
            if i + 1 < len(unknown_args):
                stdout_format = unknown_args[i + 1]
                i += 2
            else:
                i += 1
            continue
        if cli_handles_stdout_format and arg.startswith("--stdout-format="):
            stdout_format = arg.split("=", 1)[1]
            i += 1
            continue
        if not cli_handles_version and arg.startswith("--version="):
            kwargs["version"] = arg.split("=", 1)[1]
            i += 1
            continue
        if not cli_handles_stdout_format and arg.startswith("--stdout-format="):
            kwargs["stdout_format"] = arg.split("=", 1)[1]
            i += 1
            continue
        key = arg.lstrip("--")
        if not cli_handles_stdout_format and arg == "--stdout-format":
            key = "stdout_format"
        value = unknown_args[i + 1] if i + 1 < len(unknown_args) else None
        kwargs[key] = value
        i += 2
    result = default(**kwargs)
    if inspect.isawaitable(result):
        result = asyncio.run(result)
    if stdout_format in ("json", "pretty"):
        print(json.dumps(result, indent=2, ensure_ascii=False, default=str))
    else:
        print(result)

if __name__ == "__main__":
    main()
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

  test('clean stderr, FLOWNET_TRACEBACK=1, stdout-only BrokenPipeError, and duck-typed error_facts', () => {
    if (!PYTHON_BIN) return;

    const dir = makeTempDir('fnet-py-err-', {
      'fnode.yml': 'name: py-err-test\nfeatures:\n  s::runtime.type: python\n  s::runtime.typed_flags: true\n',
      'src/index.py': `def default(mode="err", name="Ada", **kwargs):
    if mode == "err":
        raise RuntimeError("The counter has no matcha")
    if mode == "pipe":
        raise BrokenPipeError("socket write failed")
    if mode == "big":
        return {"data": "x" * 200000}
    return {"name": name}
`,
    });
    const build = spawnSync(process.execPath, [FNODE_CLI, 'build', '--mode', 'file'], { cwd: dir, encoding: 'utf8' });
    expect(build.status).toBe(0);

    // No top-level fnode_runtime.py — module is package-local under cli/_flownet.py
    expect(fs.existsSync(path.join(dir, '.workspace', 'src', 'fnode_runtime.py'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.workspace', 'src', 'cli', '_flownet.py'))).toBe(true);

    // Clean stderr without traceback by default
    const rErr = runPyCli(dir, ['--mode', 'err']);
    expect(rErr.status).toBe(1);
    expect(rErr.stderr.trim()).toBe('Error: The counter has no matcha');
    expect(rErr.stderr).not.toContain('Traceback (most recent call last)');

    // Opt-in full traceback via FLOWNET_TRACEBACK=1
    const rTb = runPyCli(dir, ['--mode', 'err'], { FLOWNET_TRACEBACK: '1' });
    expect(rTb.status).toBe(1);
    expect(rTb.stderr).toContain('Traceback (most recent call last)');
    expect(rTb.stderr).toContain('The counter has no matcha');

    // BrokenPipeError raised INSIDE the Core must NOT be swallowed as quiet exit 0!
    const rCorePipe = runPyCli(dir, ['--mode', 'pipe']);
    expect(rCorePipe.status).toBe(1);
    expect(rCorePipe.stderr.trim()).toBe('Error: socket write failed');

    // BrokenPipeError on stdout write exits 0 quietly with no stderr noise
    if (process.platform !== 'win32') {
      const wsSrc = path.join(dir, '.workspace', 'src');
      const cliFile = path.join(wsSrc, 'cli', 'index.py');
      const errFile = path.join(dir, 'epipe.err');
      const statusFile = path.join(dir, 'epipe.status');
      const epipeCmd = `( PYTHONPATH="${wsSrc}" "${PYTHON_BIN}" "${cliFile}" --mode big --stdout-format json 2>"${errFile}"; echo $? > "${statusFile}" ) | head -c 1 >/dev/null`;
      const rPipe = spawnSync('sh', ['-c', epipeCmd], { encoding: 'utf8' });
      expect(rPipe.status).toBe(0);
      expect(fs.readFileSync(statusFile, 'utf8').trim()).toBe('0');
      expect(fs.readFileSync(errFile, 'utf8').trim()).toBe('');
    }
  });

  test('non-typed project replays 37 argument cases identically to origin/main', () => {
    if (!PYTHON_BIN) return;

    const dir = makeTempDir('fnet-py-37cases-', {
      'fnode.yml': 'name: py-parity\nversion: "1.0.0"\nfeatures:\n  s::runtime.type: python\n',
      'src/index.py': 'def default(**kwargs):\n    return kwargs\n',
      'base/index.py': BASE_MAIN_CLI_PY,
    });
    const build = spawnSync(process.execPath, [FNODE_CLI, 'build', '--mode', 'file'], { cwd: dir, encoding: 'utf8' });
    expect(build.status).toBe(0);

    const wsSrc = path.join(dir, '.workspace', 'src');
    const baseCli = path.join(dir, 'base', 'index.py');
    const prCli = path.join(wsSrc, 'cli', 'index.py');

    const cases = [
      [],
      ['--version'],
      ['-V'],
      ['-V', '1'],
      ['-Verbose', 'yes'],
      ['--name', 'Ada'],
      ['--name', 'Ada', '--stdout-format', 'json'],
      ['--name', 'Ada', '--stdout-format=json'],
      ['--name', 'Ada', '--stdout-format', 'pretty'],
      ['--name', 'Ada', '--stdout-format', 'raw'],
      ['--stdout-format'],
      ['--json', '{"a":1}'],
      ['--json', '{"a":1}', '--stdout-format', 'json'],
      ['--json', 'notjson'],
      ['--json', '[1,2]'],
      ['--json={"a":1}'],
      ['--count', '5'],
      ['--count', '01234'],
      ['--count', '1_000'],
      ['--flag', 'true'],
      ['--flag', 'True'],
      ['--flag', 'TRUE'],
      ['--flag'],
      ['--no-flag'],
      ['--name=bob'],
      ['--a=b=c'],
      ['--name', '--version'],
      ['--name', '-V'],
      ['--name', '--help'],
      ['---x', 'val'],
      ['--user.id', '7'],
      ['--items', 'a', '--items', 'b'],
      ['--'],
      ['--', '--name', 'Ada'],
      ['positional', 'val'],
      ['--a', '1', '--b', '2', '--stdout-format=pretty'],
      ['--empty', ''],
    ];
    expect(cases).toHaveLength(37);

    const driver = `
import contextlib, io, json, runpy, sys
cases = json.loads(sys.argv[1])
base_cli, pr_cli = sys.argv[2], sys.argv[3]

def run_one(script, argv):
    out, err = io.StringIO(), io.StringIO()
    old_argv = sys.argv
    sys.argv = [script, *argv]
    status = 0
    try:
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            runpy.run_path(script, run_name="__main__")
    except SystemExit as exc:
        if exc.code is None:
            status = 0
        elif isinstance(exc.code, int):
            status = exc.code
        else:
            err.write(str(exc.code) + "\\n")
            status = 1
    except Exception as exc:
        err.write(f"Error: {exc}\\n")
        status = 1
    finally:
        sys.argv = old_argv
    return {"status": status, "stdout": out.getvalue(), "stderr": err.getvalue()}

results = []
for argv in cases:
    results.append({"argv": argv, "base": run_one(base_cli, argv), "pr": run_one(pr_cli, argv)})
print(json.dumps(results))
`;
    const run = spawnSync(PYTHON_BIN, ['-c', driver, JSON.stringify(cases), baseCli, prCli], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, PYTHONPATH: wsSrc },
    });
    expect(run.status).toBe(0);
    const results = JSON.parse(run.stdout);
    expect(results).toHaveLength(37);

    for (const { base: rBase, pr: rPr } of results) {
      expect(rPr.status).toBe(rBase.status);
      expect(rPr.stdout).toBe(rBase.stdout);
      // On success (status 0), stderr must also match identically
      if (rBase.status === 0) {
        expect(rPr.stderr).toBe(rBase.stderr);
      }
    }
  }, 30000);

  test('non-typed project with input: schema still shows curated --help (including % in descriptions)', () => {
    if (!PYTHON_BIN) return;

    const dir = makeTempDir('fnet-py-legacy-help-', {
      'fnode.yml': `name: py-legacy-help\nfeatures:\n  s::runtime.type: python\n${SAMPLE_SCHEMA_YAML}    discount:\n      type: number\n      description: "100% discount %(prog)s rate"\n`,
      'src/index.py': 'def default(**kwargs):\n    return kwargs\n',
    });
    expect(spawnSync(process.execPath, [FNODE_CLI, 'build', '--mode', 'file'], { cwd: dir }).status).toBe(0);

    const rHelp = runPyCli(dir, ['--help']);
    expect(rHelp.status).toBe(0);
    expect(rHelp.stdout).toContain('--name <string> (required)');
    expect(rHelp.stdout).toContain('Caller name');
    expect(rHelp.stdout).toContain('[default: 1]');
    expect(rHelp.stdout).toContain('[enum: "user", "admin"]');
    expect(rHelp.stdout).toContain('--user.id <integer>');
    expect(rHelp.stdout).toContain('Contact email address');
    expect(rHelp.stdout).toContain('100% discount %(prog)s rate');
  });

  test('typed_flags: true matches Rust/Bun rules (strict numbers/bools, leading zero, whole number, --no-*, --, JSON array/object)', () => {
    if (!PYTHON_BIN) return;

    const dir = makeTempDir('fnet-py-typed-', {
      'fnode.yml': `name: py-typed\nversion: "1.2.3"\nfeatures:\n  s::runtime.type: python\n  s::runtime.typed_flags: true\n${SAMPLE_SCHEMA_YAML}`,
      'src/index.py': SAMPLE_CORE_PY,
    });
    const build = spawnSync(process.execPath, [FNODE_CLI, 'build', '--mode', 'file'], { cwd: dir, encoding: 'utf8' });
    expect(build.status).toBe(0);

    // Typed coercion + indent=2 for --stdout-format json + whole number printed as int (1, not 1.0)
    const r = runPyCli(dir, [
      '--name', '007',
      '--count', '3',
      '--ratio', '1.0',
      '--flag',
      '--user.id', '7',
      '--tags', 'alpha',
      '--tags', 'beta',
      '--stdout-format', 'json',
    ]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('\n  "name": "007"'); // indent=2 matches main & Bun
    expect(r.stdout).toContain('"ratio": 1,'); // whole number -> int 1, not 1.0
    const o = JSON.parse(r.stdout);
    expect(o.name).toBe('007');
    expect(o.count).toBe(3);
    expect(o.ratio).toBe(1);
    expect(o.flag).toBe(true);
    expect(o.user).toEqual({ id: 7 });
    expect(o.tags).toEqual(['alpha', 'beta']);

    // Leading-zero untyped stays string ("01234"), underscore "1_000" stays string, Unicode digits stay string, "True"/"TRUE" stay string, --no-<undeclared> -> False
    const rStrict = runPyCli(dir, [
      '--name', 'Ada',
      '--zip', '01234',
      '--sep', '1_000',
      '--uni', '١٢٣',
      '--cap', 'True',
      '--upper', 'TRUE',
      '--no-undeclared',
      '--no-flag',
      '--stdout-format', 'json',
    ]);
    expect(rStrict.status).toBe(0);
    const oStrict = JSON.parse(rStrict.stdout);
    expect(oStrict.zip).toBe('01234');
    expect(oStrict.sep).toBe('1_000');
    expect(oStrict.uni).toBe('١٢٣');
    expect(oStrict.cap).toBe('True');
    expect(oStrict.upper).toBe('TRUE');
    expect(oStrict.undeclared).toBe(false);
    expect(oStrict.flag).toBe(false);

    // Typed integer accepts leading zeros (--count 007 -> 7, matching Rust) while rejecting 1_000 and Unicode digits; typed boolean rejects True/TRUE
    const rZeroInt = runPyCli(dir, ['--name', 'Ada', '--count', '007', '--stdout-format', 'json']);
    expect(rZeroInt.status).toBe(0);
    expect(JSON.parse(rZeroInt.stdout).count).toBe(7);

    expect(runPyCli(dir, ['--name', 'Ada', '--count', '1_000']).status).toBe(1);
    expect(runPyCli(dir, ['--name', 'Ada', '--count', '١٢٣']).status).toBe(1);
    expect(runPyCli(dir, ['--name', 'Ada', '--flag', 'True']).status).toBe(1);
    expect(runPyCli(dir, ['--name', 'Ada', '--flag', 'TRUE']).status).toBe(1);

    // JSON values on array & object flags parse as JSON; invalid JSON is an error
    const rJsonFlags = runPyCli(dir, [
      '--name', 'Ada',
      '--tags', '["x","y"]',
      '--user', '{"id":5,"role":"dev"}',
      '--stdout-format', 'json',
    ]);
    expect(rJsonFlags.status).toBe(0);
    const oJsonFlags = JSON.parse(rJsonFlags.stdout);
    expect(oJsonFlags.tags).toEqual(['x', 'y']);
    expect(oJsonFlags.user).toEqual({ id: 5, role: 'dev' });

    const rBadArr = runPyCli(dir, ['--name', 'Ada', '--tags', '[bad']);
    expect(rBadArr.status).toBe(1);
    expect(rBadArr.stderr).toContain('Invalid JSON array for --tags');

    const rBadObj = runPyCli(dir, ['--name', 'Ada', '--user', '{bad']);
    expect(rBadObj.status).toBe(1);
    expect(rBadObj.stderr).toContain('Invalid JSON object for --user');

    // `--` ends options (trailing `--` OK; anything after `--` is positional and refused)
    const rDashOk = runPyCli(dir, ['--name', 'Ada', '--', '--stdout-format', 'json']);
    expect(rDashOk.status).toBe(1);
    expect(rDashOk.stderr).toContain('Unexpected positional argument: --stdout-format');

    const rDashEnd = runPyCli(dir, ['--name', 'Ada', '--stdout-format', 'json', '--']);
    expect(rDashEnd.status).toBe(0);
    expect(JSON.parse(rDashEnd.stdout).name).toBe('Ada');

    // `-V` is NOT version (removed per #259)
    const rShortV = runPyCli(dir, ['-V']);
    expect(rShortV.status).toBe(1);
    expect(rShortV.stdout).not.toContain('py-typed 1.2.3');
    const rLongVer = runPyCli(dir, ['--version']);
    expect(rLongVer.status).toBe(0);
    expect(rLongVer.stdout.trim()).toBe('py-typed 1.2.3');
  }, 30000);

  test('--json deep-merges, refuses non-object values matching Bun, and steps aside for own json', () => {
    if (!PYTHON_BIN) return;

    const dir = makeTempDir('fnet-py-json-', {
      'fnode.yml': `name: py-json\nversion: "1.2.3"\nfeatures:\n  s::runtime.type: python\n  s::runtime.typed_flags: true\n${SAMPLE_SCHEMA_YAML}`,
      'src/index.py': SAMPLE_CORE_PY,
    });
    expect(spawnSync(process.execPath, [FNODE_CLI, 'build', '--mode', 'file'], { cwd: dir }).status).toBe(0);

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
    expect(runPyCli(dir, ['--json', '{bad', '--help']).status).toBe(0);
    expect(runPyCli(dir, ['--json', '{bad', '--version']).stdout.trim()).toBe('py-json 1.2.3');

    // Invalid --json fails cleanly
    const rBad = runPyCli(dir, ['--json', '{not-json']);
    expect(rBad.status).toBe(1);
    expect(rBad.stderr).toContain('Error: Invalid JSON for --json:');

    // Non-object --json is refused with exit 1 matching Bun (both alone and with CLI flags)
    const rNonObjAlone = runPyCli(dir, ['--json', '[1,2,3]']);
    expect(rNonObjAlone.status).toBe(1);
    expect(rNonObjAlone.stderr.trim()).toBe('Error: Invalid JSON for --json: expected a JSON object');

    const rNonObjWithFlags = runPyCli(dir, ['--json', '[1,2,3]', '--name', 'Ada']);
    expect(rNonObjWithFlags.status).toBe(1);
    expect(rNonObjWithFlags.stderr.trim()).toBe('Error: Invalid JSON for --json: expected a JSON object');

    // Core declaring a `json` parameter receives `--json` directly without hijacking
    const dirOwnJson = makeTempDir('fnet-py-own-json-', {
      'fnode.yml': 'name: py-own-json\nfeatures:\n  s::runtime.type: python\n  s::runtime.typed_flags: true\n',
      'src/index.py': 'def default(json="none"):\n    return {"received": json}\n',
    });
    expect(spawnSync(process.execPath, [FNODE_CLI, 'build', '--mode', 'file'], { cwd: dirOwnJson }).status).toBe(0);
    const rOwn = runPyCli(dirOwnJson, ['--json', 'raw-val', '--stdout-format', 'json']);
    expect(rOwn.status).toBe(0);
    expect(JSON.parse(rOwn.stdout)).toEqual({ received: 'raw-val' });
  }, 30000);

  test('to-pyip (type: pypi dryRun) ships shared CLI + package-local _flownet.py and handles duck-typed facts-bearing Core errors', async () => {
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
      'src/default/index.py': SAMPLE_CORE_PY,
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
    expect(JSON.parse(rRun.stdout)).toMatchObject({ name: 'Ada', count: 4, flag: true, user: { id: 9, role: 'ops' } });

    // Core raises duck-typed MenuError (zero Flownet imports) -> clean stderr in PyPI package
    const rErr = runPkg(['--name', 'Ada', '--fail', 'true']);
    expect(rErr.status).toBe(1);
    expect(rErr.stderr.trim()).toBe('Error: The counter has no matcha');
    expect(rErr.stderr).not.toContain('Traceback');

    // Verify error_facts() extracts name/code/status from the duck-typed PyPI Core error
    const rFacts = spawnSync(
      PYTHON_BIN,
      ['-c', 'import json; from pkg_alpha.lib import default; from pkg_alpha._flownet import error_facts\ntry:\n    default(fail=True)\nexcept Exception as e:\n    print(json.dumps(error_facts(e), sort_keys=True))'],
      { cwd: outDir, encoding: 'utf8', env: { ...process.env, PYTHONPATH: outDir } }
    );
    expect(rFacts.status).toBe(0);
    expect(JSON.parse(rFacts.stdout.trim())).toEqual({
      code: 'NOT_ON_MENU',
      name: 'item.unknown',
      status: 404,
    });
  });
});
