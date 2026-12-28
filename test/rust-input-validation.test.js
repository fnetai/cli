import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const EXE_EXT = process.platform === 'win32' ? '.exe' : '';
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;

const CARGO_TARGET = resolveTestCargoTargetDir('fnet-rust-inputval-target-');
const TMP_DIRS = CARGO_TARGET.owned ? [CARGO_TARGET.dir] : [];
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

function runFnode(cwd, args) {
  return spawnSync(process.execPath, [FNODE_CLI, ...args], {
    cwd,
    env: { ...process.env, CARGO_TARGET_DIR: CARGO_TARGET.dir },
    encoding: 'utf8',
    timeout: 180_000,
  });
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const ECHO_CORE_RS = `use serde_json::Value;

pub fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    Ok(input)
}
`;

const VALIDATED_FNODE_YML = `name: rust-val
features:
  s::runtime.type: rust
  s::runtime.validate_input: true
input:
  type: object
  $defs:
    Email:
      type: string
      format: email
    WithTargetDefault:
      type: string
      default: target-only
    Node:
      type: object
      properties:
        tag:
          type: string
          default: leaf
        child:
          $ref: "#/$defs/Node"
  required: [name]
  allOf:
    - properties:
        fromAllOf:
          type: integer
          default: 7
  properties:
    name:
      type: string
      minLength: 2
    count:
      type: integer
      minimum: 1
      default: 5
    role:
      type: string
      enum: [user, admin]
      default: user
    email:
      $ref: "#/$defs/Email"
    siblingDef:
      $ref: "#/$defs/WithTargetDefault"
      default: sibling-wins
    targetOnlyDef:
      $ref: "#/$defs/WithTargetDefault"
    tree:
      $ref: "#/$defs/Node"
    ts:
      type: string
      format: date-time
    homepage:
      type: string
      format: url
    payload:
      type: string
      format: byte
    smallInt:
      type: number
      format: int32
    bigInt:
      type: number
      format: int64
    idnEmail:
      type: string
      format: idn-email
    iriVal:
      type: string
      format: iri
`;

describe('Rust JSON Schema input validation (fnetai/cli#253 Phase 2.1)', () => {
  test('fnode create --runtime rust enables validate_input by default for new projects', () => {
    const parent = makeTempDir('fnet-create-rust-val-');
    const r = runFnode(parent, ['create', '--name', 'new-rust-node', '--runtime', 'rust', '--no-build', '--no-git']);
    expect(r.status).toBe(0);

    const fnodeYml = fs.readFileSync(path.join(parent, 'new-rust-node', 'fnode.yml'), 'utf8');
    expect(fnodeYml).toContain('s::runtime.type: rust');
    expect(fnodeYml).toContain('s::runtime.validate_input: true');
  }, 60_000);

  test('existing Rust project with validate_input: false omits validator and still resolves $ref in schema_type', () => {
    const dir = makeTempDir('fnet-rust-no-val-', {
      'fnode.yml': `name: rust-legacy\nfeatures:\n  s::runtime.type: rust\n  s::runtime.validate_input: false\ninput:\n  type: object\n  $defs:\n    Tag: { type: string }\n    Node:\n      type: object\n      properties:\n        child: { $ref: "#/$defs/Node" }\n  required: [name]\n  properties:\n    name: { type: string }\n    tag: { $ref: "#/$defs/Tag" }\n    tree: { $ref: "#/$defs/Node" }\n`,
      'src/index.rs': ECHO_CORE_RS,
    });

    const r = runFnode(dir, ['build', '--mode', 'file']);
    expect(r.status).toBe(0);

    const cargoToml = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'Cargo.toml'), 'utf8');
    const cliRs = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'src', 'bin', 'cli.rs'), 'utf8');
    expect(cargoToml).not.toContain('jsonschema');
    expect(cliRs).not.toContain('validate_input_value');
    expect(cliRs).toContain('SchemaProp { name: "tag", node:');
    expect(cliRs).toContain('SchemaProp { name: "tree", node:');
    expect(cliRs).toContain('primary_type: Some("string")');
    expect(cliRs).toContain('primary_type: Some("object")');
  }, 60_000);

  test('existing Rust project with validate_input: false keeps >16 levels of non-$ref nested schema_type entries', () => {
    let nested = { type: 'string' };
    for (let i = 19; i >= 1; i--) {
      nested = { type: 'object', properties: { [`l${i}`]: nested } };
    }
    const dir = makeTempDir('fnet-rust-deep-', {
      'fnode.yml': `name: rust-deep\nfeatures:\n  s::runtime.type: rust\n  s::runtime.validate_input: false\ninput: ${JSON.stringify(nested)}\n`,
      'src/index.rs': ECHO_CORE_RS,
    });

    const r = runFnode(dir, ['build', '--mode', 'file']);
    expect(r.status).toBe(0);
    const cliRs = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'src', 'bin', 'cli.rs'), 'utf8');
    for (let i = 1; i <= 19; i++) {
      expect(cliRs).toContain(`SchemaProp { name: "l${i}", node:`);
    }
    expect(cliRs).toContain('primary_type: Some("string")');
  }, 60_000);

  test.if(HAS_CARGO)('validates Ajv-parity formats, defaults (sibling + allOf, not $ref target), coercion type errors, cyclic $ref, and Ajv params/messages', () => {
    const dir = makeTempDir('fnet-rust-val-run-', {
      'fnode.yml': VALIDATED_FNODE_YML,
      'src/index.rs': ECHO_CORE_RS,
    });

    const build = runFnode(dir, ['build', '--dev']);
    expect(build.status).toBe(0);

    const cargoToml = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'Cargo.toml'), 'utf8');
    expect(cargoToml).not.toContain('jsonschema');
    expect(cargoToml).toContain('regex');

    const binPath = path.join(dir, '.workspace', 'rust', '.bin', `rust-val${EXE_EXT}`);
    expect(fs.existsSync(binPath)).toBe(true);

    // 1. Valid input applies property defaults (count=5, role=user), sibling {$ref, default} (siblingDef),
    //    and allOf defaults (fromAllOf=7), while NOT filling target-only $ref default (targetOnlyDef absent).
    const ok = spawnSync(binPath, ['--name', 'Ada', '--email', 'ada@example.com', '--stdout-format', 'json'], { encoding: 'utf8' });
    expect(ok.status).toBe(0);
    expect(JSON.parse(ok.stdout)).toEqual({
      name: 'Ada',
      count: 5,
      role: 'user',
      email: 'ada@example.com',
      siblingDef: 'sibling-wins',
      fromAllOf: 7,
    });

    // 2. Missing required field: Ajv params + message on stderr, exit 1
    const missing = spawnSync(binPath, ['--count', '2'], { encoding: 'utf8' });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('Validation Errors:');
    expect(missing.stderr).toContain('keyword: required');
    expect(missing.stderr).toContain('missingProperty: name');
    expect(missing.stderr).toContain("message: must have required property 'name'");

    // 3. ajv-formats "full" parity: email rejects `a@b` (no dot in domain)
    const shortEmail = spawnSync(binPath, ['--name', 'Ada', '--email', 'a@b'], { encoding: 'utf8' });
    expect(shortEmail.status).toBe(1);
    expect(shortEmail.stderr).toContain('keyword: format');
    expect(shortEmail.stderr).toContain('format: email');
    expect(shortEmail.stderr).toContain('message: must match format "email"');

    // 4. Coercion failure (--count abc) produces Ajv Validation Errors type error instead of early parse error
    const badType = spawnSync(binPath, ['--name', 'Ada', '--count', 'abc'], { encoding: 'utf8' });
    expect(badType.status).toBe(1);
    expect(badType.stderr).toContain('Validation Errors:');
    expect(badType.stderr).toContain('instancePath: /count');
    expect(badType.stderr).toContain('keyword: type');
    expect(badType.stderr).toContain('type: integer');
    expect(badType.stderr).toContain('message: must be integer');

    // 5. Multiple violations with Ajv params + wording
    const multi = spawnSync(binPath, ['--name', 'A', '--count', '0', '--role', 'guest', '--email', 'bad-email'], { encoding: 'utf8' });
    expect(multi.status).toBe(1);
    expect(multi.stderr).toContain('Validation Errors:');
    expect(multi.stderr).toContain('message: must NOT have fewer than 2 characters');
    expect(multi.stderr).toContain('comparison: >=');
    expect(multi.stderr).toContain('message: must be >= 1');
    expect(multi.stderr).toContain('message: must be equal to one of the allowed values');
    expect(multi.stderr).toContain('message: must match format "email"');

    // 6. Deep recursive defaults (21 nested Node levels all receive default tag)
    let deepTree = {};
    for (let i = 0; i < 21; i++) deepTree = { child: deepTree };
    const deepRes = spawnSync(
      binPath,
      ['--json', JSON.stringify({ name: 'Ada', tree: deepTree }), '--stdout-format', 'json'],
      { encoding: 'utf8' }
    );
    expect(deepRes.status).toBe(0);
    let cur = JSON.parse(deepRes.stdout).tree;
    for (let i = 0; i <= 21; i++) {
      expect(cur.tag).toBe('leaf');
      cur = cur.child;
    }

    // 7. ajv-formats "full" parity: tab date-time, url, byte, int32/int64, unknown-to-Ajv formats (idn-email, iri)
    const fmtOk = spawnSync(
      binPath,
      [
        '--json',
        JSON.stringify({
          name: 'Ada',
          ts: '2025-05-01\t12:00:00Z',
          homepage: 'https://example.com/a',
          payload: 'SGVsbG8=',
          smallInt: 42,
          bigInt: 2147483648,
          idnEmail: 'not-even-an-email',
          iriVal: 'not an iri',
        }),
        '--stdout-format',
        'json',
      ],
      { encoding: 'utf8' }
    );
    expect(fmtOk.status).toBe(0);

    const badUrl = spawnSync(binPath, ['--name', 'Ada', '--homepage', 'notaurl'], { encoding: 'utf8' });
    expect(badUrl.status).toBe(1);
    expect(badUrl.stderr).toContain('format: url');

    const loopbackUrl = spawnSync(binPath, ['--name', 'Ada', '--homepage', 'http://127.0.0.1'], { encoding: 'utf8' });
    expect(loopbackUrl.status).toBe(1);
    expect(loopbackUrl.stderr).toContain('format: url');

    const badByte = spawnSync(binPath, ['--name', 'Ada', '--payload', 'not base64!'], { encoding: 'utf8' });
    expect(badByte.status).toBe(1);
    expect(badByte.stderr).toContain('format: byte');

    const badInt32 = spawnSync(binPath, ['--json', '{"name":"Ada","smallInt":2147483648}'], { encoding: 'utf8' });
    expect(badInt32.status).toBe(1);
    expect(badInt32.stderr).toContain('format: int32');

    const badInt64 = spawnSync(binPath, ['--json', '{"name":"Ada","bigInt":1.5}'], { encoding: 'utf8' });
    expect(badInt64.status).toBe(1);
    expect(badInt64.stderr).toContain('format: int64');
  }, 180_000);

  test('uncovered keyword (unevaluatedProperties) fails build naming keyword and opt-out', () => {
    const dir = makeTempDir('fnet-rust-val-fallback-', {
      'fnode.yml': `name: rust-val-fb
features:
  s::runtime.type: rust
input:
  type: object
  unevaluatedProperties: false
`,
      'src/index.rs': ECHO_CORE_RS,
    });
    const res = runFnode(dir, ['build', '--mode', 'file']);
    expect(res.status).not.toBe(0);
    const combined = `${res.stdout}\n${res.stderr}`;
    expect(combined).toContain('unevaluatedProperties');
    expect(combined).toContain('features.runtime.validate_input: false');
    expect(combined).not.toContain('jsonschema');
  }, 60_000);
});
