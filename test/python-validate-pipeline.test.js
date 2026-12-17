import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { computePythonCliMeta, PYTHON_JSONSCHEMA_VERSION } from '../src/builder/api/init-features/python.js';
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
const HAS_JSONSCHEMA = Boolean(
  PYTHON_BIN && spawnSync(PYTHON_BIN, ['-c', 'import jsonschema'], { stdio: 'ignore' }).status === 0
);
const HAS_CONDA = spawnSync('conda', ['--version'], { stdio: 'ignore' }).status === 0;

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

afterAll(() => {
  for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
});

function runPyCli(dir, args = [], { input = undefined, env = {}, pythonBin = PYTHON_BIN } = {}) {
  const wsSrc = path.join(dir, '.workspace', 'src');
  const cliFile = path.join(wsSrc, 'cli', 'index.py');
  return spawnSync(pythonBin, [cliFile, ...args], {
    cwd: dir,
    encoding: 'utf8',
    input,
    env: { ...process.env, PYTHONPATH: wsSrc, ...env },
  });
}

describe('Phase 6.1b: Python validate_input (jsonschema + 26 ajv-formats) and --cli-mode pipeline (#253)', () => {
  test('fnode create --runtime python writes validate_input: true; jsonschema pin is strictly gated', () => {
    const parent = makeTempDir('fnet-py61b-create-');
    const r = spawnSync(
      process.execPath,
      [FNODE_CLI, 'create', '--name', 'py-val', '--runtime', 'python', '--no-build', '--no-git'],
      { cwd: parent, encoding: 'utf8' }
    );
    expect(r.status).toBe(0);
    const yml = fs.readFileSync(path.join(parent, 'py-val', 'fnode.yml'), 'utf8');
    expect(yml).toContain('s::runtime.type: python');
    expect(yml).toContain('s::runtime.typed_flags: true');
    expect(yml).toContain('s::runtime.validate_input: true');

    // Gating checks on computePythonCliMeta + mergePythonDependencies
    const noSchema = computePythonCliMeta({ features: { runtime: { type: 'python', validate_input: true } } });
    expect(noSchema.validateInput).toBe(false);
    expect(noSchema.requiredPackages).toEqual([]);

    const valOff = computePythonCliMeta({
      features: { runtime: { type: 'python', typed_flags: true } },
      input: { type: 'object', properties: { name: { type: 'string' } } },
    });
    expect(valOff.validateInput).toBe(false);
    expect(valOff.requiredPackages).toEqual([]);

    const valOn = computePythonCliMeta({
      features: { runtime: { type: 'python', validate_input: true } },
      input: { type: 'object', properties: { name: { type: 'string' } } },
    });
    expect(valOn.validateInput).toBe(true);
    expect(valOn.typedFlags).toBe(true); // validate_input: true implies typed parsing
    expect(valOn.requiredPackages).toEqual([{ package: 'jsonschema', version: PYTHON_JSONSCHEMA_VERSION }]);

    // User-declared jsonschema version is respected (not duplicated/overwritten)
    const mergedUser = mergePythonDependencies(
      [{ package: 'jsonschema', version: '>=4.20,<5' }],
      [{ package: 'numpy', version: '2.0.0' }],
      valOn.requiredPackages
    );
    expect(mergedUser.setupDependencies.map((d) => d.requirement)).toEqual(['jsonschema>=4.20,<5', 'numpy']);
  });

  test('to-pyip (type: pypi dryRun) pins jsonschema==4.26.0 in setup.py ONLY when validate_input: true + input:', async () => {
    const makePkg = async (validateInput, userDeps = []) => {
      const dir = makeTempDir('fnet-py61b-pypi-', {
        'src/default/index.py': 'def default(name="Ada", **kwargs):\n    return {"name": name}\n',
      });
      const doc = {
        name: 'sample_val_pkg',
        features: { runtime: { type: 'python', typed_flags: true, ...(validateInput ? { validate_input: true } : {}) }, cli: { enabled: true } },
        input: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
      };
      const res = await deployToPypi({
        atom: { doc },
        target: { version: '0.1.0', dryRun: true, params: { name: 'sample_val_pkg', package_name: 'sample_val_pkg' } },
        projectDir: dir,
        dependencies: userDeps,
        context: { tags: [] },
        yamlTarget: { set: () => {} },
      });
      return {
        setupPy: fs.readFileSync(path.join(res.deployer.outDir, 'setup.py'), 'utf8'),
        cliPy: fs.readFileSync(path.join(res.deployer.outDir, 'sample_val_pkg', 'cli', 'index.py'), 'utf8'),
      };
    };

    const off = await makePkg(false);
    expect(off.setupPy).not.toContain('jsonschema');
    expect(off.cliPy).not.toContain('_validate_input_value');

    const on = await makePkg(true);
    expect(on.setupPy).toContain(`"jsonschema==${PYTHON_JSONSCHEMA_VERSION}"`);
    expect(on.cliPy).toContain('_validate_input_value');

    const custom = await makePkg(true, [{ package: 'jsonschema', version: '>=4.20,<5' }]);
    expect(custom.setupPy).toContain('"jsonschema>=4.20,<5"');
    expect(custom.setupPy).not.toContain(`jsonschema==${PYTHON_JSONSCHEMA_VERSION}`);
  });

  test('all 26 ajv-formats full stdlib checkers and _apply_defaults (properties, $ref, allOf, nested) work accurately', () => {
    if (!PYTHON_BIN) return;

    const dir = makeTempDir('fnet-py61b-formats-', {
      'fnode.yml': `name: py-formats
features:
  s::runtime.type: python
  s::runtime.typed_flags: true
  s::runtime.validate_input: true
input:
  type: object
  $defs:
    Nested:
      type: object
      properties:
        flag: { type: boolean, default: true }
        tags: { type: array, default: ["a"] }
  allOf:
    - properties:
        role: { type: string, default: "member" }
  properties:
    name: { type: string }
    nested: { $ref: "#/$defs/Nested", default: {} }
    count: { type: integer, default: 1 }
`,
      'src/index.py': 'def default(**kwargs):\n    return kwargs\n',
    });
    expect(spawnSync(process.execPath, [FNODE_CLI, 'build', '--mode', 'file'], { cwd: dir }).status).toBe(0);

    const wsSrc = path.join(dir, '.workspace', 'src');
    const cliFile = path.join(wsSrc, 'cli', 'index.py');
    const checkerDriver = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("py_cli_mod", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

# 1. Test all 26 ajv-formats full checkers directly (works even without jsonschema installed)
assert mod._ajv_format_date("2024-02-29") is True
assert mod._ajv_format_date("2025-02-29") is False
assert mod._ajv_format_date("2025-05-01\\n") is False
assert mod._ajv_format_date("٢٠٢٥-٠٥-٠١") is False

assert mod._ajv_format_time("12:30:45Z", True) is True
assert mod._ajv_format_time("12:30:45", True) is False
assert mod._ajv_format_time("12:30:45", False) is True
assert mod._ajv_format_time("23:59:60Z", True) is True

assert mod._ajv_format_date_time("2025-05-01T12:00:00Z", True) is True
assert mod._ajv_format_date_time("2025-05-01T12:00:00", True) is False
assert mod._ajv_format_date_time("2025-05-01T12:00:00", False) is True

assert mod._ajv_format_duration("P3Y6M4DT12H30M5S") is True
assert mod._ajv_format_duration("P2W") is True
assert mod._ajv_format_duration("P") is False
assert mod._ajv_format_duration("P1DT") is False

assert mod._ajv_format_uri("https://example.com/a?b=1#c") is True
assert mod._ajv_format_uri("not-a-uri") is False
assert bool(mod._FMT_URI_REF_RE.fullmatch("/relative/path?x=1")) is True
assert bool(mod._FMT_URI_TEMPLATE_RE.fullmatch("https://example.com/users/{id}")) is True
assert bool(mod._FMT_URI_TEMPLATE_RE.fullmatch("https://example.com/{bad space}")) is False

assert mod._ajv_format_url("https://example.com/ok") is True
assert mod._ajv_format_url("http://127.0.0.1/local") is False
assert mod._ajv_format_url("http://192.168.1.1/lan") is False

assert bool(mod._FMT_EMAIL_RE.fullmatch("ada@example.com")) is True
assert bool(mod._FMT_EMAIL_RE.fullmatch("not-an-email")) is False
assert mod._ajv_format_hostname("api.example.com.") is True
assert mod._ajv_format_hostname("-bad.example.com") is False
assert bool(mod._FMT_IPV4_RE.fullmatch("192.168.0.1")) is True
assert bool(mod._FMT_IPV4_RE.fullmatch("256.0.0.1")) is False
assert mod._ajv_format_ipv6("2001:db8::1") is True
assert mod._ajv_format_ipv6("fe80::1%eth0") is False
assert mod._ajv_format_regex("^[a-z]+$") is True
assert mod._ajv_format_regex("[unclosed") is False
assert mod._ajv_format_regex("(?i)abc") is False
assert mod._ajv_format_regex("(?P<x>a)") is False
assert bool(mod._FMT_UUID_RE.fullmatch("550e8400-e29b-41d4-a716-446655440000")) is True
assert bool(mod._FMT_UUID_RE.fullmatch("not-a-uuid")) is False
assert bool(mod._FMT_JSON_PTR_RE.fullmatch("/a/b~0c/d~1e")) is True
assert bool(mod._FMT_JSON_PTR_RE.fullmatch("no-leading-slash")) is False
assert bool(mod._FMT_JSON_PTR_FRAG_RE.fullmatch("#/a/b")) is True
assert bool(mod._FMT_JSON_PTR_FRAG_RE.fullmatch("/a/b")) is False
assert bool(mod._FMT_REL_JSON_PTR_RE.fullmatch("0/a/b")) is True
assert bool(mod._FMT_REL_JSON_PTR_RE.fullmatch("1#")) is True
assert bool(mod._FMT_REL_JSON_PTR_RE.fullmatch("01/a")) is False
assert bool(mod._FMT_BYTE_RE.fullmatch("SGVsbG8=")) is True
assert bool(mod._FMT_BYTE_RE.fullmatch("not*base64!")) is False

assert mod._ajv_format_int32(42) is True
assert mod._ajv_format_int32(2147483648) is False
assert mod._ajv_format_int32(True) is True  # bool skipped as non-number per JSON Schema format spec
assert mod._ajv_format_int32(1.5) is False
assert mod._ajv_format_int64(9223372036854775807) is True
assert mod._ajv_format_int64(2 ** 63) is True
assert mod._ajv_format_int64(1e30) is True
assert mod._ajv_format_int64(1.5) is False
assert mod._ajv_format_float(3.14) is True
assert mod._ajv_format_float(float("inf")) is False

# 2. Test _apply_defaults with properties, $ref, allOf, and deep-copy isolation
schema = json.loads(mod.INPUT_SCHEMA_JSON)
d1 = {"name": "Ada"}
d2 = {"name": "Grace"}
mod._apply_defaults(schema, schema, d1, 0)
mod._apply_defaults(schema, schema, d2, 0)
assert d1 == {"name": "Ada", "role": "member", "count": 1, "nested": {"flag": True, "tags": ["a"]}}
d1["nested"]["tags"].append("mutated")
assert d2["nested"]["tags"] == ["a"], "mutable defaults must be deep-copied"
print("OK")
`;
    const run = spawnSync(PYTHON_BIN, ['-c', checkerDriver, cliFile], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, PYTHONPATH: wsSrc },
    });
    expect(run.status).toBe(0);
    expect(run.stdout.trim()).toBe('OK');
  });

  test.if(HAS_JSONSCHEMA || HAS_CONDA)('end-to-end validate_input: required, minimum, $ref schemaPath, enum compact JSON, format, unknown format, allOf defaults, implied typed_flags, raw-string fallback, and pipeline validation', () => {
    const dir = makeTempDir('fnet-py61b-val-e2e-', {
      // Deliberately omits typed_flags to prove validate_input: true implies typed parsing!
      'fnode.yml': `name: py-val-e2e
features:
  s::runtime.type: python
  s::runtime.validate_input: true
  s::cli.pipeline.enabled: true
input:
  type: object
  $defs:
    Email:
      type: string
      format: email
  required: [name]
  allOf:
    - properties:
        role: { type: string, enum: [user, admin], default: "user" }
  properties:
    name: { type: string }
    count: { type: integer, minimum: 1, default: 1 }
    flag: { type: boolean }
    email: { $ref: "#/$defs/Email" }
    custom: { type: string, format: x-unknown-format }
`,
      'src/index.py': 'def default(**kwargs):\n    return kwargs\n',
    });
    const buildArgs = HAS_JSONSCHEMA ? ['build', '--mode', 'file'] : ['build'];
    const build = spawnSync(process.execPath, [FNODE_CLI, ...buildArgs], { cwd: dir, encoding: 'utf8' });
    expect(build.status).toBe(0);
    const pyBin = HAS_JSONSCHEMA ? PYTHON_BIN : path.join(dir, '.workspace', '.conda', 'bin', 'python');

    // Valid input with defaults + implied typed parsing (--count 5 --flag) + unknown format passes
    const rOk = runPyCli(dir, ['--name', 'Ada', '--count', '5', '--flag', '--email', 'ada@example.com', '--custom', 'anything', '--stdout-format', 'json'], { pythonBin: pyBin });
    expect(rOk.status).toBe(0);
    expect(JSON.parse(rOk.stdout)).toEqual({ name: 'Ada', count: 5, flag: true, role: 'user', email: 'ada@example.com', custom: 'anything' });

    // Missing required -> Ajv-shaped Validation Errors: on stderr
    const rMissing = runPyCli(dir, ['--count', '2'], { pythonBin: pyBin });
    expect(rMissing.status).toBe(1);
    expect(rMissing.stderr).toContain('Validation Errors:');
    expect(rMissing.stderr).toContain('keyword: required');
    expect(rMissing.stderr).toContain('missingProperty: name');

    // Raw-string preservation on type-coercion mismatch (--count abc -> Validation Errors: type integer)
    const rBadType = runPyCli(dir, ['--name', 'Ada', '--count', 'abc'], { pythonBin: pyBin });
    expect(rBadType.status).toBe(1);
    expect(rBadType.stderr).toContain('Validation Errors:');
    expect(rBadType.stderr).toContain('keyword: type');
    expect(rBadType.stderr).toContain('must be integer');

    // $ref format violation reports target schemaPath (#/$defs/Email/format), matching Ajv & Rust
    const rBadEmail = runPyCli(dir, ['--name', 'Ada', '--email', 'not-email'], { pythonBin: pyBin });
    expect(rBadEmail.status).toBe(1);
    expect(rBadEmail.stderr).toContain('Validation Errors:');
    expect(rBadEmail.stderr).toContain('schemaPath: #/$defs/Email/format');
    expect(rBadEmail.stderr).toContain('keyword: format');
    expect(rBadEmail.stderr).toContain('must match format "email"');

    // Enum violation formats allowedValues as compact JSON ["user","admin"] matching Rust
    const rBadRole = runPyCli(dir, ['--name', 'Ada', '--role', 'guest'], { pythonBin: pyBin });
    expect(rBadRole.status).toBe(1);
    expect(rBadRole.stderr).toContain('allowedValues: ["user","admin"]');

    // Pipeline lines validates JSON + fills defaults, continues on schema error, exits 0
    const rPipeVal = runPyCli(dir, ['--cli-mode', 'pipeline'], {
      pythonBin: pyBin,
      input: '{"name":"Ada"}\n{"name":"Bad","count":0}\n{"name":"Grace","count":3}\n',
    });
    expect(rPipeVal.status).toBe(0);
    const outLines = rPipeVal.stdout.trim().split('\n').map((l) => JSON.parse(l));
    expect(outLines).toEqual([
      { name: 'Ada', count: 1, role: 'user' },
      { name: 'Grace', count: 3, role: 'user' },
    ]);
    expect(rPipeVal.stderr).toContain('Error processing line: Validation Errors:');

    // Pipeline full fails with exit 1 on schema error
    const rPipeFullBad = runPyCli(dir, ['--cli-mode', 'pipeline', '--pipeline-mode', 'full'], {
      pythonBin: pyBin,
      input: '{"name":"Bad","count":0}',
    });
    expect(rPipeFullBad.status).toBe(1);
    expect(rPipeFullBad.stderr).toContain('Error processing input: Validation Errors:');

    // Pipeline text skips schema validation (passes {"data": ...} even though `name` is required) and prints pretty JSON
    const rPipeText = runPyCli(dir, ['--cli-mode', 'pipeline', '--pipeline-format', 'text'], {
      pythonBin: pyBin,
      input: 'plain-text\n',
    });
    expect(rPipeText.status).toBe(0);
    expect(JSON.parse(rPipeText.stdout)).toEqual({ data: 'plain-text' });
  }, 60000);

  test('--cli-mode pipeline (lines, full, text, underscore flags, errors, lossy UTF-8, async Core, default passthrough, BrokenPipe, legacy mode)', () => {
    if (!PYTHON_BIN) return;

    const dir = makeTempDir('fnet-py61b-pipe-', {
      'fnode.yml': `name: py-pipe
version: "2.0.0"
features:
  s::runtime.type: python
  s::runtime.typed_flags: true
  s::cli.pipeline.enabled: true
`,
      'src/index.py': `async def default(name="world", fail=False, data=None, **kwargs):
    if fail:
        raise RuntimeError("The counter has no matcha")
    out = {"name": name, "extra": kwargs}
    if data is not None:
        out["data"] = data
    return out
`,
    });
    expect(spawnSync(process.execPath, [FNODE_CLI, 'build', '--mode', 'file'], { cwd: dir }).status).toBe(0);

    // 1. lines + json (default): skips blank lines, compact NDJSON, continues on invalid JSON / non-object / Core error, exits 0
    const rLines = runPyCli(dir, ['--cli-mode', 'pipeline'], {
      input: '\n{"name":"Ada"}\n{bad-json\n[1,2]\n{"name":"Bad","fail":true}\n{"name":"Grace"}\n',
    });
    expect(rLines.status).toBe(0);
    const lines = rLines.stdout.trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).not.toContain('\n');
    expect(JSON.parse(lines[0]).name).toBe('Ada');
    expect(JSON.parse(lines[1]).name).toBe('Grace');
    expect(rLines.stderr).toContain('Error processing line:');
    expect(rLines.stderr).toContain('The counter has no matcha');
    expect(rLines.stderr).toContain('expected a JSON object');

    // 2. full + json (underscore flags too): pretty 2-space JSON
    const rFull = runPyCli(dir, ['--cli_mode=pipeline', '--pipeline_mode', 'full', '--pipeline_format=json'], {
      input: '{\n  "name": "Full"\n}\n',
    });
    expect(rFull.status).toBe(0);
    expect(rFull.stdout).toContain('\n  "name": "Full"');
    expect(JSON.parse(rFull.stdout).name).toBe('Full');

    // 3. full + json invalid -> exit 1 with Error processing input:
    const rFullErr = runPyCli(dir, ['--cli-mode', 'pipeline', '--pipeline-mode', 'full'], { input: '{bad' });
    expect(rFullErr.status).toBe(1);
    expect(rFullErr.stderr).toContain('Error processing input:');

    // 4. lines + text with CRLF and invalid UTF-8 bytes (lossy decode into U+FFFD): non-string outputs as pretty JSON (matching Rust)
    const wsSrc = path.join(dir, '.workspace', 'src');
    const cliFile = path.join(wsSrc, 'cli', 'index.py');
    const rText = spawnSync(PYTHON_BIN, [cliFile, '--cli-mode', 'pipeline', '--pipeline-format', 'text'], {
      cwd: dir,
      input: Buffer.concat([Buffer.from('hello-text\r\n'), Buffer.from([0xff, 0xfe, 0x0a])]),
      env: { ...process.env, PYTHONPATH: wsSrc },
    });
    expect(rText.status).toBe(0);
    const textObjs = rText.stdout.toString('utf8').trim().split('\n}\n').map((chunk, idx, arr) => JSON.parse(idx < arr.length - 1 ? `${chunk}\n}` : chunk));
    expect(textObjs).toEqual([
      { name: 'world', extra: {}, data: 'hello-text' },
      { name: 'world', extra: {}, data: '\ufffd\ufffd' },
    ]);

    // 5. full + text -> pretty JSON for objects; raw string for string-returning Core (matching Rust)
    const rFullText = runPyCli(dir, ['--cli-mode', 'pipeline', '--pipeline-mode', 'full', '--pipeline-format', 'text'], {
      input: 'line1\nline2',
    });
    expect(rFullText.status).toBe(0);
    expect(JSON.parse(rFullText.stdout)).toEqual({ name: 'world', extra: {}, data: 'line1\nline2' });

    const strDir = makeTempDir('fnet-py61b-pipe-str-', {
      'fnode.yml': 'name: py-pipe-str\nfeatures:\n  s::runtime.type: python\n  s::runtime.typed_flags: true\n  s::cli.pipeline.enabled: true\n',
      'src/index.py': 'def default(data=""):\n    return f"echo:{data}"\n',
    });
    expect(spawnSync(process.execPath, [FNODE_CLI, 'build', '--mode', 'file'], { cwd: strDir }).status).toBe(0);
    const rStrText = runPyCli(strDir, ['--cli-mode', 'pipeline', '--pipeline-format', 'text'], { input: 'hi\n' });
    expect(rStrText.status).toBe(0);
    expect(rStrText.stdout).toBe('echo:hi\n');

    // 6. Default mode passes --pipeline-mode / --pipeline-format through untouched
    const rDefaultPass = runPyCli(dir, ['--name', 'Ada', '--pipeline-mode', 'custom', '--pipeline-format', 'csv', '--stdout-format', 'json']);
    expect(rDefaultPass.status).toBe(0);
    const oPass = JSON.parse(rDefaultPass.stdout);
    expect(oPass.extra['pipeline-mode']).toBe('custom');
    expect(oPass.extra['pipeline-format']).toBe('csv');

    // 7. Unknown --cli-mode and --pipeline-mode exit 1; unknown --pipeline-format falls through to text (matching Bun & Rust)
    const rBadCli = runPyCli(dir, ['--cli-mode', 'http']);
    expect(rBadCli.status).toBe(1);
    expect(rBadCli.stderr).toContain('Unknown CLI mode: http');
    expect(rBadCli.stderr).toContain('Available modes: default, pipeline');

    const rBadPipeMode = runPyCli(dir, ['--cli-mode', 'pipeline', '--pipeline-mode', 'stream']);
    expect(rBadPipeMode.status).toBe(1);
    expect(rBadPipeMode.stderr).toContain('Unknown pipeline mode: stream');

    const rFallbackFmt = runPyCli(dir, ['--cli-mode', 'pipeline', '--pipeline-format', 'xml'], { input: '<tag/>\n' });
    expect(rFallbackFmt.status).toBe(0);
    expect(JSON.parse(rFallbackFmt.stdout)).toEqual({ name: 'world', extra: {}, data: '<tag/>' });

    // 8. --help includes pipeline options and wins even with --cli-mode pipeline
    const rHelp = runPyCli(dir, ['--cli-mode', 'pipeline', '--help']);
    expect(rHelp.status).toBe(0);
    expect(rHelp.stdout).toContain('--cli-mode <mode>');
    expect(rHelp.stdout).toContain('--pipeline-mode <mode>');

    // 9. BrokenPipeError on stdout in pipeline lines mode exits 0 quietly
    if (process.platform !== 'win32') {
      const errFile = path.join(dir, 'pipe-epipe.err');
      const statusFile = path.join(dir, 'pipe-epipe.status');
      const bigInput = Array.from({ length: 400 }, (_, i) => JSON.stringify({ name: `n${i}_${'x'.repeat(500)}` })).join('\n') + '\n';
      const inFile = path.join(dir, 'pipe-epipe.in');
      fs.writeFileSync(inFile, bigInput, 'utf8');
      const cmd = `( PYTHONPATH="${wsSrc}" "${PYTHON_BIN}" "${cliFile}" --cli-mode pipeline <"${inFile}" 2>"${errFile}"; echo $? > "${statusFile}" ) | head -c 1 >/dev/null`;
      const rPipe = spawnSync('sh', ['-c', cmd], { encoding: 'utf8' });
      expect(rPipe.status).toBe(0);
      expect(fs.readFileSync(statusFile, 'utf8').trim()).toBe('0');
      expect(fs.readFileSync(errFile, 'utf8').trim()).toBe('');
    }

    // 10. Legacy project (typed_flags OFF) with cli.pipeline.enabled: true also supports --cli-mode pipeline
    const legacyDir = makeTempDir('fnet-py61b-legacy-pipe-', {
      'fnode.yml': 'name: py-legacy-pipe\nfeatures:\n  s::runtime.type: python\n  s::cli.pipeline.enabled: true\n',
      'src/index.py': 'def default(name="x", **kwargs):\n    return {"name": name}\n',
    });
    expect(spawnSync(process.execPath, [FNODE_CLI, 'build', '--mode', 'file'], { cwd: legacyDir }).status).toBe(0);
    const rLeg = runPyCli(legacyDir, ['--cli-mode', 'pipeline'], { input: '{"name":"Legacy"}\n' });
    expect(rLeg.status).toBe(0);
    expect(JSON.parse(rLeg.stdout.trim())).toEqual({ name: 'Legacy' });
  }, 30000);

  test('--cli-mode pipeline strict JSON refuses NaN/Infinity input and sanitizes non-finite output (#320)', () => {
    if (!PYTHON_BIN) return;

    // Deliberately omit typed_flags/validate/servers so `import math` is tested under _pipelineEnabled alone.
    const dir = makeTempDir('fnet-py320-pipe-nan-', {
      'fnode.yml': `name: py-pipe-nan
version: "1.0.0"
features:
  s::runtime.type: python
  s::cli.pipeline.enabled: true
`,
      'src/index.py': `def default(emit_non_finite=False, name="ok", **kwargs):
    if emit_non_finite:
        return {
            "nan": float("nan"),
            "pos_inf": float("inf"),
            "neg_inf": float("-inf"),
            "nested": [1.5, float("nan"), (float("inf"), {"inner": float("-inf")})],
            "ok": True,
        }
    return {"name": name}
`,
    });
    expect(spawnSync(process.execPath, [FNODE_CLI, 'build', '--mode', 'file'], { cwd: dir }).status).toBe(0);

    // 1. full + json refuses NaN, Infinity, -Infinity with exit 1
    for (const bad of ['{"n":NaN}', '{"n":Infinity}', '{"n":-Infinity}']) {
      const r = runPyCli(dir, ['--cli-mode', 'pipeline', '--pipeline-mode', 'full', '--pipeline-format', 'json'], {
        input: bad,
      });
      expect(r.status).toBe(1);
      expect(r.stdout).toBe('');
      expect(r.stderr).toContain('Error processing input:');
      expect(r.stderr).toContain('Invalid JSON constant');
    }

    // 2. lines + json refuses NaN/Infinity/-Infinity per line and continues
    const rLines = runPyCli(dir, ['--cli-mode', 'pipeline', '--pipeline-mode', 'lines', '--pipeline-format', 'json'], {
      input: '{"name":"first"}\n{"n":NaN}\n{"n":Infinity}\n{"n":-Infinity}\n{"name":"last"}\n',
    });
    expect(rLines.status).toBe(0);
    const outLines = rLines.stdout.trim().split('\n').map((l) => JSON.parse(l));
    expect(outLines).toEqual([{ name: 'first' }, { name: 'last' }]);
    expect(rLines.stderr).toContain('Invalid JSON constant: NaN');
    expect(rLines.stderr).toContain('Invalid JSON constant: Infinity');
    expect(rLines.stderr).toContain('Invalid JSON constant: -Infinity');

    // 3. Non-finite floats in Core return value serialize as null (valid JSON) in full, lines, and text-object modes
    const expectedNulls = {
      nan: null,
      pos_inf: null,
      neg_inf: null,
      nested: [1.5, null, [null, { inner: null }]],
      ok: true,
    };

    const rFullOut = runPyCli(dir, ['--cli-mode', 'pipeline', '--pipeline-mode', 'full', '--pipeline-format', 'json'], {
      input: '{"emit_non_finite":true}',
    });
    expect(rFullOut.status).toBe(0);
    expect(JSON.parse(rFullOut.stdout)).toEqual(expectedNulls);

    const rLinesOut = runPyCli(dir, ['--cli-mode', 'pipeline', '--pipeline-mode', 'lines', '--pipeline-format', 'json'], {
      input: '{"emit_non_finite":true}\n',
    });
    expect(rLinesOut.status).toBe(0);
    expect(JSON.parse(rLinesOut.stdout.trim())).toEqual(expectedNulls);

    // Also text format when Core returns a non-string dict with non-finite floats
    const dirText = makeTempDir('fnet-py320-pipe-nan-text-', {
      'fnode.yml': `name: py-pipe-nan-text
features:
  s::runtime.type: python
  s::cli.pipeline.enabled: true
`,
      'src/index.py': `def default(data=""):
    return {"data": data, "v": float("nan")}
`,
    });
    expect(spawnSync(process.execPath, [FNODE_CLI, 'build', '--mode', 'file'], { cwd: dirText }).status).toBe(0);
    const rTextOut = runPyCli(dirText, ['--cli-mode', 'pipeline', '--pipeline-mode', 'full', '--pipeline-format', 'text'], {
      input: 'hello',
    });
    expect(rTextOut.status).toBe(0);
    expect(JSON.parse(rTextOut.stdout)).toEqual({ data: 'hello', v: null });
  }, 30000);
});
