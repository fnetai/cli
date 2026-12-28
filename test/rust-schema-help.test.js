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

const CARGO_TARGET = resolveTestCargoTargetDir('fnet-rust-schema-target-');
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

const CORE_RS = `use serde_json::Value;

pub fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    Ok(input)
}
`;

describe('Rust --help generated from input: schema (fnetai/cli#253 Phase 2.2)', () => {
  test('omits Input: section when project has no input: schema', () => {
    const dir = makeTempDir('fnet-rust-help-none-', {
      'fnode.yml': 'name: no-schema\nfeatures:\n  s::runtime.type: rust\n',
      'src/index.rs': CORE_RS,
    });

    expect(runFnode(dir, ['build', '--mode', 'file']).status).toBe(0);
    const cliRs = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'src', 'bin', 'cli.rs'), 'utf8');
    expect(cliRs).not.toContain('println!("Input:")');
  }, 60_000);

  test.if(HAS_CARGO)('prints names, types, descriptions with braces/control chars, defaults, enums, nested keys, cyclic $ref, and required while resolving $ref in schema_type', () => {
    const dir = makeTempDir('fnet-rust-help-schema-', {
      'fnode.yml': `name: help-demo
version: "0.4.0"
description: Help demo tool
features:
  s::runtime.type: rust
  s::runtime.validate_input: false
input:
  type: object
  $defs:
    Email:
      type: string
      description: "Contact {email} address\\u0007"
    Node:
      type: object
      properties:
        child:
          $ref: "#/$defs/Node"
  required: [name]
  properties:
    name:
      type: string
      description: "Person {name} to greet (e.g. {\\"name\\": \\"Ada\\"})"
    count:
      type: integer
      default: 3
      description: Repeat count
    role:
      type: string
      default: user
      enum: [user, admin]
      description: Access level
    tags:
      type: array
      items:
        type: string
      description: Labels to attach
    email:
      $ref: "#/$defs/Email"
    tree:
      $ref: "#/$defs/Node"
    user:
      type: object
      required: [id]
      properties:
        id:
          type: integer
          description: User identifier
`,
      'src/index.rs': CORE_RS,
    });

    expect(runFnode(dir, ['build', '--dev']).status).toBe(0);

    // Shared flags node graph resolves $ref into both help and SCHEMA_NODES even with validate_input: false
    const cliRs = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'src', 'bin', 'cli.rs'), 'utf8');
    expect(cliRs).toContain('SchemaProp { name: "email", node:');
    expect(cliRs).toContain('SchemaProp { name: "tree", node:');
    expect(cliRs).toContain('primary_type: Some("string")');
    expect(cliRs).toContain('primary_type: Some("object")');

    const binPath = path.join(dir, '.workspace', 'rust', '.bin', `help-demo${EXE_EXT}`);
    const rh = spawnSync(binPath, ['--help'], { encoding: 'utf8' });
    expect(rh.status).toBe(0);

    const out = rh.stdout;
    expect(out).toContain('Input:');
    expect(out).toMatch(/--name <string> \(required\)\s+Person \{name\} to greet \(e\.g\. \{"name": "Ada"\}\)/);
    expect(out).toMatch(/--count <integer>\s+Repeat count \[default: 3\]/);
    expect(out).toMatch(/--role <string>\s+Access level \[default: "user"\] \[enum: "user", "admin"\]/);
    expect(out).toMatch(/--tags <string\[\]>\s+Labels to attach/);
    expect(out).toMatch(/--email <string>\s+Contact \{email\} address/);
    expect(out).toMatch(/--tree <object>/);
    expect(out).toMatch(/--user\.id <integer> \(required\)\s+User identifier/);
  }, 180_000);
});
