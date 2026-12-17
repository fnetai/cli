import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const EXE_EXT = process.platform === 'win32' ? '.exe' : '';
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;

const SHARED_TARGET_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rust-secrets-target-'));
const TMP_DIRS = [SHARED_TARGET_DIR];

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
    const libRs = fs.readFileSync(path.join(dir, '.workspace', 'src', 'lib.rs'), 'utf8');
    const cliRs = fs.readFileSync(path.join(dir, '.workspace', 'src', 'bin', 'cli.rs'), 'utf8');
    const cargo = fs.readFileSync(path.join(dir, '.workspace', 'Cargo.toml'), 'utf8');
    expect(libRs).not.toContain('pub struct Context');
    expect(libRs).not.toContain('SECRETS');
    expect(libRs).not.toContain('OUTPUT_SCHEMA_JSON');
    expect(cliRs).not.toContain('install_redacting_panic_hook');
    expect(cargo).not.toContain('yaml');
  });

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
  });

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
    const libRs = fs.readFileSync(path.join(dir, '.workspace', 'src', 'lib.rs'), 'utf8');
    expect(libRs).toContain('pub const SECRETS: &[&str]');
    expect(libRs).toContain('pub const SECRETS_SAID: &[(&str, &str)]');
    expect(libRs).toContain('pub const OUTPUT_SCHEMA_JSON: &str');
    expect(libRs).toContain('inline_flag');
    expect(libRs).not.toContain('file_flag');
    expect(libRs).not.toContain('\u202e');
    expect(libRs).toContain('...');
  });

  test('falls back to fnet/output.yaml when inline output: is absent (including MCP cli.mcp.tool.output: true)', () => {
    const dir = makeTempDir('fnet-rust-p4-outyaml-', {
      'fnode.yml': `name: outyaml-node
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
    const r = runFnode(dir, ['build', '--mode', 'file']);
    expect(r.status).toBe(0);
    const libRs = fs.readFileSync(path.join(dir, '.workspace', 'src', 'lib.rs'), 'utf8');
    const cliRs = fs.readFileSync(path.join(dir, '.workspace', 'src', 'bin', 'cli.rs'), 'utf8');
    expect(libRs).toContain('pub const OUTPUT_SCHEMA_JSON: &str');
    expect(libRs).toContain('from_file');
    expect(cliRs).toContain('MCP_TOOL_OUTPUT_SCHEMA_JSON');
    expect(cliRs).toContain('from_file');
  });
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
    syncBin = path.join(syncDir, '.workspace', '.bin', `sec-sync${EXE_EXT}`);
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

  test('lookup order: env > cwd up 3 parents > HOME; 4 parents up is too far; exact Bun errors', () => {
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

    // 4 folders up (top from d) is too far; exact Bun missing message naming all 5 places
    const farTop = makeTempDir('fnet-rust-p4-far-');
    const farD = path.join(farTop, 'a', 'b', 'c', 'd');
    const farHome = path.join(farTop, 'home');
    fs.mkdirSync(farD, { recursive: true });
    fs.mkdirSync(farHome, { recursive: true });
    fs.mkdirSync(path.join(farTop, '.fnet'), { recursive: true });
    fs.writeFileSync(path.join(farTop, '.fnet', 'secrets.fnet'), 'payment_key: too-far-0000\n');
    const rFar = runBin(syncBin, ['--stdout-format', 'json'], { cwd: farD, env: { HOME: farHome, PAYMENT_KEY: '', MAIL_PASSWORD: '' } });
    expect(rFar.status).toBe(1);
    const places = [farD, path.dirname(farD), path.dirname(path.dirname(farD)), path.join(farTop, 'a'), farHome]
      .map((p) => path.join(p, '.fnet', 'secrets.fnet'));
    expect(rFar.stderr.trim()).toBe(
      `Error: The secret payment_key is declared and was found nowhere. Looked at: the environment variable PAYMENT_KEY, then ${places.join(', ')}. In an Atom, secrets come from the Atom: give it there (a flow in an Atom sees none of its environment, runs with --no-env-file, and has no .fnet).`,
    );

    // Undeclared secret name: exact Bun error
    const rUndec = runBin(syncBin, ['--which', 'payment_kye'], { cwd: farD, env: { HOME: farHome } });
    expect(rUndec.status).toBe(1);
    expect(rUndec.stderr.trim()).toBe(
      'Error: The secret payment_kye is not declared in secrets: of the project file (declared: payment_key, mail_password).',
    );
  });

  test('ports every plainYaml case from test/secrets.test.js plus null fallthrough and corrupt file handling', () => {
    const cases = [
      ['payment_key: "my-secret #123"  # a note', { value: 'my-secret #123' }],
      ["payment_key: 'pass #word ''x'''", { value: "pass #word 'x'" }],
      ['payment_key: "a\\"b\\\\c-d"', { value: 'a"b\\c-d' }],
      ['payment_key: abcd #note', { value: 'abcd' }],
      ['payment_key: abcd#note', { value: 'abcd#note' }],
      ['payment_key: -0x1F', { refused: 'a number' }],
      ['payment_key: +0o17', { refused: 'a number' }],
      ['payment_key: 012345', { refused: 'a number' }],
      ['payment_key: 1.5e3', { refused: 'a number' }],
      ['payment_key: true', { refused: 'true or false' }],
      ['payment_key: [abcd]', { refused: 'a list or a map' }],
      ['payment_key: {a: abcd}', { refused: 'a list or a map' }],
    ];
    for (const [line, expected] of cases) {
      const dir = makeTempDir('fnet-rust-p4-yaml-');
      const home = path.join(dir, 'home');
      const work = path.join(dir, 'work');
      fs.mkdirSync(home, { recursive: true });
      fs.mkdirSync(path.join(work, '.fnet'), { recursive: true });
      const secFile = path.join(work, '.fnet', 'secrets.fnet');
      fs.writeFileSync(secFile, `${line}\nmail_password: "012345"\nnowhere: 1\n`, 'utf8');

      const r = runBin(syncBin, ['--stdout-format', 'json'], {
        cwd: work,
        env: { HOME: home, PAYMENT_KEY: '', MAIL_PASSWORD: '' },
      });
      if (expected.value !== undefined) {
        expect(r.status).toBe(0);
        expect(JSON.parse(r.stdout).value).toBe(expected.value);
      } else {
        expect(r.status).toBe(1);
        expect(r.stderr.trim()).toBe(
          `Error: The secret payment_key in ${secFile} is not text: YAML reads it as ${expected.refused}. Quote it: payment_key: "...".`,
        );
        // Other quoted secret in the same file still reads cleanly
        const rOther = runBin(syncBin, ['--which', 'mail_password', '--stdout-format', 'json'], {
          cwd: work,
          env: { HOME: home, PAYMENT_KEY: '', MAIL_PASSWORD: '' },
        });
        expect(rOther.status).toBe(0);
        expect(JSON.parse(rOther.stdout).value).toBe('012345');
      }
    }

    // Null / ~ / empty string in cwd falls through to HOME
    const fallDir = makeTempDir('fnet-rust-p4-null-');
    const fallHome = path.join(fallDir, 'home');
    const fallWork = path.join(fallDir, 'work');
    fs.mkdirSync(path.join(fallHome, '.fnet'), { recursive: true });
    fs.mkdirSync(path.join(fallWork, '.fnet'), { recursive: true });
    fs.writeFileSync(path.join(fallWork, '.fnet', 'secrets.fnet'), 'payment_key: ~\nmail_password: ""\n');
    fs.writeFileSync(path.join(fallHome, '.fnet', 'secrets.fnet'), 'payment_key: from-home-1\nmail_password: from-home-2\n');
    const rf1 = runBin(syncBin, ['--stdout-format', 'json'], { cwd: fallWork, env: { HOME: fallHome, PAYMENT_KEY: '', MAIL_PASSWORD: '' } });
    const rf2 = runBin(syncBin, ['--which', 'mail_password', '--stdout-format', 'json'], { cwd: fallWork, env: { HOME: fallHome, PAYMENT_KEY: '', MAIL_PASSWORD: '' } });
    expect(JSON.parse(rf1.stdout).value).toBe('from-home-1');
    expect(JSON.parse(rf2.stdout).value).toBe('from-home-2');

    // Corrupt file refuses naming ONLY the file, never its contents
    const badDir = makeTempDir('fnet-rust-p4-corrupt-');
    const badHome = path.join(badDir, 'home');
    const badWork = path.join(badDir, 'work');
    fs.mkdirSync(badHome, { recursive: true });
    fs.mkdirSync(path.join(badWork, '.fnet'), { recursive: true });
    const badFile = path.join(badWork, '.fnet', 'secrets.fnet');
    fs.writeFileSync(badFile, 'not a valid yaml secret TOPSECRET999\n');
    const rBad = runBin(syncBin, ['--stdout-format', 'json'], { cwd: badWork, env: { HOME: badHome, PAYMENT_KEY: '' } });
    expect(rBad.status).toBe(1);
    expect(rBad.stderr).toContain(`${badFile} cannot be read as YAML of name: value lines, so the secrets in it were not looked at.`);
    expect(rBad.stderr).not.toContain('TOPSECRET999');
  });

  test('redacts 4+ char secrets (raw & JSON-escaped) in errors, MCP _meta, and panics; skips <4 char, return values, and println!', () => {
    const iso = makeTempDir('fnet-rust-p4-redact-');

    // <4 chars NOT redacted
    const rShort = runBin(syncBin, ['--mode', 'read_both_and_fail'], {
      cwd: iso,
      env: { HOME: iso, PAYMENT_KEY: 'abc', MAIL_PASSWORD: 'xyz' },
    });
    expect(rShort.status).toBe(1);
    expect(rShort.stderr).toContain('failed with abc and xyz');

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
    expect(rPrint.stdout).toContain('core-printed:sk-print-visible-1');
    expect(rPrint.stdout).toContain('"echo":"sk-print-visible-1"');

    // Panic in default mode is redacted on stderr via panic hook
    const rPanic = runBin(syncBin, ['--mode', 'panic_secret'], {
      cwd: iso,
      env: { HOME: iso, PAYMENT_KEY: 'sk-panic-secret-9' },
    });
    expect(rPanic.status).not.toBe(0);
    expect(rPanic.stderr).toContain('exploded with secret [secret payment_key]');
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
  });

  test('compiles all Core arity & error shapes with secrets: (1-arg sync, 1-arg async, 2-arg async FlowError) under -Dwarnings', () => {
    const shapes = [
      [
        'sync-1arg-boxerr',
        `pub fn default(input: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> { Ok(input) }\n`,
        { ok: 1 },
      ],
      [
        'async-1arg-boxerr',
        `pub async fn default(input: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> { Ok(input) }\n`,
        { ok: 2 },
      ],
      [
        'async-2arg-flowerr',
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

    for (const [label, src, expected] of shapes) {
      const dir = makeTempDir(`fnet-rust-p4-${label}-`, {
        'fnode.yml': `name: shape-${label}
features:
  s::runtime.type: rust
secrets:
  api_key:
    description: Shape test secret
`,
        'src/index.rs': src,
      });
      const b = runFnode(dir, ['build', '--dev']);
      if (b.status !== 0) {
        throw new Error(`Shape ${label} failed to build:\n${b.stdout}\n${b.stderr}`);
      }
      const bin = path.join(dir, '.workspace', '.bin', `shape-${label}${EXE_EXT}`);
      const r = runBin(bin, ['--json', JSON.stringify(expected), '--stdout-format', 'json'], {
        cwd: dir,
        env: { HOME: dir, API_KEY: '0123456789' },
      });
      expect(r.status).toBe(0);
      expect(JSON.parse(r.stdout)).toEqual(expected);
    }
  }, 240_000);
});
