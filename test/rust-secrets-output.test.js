import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const EXE_EXT = process.platform === 'win32' ? '.exe' : '';
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;

const CARGO_TARGET = resolveTestCargoTargetDir('fnet-rust-secrets-target-');
const SHARED_TARGET_DIR = CARGO_TARGET.dir;
const TMP_DIRS = CARGO_TARGET.owned ? [SHARED_TARGET_DIR] : [];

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
      CARGO_TARGET_DIR: SHARED_TARGET_DIR,
      RUSTFLAGS: '-Dwarnings',
      ...envExtra,
    },
    encoding: 'utf8',
    timeout: 240_000,
  });
}

function runBin(binPath, args, { cwd, env = {}, input } = {}) {
  const cleanEnv = { ...process.env, ...env };
  return spawnSync(binPath, args, {
    cwd,
    env: cleanEnv,
    input,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Rust secrets: & output: build-time validation and code gating', () => {
  test('plain Rust node without secrets: or output: emits none of Context/SECRETS/OUTPUT_SCHEMA_JSON and zero extra crates', () => {
    const dir = makeTempDir('fnet-rust-p4-plain-', {
      'fnode.yml': `name: plain-node
features:
  s::runtime.type: rust
`,
      'src/index.rs': `pub fn default(input: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> { Ok(input) }\n`,
    });
    expect(runFnode(dir, ['build', '--mode', 'file']).status).toBe(0);
    const libRs = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'src', 'lib.rs'), 'utf8');
    const cliRs = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'src', 'bin', 'cli.rs'), 'utf8');
    const cargo = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'Cargo.toml'), 'utf8');
    expect(libRs).not.toContain('pub struct Context');
    expect(libRs).not.toContain('SECRETS');
    expect(libRs).not.toContain('OUTPUT_SCHEMA_JSON');
    expect(cliRs).not.toContain('install_redacting_panic_hook');
    expect(cargo).not.toContain('saphyr');
  }, 60_000);

  test('refuses invalid secrets: declarations identically to Bun', () => {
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
      const dir = makeTempDir(`fnet-rust-p4-bad-${label.replace(/\W+/g, '-')}-`, {
        'fnode.yml': `name: bad-sec\nfeatures:\n  s::runtime.type: rust\n${secretYaml}`,
        'src/index.rs': `pub fn default(input: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> { Ok(input) }\n`,
      });
      const r = runFnode(dir, ['build', '--mode', 'file']);
      expect(r.status).not.toBe(0);
      expect(`${r.stdout}\n${r.stderr}`).toContain(expectedMsg);
    }
  }, 60_000);

  test('sanitizes SECRETS_SAID (200 chars, control/bidi stripped) and resolves inline output: over fnet/output.yaml', () => {
    const longDesc = 'Line1\nLine2\t\u202e' + 'A key '.repeat(50);
    const dir = makeTempDir('fnet-rust-p4-meta-', {
      'fnode.yml': `name: meta-node
features:
  s::runtime.type: rust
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
      'src/index.rs': `pub fn default(input: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> { Ok(input) }\n`,
    });
    expect(runFnode(dir, ['build', '--mode', 'file']).status).toBe(0);
    const libRs = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'src', 'lib.rs'), 'utf8');
    expect(libRs).toContain('pub const SECRETS: &[&str]');
    expect(libRs).toContain('pub const SECRETS_SAID: &[(&str, &str)]');
    expect(libRs).toContain('pub const OUTPUT_SCHEMA_JSON: &str');
    expect(libRs).toContain('inline_flag');
    expect(libRs).not.toContain('file_flag');
    expect(libRs).not.toContain('\u202e');
    expect(libRs).toContain('...');
    const cargo = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'Cargo.toml'), 'utf8');
    expect(cargo).toContain('saphyr-parser = { version = "=0.4.1", default-features = false }');
    expect(cargo).not.toContain('saphyr =');
  }, 60_000);

  test('falls back to fnet/output.yaml for OUTPUT_SCHEMA_JSON, while cli.mcp.tool.output: true requires inline output: (matching Bun)', () => {
    const dir = makeTempDir('fnet-rust-p4-outyaml-', {
      'fnode.yml': `name: outyaml-node
features:
  s::runtime.type: rust
`,
      'fnet/output.yaml': `type: object
required: [from_file]
properties:
  from_file: { type: integer }
`,
      'src/index.rs': `pub fn default(input: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> { Ok(input) }\n`,
    });
    const r = runFnode(dir, ['build', '--mode', 'file']);
    expect(r.status).toBe(0);
    const libRs = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'src', 'lib.rs'), 'utf8');
    expect(libRs).toContain('pub const OUTPUT_SCHEMA_JSON: &str');
    expect(libRs).toContain('from_file');

    // cli.mcp.tool.output: true with ONLY fnet/output.yaml (no inline output:) must be refused, matching Bun
    const mcpDir = makeTempDir('fnet-rust-p4-mcp-outyaml-refused-', {
      'fnode.yml': `name: mcp-outyaml-refused
features:
  s::runtime.type: rust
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
      'src/index.rs': `pub fn default(input: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> { Ok(input) }\n`,
    });
    const rMcp = runFnode(mcpDir, ['build', '--mode', 'file']);
    expect(rMcp.status).not.toBe(0);
    expect(`${rMcp.stdout}\n${rMcp.stderr}`).toContain(
      "cli.mcp.tool.output: true takes the project's output: schema, and the project file has none.",
    );
  }, 60_000);
});

describe.skipIf(!HAS_CARGO)('Rust secrets: & output: runtime parity with Bun', () => {
  let syncBin;
  let syncDir;

  test('builds sync 2-arg FlowError Core with secrets:, output:, HTTP, and MCP under RUSTFLAGS=-Dwarnings', () => {
    syncDir = makeTempDir('fnet-rust-p4-sync-', {
      'fnode.yml': `name: sec-sync
input:
  type: object
  properties:
    mode: { type: string }
    which: { type: string }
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
  s::runtime.type: rust
  cli:
    http:
      enabled: true
    mcp:
      enabled: true
      tool:
        output: true
`,
      'src/index.rs': `use crate::{Context, FlowError};
use serde_json::{json, Value};

pub fn default(input: Value, ctx: &Context) -> Result<Value, FlowError> {
    let mode = input.get("mode").and_then(Value::as_str).unwrap_or("read");
    let which = input.get("which").and_then(Value::as_str).unwrap_or("payment_key");
    match mode {
        "read" => {
            let v = ctx.secret(which)?;
            Ok(json!({ "ok": true, "value": v }))
        }
        "read_both_and_fail" => {
            let k1 = ctx.secret("payment_key")?;
            let k2 = ctx.secret("mail_password")?;
            let json_body = serde_json::to_string(&json!({ "k1": k1, "k2": k2 })).unwrap();
            Err(FlowError::new(format!("failed with {k1} and {k2} body={json_body}"))
                .with_name(format!("bad.{k1}"))
                .with_code(format!("CODE_{k2}"))
                .with_status(403))
        }
        "panic_secret" => {
            let k = ctx.secret("payment_key")?;
            panic!("exploded with secret {k}");
        }
        "bad_output" => Ok(json!({ "wrong": "shape" })),
        "print_secret" => {
            let k = ctx.secret("payment_key")?;
            println!("core-printed:{k}");
            Ok(json!({ "ok": true, "echo": k }))
        }
        _ => Ok(json!({ "ok": true })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{call_with_context, output_schema, redact, Context, SECRETS, SECRETS_SAID};

    #[test]
    fn host_provider_only_and_metadata_checks() {
        assert_eq!(SECRETS, &["payment_key", "mail_password"]);
        assert_eq!(SECRETS_SAID[0], ("payment_key", "The key the payment provider gave us"));
        assert_eq!(output_schema()["required"][0], "ok");

        // Host provider answers declared secret
        let ctx_ok = Context::with_secret_provider(|name| {
            if name == "payment_key" { Some("sk-host-9999".to_string()) } else { None }
        });
        let res = call_with_context(json!({ "mode": "read", "which": "payment_key" }), &ctx_ok).unwrap();
        assert_eq!(res["value"], "sk-host-9999");

        // Host provider returning None refuses even if env/file exists
        let err_none = call_with_context(json!({ "mode": "read", "which": "mail_password" }), &ctx_ok).unwrap_err();
        assert_eq!(
            err_none.to_string(),
            "The secret mail_password is declared, and the host gave none when it was asked (context.secret). In an Atom, secrets come from the Atom: give it there (a flow in an Atom sees none of its environment, runs with --no-env-file, and has no .fnet)."
        );

        // Host provider returning empty string "" also refuses
        let ctx_empty = Context::with_secret_provider(|_| Some(String::new()));
        let err_empty = call_with_context(json!({ "mode": "read", "which": "payment_key" }), &ctx_empty).unwrap_err();
        assert!(err_empty.to_string().contains("the host gave none when it was asked (context.secret)"));

        // Longest-first redaction: longer secret containing shorter secret is redacted under longer name
        let ctx_overlap = Context::with_secret_provider(|name| match name {
            "payment_key" => Some("sk-prefix-1234-suffix".to_string()),
            "mail_password" => Some("sk-prefix".to_string()),
            _ => None,
        });
        let _ = ctx_overlap.secret("mail_password").unwrap();
        let _ = ctx_overlap.secret("payment_key").unwrap();
        assert_eq!(
            redact("got sk-prefix-1234-suffix and sk-prefix"),
            "got [secret payment_key] and [secret mail_password]"
        );
    }
}
`,
    });
    const build = runFnode(syncDir, ['build', '--dev']);
    if (build.status !== 0) {
      throw new Error(`Sync secrets build failed:\n${build.stdout}\n${build.stderr}`);
    }
    syncBin = path.join(syncDir, '.workspace', 'rust', '.bin', `sec-sync${EXE_EXT}`);
    expect(fs.existsSync(syncBin)).toBe(true);

    // Run embedded unit tests (host provider, metadata, longest-first redaction) with env set
    const cargoTest = runFnode(syncDir, ['cargo', 'test', '--lib'], {
      PAYMENT_KEY: 'env-must-not-shadow-host',
      MAIL_PASSWORD: 'env-must-not-shadow-host',
    });
    if (cargoTest.status !== 0) {
      throw new Error(`Cargo test failed:\n${cargoTest.stdout}\n${cargoTest.stderr}`);
    }
  }, 240_000);

  test('lookup order: env > cwd and every parent up to the root > HOME; shared (sticky) folders skipped and named; exact Bun errors', () => {
    const top = makeTempDir('fnet-rust-p4-order-');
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
    // Empty env falls through to d
    const rD = runBin(syncBin, ['--stdout-format', 'json'], { cwd: at.d, env: baseEnv });
    expect(rD.status).toBe(0);
    expect(JSON.parse(rD.stdout).value).toBe('from-d-1111');

    // mail_password walks up from d -> c -> b
    const rB = runBin(syncBin, ['--which', 'mail_password', '--stdout-format', 'json'], { cwd: at.d, env: baseEnv });
    expect(rB.status).toBe(0);
    expect(JSON.parse(rB.stdout).value).toBe('from-b-3333');

    // Non-empty env overrides file
    const rEnv = runBin(syncBin, ['--stdout-format', 'json'], { cwd: at.d, env: { ...baseEnv, PAYMENT_KEY: 'from-env-5555' } });
    expect(rEnv.status).toBe(0);
    expect(JSON.parse(rEnv.stdout).value).toBe('from-env-5555');

    // From c -> b; from a -> home
    const rC = runBin(syncBin, ['--stdout-format', 'json'], { cwd: at.c, env: baseEnv });
    expect(JSON.parse(rC.stdout).value).toBe('from-b-2222');
    const rA = runBin(syncBin, ['--which', 'mail_password', '--stdout-format', 'json'], { cwd: at.a, env: baseEnv });
    expect(JSON.parse(rA.stdout).value).toBe('from-home-4444');

    // 4 folders up (top from d) is found (before @fnet/config 0.3 it was too far); found nowhere,
    // the exact Bun message names every place up to the root, then home
    const farTop = makeTempDir('fnet-rust-p4-far-');
    const farD = path.join(farTop, 'a', 'b', 'c', 'd');
    const farHome = path.join(farTop, 'home');
    fs.mkdirSync(farD, { recursive: true });
    fs.mkdirSync(farHome, { recursive: true });
    fs.mkdirSync(path.join(farTop, '.fnet'), { recursive: true });
    fs.writeFileSync(path.join(farTop, '.fnet', 'secrets.fnet'), 'payment_key: from-top-0000\n');
    const farEnv = { HOME: farHome, PAYMENT_KEY: '', MAIL_PASSWORD: '' };
    const rFar = runBin(syncBin, ['--stdout-format', 'json'], { cwd: farD, env: farEnv });
    expect(rFar.status).toBe(0);
    expect(JSON.parse(rFar.stdout).value).toBe('from-top-0000');
    const shared = (folder) => {
      if (process.platform === 'win32') return false;
      try { return (fs.statSync(folder).mode & 0o1002) === 0o1002; } catch { return false; }
    };
    const places = [];
    const add = (dir) => {
      if (!shared(dir)) places.push(path.join(dir, '.fnet', 'secrets.fnet'));
    };
    for (let dir = farD; ; dir = path.dirname(dir)) {
      add(dir);
      if (path.dirname(dir) === dir) break;
    }
    add(farHome);
    expect(places.slice(0, 5)).toEqual(
      [farD, path.dirname(farD), path.dirname(path.dirname(farD)), path.join(farTop, 'a'), farTop].map((p) => path.join(p, '.fnet', 'secrets.fnet')),
    );
    expect(places.at(-1)).toBe(path.join(farHome, '.fnet', 'secrets.fnet'));
    const rNowhere = runBin(syncBin, ['--which', 'mail_password', '--stdout-format', 'json'], { cwd: farD, env: farEnv });
    expect(rNowhere.status).toBe(1);
    expect(rNowhere.stderr.trim()).toBe(
      `The secret mail_password is declared and was found nowhere. Looked at: the environment variable MAIL_PASSWORD, then ${[...new Set(places)].join(', ')}. In an Atom, secrets come from the Atom: give it there (a flow in an Atom sees none of its environment, runs with --no-env-file, and has no .fnet).`,
    );

    // A .fnet/ in a shared folder (as /tmp) is not read, and is named; a 0777 drive is read
    if (process.platform !== 'win32') {
      fs.chmodSync(farTop, 0o1777);
      try {
        const rShared = runBin(syncBin, ['--stdout-format', 'json'], { cwd: farD, env: farEnv });
        expect(rShared.status).toBe(1);
        expect(rShared.stderr).toContain('The secret payment_key is declared and was found nowhere.');
        expect(rShared.stderr).toContain(`; not read, in a folder others may write into: ${path.join(farTop, '.fnet', 'secrets.fnet')}. In an Atom`);
      } finally {
        fs.chmodSync(farTop, 0o755);
      }
      fs.chmodSync(farTop, 0o777);
      fs.chmodSync(path.join(farTop, '.fnet'), 0o777);
      try {
        const r777 = runBin(syncBin, ['--stdout-format', 'json'], { cwd: farD, env: farEnv });
        expect(r777.status).toBe(0);
        expect(JSON.parse(r777.stdout).value).toBe('from-top-0000');
      } finally {
        fs.chmodSync(path.join(farTop, '.fnet'), 0o755);
        fs.chmodSync(farTop, 0o755);
      }
    }

    // Undeclared secret name: exact Bun error
    const rUndec = runBin(syncBin, ['--which', 'payment_kye'], { cwd: farD, env: { HOME: farHome } });
    expect(rUndec.status).toBe(1);
    expect(rUndec.stderr.trim()).toBe(
      'The secret payment_kye is not declared in secrets: of the project file (declared: payment_key, mail_password).',
    );
  }, 60_000);

  test('matches live Bun YAML 1.2 secrets.fnet lookup across 50+ scalar/tag/merge/keyword/non-UTF-8 cases and resists alias bombs & 6000-deep nesting (< 1s)', async () => {
    // Build a live Bun node with the exact same secrets: (plus keyword secret names `null` & `true`)
    const bunDir = makeTempDir('fnet-bun-p4-yaml-ref-', {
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
    const bunCli = path.join(bunDir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');

    // Also build a Rust binary with `null` & `true` secret names to test keyword-named secrets
    const kwRustDir = makeTempDir('fnet-rust-p4-kw-', {
      'fnode.yml': `name: rust-kw-sec
input:
  type: object
  properties:
    which: { type: string }
features:
  s::runtime.type: rust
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
      'src/index.rs': `use crate::{Context, FlowError};
use serde_json::{json, Value};
pub fn default(input: Value, ctx: &Context) -> Result<Value, FlowError> {
    let which = input.get("which").and_then(Value::as_str).unwrap_or("payment_key");
    Ok(json!({ "value": ctx.secret(which)? }))
}
`,
    });
    const kwBuild = runFnode(kwRustDir, ['build', '--dev']);
    if (kwBuild.status !== 0) {
      throw new Error(`Keyword Rust secrets build failed:\n${kwBuild.stdout}\n${kwBuild.stderr}`);
    }
    const kwRustBin = path.join(kwRustDir, '.workspace', 'rust', '.bin', `rust-kw-sec${EXE_EXT}`);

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

    for (const [label, content, which = 'payment_key'] of yamlCases) {
      const dir = makeTempDir('fnet-rust-p4-yaml-');
      const home = path.join(dir, 'home');
      const work = path.join(dir, 'work');
      fs.mkdirSync(home, { recursive: true });
      fs.mkdirSync(path.join(work, '.fnet'), { recursive: true });
      fs.writeFileSync(path.join(work, '.fnet', 'secrets.fnet'), content);

      const env = { HOME: home, PAYMENT_KEY: '', MAIL_PASSWORD: '', NULL: '', TRUE: '' };
      const rRust = runBin(kwRustBin, ['--which', which, '--stdout-format', 'json'], { cwd: work, env });
      const rBun = runBin('bun', [bunCli, '--which', which, '--stdout-format', 'json'], { cwd: work, env });

      expect([label, rRust.status]).toEqual([label, rBun.status]);
      if (rBun.status === 0) {
        expect([label, JSON.parse(rRust.stdout).value]).toEqual([label, JSON.parse(rBun.stdout).value]);
      } else {
        expect([label, rRust.stderr.trim()]).toEqual([label, rBun.stderr.trim()]);
        expect(rRust.stderr).not.toContain('TOPSECRET999');
      }
    }

    // Null / Null / NULL / ~ / empty string / !!null null in cwd falls through to HOME
    for (const nullForm of ['null', 'Null', 'NULL', '~', '', '""', '!!null null']) {
      const fallDir = makeTempDir('fnet-rust-p4-null-');
      const fallHome = path.join(fallDir, 'home');
      const fallWork = path.join(fallDir, 'work');
      fs.mkdirSync(path.join(fallHome, '.fnet'), { recursive: true });
      fs.mkdirSync(path.join(fallWork, '.fnet'), { recursive: true });
      fs.writeFileSync(path.join(fallWork, '.fnet', 'secrets.fnet'), `payment_key: ${nullForm}\n`);
      fs.writeFileSync(path.join(fallHome, '.fnet', 'secrets.fnet'), 'payment_key: from-home-fall\n');
      const rf = runBin(syncBin, ['--stdout-format', 'json'], { cwd: fallWork, env: { HOME: fallHome, PAYMENT_KEY: '' } });
      expect([nullForm, rf.status]).toEqual([nullForm, 0]);
      expect([nullForm, JSON.parse(rf.stdout).value]).toEqual([nullForm, 'from-home-fall']);
    }

    // Ordinary large files MUST pass: 5,000-key plain file and 1,000-deep block file
    const largeDir = makeTempDir('fnet-rust-p4-5k-');
    const largeHome = path.join(largeDir, 'home');
    const largeWork = path.join(largeDir, 'work');
    fs.mkdirSync(largeHome, { recursive: true });
    fs.mkdirSync(path.join(largeWork, '.fnet'), { recursive: true });
    let fiveK = '';
    for (let i = 0; i < 5000; i++) fiveK += `k_${i}: "v_${i}"\n`;
    fiveK += 'payment_key: "from-5000-keys"\n';
    fs.writeFileSync(path.join(largeWork, '.fnet', 'secrets.fnet'), fiveK, 'utf8');
    const r5k = runBin(syncBin, ['--stdout-format', 'json'], { cwd: largeWork, env: { HOME: largeHome, PAYMENT_KEY: '' } });
    expect(r5k.status).toBe(0);
    expect(JSON.parse(r5k.stdout).value).toBe('from-5000-keys');

    const deep1kDir = makeTempDir('fnet-rust-p4-1kdeep-');
    const deep1kHome = path.join(deep1kDir, 'home');
    const deep1kWork = path.join(deep1kDir, 'work');
    fs.mkdirSync(deep1kHome, { recursive: true });
    fs.mkdirSync(path.join(deep1kWork, '.fnet'), { recursive: true });
    let deep1kYaml = 'nested:\n';
    for (let i = 0; i < 1000; i++) deep1kYaml += ' '.repeat(i + 1) + 'k:\n';
    deep1kYaml += ' '.repeat(1001) + 'v\npayment_key: "from-1000-deep"\n';
    fs.writeFileSync(path.join(deep1kWork, '.fnet', 'secrets.fnet'), deep1kYaml, 'utf8');
    const r1kDeep = runBin(syncBin, ['--stdout-format', 'json'], { cwd: deep1kWork, env: { HOME: deep1kHome, PAYMENT_KEY: '' } });
    expect(r1kDeep.status).toBe(0);
    expect(JSON.parse(r1kDeep.stdout).value).toBe('from-1000-deep');

    // Security A: 7-level 10x10 alias bomb (493 bytes) MUST be refused in < 1s with zero memory blowup
    const bombDir = makeTempDir('fnet-rust-p4-bomb-');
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
    const rBomb = runBin(syncBin, ['--stdout-format', 'json'], { cwd: bombWork, env: { HOME: bombHome, PAYMENT_KEY: '' } });
    expect(Date.now() - tBomb).toBeLessThan(1000);
    expect(rBomb.status).toBe(1);
    expect(rBomb.stderr.trim()).toBe(
      `${bombFile} cannot be read as YAML of name: value lines, so the secrets in it were not looked at.`,
    );

    // Security B: 6,000-deep block nesting MUST be refused cleanly in < 1s (both CLI and HTTP worker thread!)
    const deepDir = makeTempDir('fnet-rust-p4-deep-');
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
    const rDeep = runBin(syncBin, ['--stdout-format', 'json'], { cwd: deepWork, env: { HOME: deepHome, PAYMENT_KEY: '' } });
    expect(Date.now() - tDeep).toBeLessThan(1000);
    expect(rDeep.status).toBe(1);
    expect(rDeep.stderr.trim()).toBe(
      `${deepFile} cannot be read as YAML of name: value lines, so the secrets in it were not looked at.`,
    );

    // Also prove 6,000-deep block nesting on an HTTP worker thread does NOT stack-overflow / kill the server
    const httpChild = spawn(syncBin, ['--cli-mode', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0'], {
      cwd: deepWork,
      env: { ...process.env, HOME: deepHome, PAYMENT_KEY: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      const port = await new Promise((resolve, reject) => {
        let out = '';
        const timer = setTimeout(() => reject(new Error('HTTP start timeout')), 5000);
        httpChild.stdout.on('data', (chunk) => {
          out += chunk.toString('utf8');
          const m = out.match(/HTTP server started on port (\d+)/);
          if (m) { clearTimeout(timer); resolve(Number(m[1])); }
        });
        httpChild.once('exit', (code) => { clearTimeout(timer); reject(new Error(`HTTP exited early: ${code}`)); });
      });
      const tHttpDeep = Date.now();
      const resp1 = await fetch(`http://127.0.0.1:${port}/sec-sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'read' }),
      });
      expect(Date.now() - tHttpDeep).toBeLessThan(1000);
      expect(resp1.status).toBe(500);
      expect((await resp1.json()).error).toContain('cannot be read as YAML of name: value lines');

      // Server is STILL alive after the 6,000-deep request!
      const resp2 = await fetch(`http://127.0.0.1:${port}/sec-sync`, {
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

    // #314: flow nesting documented saphyr-parser u8 boundary (255 ok, 256 refused) + block nesting (1023 ok, 1024 refused)
    const nestDir = makeTempDir('fnet-rust-314-nest-');
    const nestHome = path.join(nestDir, 'home');
    const nestWork = path.join(nestDir, 'work');
    fs.mkdirSync(nestHome, { recursive: true });
    fs.mkdirSync(path.join(nestWork, '.fnet'), { recursive: true });
    const nestFile = path.join(nestWork, '.fnet', 'secrets.fnet');

    fs.writeFileSync(nestFile, `junk: ${'['.repeat(255)}1${']'.repeat(255)}\npayment_key: "flow-ok-255"\n`, 'utf8');
    const rFlow255 = runBin(syncBin, ['--stdout-format', 'json'], { cwd: nestWork, env: { HOME: nestHome, PAYMENT_KEY: '' } });
    expect(rFlow255.status).toBe(0);
    expect(JSON.parse(rFlow255.stdout).value).toBe('flow-ok-255');

    fs.writeFileSync(nestFile, `junk: ${'['.repeat(256)}1${']'.repeat(256)}\npayment_key: "flow-no-256"\n`, 'utf8');
    const rFlow256 = runBin(syncBin, ['--stdout-format', 'json'], { cwd: nestWork, env: { HOME: nestHome, PAYMENT_KEY: '' } });
    expect(rFlow256.status).toBe(1);
    expect(rFlow256.stderr.trim()).toBe(
      `${nestFile} cannot be read as YAML of name: value lines, so the secrets in it were not looked at.`,
    );

    // Block nesting: root map (1) + 1023 nested maps = 1024 frames (accepted); +1 more = 1025 (refused)
    let blk1023 = 'payment_key: "blk-ok-1023"\na:\n';
    for (let i = 0; i < 1023; i++) blk1023 += ' '.repeat(i + 1) + 'k:\n';
    blk1023 += ' '.repeat(1024) + 'v\n';
    fs.writeFileSync(nestFile, blk1023, 'utf8');
    const rBlk1023 = runBin(syncBin, ['--stdout-format', 'json'], { cwd: nestWork, env: { HOME: nestHome, PAYMENT_KEY: '' } });
    expect(rBlk1023.status).toBe(0);
    expect(JSON.parse(rBlk1023.stdout).value).toBe('blk-ok-1023');

    let blk1024 = 'payment_key: "blk-no-1024"\na:\n';
    for (let i = 0; i < 1024; i++) blk1024 += ' '.repeat(i + 1) + 'k:\n';
    blk1024 += ' '.repeat(1025) + 'v\n';
    fs.writeFileSync(nestFile, blk1024, 'utf8');
    const rBlk1024 = runBin(syncBin, ['--stdout-format', 'json'], { cwd: nestWork, env: { HOME: nestHome, PAYMENT_KEY: '' } });
    expect(rBlk1024.status).toBe(1);
    expect(rBlk1024.stderr.trim()).toBe(
      `${nestFile} cannot be read as YAML of name: value lines, so the secrets in it were not looked at.`,
    );

    // #314: invalid-UTF-8 env var is decoded lossily with U+FFFD (matching Bun), NOT treated as unset
    if (process.platform !== 'win32') {
      const pyBin = ['python3', 'python'].find((b) => spawnSync(b, ['--version'], { stdio: 'ignore' }).status === 0);
      if (pyBin) {
        fs.writeFileSync(nestFile, 'payment_key: "file-must-not-win"\n', 'utf8');
        const pyScript = `
import json, os, subprocess, sys
env = {k.encode(): v.encode() for k, v in os.environ.items()}
env[b"HOME"] = sys.argv[2].encode()
env[b"PAYMENT_KEY"] = b"bad-\\xff-sec"
r1 = subprocess.run([sys.argv[1], "--stdout-format", "json"], cwd=sys.argv[3], env=env, capture_output=True)
assert r1.returncode == 0, (r1.returncode, r1.stdout, r1.stderr)
val = json.loads(r1.stdout.decode("utf-8"))["value"]
assert val == "bad-\\ufffd-sec", repr(val)
env[b"MAIL_PASSWORD"] = b"mail-ok-1234"
r2 = subprocess.run([sys.argv[1], "--mode", "read_both_and_fail"], cwd=sys.argv[3], env=env, capture_output=True)
assert r2.returncode == 1, (r2.returncode, r2.stderr)
err_text = r2.stderr.decode("utf-8")
assert "[secret payment_key]" in err_text and "bad-\\ufffd-sec" not in err_text, err_text
print("UTF8_ENV_OK")
`;
        const rUtf8 = spawnSync(pyBin, ['-c', pyScript, syncBin, nestHome, nestWork], {
          encoding: 'utf8',
          timeout: 15_000,
        });
        if (rUtf8.status !== 0) {
          throw new Error(`Invalid-UTF-8 env check failed:\n${rUtf8.stdout}\n${rUtf8.stderr}`);
        }
        expect(rUtf8.stdout.trim()).toBe('UTF8_ENV_OK');
      }
    }
  }, 180_000);

  test('redacts 4+ char secrets (raw & JSON-escaped) in errors, MCP _meta, and panics; skips <4 char, return values, and println!', () => {
    const iso = makeTempDir('fnet-rust-p4-redact-');

    // <4 UTF-16 code units ("abc" = 3, "😀a" = 3) NOT redacted; 4 UTF-16 code units ("😀😀" = 4) IS redacted (matching Bun .length)
    const rShort = runBin(syncBin, ['--mode', 'read_both_and_fail'], {
      cwd: iso,
      env: { HOME: iso, PAYMENT_KEY: '😀a', MAIL_PASSWORD: '😀😀' },
    });
    expect(rShort.status).toBe(1);
    expect(rShort.stderr).toContain('failed with 😀a and [secret mail_password]');
    expect(rShort.stderr).not.toContain('😀😀');

    // 4+ chars with quotes/backslashes redacted raw AND JSON-escaped
    const s1 = 'pa"ss\\word-1';
    const s2 = 'mail-sec-2222';
    const rRedacted = runBin(syncBin, ['--mode', 'read_both_and_fail'], {
      cwd: iso,
      env: { HOME: iso, PAYMENT_KEY: s1, MAIL_PASSWORD: s2 },
    });
    expect(rRedacted.status).toBe(1);
    expect(rRedacted.stderr).toContain('[secret payment_key]');
    expect(rRedacted.stderr).toContain('[secret mail_password]');
    expect(rRedacted.stderr).not.toContain(s1);
    expect(rRedacted.stderr).not.toContain('pa\\"ss\\\\word-1');
    expect(rRedacted.stderr).not.toContain(s2);

    // Return value & println! are NOT redacted (matching Bun)
    const rPrint = runBin(syncBin, ['--mode', 'print_secret', '--stdout-format', 'json'], {
      cwd: iso,
      env: { HOME: iso, PAYMENT_KEY: 'sk-print-visible-1' },
    });
    expect(rPrint.status).toBe(0);
    const [printedLine, ...jsonLines] = rPrint.stdout.split('\n');
    expect(printedLine).toBe('core-printed:sk-print-visible-1');
    expect(JSON.parse(jsonLines.join('\n'))).toMatchObject({ echo: 'sk-print-visible-1' });

    // Panic in default mode is redacted on stderr via panic hook AND preserves RUST_BACKTRACE
    const rPanic = runBin(syncBin, ['--mode', 'panic_secret'], {
      cwd: iso,
      env: { HOME: iso, PAYMENT_KEY: 'sk-panic-secret-9', RUST_BACKTRACE: '1' },
    });
    expect(rPanic.status).not.toBe(0);
    expect(rPanic.stderr).toContain('exploded with secret [secret payment_key]');
    expect(rPanic.stderr).toContain('stack backtrace:');
    expect(rPanic.stderr).not.toContain('sk-panic-secret-9');

    // Default & pipeline modes do NOT validate output: (matching Bun)
    const rDefaultOut = runBin(syncBin, ['--mode', 'bad_output', '--stdout-format', 'json'], { cwd: iso, env: { HOME: iso } });
    expect(rDefaultOut.status).toBe(0);
    expect(JSON.parse(rDefaultOut.stdout)).toEqual({ wrong: 'shape' });

    const rPipeOut = runBin(syncBin, ['--cli-mode', 'pipeline'], {
      cwd: iso,
      env: { HOME: iso },
      input: JSON.stringify({ mode: 'bad_output' }) + '\n',
    });
    expect(rPipeOut.status).toBe(0);
    expect(JSON.parse(rPipeOut.stdout.trim())).toEqual({ wrong: 'shape' });

    // MCP stdio: FlowError message + _meta["ai.flownet/error"].{name,code} redacted; panic redacted; outputSchema mismatch isError
    const mcpIn = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1.0' } } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'sec-sync', arguments: { mode: 'read_both_and_fail' } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'sec-sync', arguments: { mode: 'panic_secret' } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'sec-sync', arguments: { mode: 'bad_output' } } }),
    ].join('\n') + '\n';
    const rMcp = runBin(syncBin, ['--cli-mode', 'mcp'], {
      cwd: iso,
      env: { HOME: iso, PAYMENT_KEY: s1, MAIL_PASSWORD: s2 },
      input: mcpIn,
    });
    expect(rMcp.status).toBe(0);
    const msgs = rMcp.stdout.trim().split('\n').map((l) => JSON.parse(l));
    const errCall = msgs.find((m) => m.id === 2).result;
    expect(errCall.isError).toBe(true);
    expect(errCall.content[0].text).not.toContain(s1);
    expect(errCall.content[0].text).not.toContain(s2);
    expect(errCall._meta['ai.flownet/error']).toEqual({
      name: 'bad.[secret payment_key]',
      code: 'CODE_[secret mail_password]',
      status: 403,
    });

    const panicCall = msgs.find((m) => m.id === 3).result;
    expect(panicCall.isError).toBe(true);
    expect(panicCall.content[0].text).toContain('exploded with secret [secret payment_key]');
    expect(panicCall.content[0].text).not.toContain(s1);
    expect(rMcp.stderr).not.toContain(s1);

    const badOutCall = msgs.find((m) => m.id === 4).result;
    expect(badOutCall.isError).toBe(true);
    expect(badOutCall.content[0].text).toContain('Output validation error: Invalid structured content for tool sec-sync:');
  }, 60_000);

  test('compiles all Core arity & error shapes with secrets: + server modes (http/webhook/ws/mcp) under -Dwarnings, and emits clear diagnostic on bad signature', () => {
    const shapes = [
      [
        'sync-1arg-boxerr',
        '',
        `pub fn default(input: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> { Ok(input) }\n`,
        { ok: 1 },
      ],
      [
        'async-1arg-boxerr-servers',
        `  cli:\n    http: { enabled: true }\n    webhook: { enabled: true }\n    websocket: { enabled: true }\n    mcp: { enabled: true }\n`,
        `pub async fn default(input: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    tokio::task::yield_now().await;
    Ok(input)
}
`,
        { ok: 2 },
      ],
      [
        'async-2arg-boxerr-servers',
        `  cli:\n    http: { enabled: true }\n    mcp: { enabled: true }\n`,
        `use crate::Context;
use serde_json::{json, Value};
pub async fn default(_input: Value, ctx: &Context) -> Result<Value, Box<dyn std::error::Error>> {
    let k = ctx.secret("api_key")?;
    tokio::task::yield_now().await;
    Ok(json!({ "len": k.len() }))
}
`,
        { len: 10 },
      ],
      [
        'async-2arg-flowerr',
        '',
        `use crate::{Context, FlowError};
use serde_json::{json, Value};
pub async fn default(_input: Value, ctx: &Context) -> Result<Value, FlowError> {
    let k = ctx.secret("api_key")?;
    Ok(json!({ "len": k.len() }))
}
`,
        { len: 10 },
      ],
    ];

    for (const [label, extraFeatures, src, expected] of shapes) {
      const dir = makeTempDir(`fnet-rust-p4-${label}-`, {
        'fnode.yml': `name: shape-${label}
features:
  s::runtime.type: rust
${extraFeatures}secrets:
  api_key:
    description: Shape test secret
`,
        'src/index.rs': src,
      });
      const b = runFnode(dir, ['build', '--dev']);
      if (b.status !== 0) {
        throw new Error(`Shape ${label} failed to build:\n${b.stdout}\n${b.stderr}`);
      }
      const bin = path.join(dir, '.workspace', 'rust', '.bin', `shape-${label}${EXE_EXT}`);
      const r = runBin(bin, ['--json', JSON.stringify(expected), '--stdout-format', 'json'], {
        cwd: dir,
        env: { HOME: dir, API_KEY: '0123456789' },
      });
      expect(r.status).toBe(0);
      expect(JSON.parse(r.stdout)).toEqual(expected);
    }

    // Wrong Core signature with secrets: produces #[diagnostic::on_unimplemented] message listing both accepted signatures
    const badSigDir = makeTempDir('fnet-rust-p4-badsig-', {
      'fnode.yml': `name: bad-sig
features:
  s::runtime.type: rust
secrets:
  api_key:
    description: Shape test secret
`,
      'src/index.rs': `pub fn default(_a: i32, _b: i32, _c: i32) -> Result<i32, Box<dyn std::error::Error>> { Ok(0) }\n`,
    });
    const bBad = runFnode(badSigDir, ['build', '--dev']);
    expect(bBad.status).not.toBe(0);
    const diag = `${bBad.stdout}\n${bBad.stderr}`;
    expect(diag).toContain('unsupported signature for a Flownet Rust node');
    expect(diag).toContain('pub fn default(input: I) -> Result<O, E>');
    expect(diag).toContain('pub fn default(input: I, ctx: &crate::Context) -> Result<O, E>');
  }, 240_000);
});
