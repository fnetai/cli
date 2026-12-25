import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const CLI_ENTRY = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const TMP_DIRS = [];
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-cancel-between-target-');

function makeTmpDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

async function waitForCondition(checkFn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (checkFn()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

function workspaceBin(dir, name) {
  const binName = process.platform === 'win32' ? `${name}.exe` : name;
  for (const prof of ['release', 'debug']) {
    const shared = path.join(CARGO_TARGET.dir, prof, binName);
    if (fs.existsSync(shared)) return shared;
  }
  const ws = path.join(dir, '.workspace');
  for (const entry of fs.readdirSync(ws, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const staged = path.join(ws, entry.name, '.bin', binName);
    if (fs.existsSync(staged)) return staged;
    for (const prof of ['release', 'debug']) {
      const cand = path.join(ws, entry.name, 'target', prof, binName);
      if (fs.existsSync(cand)) return cand;
    }
  }
  throw new Error(`Built binary '${binName}' not found in ${CARGO_TARGET.dir} or under ${ws}`);
}

afterAll(() => {
  CARGO_TARGET.cleanup();
  for (const d of TMP_DIRS) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

describe('CancelToken between two steps (Rust MCP)', () => {
  test('notifications/cancelled during a non-subscriber step stops before subsequent src: and shell: steps', async () => {
    const markerDir = makeTmpDir('fnet-cancel-markers-');
    const enteredFile = path.join(markerDir, 'entered');
    const goFile = path.join(markerDir, 'go');
    const srcRanFile = path.join(markerDir, 'src-ran');
    const shellRanFile = path.join(markerDir, 'shell-ran');

    const projDir = makeTmpDir('fnet-cancel-proj-');
    fs.mkdirSync(path.join(projDir, 'fnet'), { recursive: true });
    fs.mkdirSync(path.join(projDir, 'src'), { recursive: true });

    fs.writeFileSync(
      path.join(projDir, 'fnet.yml'),
      `name: cancel-between\nfeatures:\n  s::runtime.type: rust\n  s::cli.enabled: true\n  s::cli.mcp.enabled: true\n  s::cli.mcp.transport: stdio\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(projDir, 'fnet', 'flows.yaml'),
      `main:
  params:
    - entered: ""
    - go: ""
    - src_ran: ""
    - shell_ran: ""
  steps:
    - slow_step:
        call: src:gate
        args:
          entered: v::entered
          go: v::go
    - next_src:
        call: src:touch
        args:
          path: v::src_ran
    - next_shell:
        shell:
          env:
            OUT_FILE: v::shell_ran
          commands:
            - 'sh -c ''echo ran > "$OUT_FILE"'''
    - done:
        return: ok
`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(projDir, 'src', 'gate.rs'),
      `use serde::Deserialize;
use std::time::{Duration, Instant};

#[derive(Deserialize)]
pub struct GateIn {
    pub entered: String,
    pub go: String,
}

pub async fn default(input: GateIn) -> Result<(), Box<dyn std::error::Error>> {
    std::fs::write(&input.entered, "1")?;
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if std::path::Path::new(&input.go).exists() {
            // Brief settle so MCP notifications/cancelled is processed before step returns
            tokio::time::sleep(Duration::from_millis(80)).await;
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    Err("gate timed out".into())
}
`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(projDir, 'src', 'touch.rs'),
      `use serde::Deserialize;

#[derive(Deserialize)]
pub struct TouchIn {
    pub path: String,
}

pub fn default(input: TouchIn) -> Result<(), Box<dyn std::error::Error>> {
    std::fs::write(&input.path, "ran")?;
    Ok(())
}
`,
      'utf8'
    );

    const b = spawnSync('bun', [CLI_ENTRY, 'build'], {
      cwd: projDir,
      encoding: 'utf8',
      env: { ...process.env, CARGO_TARGET_DIR: CARGO_TARGET.dir, RUSTFLAGS: '-D warnings' },
      timeout: 240_000,
    });
    if (b.status !== 0) {
      throw new Error(`Rust build failed:\n${b.stderr}\n${b.stdout}`);
    }
    const bin = workspaceBin(projDir, 'cancel-between');

    const child = spawn(bin, ['--cli-mode', 'mcp'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });

    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
      }) + '\n'
    );
    await waitForCondition(() => stdout.includes('"id":1'), 5_000, 'MCP initialize');

    // Call tool (id: 2) — enters non-subscriber src:gate
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'cancel-between',
          arguments: {
            entered: enteredFile,
            go: goFile,
            src_ran: srcRanFile,
            shell_ran: shellRanFile,
          },
        },
      }) + '\n'
    );
    await waitForCondition(() => fs.existsSync(enteredFile), 5_000, 'entered slow non-subscriber step');

    // Cancel while no CancelToken subscriber is listening, then immediately release the gate
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 2, reason: 'cancelled between steps' },
      }) + '\n'
    );
    fs.writeFileSync(goFile, '1', 'utf8');

    // Confirm server stays responsive via a follow-up request that also checks shell ran vs skipped
    const checkMarker = path.join(markerDir, 'id3-done');
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'cancel-between',
          arguments: {
            entered: path.join(markerDir, 'e3'),
            go: path.join(markerDir, 'g3'),
            src_ran: path.join(markerDir, 's3'),
            shell_ran: checkMarker,
          },
        },
      }) + '\n'
    );
    fs.writeFileSync(path.join(markerDir, 'g3'), '1', 'utf8');
    await waitForCondition(() => stdout.includes('"id":3'), 5_000, 'follow-up call id 3 completes');

    child.stdin.end();
    await waitForCondition(() => child.exitCode !== null || child.signalCode !== null, 5_000, 'MCP stdio exit');

    expect(fs.existsSync(checkMarker)).toBe(true);
    expect(fs.existsSync(srcRanFile)).toBe(false);
    expect(fs.existsSync(shellRanFile)).toBe(false);
  }, 240_000);

  test('notifications/cancelled during retry: backoff stops immediately without sleeping the full delay', async () => {
    const markerDir = makeTmpDir('fnet-cancel-retry-markers-');
    const attemptsFile = path.join(markerDir, 'attempts');
    const afterFile = path.join(markerDir, 'after-ran');

    const projDir = makeTmpDir('fnet-cancel-retry-proj-');
    fs.mkdirSync(path.join(projDir, 'fnet'), { recursive: true });
    fs.mkdirSync(path.join(projDir, 'src'), { recursive: true });

    fs.writeFileSync(
      path.join(projDir, 'fnet.yml'),
      `name: cancel-retry\nfeatures:\n  s::runtime.type: rust\n  s::cli.enabled: true\n  s::cli.mcp.enabled: true\n  s::cli.mcp.transport: stdio\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(projDir, 'fnet', 'flows.yaml'),
      `main:
  params:
    - attempts_file: ""
    - after_file: ""
    - mode: "fail"
  steps:
    - check_mode:
        switch:
          - condition: e::v::mode == "ok"
            steps:
              - touch_ok:
                  shell:
                    env:
                      OUT_FILE: v::after_file
                    commands:
                      - 'sh -c ''echo ok > "$OUT_FILE"'''
              - done_ok:
                  return: ok
    - retry_fail:
        retry:
          attempts: 3
          delay: 5000
        steps:
          - fail_once:
              call: src:fail_and_count
              args:
                path: v::attempts_file
    - never_runs:
        shell:
          env:
            OUT_FILE: v::after_file
          commands:
            - 'sh -c ''echo ran > "$OUT_FILE"'''
    - done:
        return: ok
`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(projDir, 'src', 'fail_and_count.rs'),
      `use serde::Deserialize;

#[derive(Deserialize)]
pub struct FailIn {
    pub path: String,
}

pub fn default(input: FailIn) -> Result<(), Box<dyn std::error::Error>> {
    let prev: u32 = std::fs::read_to_string(&input.path)
        .ok()
        .and_then(|s| s.trim().parse().ok())
        .unwrap_or(0);
    std::fs::write(&input.path, (prev + 1).to_string())?;
    Err("transient boom".into())
}
`,
      'utf8'
    );

    const b = spawnSync('bun', [CLI_ENTRY, 'build'], {
      cwd: projDir,
      encoding: 'utf8',
      env: { ...process.env, CARGO_TARGET_DIR: CARGO_TARGET.dir, RUSTFLAGS: '-D warnings' },
      timeout: 240_000,
    });
    if (b.status !== 0) {
      throw new Error(`Rust build failed:\n${b.stderr}\n${b.stdout}`);
    }
    const bin = workspaceBin(projDir, 'cancel-retry');

    const child = spawn(bin, ['--cli-mode', 'mcp'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });

    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
      }) + '\n'
    );
    await waitForCondition(() => stdout.includes('"id":1'), 5_000, 'MCP initialize');

    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'cancel-retry',
          arguments: { attempts_file: attemptsFile, after_file: afterFile, mode: 'fail' },
        },
      }) + '\n'
    );
    await waitForCondition(() => fs.existsSync(attemptsFile), 5_000, 'first retry attempt failed');

    // Allow retry backoff (5000ms) to begin, then cancel and measure follow-up completion
    const cancelAt = Date.now();
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 2, reason: 'cancel during retry backoff' },
      }) + '\n'
    );

    const okMarker = path.join(markerDir, 'id3-ok');
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'cancel-retry',
          arguments: { attempts_file: attemptsFile, after_file: okMarker, mode: 'ok' },
        },
      }) + '\n'
    );
    await waitForCondition(() => stdout.includes('"id":3'), 5_000, 'follow-up call id 3 completes');

    child.stdin.end();
    await waitForCondition(() => child.exitCode !== null || child.signalCode !== null, 3_000, 'MCP stdio exit');
    const elapsedMs = Date.now() - cancelAt;

    expect(elapsedMs).toBeLessThan(3_000);
    expect(fs.readFileSync(attemptsFile, 'utf8').trim()).toBe('1');
    expect(fs.existsSync(okMarker)).toBe(true);
    expect(fs.existsSync(afterFile)).toBe(false);
  }, 240_000);
});
