import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const EXE_EXT = process.platform === 'win32' ? '.exe' : '';
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore', timeout: 10_000 }).status === 0;
const BUN_INSTALL_CACHE_DIR =
  process.env.BUN_INSTALL_CACHE_DIR || path.join(os.homedir(), '.bun', 'install', 'cache');

function runPipedChunked(cmd, args, payloadBuf, { cwd, env, chunkSize = 0 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`Timed out running ${cmd}`));
    }, 20_000);
    const outChunks = [];
    const errChunks = [];
    child.stdout.on('data', (c) => outChunks.push(c));
    child.stderr.on('data', (c) => errChunks.push(c));
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({
        code,
        signal,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });

    if (!chunkSize) {
      child.stdin.end(payloadBuf);
      return;
    }

    let offset = 0;
    const writeNext = () => {
      while (offset < payloadBuf.length) {
        const end = Math.min(offset + chunkSize, payloadBuf.length);
        const ok = child.stdin.write(payloadBuf.subarray(offset, end));
        offset = end;
        if (!ok) {
          child.stdin.once('drain', writeNext);
          return;
        }
        if (offset < payloadBuf.length) {
          setImmediate(writeNext);
          return;
        }
      }
      child.stdin.end();
    };
    writeNext();
  });
}

describe('Pipeline input hygiene, output ordering & bounded concurrency parity (#269 Option C)', () => {
  const CARGO_TARGET = resolveTestCargoTargetDir('fnet-rust-269-target-');
  const TMP_DIRS = CARGO_TARGET.owned ? [CARGO_TARGET.dir] : [];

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

  afterAll(() => {
    for (const d of TMP_DIRS) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
    }
  });

  test('zero-leak guard, bun pipeline emission, and removed node runtime refusal', () => {
    const dir = makeTempDir('fnet-269-noleak-', {
      'fnode.yml': 'name: no-pipe-demo\nfeatures:\n  s::runtime.type: bun\n',
      'src/index.js': 'export default async (x) => x;\n',
    });
    const env = { ...process.env, NO_COLOR: '1', BUN_INSTALL_CACHE_DIR };
    const r = spawnSync('bun', [FNODE_CLI, 'build', '--mode', 'file'], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 });
    expect({ status: r.status, stderr: r.stderr }).toMatchObject({ status: 0 });
    expect(fs.existsSync(path.join(dir, '.workspace', 'bun', 'src', 'cli', 'pipeline.js'))).toBe(false);
    expect(fs.readFileSync(path.join(dir, '.workspace', 'bun', 'src', 'cli', 'index.js'), 'utf8')).not.toContain('./pipeline.js');

    // Bun runtime with cli.pipeline.enabled emits src/cli/pipeline.js and diverts stdout to stderr
    const bunPipeDir = makeTempDir('fnet-269-bun-pipe-', {
      'fnode.yml': 'name: bun-pipe-demo\nfeatures:\n  s::runtime.type: bun\n  s::cli.pipeline.enabled: true\n',
      'src/index.js': 'export default async (x) => x;\n',
    });
    const rBunPipe = spawnSync('bun', [FNODE_CLI, 'build', '--mode', 'file'], { cwd: bunPipeDir, env, encoding: 'utf8', timeout: 60_000 });
    expect({ status: rBunPipe.status, stderr: rBunPipe.stderr }).toMatchObject({ status: 0 });
    expect(fs.existsSync(path.join(bunPipeDir, '.workspace', 'bun', 'src', 'cli', 'pipeline.js'))).toBe(true);
    const bunCli = fs.readFileSync(path.join(bunPipeDir, '.workspace', 'bun', 'src', 'cli', 'index.js'), 'utf8');
    expect(bunCli).toContain('runPipelineMode');
    expect(bunCli).toContain('./pipeline.js');
    expect(bunCli).toContain('protocolStdout: divertStdoutToStderr()');

    // Removed runtime: node is refused clearly (#470)
    const nodeDir = makeTempDir('fnet-269-node-rt-', {
      'fnode.yml': 'name: node-pipe-demo\nfeatures:\n  s::runtime.type: node\n  s::cli.pipeline.enabled: true\n',
      'src/index.js': 'export default async (x) => x;\n',
    });
    const rNode = spawnSync('bun', [FNODE_CLI, 'build', '--mode', 'file'], { cwd: nodeDir, env, encoding: 'utf8', timeout: 60_000 });
    expect(rNode.status).not.toBe(0);
    expect(`${rNode.stderr}\n${rNode.stdout}`).toContain("Unsupported runtime type 'node'. Supported: bun, rust.");
  }, 60_000);

  test.if(HAS_CARGO)('Bun & Rust async nodes match on empty lines, lone \\r, UTF-8 chunks, input/completion order, concurrency cap, errors/panics, and flag validation', async () => {
    const env = {
      ...process.env,
      NO_COLOR: '1',
      BUN_INSTALL_CACHE_DIR,
      CARGO_TARGET_DIR: CARGO_TARGET.dir,
      RUSTFLAGS: '-D warnings',
    };

    // 1. Bun async node
    const bunDir = makeTempDir('fnet-269-bun-node-', {
      'fnode.yml': `name: pipe-optc-node
features:
  s::runtime.type: bun
  s::cli.pipeline.enabled: true
`,
      'src/index.js': `let active = 0;
let peak = 0;
export default async function (input) {
  if (input?.echoRaw) return input;
  if (input?.fail) throw new Error('line boom');
  active += 1;
  if (active > peak) peak = active;
  const ms = Number(input?.delayMs || 0);
  if (ms > 0) await new Promise((r) => setTimeout(r, ms));
  const observedPeak = peak;
  active -= 1;
  if (typeof input?.data === 'string') return { data: input.data };
  return { id: input?.id ?? null, peak: observedPeak };
}
`,
    });

    // 2. Async Rust node with tokio::time::sleep (real async concurrency on single-task poll set),
    // plus tokio::task::block_in_place and Drop-panicking Err(Box::new(BadErr)) coverage
    const rustAsyncDir = makeTempDir('fnet-269-rust-async-', {
      'fnode.yml': `name: pipe-optc-node
features:
  s::runtime.type: rust
dependencies:
  tokio:
    version: "1"
    features: ["time"]
`,
      'src/index.rs': `use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};

static ACTIVE: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);

#[derive(Debug)]
struct BadErr;
impl std::fmt::Display for BadErr {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "bad err display")
    }
}
impl std::error::Error for BadErr {}
impl Drop for BadErr {
    fn drop(&mut self) {
        panic!("drop boom");
    }
}

pub async fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    if input.get("echoRaw").and_then(Value::as_bool) == Some(true) {
        return Ok(input);
    }
    if input.get("yieldTimes").and_then(Value::as_u64).unwrap_or(0) > 0 {
        let times = input.get("yieldTimes").and_then(Value::as_u64).unwrap_or(0);
        for _ in 0..times {
            tokio::task::yield_now().await;
        }
        return Ok(json!({ "id": input.get("id").cloned().unwrap_or(Value::Null), "yielded": times }));
    }
    if input.get("bip").and_then(Value::as_bool) == Some(true) {
        if input.get("afterAwait").and_then(Value::as_bool) == Some(true) {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        let n = tokio::task::block_in_place(|| 41 + 1);
        return Ok(json!({ "id": input.get("id").cloned().unwrap_or(Value::Null), "bip": n }));
    }
    if input.get("bad").and_then(Value::as_bool) == Some(true) {
        if input.get("delayMs").and_then(Value::as_u64).unwrap_or(0) > 0 {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        return Err(Box::new(BadErr));
    }
    if input.get("panic").and_then(Value::as_bool) == Some(true) {
        panic!("async line panic");
    }
    if input.get("fail").and_then(Value::as_bool) == Some(true) {
        return Err("line boom".into());
    }
    let cur = ACTIVE.fetch_add(1, Ordering::SeqCst) + 1;
    PEAK.fetch_max(cur, Ordering::SeqCst);
    let ms = input.get("delayMs").and_then(Value::as_u64).unwrap_or(0);
    if ms > 0 {
        tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
    }
    let observed_peak = PEAK.load(Ordering::SeqCst);
    ACTIVE.fetch_sub(1, Ordering::SeqCst);
    if let Some(data) = input.get("data").and_then(Value::as_str) {
        return Ok(json!({ "data": data }));
    }
    Ok(json!({
        "id": input.get("id").cloned().unwrap_or(Value::Null),
        "peak": observed_peak
    }))
}
`,
    });

    // 3. Non-Send async Rust Core (holds Rc<Value> across .await, zero extra deps — proves LocalSet::spawn_local + -D warnings)
    const rustNonSendDir = makeTempDir('fnet-269-rust-nonsend-', {
      'fnode.yml': `name: pipe-optc-nonsend
features:
  s::runtime.type: rust
`,
      'src/index.rs': `use serde_json::{json, Value};
use std::rc::Rc;

pub async fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    let shared = Rc::new(input);
    async {}.await;
    Ok(json!({ "echo": (*shared).clone() }))
}
`,
    });

    // 4. Sync Rust node (sequential execution + catches panics without default panic banner)
    const rustSyncDir = makeTempDir('fnet-269-rust-sync-', {
      'fnode.yml': `name: pipe-optc-sync
features:
  s::runtime.type: rust
`,
      'src/index.rs': `use serde_json::{json, Value};

#[derive(Debug)]
struct BadErr;
impl std::fmt::Display for BadErr {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "bad err display")
    }
}
impl std::error::Error for BadErr {}
impl Drop for BadErr {
    fn drop(&mut self) {
        panic!("drop boom");
    }
}

pub fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    if input.get("echoRaw").and_then(Value::as_bool) == Some(true) {
        return Ok(input);
    }
    if input.get("bad").and_then(Value::as_bool) == Some(true) {
        return Err(Box::new(BadErr));
    }
    if input.get("panic").and_then(Value::as_bool) == Some(true) {
        panic!("sync line panic");
    }
    if input.get("fail").and_then(Value::as_bool) == Some(true) {
        return Err("line boom".into());
    }
    if let Some(data) = input.get("data").and_then(Value::as_str) {
        return Ok(json!({ "data": data }));
    }
    Ok(json!({ "id": input.get("id").cloned().unwrap_or(Value::Null) }))
}
`,
    });

    const bBun = spawnSync('bun', [FNODE_CLI, 'build'], { cwd: bunDir, env, encoding: 'utf8', timeout: 120_000 });
    expect({ status: bBun.status, stderr: bBun.stderr }).toMatchObject({ status: 0 });
    const bRustAsync = spawnSync('bun', [FNODE_CLI, 'build', '--dev'], { cwd: rustAsyncDir, env, encoding: 'utf8', timeout: 240_000 });
    expect({ status: bRustAsync.status, stderr: bRustAsync.stderr }).toMatchObject({ status: 0 });
    const bRustNonSend = spawnSync('bun', [FNODE_CLI, 'build', '--dev'], { cwd: rustNonSendDir, env, encoding: 'utf8', timeout: 240_000 });
    expect({ status: bRustNonSend.status, stderr: bRustNonSend.stderr }).toMatchObject({ status: 0 });
    const bRustSync = spawnSync('bun', [FNODE_CLI, 'build', '--dev'], { cwd: rustSyncDir, env, encoding: 'utf8', timeout: 240_000 });
    expect({ status: bRustSync.status, stderr: bRustSync.stderr }).toMatchObject({ status: 0 });

    const bunEntry = path.join(bunDir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');
    const rustAsyncBin = path.join(rustAsyncDir, '.workspace', 'rust', '.bin', `pipe-optc-node${EXE_EXT}`);
    const rustNonSendBin = path.join(rustNonSendDir, '.workspace', 'rust', '.bin', `pipe-optc-nonsend${EXE_EXT}`);
    const rustSyncBin = path.join(rustSyncDir, '.workspace', 'rust', '.bin', `pipe-optc-sync${EXE_EXT}`);

    // Verify !Send async Rust Core executes cleanly in pipeline mode
    const nonSendRes = spawnSync(rustNonSendBin, ['--cli-mode', 'pipeline'], {
      cwd: rustNonSendDir,
      env,
      input: '{"k":1}\n{"k":2}\n',
      encoding: 'utf8',
      timeout: 20_000,
    });
    expect({ status: nonSendRes.status, stderr: nonSendRes.stderr, stdout: nonSendRes.stdout }).toEqual({
      status: 0,
      stderr: '',
      stdout: '{"echo":{"k":1}}\n{"echo":{"k":2}}\n',
    });

    const targets = [
      { label: 'bun', cmd: 'bun', prefix: [bunEntry], cwd: bunDir, concurrent: true },
      { label: 'rust-async', cmd: rustAsyncBin, prefix: [], cwd: rustAsyncDir, concurrent: true },
      { label: 'rust-sync', cmd: rustSyncBin, prefix: [], cwd: rustSyncDir, concurrent: false },
    ];

    for (const t of targets) {
      const run = (args, input) =>
        spawnSync(t.cmd, [...t.prefix, ...args], { cwd: t.cwd, env, input, encoding: 'utf8', timeout: 20_000 });

      // A. Input hygiene: blank lines (empty or space/tab only) skipped in JSON mode, CRLF stripped cleanly, zero stderr
      const blankJson = run(['--cli-mode', 'pipeline'], '\n   \t  \r\n{"id":1}\r\n\n{"id":2}\n   \n');
      expect({ label: t.label, status: blankJson.status, stderr: blankJson.stderr }).toEqual({
        label: t.label,
        status: 0,
        stderr: '',
      });
      const blankParsed = blankJson.stdout.trim().split('\n').map((l) => JSON.parse(l).id);
      expect({ label: t.label, ids: blankParsed }).toEqual({ label: t.label, ids: [1, 2] });

      // A2. Blank-line rule = space/tab only: BOM-only line and NBSP-prefixed line are errors on BOTH Bun and Rust
      const bomNbspInput = '{"id":1}\n\uFEFF\n\u00A0{"id":2}\n{"id":3}\n';
      const bomNbspRes = run(['--cli-mode', 'pipeline'], bomNbspInput);
      expect({ label: t.label, status: bomNbspRes.status }).toEqual({ label: t.label, status: 0 });
      expect(bomNbspRes.stdout.trim().split('\n').map((l) => JSON.parse(l).id)).toEqual([1, 3]);
      const bomNbspErrLines = bomNbspRes.stderr.trim().split('\n').filter((l) => l.startsWith('Error processing line:'));
      expect({ label: t.label, errCount: bomNbspErrLines.length, stderr: bomNbspRes.stderr }).toMatchObject({
        label: t.label,
        errCount: 2,
      });

      // B. Input hygiene: lone \r is part of the line (NOT a line break), CRLF strips \r before \n,
      // trailing \r at EOF without \n is preserved, and empty line in text mode yields { data: "" }
      const crInput = 'a\rb\n\nc\r\nd\r';
      const crRes = run(['--cli-mode', 'pipeline', '--pipeline-format', 'text'], crInput);
      expect({ label: t.label, status: crRes.status, stderr: crRes.stderr }).toEqual({
        label: t.label,
        status: 0,
        stderr: '',
      });
      expect(crRes.stdout).toContain('a\\rb');
      expect(crRes.stdout).toContain('d\\r');
      // Exactly 4 output records (not 6 — lone \r did NOT split lines; empty line between \n\n produced { data: "" })
      const dataMatches = crRes.stdout.match(/data"?:/g) || [];
      expect({ label: t.label, records: dataMatches.length }).toEqual({ label: t.label, records: 4 });
      expect(crRes.stdout).toContain('""');

      // C. Multibyte UTF-8 split across 7-byte chunks in lines mode (no U+FFFD corruption)
      const utf8Payload = Buffer.from('{"id":"Türkiye-🚀"}\n{"id":"日本語-🎉"}\n', 'utf8');
      const chunked = await runPipedChunked(t.cmd, [...t.prefix, '--cli-mode', 'pipeline'], utf8Payload, {
        cwd: t.cwd,
        env,
        chunkSize: 7,
      });
      expect({ label: t.label, code: chunked.code, stderr: chunked.stderr }).toEqual({
        label: t.label,
        code: 0,
        stderr: '',
      });
      expect(chunked.stdout.trim().split('\n').map((l) => JSON.parse(l).id)).toEqual(['Türkiye-🚀', '日本語-🎉']);

      // D. Flag validation parity (exact same error messages & exit 1)
      const badOrder = run(['--cli-mode', 'pipeline', '--pipeline-order', 'bogus'], '{}\n');
      expect({ label: t.label, status: badOrder.status }).toEqual({ label: t.label, status: 1 });
      expect(badOrder.stderr).toContain('Unknown pipeline order: bogus');
      expect(badOrder.stderr).toContain('Supported orders: input, completion');

      const emptyOrder = run(['--cli-mode', 'pipeline', '--pipeline-order', ''], '{}\n');
      expect({ label: t.label, status: emptyOrder.status }).toEqual({ label: t.label, status: 1 });
      expect(emptyOrder.stderr).toContain('Unknown pipeline order:');

      for (const badN of ['0', '01', '-1', '1.5', 'abc', '', '1e3', '0x10', '9007199254740993', '65537', ' 4 ']) {
        const badConc = run(['--cli-mode', 'pipeline', '--pipeline-concurrency', badN], '{}\n');
        expect({ label: t.label, badN, status: badConc.status, stderr: badConc.stderr }).toEqual({
          label: t.label,
          badN,
          status: 1,
          stderr: `Invalid pipeline concurrency: ${badN} (expected integer between 1 and 65536)\n`,
        });
      }

      // Upper bound 65536 is accepted
      const maxConc = run(['--cli-mode', 'pipeline', '--pipeline-concurrency', '65536'], '{"id":42}\n');
      expect({ label: t.label, status: maxConc.status, stderr: maxConc.stderr }).toEqual({
        label: t.label,
        status: 0,
        stderr: '',
      });
      expect(JSON.parse(maxConc.stdout.trim()).id).toBe(42);

      for (const bareFlag of ['pipeline-concurrency', 'pipeline-format', 'pipeline-mode', 'pipeline-order']) {
        const missingVal = run(['--cli-mode', 'pipeline', `--${bareFlag}`], '{}\n');
        expect({ label: t.label, bareFlag, status: missingVal.status, stderr: missingVal.stderr }).toEqual({
          label: t.label,
          bareFlag,
          status: 1,
          stderr: `Error: Missing value for --${bareFlag}\n`,
        });
      }

      // D2. Mixed hyphen/underscore spellings: last occurrence wins across both spellings on BOTH runtimes
      const mixConcFail = run(['--cli-mode', 'pipeline', '--pipeline-concurrency', '4', '--pipeline_concurrency', '0'], '{"id":1}\n');
      expect({ label: t.label, status: mixConcFail.status, stderr: mixConcFail.stderr }).toEqual({
        label: t.label,
        status: 1,
        stderr: 'Invalid pipeline concurrency: 0 (expected integer between 1 and 65536)\n',
      });
      const mixConcOk = run(['--cli-mode', 'pipeline', '--pipeline_concurrency', '0', '--pipeline-concurrency', '4'], '{"id":1}\n');
      expect({ label: t.label, status: mixConcOk.status, stderr: mixConcOk.stderr }).toEqual({
        label: t.label,
        status: 0,
        stderr: '',
      });
      const mixOrderFail = run(['--cli-mode', 'pipeline', '--pipeline-order', 'input', '--pipeline_order', 'bogus'], '{"id":1}\n');
      expect({ label: t.label, status: mixOrderFail.status }).toEqual({ label: t.label, status: 1 });
      expect(mixOrderFail.stderr).toContain('Unknown pipeline order: bogus');
      const mixOrderOk = run(['--cli-mode', 'pipeline', '--pipeline_order', 'bogus', '--pipeline-order', 'input'], '{"id":1}\n');
      expect({ label: t.label, status: mixOrderOk.status, stderr: mixOrderOk.stderr }).toEqual({
        label: t.label,
        status: 0,
        stderr: '',
      });

      // E. Default-mode flag passthrough (flags not hijacked outside pipeline mode)
      const passthrough = run([
        '--echoRaw',
        '--pipeline-order', 'completion',
        '--pipeline-concurrency', '4',
        '--stdout-format', 'json',
      ]);
      expect(passthrough.status).toBe(0);
      const passed = JSON.parse(passthrough.stdout);
      expect(passed['pipeline-order']).toBe('completion');
      expect(String(passed['pipeline-concurrency'])).toBe('4');

      // F. Sync Rust still accepts valid --pipeline-order completion --pipeline-concurrency 4
      // and catches panicking Core as a per-line error without default panic banner
      const acceptFlags = run(['--cli-mode', 'pipeline', '--pipeline-order', 'completion', '--pipeline-concurrency', '4'], '{"id":9}\n');
      expect(acceptFlags.status).toBe(0);
      expect(JSON.parse(acceptFlags.stdout.trim()).id).toBe(9);

      if (t.label === 'rust-sync') {
        const syncPanicInput = [
          JSON.stringify({ id: 'before' }),
          JSON.stringify({ id: 'panicked', panic: true }),
          JSON.stringify({ id: 'bad', bad: true }),
          JSON.stringify({ id: 'boom', fail: true }),
          JSON.stringify({ id: 'after' }),
        ].join('\n') + '\n';
        const syncPanicRes = run(['--cli-mode', 'pipeline'], syncPanicInput);
        expect({ status: syncPanicRes.status }).toEqual({ status: 0 });
        expect(syncPanicRes.stdout.trim().split('\n').map((l) => JSON.parse(l).id)).toEqual(['before', 'after']);
        expect(syncPanicRes.stderr).toBe(
          'Error processing line: sync line panic\nError processing line: drop boom\nError processing line: line boom\n',
        );
        expect(syncPanicRes.stderr).not.toContain('panicked at');
      }
    }

    // G. Ordering & bounded concurrency on Bun + async Rust
    // Slow line first (220ms), medium second (110ms), fast third (10ms)
    const orderInput = [
      JSON.stringify({ id: 'slow', delayMs: 220 }),
      JSON.stringify({ id: 'med', delayMs: 110 }),
      JSON.stringify({ id: 'fast', delayMs: 10 }),
    ].join('\n') + '\n';

    for (const t of targets.filter((x) => x.concurrent)) {
      const run = (args, input) =>
        spawnSync(t.cmd, [...t.prefix, ...args], { cwd: t.cwd, env, input, encoding: 'utf8', timeout: 20_000 });

      // Default (--pipeline-order input) -> strict input order ['slow', 'med', 'fast']
      const defOrder = run(['--cli-mode', 'pipeline'], orderInput);
      expect({ label: t.label, status: defOrder.status, stderr: defOrder.stderr }).toEqual({
        label: t.label,
        status: 0,
        stderr: '',
      });
      expect(defOrder.stdout.trim().split('\n').map((l) => JSON.parse(l).id)).toEqual(['slow', 'med', 'fast']);

      // Explicit --pipeline-order completion -> ['fast', 'med', 'slow']
      const compOrder = run(['--cli-mode', 'pipeline', '--pipeline-order', 'completion'], orderInput);
      expect({ label: t.label, status: compOrder.status, stderr: compOrder.stderr }).toEqual({
        label: t.label,
        status: 0,
        stderr: '',
      });
      expect(compOrder.stdout.trim().split('\n').map((l) => JSON.parse(l).id)).toEqual(['fast', 'med', 'slow']);

      // Mixed --pipeline-order spellings (last occurrence wins: completion then input, and input then completion)
      const mixOrderComp = run(
        ['--cli-mode', 'pipeline', '--pipeline-order', 'input', '--pipeline_order', 'completion'],
        orderInput,
      );
      expect({ label: t.label, status: mixOrderComp.status, stderr: mixOrderComp.stderr }).toEqual({
        label: t.label,
        status: 0,
        stderr: '',
      });
      expect(mixOrderComp.stdout.trim().split('\n').map((l) => JSON.parse(l).id)).toEqual(['fast', 'med', 'slow']);

      const mixOrderIn = run(
        ['--cli-mode', 'pipeline', '--pipeline_order', 'completion', '--pipeline-order', 'input'],
        orderInput,
      );
      expect({ label: t.label, status: mixOrderIn.status, stderr: mixOrderIn.stderr }).toEqual({
        label: t.label,
        status: 0,
        stderr: '',
      });
      expect(mixOrderIn.stdout.trim().split('\n').map((l) => JSON.parse(l).id)).toEqual(['slow', 'med', 'fast']);

      // Error/parse-fail (and async panic + Drop-panic on Rust) in middle of input-order batch does NOT stall reorder buffer
      const errLines = [
        JSON.stringify({ id: 'first', delayMs: 80 }),
        'not-json',
        JSON.stringify({ id: 'boom', fail: true }),
        ...(t.label === 'rust-async'
          ? [JSON.stringify({ id: 'panicked', panic: true }), JSON.stringify({ id: 'bad', bad: true, delayMs: 20 })]
          : []),
        JSON.stringify({ id: 'last', delayMs: 10 }),
      ].join('\n') + '\n';
      const errRes = run(['--cli-mode', 'pipeline'], errLines);
      expect({ label: t.label, status: errRes.status }).toEqual({ label: t.label, status: 0 });
      expect(errRes.stdout.trim().split('\n').map((l) => JSON.parse(l).id)).toEqual(['first', 'last']);
      expect(errRes.stderr).toContain('Error processing line:');
      expect(errRes.stderr).toContain('line boom');
      if (t.label === 'rust-async') {
        expect(errRes.stderr).toContain('Error processing line: async line panic');
        expect(errRes.stderr).toContain('Error processing line: drop boom');
        expect(errRes.stderr).not.toContain('panicked at');

        // Exact #810 repro: Drop-panicking Err + subsequent lines (1, bad, 3, 4 -> 1, 3, 4 + error, exit 0)
        // at BOTH default concurrency (256) and N=1
        const dropRepro = '{"id":1}\n{"bad":true}\n{"id":3}\n{"id":4}\n';
        for (const extraArgs of [[], ['--pipeline-concurrency', '1']]) {
          const dr = run(['--cli-mode', 'pipeline', ...extraArgs], dropRepro);
          expect({ extraArgs, status: dr.status }).toEqual({ extraArgs, status: 0 });
          expect(dr.stdout.trim().split('\n').map((l) => JSON.parse(l).id)).toEqual([1, 3, 4]);
          expect(dr.stderr).toBe('Error processing line: drop boom\n');
        }

        // Exact #810 repro: tokio::task::block_in_place works at default concurrency (inline & post-await) and N=1
        const bipInput = '{"id":1,"bip":true}\n{"id":2,"bip":true,"afterAwait":true}\n';
        for (const extraArgs of [[], ['--pipeline-concurrency', '1']]) {
          const br = run(['--cli-mode', 'pipeline', ...extraArgs], bipInput);
          expect({ extraArgs, status: br.status, stderr: br.stderr }).toEqual({ extraArgs, status: 0, stderr: '' });
          expect(br.stdout.trim().split('\n').map((l) => JSON.parse(l))).toEqual([
            { id: 1, bip: 42 },
            { id: 2, bip: 42 },
          ]);
        }

        // #444: self-waking futures (yield_now) and large window (--pipeline-concurrency 4096) with per-slot Wake
        const yieldInput = Array.from({ length: 32 }, (_, i) => JSON.stringify({ id: i, yieldTimes: (i % 4) + 1 })).join('\n') + '\n';
        const yr = run(['--cli-mode', 'pipeline', '--pipeline-concurrency', '16'], yieldInput);
        expect({ status: yr.status, stderr: yr.stderr }).toEqual({ status: 0, stderr: '' });
        expect(yr.stdout.trim().split('\n').map((l) => JSON.parse(l).id)).toEqual(Array.from({ length: 32 }, (_, i) => i));

        const largeNInput = Array.from({ length: 1000 }, (_, i) => JSON.stringify({ id: i, delayMs: 5 + ((i * 37) % 45) })).join('\n') + '\n';
        const lr = run(['--cli-mode', 'pipeline', '--pipeline-concurrency', '4096'], largeNInput);
        expect({ status: lr.status, stderr: lr.stderr }).toEqual({ status: 0, stderr: '' });
        expect(lr.stdout.trim().split('\n').map((l) => JSON.parse(l).id)).toEqual(Array.from({ length: 1000 }, (_, i) => i));
      }

      // Bounded concurrency (--pipeline-concurrency 3 over 12 lines of 50ms each) -> peak <= 3 and >= 2
      const concInput = Array.from({ length: 12 }, (_, i) => JSON.stringify({ id: i, delayMs: 50 })).join('\n') + '\n';
      const concRes = run(['--cli-mode', 'pipeline', '--pipeline-concurrency', '3'], concInput);
      expect({ label: t.label, status: concRes.status, stderr: concRes.stderr }).toEqual({
        label: t.label,
        status: 0,
        stderr: '',
      });
      const concRows = concRes.stdout.trim().split('\n').map((l) => JSON.parse(l));
      expect(concRows.map((r) => r.id)).toEqual(Array.from({ length: 12 }, (_, i) => i));
      const maxPeak = Math.max(...concRows.map((r) => r.peak));
      expect({ label: t.label, maxPeakInRange: maxPeak >= 2 && maxPeak <= 3, maxPeak }).toMatchObject({
        label: t.label,
        maxPeakInRange: true,
      });

      // Concurrency 1 -> strictly sequential (peak === 1)
      const seqInput = Array.from({ length: 4 }, (_, i) => JSON.stringify({ id: i, delayMs: 25 })).join('\n') + '\n';
      const seqRes = run(['--cli-mode', 'pipeline', '--pipeline_concurrency=1'], seqInput);
      expect(seqRes.status).toBe(0);
      const seqRows = seqRes.stdout.trim().split('\n').map((l) => JSON.parse(l));
      expect(seqRows.map((r) => r.id)).toEqual([0, 1, 2, 3]);
      expect(Math.max(...seqRows.map((r) => r.peak))).toBe(1);
    }

    // H. Native flow twin (Bun & Rust) verifies --pipeline-order input (default) vs completion byte-identically
    const flowYaml = `main:
  params:
    - id: ""
    - ms: 0
  steps:
    - wait:
        sleep: v::ms
        return:
          id: v::id
`;
    const flowFeatures = `  print_steps: false
  app: false
  cli:
    enabled: true
    pipeline:
      enabled: true
`;
    const bunFlowDir = makeTempDir('fnet-269-bun-flow-', {
      'fnet.yaml': `name: pipe-optc-flow\nfeatures:\n  runtime:\n    type: bun\n${flowFeatures}`,
      'fnet/flows.yaml': flowYaml,
    });
    const rustFlowDir = makeTempDir('fnet-269-rust-flow-', {
      'fnet.yaml': `name: pipe-optc-flow\nfeatures:\n  runtime:\n    type: rust\n${flowFeatures}`,
      'fnet/flows.yaml': flowYaml,
    });
    expect(spawnSync('bun', [FNET_CLI, 'build'], { cwd: bunFlowDir, env, encoding: 'utf8', timeout: 120_000 }).status).toBe(0);
    expect(spawnSync('bun', [FNET_CLI, 'build', '--dev'], { cwd: rustFlowDir, env, encoding: 'utf8', timeout: 240_000 }).status).toBe(0);

    const bunFlowEntry = path.join(bunFlowDir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');
    const rustFlowBin = path.join(rustFlowDir, '.workspace', 'rust', '.bin', `pipe-optc-flow${EXE_EXT}`);
    const flowIn = '\n{"id":"slow","ms":200}\r\n  \n{"id":"fast","ms":10}\n';

    const bfIn = spawnSync('bun', [bunFlowEntry, '--cli-mode', 'pipeline'], { cwd: bunFlowDir, env, input: flowIn, encoding: 'utf8', timeout: 15_000 });
    const rfIn = spawnSync(rustFlowBin, ['--cli-mode', 'pipeline'], { cwd: rustFlowDir, env, input: flowIn, encoding: 'utf8', timeout: 15_000 });
    expect(bfIn.status).toBe(0);
    expect(rfIn.status).toBe(0);
    expect(bfIn.stdout).toBe('{"id":"slow"}\n{"id":"fast"}\n');
    expect(rfIn.stdout).toBe(bfIn.stdout);
    expect(bfIn.stderr).toBe('');
    expect(rfIn.stderr).toBe('');

    const bfComp = spawnSync('bun', [bunFlowEntry, '--cli-mode', 'pipeline', '--pipeline-order', 'completion'], { cwd: bunFlowDir, env, input: flowIn, encoding: 'utf8', timeout: 15_000 });
    const rfComp = spawnSync(rustFlowBin, ['--cli-mode', 'pipeline', '--pipeline-order', 'completion'], { cwd: rustFlowDir, env, input: flowIn, encoding: 'utf8', timeout: 15_000 });
    expect(bfComp.status).toBe(0);
    expect(rfComp.status).toBe(0);
    expect(bfComp.stdout).toBe('{"id":"fast"}\n{"id":"slow"}\n');
    expect(rfComp.stdout).toBe(bfComp.stdout);
  }, 300_000);
});
