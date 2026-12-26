import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

// Removing a Cargo target folder on a Windows runner can take longer than a hook's default
// time; a cleanup that is cut short fails a test that passed (seen on #488).
const CLEANUP_TIMEOUT_MS = 180_000;

const IS_WIN = process.platform === 'win32';
const FNET_CLI = path.resolve(import.meta.dir, '../src/fnet-cli/index.js');
const FNODE_CLI = path.resolve(import.meta.dir, '../src/fnode-cli/index.js');
const TMP_DIRS = [];
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-rust-win-target-');
const SHARED_TARGET_DIR = CARGO_TARGET.dir;
if (CARGO_TARGET.owned) TMP_DIRS.push(SHARED_TARGET_DIR);

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_DIRS.push(dir);
  return dir;
}

function sha256File(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function buildRustProject(cliEntry, name, projectFiles, kind = 'fnet') {
  const dir = makeTempDir(`fnet-win-${name}-`);
  for (const [rel, content] of Object.entries(projectFiles)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  const gen = spawnSync('bun', [cliEntry, 'build', '--mode', 'file'], { cwd: dir, encoding: 'utf8' });
  if (gen.status !== 0) {
    throw new Error(`${kind} build --mode file failed (${gen.status}):\n${gen.stdout}\n${gen.stderr}`);
  }
  const wsDir = path.join(dir, '.workspace', 'rust');
  const cargo = spawnSync('cargo', ['build', '--message-format=json'], {
    cwd: wsDir,
    encoding: 'utf8',
    env: { ...process.env, CARGO_TARGET_DIR: SHARED_TARGET_DIR },
  });
  if (cargo.status !== 0) {
    throw new Error(`cargo build failed (${cargo.status}):\n${cargo.stdout}\n${cargo.stderr}`);
  }
  const crateWarnings = [];
  for (const line of (cargo.stdout || '').split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.reason === 'compiler-message' && msg.message?.level === 'warning') {
        crateWarnings.push(msg.message.rendered || msg.message.message);
      }
    } catch {}
  }
  expect(crateWarnings).toEqual([]);
  const binPath = path.join(SHARED_TARGET_DIR, 'debug', `${name}.exe`);
  expect(fs.existsSync(binPath)).toBe(true);
  return { dir, binPath };
}

function isPidAliveWin(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

afterAll(() => {
  for (const d of TMP_DIRS) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
}, CLEANUP_TIMEOUT_MS);

describe('Phase 8b.2 F6 (Windows): Rust flow call: bin: (.exe, .cmd with spaces, % refusal) & pipeline: taskkill /T', () => {
  test.skipIf(!IS_WIN)('builds and runs a Rust flow calling .exe, spaced .cmd, % refusal, and pipeline timeout with taskkill /T', async () => {
    const fakeHome = makeTempDir('fnet-win-home-');
    const binsDir = path.join(fakeHome, '.fnet', 'bin');
    const spacedDir = path.join(fakeHome, 'dir with spaces');
    const pctDir = path.join(fakeHome, 'dir%pct');
    const metaDir = path.join(fakeHome, '.fnet', 'metadata');
    fs.mkdirSync(binsDir, { recursive: true });
    fs.mkdirSync(spacedDir, { recursive: true });
    fs.mkdirSync(pctDir, { recursive: true });
    fs.mkdirSync(metaDir, { recursive: true });

    // 1. Compile a real Rust .exe call/1 callee
    const { binPath: exeCalleeSrc } = buildRustProject(
      FNODE_CLI,
      'win-exe-callee',
      {
        'fnode.yml': `name: win-exe-callee\nfeatures:\n  s::runtime.type: rust\n`,
        'src/index.rs': `use serde_json::{json, Value};
pub fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    let n = input.get("n").and_then(|v| v.as_i64()).unwrap_or(0);
    Ok(json!({ "doubled": n * 2 }))
}
`,
      },
      'fnode'
    );
    const installedExe = path.join(binsDir, 'win-exe-callee.exe');
    fs.copyFileSync(exeCalleeSrc, installedExe);

    // 2. Create a .cmd callee inside a path WITH SPACES (verifies raw_arg outer quoting under cmd /d /s /c)
    const spacedCmd = path.join(spacedDir, 'spaced-callee.cmd');
    fs.writeFileSync(
      spacedCmd,
      `@echo off\r\nif "%1"=="--cli-mode" if "%2"=="call" (\r\n  echo {"fromCmd":true,"mode":"%2"}\r\n  exit /b 0\r\n)\r\nexit /b 9\r\n`,
      'utf8'
    );

    // 3. Create a .cmd callee with '%' in its path (must be refused with BinaryNotCallable)
    const pctCmd = path.join(pctDir, 'pct-callee.cmd');
    fs.writeFileSync(pctCmd, `@echo off\r\necho {"bad":true}\r\n`, 'utf8');

    const binaries = {
      'win-exe-callee.exe': {
        name: 'win-exe-callee.exe',
        path: installedExe,
        protocols: ['call/1'],
        sha256: sha256File(installedExe),
        isSymlink: false,
      },
      'spaced-callee.cmd': {
        name: 'spaced-callee.cmd',
        path: spacedCmd,
        protocols: ['call/1'],
        sha256: sha256File(spacedCmd),
        isSymlink: false,
      },
      'pct-callee.cmd': {
        name: 'pct-callee.cmd',
        path: pctCmd,
        protocols: ['call/1'],
        sha256: sha256File(pctCmd),
        isSymlink: false,
      },
    };
    fs.writeFileSync(path.join(metaDir, 'binaries.json'), JSON.stringify({ binaries }, null, 2), 'utf8');

    // 4. Pipeline timeout script that spawns a grandchild and writes grandchild PID to a marker file
    const gcPidFile = path.join(makeTempDir('fnet-win-pipe-'), 'gc.pid');
    const spawnerScript = path.join(fakeHome, 'spawn-gc.js');
    fs.writeFileSync(
      spawnerScript,
      `const fs = require('node:fs');
const { spawn } = require('node:child_process');
const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(gcPidFile)}, String(gc.pid));
setTimeout(() => {}, 30000);
`,
      'utf8'
    );

    const { binPath: flowBin } = buildRustProject(
      FNET_CLI,
      'win-rust-flow-f6',
      {
        'fnet.yml': `name: win-rust-flow-f6\nfeatures:\n  app: false\n  print_steps: false\n  s::runtime.type: rust\n`,
        'fnet/flows.yaml': `main:
  steps:
    - call_exe:
        call: bin:win-exe-callee
        args:
          n: 21
        result: exe_res
    - call_cmd:
        call: bin:spaced-callee
        args: {}
        result: cmd_res
    - call_pct:
        try:
          call: bin:pct-callee
          args: {}
        except:
          assign:
            - pct_name: e::error["name"].clone()
            - pct_has_pct: e::error["message"].as_str().unwrap_or("").contains('%')
    - pipe_timeout:
        try:
          pipeline: ${JSON.stringify(process.execPath)}
          args: [${JSON.stringify(spawnerScript)}]
          timeout: 600ms
        except:
          assign:
            - pipe_name: e::error["name"].clone()
            - pipe_code: e::error["code"].clone()
    - finish:
        return:
          exe_res: v::exe_res
          cmd_res: v::cmd_res
          pct_name: v::pct_name
          pct_has_pct: v::pct_has_pct
          pipe_name: v::pipe_name
          pipe_code: v::pipe_code
`,
      },
      'fnet'
    );

    const run = spawnSync(flowBin, ['--stdout-format', 'json'], {
      encoding: 'utf8',
      env: { ...process.env, USERPROFILE: fakeHome, HOME: fakeHome },
    });
    if (run.status !== 0) {
      throw new Error(`win-rust-flow-f6 failed (${run.status}):\nstdout: ${run.stdout}\nstderr: ${run.stderr}`);
    }
    const out = JSON.parse(run.stdout.trim());
    expect(out.exe_res).toEqual({ doubled: 42 });
    expect(out.cmd_res).toEqual({ fromCmd: true, mode: 'call' });
    expect(out.pct_name).toBe('BinaryNotCallable');
    expect(out.pct_has_pct).toBe(true);
    expect(out.pipe_name).toBe('PipelineError');
    expect(out.pipe_code).toBe('TIMEOUT');

    // Verify taskkill /T /F killed the grandchild process!
    expect(fs.existsSync(gcPidFile)).toBe(true);
    const gcPid = Number(fs.readFileSync(gcPidFile, 'utf8').trim());
    expect(gcPid).toBeGreaterThan(0);
    let dead = false;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (!isPidAliveWin(gcPid)) {
        dead = true;
        break;
      }
      await Bun.sleep(100);
    }
    expect(dead).toBe(true);
  }, 180_000);

  test('MCP stdio generates Windows SetStdHandle diversion reusing take_call_stdout', () => {
    const dir = makeTempDir('fnet-win-mcp-gen-');
    fs.writeFileSync(
      path.join(dir, 'fnode.yml'),
      `name: win-mcp-gen\nfeatures:\n  app: false\n  s::runtime.type: rust\n  cli:\n    mcp:\n      enabled: true\n`,
      'utf8'
    );
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'src', 'index.rs'),
      `use serde_json::{json, Value};\npub fn default(_v: Value) -> Result<Value, Box<dyn std::error::Error>> { Ok(json!({ "ok": true })) }\n`,
      'utf8'
    );
    const gen = spawnSync('bun', [FNODE_CLI, 'build', '--mode', 'file'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(gen.status, gen.stderr).toBe(0);
    const cliRs = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'src', 'bin', 'cli.rs'), 'utf8').replace(/\r\n/g, '\n');
    expect(cliRs).toContain('#[cfg(windows)]\nfn take_mcp_stdio_writer() -> io::Result<tokio::fs::File>');
    expect(cliRs).toContain('let CallStdout::WinHandle(h) = take_call_stdout()?;');
    expect(cliRs).toContain('std::fs::File::from_raw_handle(h)');
    expect(cliRs).toContain('Ok(tokio::fs::File::from_std(std_file))');
    expect(cliRs).toContain('#[cfg(any(unix, windows))]\n    let (mcp_out_writer, stdout_mux_handle)');
  }, 60_000);

  test('Rust flow with prompt: compiles with zero warnings on host and Windows (#553)', () => {
    const dir = makeTempDir('fnet-win-prompt-warn-');
    fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'fnet.yml'),
      `name: win-prompt-warn\nfeatures:\n  app: false\n  s::runtime.type: rust\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'fnet', 'flows.yaml'),
      `main:\n  steps:\n    - ask:\n        prompt: { type: input, name: who, message: "Who?" }\n        result: ans\n    - done:\n        return: v::ans\n`,
      'utf8'
    );
    const gen = spawnSync('bun', [FNET_CLI, 'build', '--mode', 'file'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(gen.status, gen.stderr).toBe(0);
    const cargo = spawnSync('cargo', ['build', '--message-format=json'], {
      cwd: path.join(dir, '.workspace', 'rust'),
      encoding: 'utf8',
      env: { ...process.env, CARGO_TARGET_DIR: SHARED_TARGET_DIR },
      timeout: 180_000,
    });
    expect(cargo.status, cargo.stderr).toBe(0);
    const warnings = (cargo.stdout || '')
      .split('\n')
      .filter((l) => l.trim().startsWith('{'))
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((m) => m?.reason === 'compiler-message' && m.message?.level === 'warning')
      .map((m) => m.message.rendered || m.message.message);
    expect(warnings).toEqual([]);
  }, 240_000);

  test.if(IS_WIN)('Windows Rust MCP stdio diverts Core println! to stderr without corrupting JSON-RPC stdout', () => {
    const { binPath: mcpBin } = buildRustProject(
      FNODE_CLI,
      'win-mcp-divert',
      {
        'fnode.yml': `name: win-mcp-divert\nfeatures:\n  app: false\n  s::runtime.type: rust\n  cli:\n    mcp:\n      enabled: true\n`,
        'src/index.rs': `use serde_json::{json, Value};

pub fn default(_input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    println!("LEAKED_FROM_CORE_STDOUT");
    Ok(json!({ "ok": true }))
}
`,
      },
      'fnode'
    );

    const initReq = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'win-test', version: '1.0.0' },
      },
    });
    const initedNotif = JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    const callReq = JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'win-mcp-divert', arguments: {} },
    });

    const run = spawnSync(mcpBin, ['--cli-mode', 'mcp', '--mcp-transport', 'stdio'], {
      input: `${initReq}\n${initedNotif}\n${callReq}\n`,
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).not.toContain('LEAKED_FROM_CORE_STDOUT');
    expect(run.stderr).toContain('LEAKED_FROM_CORE_STDOUT');

    const replies = run.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    expect(replies.map((r) => r.id)).toEqual([1, 2]);
    expect(JSON.parse(replies[1].result.content[0].text)).toEqual({ ok: true });

    // Also prove a Rust flow using `print:` under Windows MCP stdio diverts `print:` to stderr
    // without corrupting the JSON-RPC stream on stdout (#423 P1 #9 + #432).
    const { binPath: flowMcpBin } = buildRustProject(
      FNET_CLI,
      'win-mcp-flow-print',
      {
        'fnet.yml': `name: win-mcp-flow-print
features:
  app: false
  print_steps: false
  s::runtime.type: rust
  cli:
    mcp:
      enabled: true
      tool:
        name: win-mcp-flow-print
        description: Windows MCP stdio flow print diversion probe
`,
        'fnet/flows.yaml': `main:
  steps:
    - say:
        print: LEAKED_FLOW_PRINT
        return:
          flowOk: true
`,
      },
      'fnet'
    );
    const flowCallReq = JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'win-mcp-flow-print', arguments: {} },
    });
    const flowRun = spawnSync(flowMcpBin, ['--cli-mode', 'mcp', '--mcp-transport', 'stdio'], {
      input: `${initReq}\n${initedNotif}\n${flowCallReq}\n`,
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(flowRun.status, flowRun.stderr).toBe(0);
    expect(flowRun.stdout).not.toContain('LEAKED_FLOW_PRINT');
    expect(flowRun.stderr).toContain('LEAKED_FLOW_PRINT');
    const flowReplies = flowRun.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    expect(flowReplies.map((r) => r.id)).toEqual([1, 2]);
    expect(JSON.parse(flowReplies[1].result.content[0].text)).toEqual({ flowOk: true });
  }, 240_000);

  test('select_descendants enforces parent <= kid <= snapshot across all BFS levels (cross-platform rustc unit test)', () => {
    const winTemplate = fs.readFileSync(
      path.resolve(import.meta.dir, '../template/fnet/rust/src/call_bin/process/windows/descendants.rs.njk'),
      'utf8'
    );
    const start = winTemplate.indexOf('    fn select_descendants(');
    expect(start).toBeGreaterThan(-1);
    let depth = 0;
    let bodyStart = -1;
    let end = -1;
    for (let i = start; i < winTemplate.length; i++) {
      if (winTemplate[i] === '{') {
        if (bodyStart === -1) bodyStart = i;
        depth++;
      } else if (winTemplate[i] === '}' && bodyStart !== -1) {
        depth--;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    expect(end).toBeGreaterThan(start);
    const extractedFn = winTemplate.slice(start, end);
    const tmpDir = makeTempDir('fnet-rs-select-desc-');
    const rsFile = path.join(tmpDir, 'select_descendants_test.rs');
    const binFile = path.join(tmpDir, IS_WIN ? 'select_descendants_test.exe' : 'select_descendants_test');
    fs.writeFileSync(
      rsFile,
      `use std::collections::{HashMap, HashSet};\n\n${extractedFn}\n\n` +
      `#[test]\nfn enforces_bounds() {\n` +
      `    let entries = vec![\n` +
      `        (200, 100, Some(1001)), // real child\n` +
      `        (201, 100, Some(999)),  // PID-reused stranger (older than root)\n` +
      `        (202, 100, None),       // unreadable creation time\n` +
      `        (203, 100, Some(2001)), // younger stranger created after snapshot\n` +
      `        (300, 200, Some(1005)), // real grandchild\n` +
      `        (301, 200, Some(1000)), // older than parent 200 (1001)\n` +
      `        (302, 201, Some(5000)), // below rejected stranger 201\n` +
      `        (303, 202, Some(5000)), // below unreadable 202\n` +
      `        (304, 203, Some(2002)), // below post-snapshot stranger 203\n` +
      `        (400, 300, Some(1005)), // equal to parent (>=) allowed\n` +
      `        (401, 300, Some(2000)), // equal to snapshot (<=) allowed\n` +
      `    ];\n` +
      `    assert_eq!(select_descendants(100, Some(1000), Some(2000), &entries), vec![200, 300, 400, 401]);\n` +
      `    assert_eq!(select_descendants(100, None, Some(2000), &entries), Vec::<u32>::new());\n` +
      `}\n`,
      'utf8'
    );
    const compile = spawnSync('rustc', ['--test', rsFile, '-o', binFile], { encoding: 'utf8', timeout: 60_000 });
    expect(compile.status, compile.stderr).toBe(0);
    const run = spawnSync(binFile, [], { encoding: 'utf8', timeout: 30_000 });
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
  }, 60_000);
});
