import { describe, test, expect, afterAll } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(REPO_ROOT, 'src', 'fnode-cli', 'index.js');

const hasCargo = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;
const CLEANUP_TIMEOUT_MS = 180_000;
const target = resolveTestCargoTargetDir('fnet-rust-errfmt-271-');
const tmpDirs = [];

function runBin(bin, args, { input, env = {} } = {}) {
  return spawnSync(bin, args, {
    input,
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, NO_COLOR: '1', ...env },
  });
}

afterAll(() => {
  target.cleanup();
  for (const d of tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
}, CLEANUP_TIMEOUT_MS);

describe.skipIf(!hasCargo)('Structured CLI error format (--cli-error-format, #271, Rust)', () => {
  test('Rust node compiles under -D warnings and matches canonical JSON error envelope across default, pipeline, call/1, and pre-start errors', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnode-rust-errfmt-'));
    tmpDirs.push(dir);
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'fnode.yml'),
      [
        'name: rust-errfmt-271',
        'input:',
        '  type: object',
        '  properties:',
        '    kind: { type: string }',
        '    error_format: { type: string }',
        '  required: [kind]',
        'secrets:',
        '  api_key:',
        '    description: Secret API key',
        'features:',
        '  s::runtime.type: rust',
        '  app: false',
        '  cli:',
        '    pipeline:',
        '      enabled: true',
        '',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'index.rs'),
      [
        'use serde::{Deserialize, Serialize};',
        '#[derive(Deserialize)]',
        'pub struct Input {',
        '    pub kind: String,',
        '    #[serde(default)]',
        '    pub error_format: Option<String>,',
        '}',
        '#[derive(Serialize)]',
        'pub struct Output {',
        '    pub got_error_format: Option<String>,',
        '}',
        'pub fn default(input: Input, ctx: &crate::Context) -> Result<Output, Box<dyn std::error::Error>> {',
        '    if input.kind == "named" {',
        '        return Err(Box::new(crate::FlowError::new("boom").with_name("drink.unknown").with_code("NOT_ON_MENU").with_status(404)));',
        '    }',
        '    if input.kind == "plain" {',
        '        return Err("plain failure".into());',
        '    }',
        '    if input.kind == "secret" {',
        '        let sec = ctx.secret("api_key")?;',
        '        return Err(Box::new(crate::FlowError::new(format!("leaked {sec}")).with_name(format!("sec.{sec}")).with_code(format!("CODE_{sec}"))));',
        '    }',
        '    if input.kind == "panic" {',
        '        let sec = ctx.secret("api_key").unwrap_or_default();',
        '        panic!("boom {sec}");',
        '    }',
        '    if input.kind == "big" {',
        '        return Err("x".repeat(1024 * 1024).into());',
        '    }',
        '    Ok(Output { got_error_format: input.error_format })',
        '}',
        '',
      ].join('\n'),
      'utf8'
    );

    const build = spawnSync(process.execPath, [FNODE_CLI, 'build'], {
      cwd: dir,
      env: {
        ...process.env,
        CARGO_TARGET_DIR: target.dir,
        RUSTFLAGS: `${process.env.RUSTFLAGS || ''} -D warnings`.trim(),
        NO_COLOR: '1',
      },
      encoding: 'utf8',
      timeout: 300_000,
    });
    if (build.status !== 0) {
      throw new Error(`Rust build failed (${build.status}):\n${build.stdout}\n${build.stderr}`);
    }
    const exe = process.platform === 'win32' ? 'rust-errfmt-271.exe' : 'rust-errfmt-271';
    const bin = path.join(target.dir, 'release', exe);

    // 1. Default text mode unchanged
    const txt = runBin(bin, ['--kind', 'named']);
    expect(txt.status).toBe(1);
    expect(txt.stderr.trim()).toBe('boom');
    expect(txt.stdout).toBe('');

    // 2. Invalid --cli-error-format prints plain text and exits 1
    const badFlag = runBin(bin, ['--kind', 'ok', '--cli-error-format', 'yaml']);
    expect(badFlag.status).toBe(1);
    expect(badFlag.stderr).toContain('--cli-error-format');
    expect(badFlag.stderr.trim().startsWith('{')).toBe(false);

    // 3. Project param error_format is preserved
    const paramOk = runBin(bin, ['--kind', 'ok', '--error_format', 'mine', '--stdout-format', 'json']);
    expect(paramOk.status).toBe(0);
    expect(JSON.parse(paramOk.stdout)).toEqual({ got_error_format: 'mine' });

    // 4. Default mode JSON output has exact canonical key order
    const jNamed = runBin(bin, ['--kind', 'named', '--cli-error-format', 'json']);
    expect(jNamed.status).toBe(1);
    expect(jNamed.stdout).toBe('');
    expect(jNamed.stderr.trim()).toBe('{"error":{"message":"boom","name":"drink.unknown","code":"NOT_ON_MENU","status":404}}');

    // 5. Plain error omits name/code/status
    const jPlain = runBin(bin, ['--kind', 'plain', '--cli-error-format', 'json']);
    expect(jPlain.status).toBe(1);
    expect(jPlain.stderr.trim()).toBe('{"error":{"message":"plain failure"}}');

    // 6. call/1 output matches identically
    const callRes = runBin(bin, ['--cli-mode', 'call'], { input: JSON.stringify({ kind: 'named' }) });
    expect(callRes.status).toBe(1);
    expect(callRes.stdout.trim()).toBe(jNamed.stderr.trim());

    // 7. Pipeline lines & full emit pure JSON line (no prefix)
    const pLines = runBin(bin, ['--cli-mode', 'pipeline', '--cli-error-format', 'json'], {
      input: '{"kind":"ok"}\n{"kind":"named"}\n',
    });
    expect(pLines.status).toBe(0);
    expect(JSON.parse(pLines.stdout.trim())).toEqual({ got_error_format: null });
    expect(pLines.stderr.trim()).toBe('{"error":{"message":"boom","name":"drink.unknown","code":"NOT_ON_MENU","status":404}}');

    const pFull = runBin(bin, ['--cli-mode', 'pipeline', '--pipeline-mode', 'full', '--cli-error-format', 'json'], {
      input: '{"kind":"named"}',
    });
    expect(pFull.status).toBe(1);
    expect(pFull.stderr.trim()).toBe('{"error":{"message":"boom","name":"drink.unknown","code":"NOT_ON_MENU","status":404}}');

    // 8. Pre-start errors & pipeline parse/validation/flags carry canonical names
    const badJson = runBin(bin, ['--json', '{bad', '--cli-error-format', 'json']);
    expect(badJson.status).toBe(1);
    const badJsonParsed = JSON.parse(badJson.stderr.trim());
    expect(badJsonParsed.error.name).toBe('InputError');
    expect(badJsonParsed.error.message).toContain('Invalid JSON for --json');

    const badVal = runBin(bin, ['--cli-error-format', 'json']);
    expect(badVal.status).toBe(1);
    const badValParsed = JSON.parse(badVal.stderr.trim());
    expect(badValParsed.error.name).toBe('ValidationError');
    expect(badValParsed.error.message).toContain('Validation');

    const badMode = runBin(bin, ['--cli-mode', 'nope', '--cli-error-format', 'json']);
    expect(badMode.status).toBe(1);
    expect(JSON.parse(badMode.stderr.trim()).error.name).toBe('InputError');

    const badPipeLine = runBin(bin, ['--cli-mode', 'pipeline', '--cli-error-format', 'json'], {
      input: '{bad\n{"kind":"ok"}\n',
    });
    expect(badPipeLine.status).toBe(0);
    expect(JSON.parse(badPipeLine.stderr.trim()).error.name).toBe('InputError');

    const badPipeVal = runBin(bin, ['--cli-mode', 'pipeline', '--cli-error-format', 'json'], {
      input: '{}\n',
    });
    expect(badPipeVal.status).toBe(0);
    expect(JSON.parse(badPipeVal.stderr.trim()).error.name).toBe('ValidationError');

    const badPipeFull = runBin(bin, ['--cli-mode', 'pipeline', '--pipeline-mode', 'full', '--cli-error-format', 'json'], {
      input: '{bad',
    });
    expect(badPipeFull.status).toBe(1);
    expect(JSON.parse(badPipeFull.stderr.trim()).error.name).toBe('InputError');

    const badPipeOrder = runBin(bin, ['--cli-mode', 'pipeline', '--pipeline-order', 'nope', '--cli-error-format', 'json']);
    expect(badPipeOrder.status).toBe(1);
    expect(JSON.parse(badPipeOrder.stderr.trim()).error.name).toBe('InputError');

    // 9. Secret redaction across message, name, and code
    const secVal = 'super-secret-token-271';
    const sr = runBin(bin, ['--kind', 'secret', '--cli-error-format', 'json'], { env: { API_KEY: secVal } });
    expect(sr.status).toBe(1);
    expect(sr.stderr).not.toContain(secVal);
    expect(sr.stderr).toContain('[secret api_key]');

    // 10. Centralized redaction in write_cli_error_json (verified in generated cli.rs; redact only covers ever-read secrets)
    const builtCliRs = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'src', 'bin', 'cli.rs'), 'utf8');
    const fnStart = builtCliRs.indexOf('fn write_cli_error_json(');
    const fnEnd = builtCliRs.indexOf('\nfn ', fnStart + 1);
    const writeJsonFn = builtCliRs.slice(fnStart, fnEnd === -1 ? undefined : fnEnd);
    expect(writeJsonFn).toContain('::redact(message)');
    const msgFnStart = builtCliRs.indexOf('fn write_cli_error_message(');
    const msgFnEnd = builtCliRs.indexOf('\nfn ', msgFnStart + 1);
    const writeMsgFn = builtCliRs.slice(msgFnStart, msgFnEnd === -1 ? undefined : msgFnEnd);
    expect(writeMsgFn).not.toContain('::redact(');

    // 11. Panic in default JSON mode (exit 101, Panic name, redacted) vs text mode (exit 101, raw panic)
    const panJson = runBin(bin, ['--kind', 'panic', '--cli-error-format', 'json'], { env: { API_KEY: secVal } });
    expect(panJson.status).toBe(101);
    expect(panJson.stderr).not.toContain('panicked at');
    expect(panJson.stderr).not.toContain(secVal);
    expect(JSON.parse(panJson.stderr.trim())).toEqual({ error: { message: 'boom [secret api_key]', name: 'Panic' } });

    const panTxt = runBin(bin, ['--kind', 'panic'], { env: { API_KEY: secVal } });
    expect(panTxt.status).toBe(101);
    expect(panTxt.stderr).toContain('panicked');
    expect(panTxt.stderr.trim().startsWith('{"error":')).toBe(false);

    // 12. Panic in pipeline JSON mode carries name: "Panic" and redacts secrets
    const panPip = runBin(bin, ['--cli-mode', 'pipeline', '--cli-error-format', 'json'], {
      input: '{"kind":"panic"}\n',
      env: { API_KEY: secVal },
    });
    expect(panPip.status).toBe(0);
    expect(panPip.stderr).not.toContain(secVal);
    expect(JSON.parse(panPip.stderr.trim())).toEqual({ error: { message: 'boom [secret api_key]', name: 'Panic' } });

    // 13. --help lists --cli-error-format with baked-in default
    const helpRes = runBin(bin, ['--help']);
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout).toContain('--cli-error-format <format> Error format on stderr: text (default) or json');

    // 14. 1 MB error into slow stderr reader arrives intact; closed stderr exits 1 (not 101)
    const slowRes = await new Promise((resolve, reject) => {
      const child = spawn(bin, ['--kind', 'big', '--cli-error-format', 'json'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30_000,
        env: { ...process.env, NO_COLOR: '1' },
      });
      const chunks = [];
      let timer = null;
      child.on('error', reject);
      child.stderr.on('data', (c) => {
        chunks.push(c);
        child.stderr.pause();
        timer = setTimeout(() => child.stderr.resume(), 2);
      });
      child.stderr.pause();
      let code = null;
      let ended = false;
      const done = () => {
        if (code !== null && ended) {
          if (timer) clearTimeout(timer);
          resolve({ code, out: Buffer.concat(chunks).toString('utf8') });
        }
      };
      child.on('exit', (c) => {
        code = c;
        done();
      });
      child.stderr.on('end', () => {
        ended = true;
        done();
      });
      setTimeout(() => child.stderr.resume(), 100);
    });
    expect(slowRes.code).toBe(1);
    expect(JSON.parse(slowRes.out.trim()).error.message.length).toBe(1024 * 1024);

    const closedRes = await new Promise((resolve, reject) => {
      const child = spawn(bin, ['--kind', 'big', '--cli-error-format', 'json'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30_000,
        env: { ...process.env, NO_COLOR: '1' },
      });
      child.on('error', reject);
      child.stderr.destroy();
      child.on('exit', (code, signal) => resolve({ code, signal }));
    });
    expect(closedRes.code).toBe(1);
    expect(closedRes.signal).toBe(null);

    // 15. Verify features.cli.error_format: json updates --help default (--mode file, no second Cargo build)
    const dirJson = fs.mkdtempSync(path.join(os.tmpdir(), 'fnode-rust-errfmt-json-'));
    tmpDirs.push(dirJson);
    fs.mkdirSync(path.join(dirJson, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dirJson, 'fnode.yml'), 'name: rust-errfmt-json\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    error_format: json\n');
    fs.writeFileSync(path.join(dirJson, 'src', 'index.rs'), 'pub fn default(_i: serde_json::Value) -> Result<String, Box<dyn std::error::Error>> { Ok("ok".into()) }\n');
    const genJson = spawnSync(process.execPath, [FNODE_CLI, 'build', '--mode', 'file'], {
      cwd: dirJson,
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, NO_COLOR: '1' },
    });
    expect(genJson.status).toBe(0);
    const cliRs = fs.readFileSync(path.join(dirJson, '.workspace', 'rust', 'src', 'bin', 'cli.rs'), 'utf8');
    expect(cliRs).toContain('--cli-error-format <format> Error format on stderr: json (default) or text');
  }, 360_000);
});
