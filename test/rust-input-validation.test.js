import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const EXE_EXT = process.platform === 'win32' ? '.exe' : '';
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;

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

function runFnode(cwd, args) {
  return spawnSync(process.execPath, [FNODE_CLI, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 180_000,
  });
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const SAMPLE_CORE_RS = `use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
pub struct Input {
    pub name: String,
    #[serde(default)]
    pub count: i64,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub email: Option<String>,
}

#[derive(Serialize)]
pub struct Output {
    pub name: String,
    pub count: i64,
    pub role: String,
    pub email: Option<String>,
}

pub fn default(input: Input) -> Result<Output, Box<dyn std::error::Error>> {
    Ok(Output {
        name: input.name,
        count: input.count,
        role: input.role,
        email: input.email,
    })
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
  required: [name]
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
`;

describe('Rust JSON Schema input validation (fnetai/cli#253 Phase 2.1)', () => {
  test('fnode create --runtime rust enables validate_input by default for new projects', () => {
    const parent = makeTempDir('fnet-create-rust-val-');
    const r = runFnode(parent, ['create', '--name', 'new-rust-node', '--runtime', 'rust', '--no-build', '--no-git']);
    expect(r.status).toBe(0);

    const fnodeYml = fs.readFileSync(path.join(parent, 'new-rust-node', 'fnode.yml'), 'utf8');
    expect(fnodeYml).toContain('s::runtime.type: rust');
    expect(fnodeYml).toContain('s::runtime.validate_input: true');
  });

  test('existing Rust project without validate_input omits jsonschema and keeps backward-compatible generation', () => {
    const dir = makeTempDir('fnet-rust-no-val-', {
      'fnode.yml': `name: rust-legacy\nfeatures:\n  s::runtime.type: rust\ninput:\n  type: object\n  required: [name]\n  properties:\n    name: { type: string }\n    count: { type: integer, minimum: 1 }\n`,
      'src/index.rs': SAMPLE_CORE_RS,
    });

    const r = runFnode(dir, ['build', '--mode', 'file']);
    expect(r.status).toBe(0);

    const cargoToml = fs.readFileSync(path.join(dir, '.workspace', 'Cargo.toml'), 'utf8');
    const cliRs = fs.readFileSync(path.join(dir, '.workspace', 'src', 'bin', 'cli.rs'), 'utf8');
    expect(cargoToml).not.toContain('jsonschema');
    expect(cliRs).not.toContain('validate_input_value');
  });

  test.if(HAS_CARGO)('validates required, minimum, minLength, enum, $ref + format:email, applies defaults, and reports Ajv-shaped errors', () => {
    const dir = makeTempDir('fnet-rust-val-run-', {
      'fnode.yml': VALIDATED_FNODE_YML,
      'src/index.rs': SAMPLE_CORE_RS,
    });

    const build = runFnode(dir, ['build', '--dev']);
    expect(build.status).toBe(0);

    const cargoToml = fs.readFileSync(path.join(dir, '.workspace', 'Cargo.toml'), 'utf8');
    expect(cargoToml).toContain('jsonschema');

    const binPath = path.join(dir, '.workspace', '.bin', `rust-val${EXE_EXT}`);
    expect(fs.existsSync(binPath)).toBe(true);

    // 1. Valid input applies schema defaults (count=5, role="user")
    const ok = spawnSync(binPath, ['--name', 'Ada', '--email', 'ada@example.com', '--stdout-format', 'json'], { encoding: 'utf8' });
    expect(ok.status).toBe(0);
    expect(JSON.parse(ok.stdout)).toEqual({
      name: 'Ada',
      count: 5,
      role: 'user',
      email: 'ada@example.com',
    });

    // 2. Missing required field fails with exit 1 and Ajv-shaped Validation Errors
    const missing = spawnSync(binPath, ['--count', '2'], { encoding: 'utf8' });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('Validation Errors:');
    expect(missing.stderr).toContain('keyword: required');
    expect(missing.stderr).toContain('schemaPath: #/required');

    // 3. Multiple violations collected in one run (minLength + minimum + enum + $ref/format)
    const multi = spawnSync(binPath, ['--name', 'A', '--count', '0', '--role', 'guest', '--email', 'bad-email'], { encoding: 'utf8' });
    expect(multi.status).toBe(1);
    expect(multi.stderr).toContain('Validation Errors:');
    expect(multi.stderr).toContain('instancePath: /name');
    expect(multi.stderr).toContain('keyword: minLength');
    expect(multi.stderr).toContain('instancePath: /count');
    expect(multi.stderr).toContain('keyword: minimum');
    expect(multi.stderr).toContain('instancePath: /role');
    expect(multi.stderr).toContain('keyword: enum');
    expect(multi.stderr).toContain('instancePath: /email');
    expect(multi.stderr).toContain('keyword: format');
  }, 180_000);
});
