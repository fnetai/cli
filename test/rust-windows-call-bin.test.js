import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const IS_WIN = process.platform === 'win32';
const FNET_CLI = path.resolve(import.meta.dir, '../src/fnet-cli/index.js');
const FNODE_CLI = path.resolve(import.meta.dir, '../src/fnode-cli/index.js');
const TMP_DIRS = [];
const SHARED_TARGET_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rust-win-target-'));
TMP_DIRS.push(SHARED_TARGET_DIR);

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
  const wsDir = path.join(dir, '.workspace');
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
});

describe('Phase 8b.2 F6 (Windows): Rust flow call: bin: (.exe, .cmd with spaces, % refusal, Python direct spawn) & pipeline: taskkill /T', () => {
  test.skipIf(!IS_WIN)('builds and runs a Rust flow calling .exe, spaced .cmd, Python direct spawn, and pipeline timeout with taskkill /T', async () => {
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

    // 4. Create a Python fbin record whose workspace cli/index.py exists; test missing python -> code 126
    //    AND (when python is on PATH) direct spawn bypassing cmd.exe even when record.path has '%'.
    const pyMissingWs = makeTempDir('fnet-win-pymiss-');
    fs.mkdirSync(path.join(pyMissingWs, '.workspace', 'src', 'cli'), { recursive: true });
    fs.writeFileSync(path.join(pyMissingWs, '.workspace', 'src', 'cli', 'index.py'), 'print("{}")\n', 'utf8');
    const pyMissingCmd = path.join(binsDir, 'py-missing.cmd');
    fs.writeFileSync(pyMissingCmd, '@echo off\r\nexit /b 1\r\n', 'utf8');

    const pyWhich = spawnSync('where', ['python'], { encoding: 'utf8' });
    const hostPython = pyWhich.status === 0
      ? pyWhich.stdout.split(/\r?\n/).map((s) => s.trim()).find((s) => s && fs.existsSync(s))
      : null;

    const pyDirectWs = makeTempDir('fnet-win-pydirect-');
    fs.mkdirSync(path.join(pyDirectWs, '.workspace', 'src', 'cli'), { recursive: true });
    fs.writeFileSync(
      path.join(pyDirectWs, '.workspace', 'src', 'cli', 'index.py'),
      `import json, sys\ndata = json.loads(sys.stdin.read() or "{}")\nprint(json.dumps({"pyDirect": True, "echo": data.get("x")}))\n`,
      'utf8'
    );
    const pyDirectCmd = path.join(pctDir, 'py-direct.cmd'); // Has '%' in .cmd path; bypassed because runtime=python!
    fs.writeFileSync(pyDirectCmd, '@echo off\r\nexit /b 99\r\n', 'utf8');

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
      'py-missing.cmd': {
        name: 'py-missing.cmd',
        path: pyMissingCmd,
        protocols: ['call/1'],
        sha256: sha256File(pyMissingCmd),
        isSymlink: false,
        runtime: 'python',
        python: path.join(pyMissingWs, 'no-such-python.exe'),
        projectDir: pyMissingWs,
      },
    };
    if (hostPython) {
      binaries['py-direct.cmd'] = {
        name: 'py-direct.cmd',
        path: pyDirectCmd,
        protocols: ['call/1'],
        sha256: sha256File(pyDirectCmd),
        isSymlink: false,
        runtime: 'python',
        python: hostPython,
        projectDir: pyDirectWs,
      };
    }
    fs.writeFileSync(path.join(metaDir, 'binaries.json'), JSON.stringify({ binaries }, null, 2), 'utf8');

    // 5. Pipeline timeout script that spawns a grandchild and writes grandchild PID to a marker file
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
    - call_py_missing:
        try:
          call: bin:py-missing
          args: {}
        except:
          assign:
            - py_miss_name: e::error["name"].clone()
            - py_miss_code: e::error["code"].clone()
${hostPython ? `    - call_py_direct:
        call: bin:py-direct
        args:
          x: 7
        result: py_direct_res
` : ''}    - pipe_timeout:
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
          py_miss_name: v::py_miss_name
          py_miss_code: v::py_miss_code
${hostPython ? '          py_direct_res: v::py_direct_res\n' : ''}          pipe_name: v::pipe_name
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
    expect(out.py_miss_name).toBe('BinaryCallError');
    expect(out.py_miss_code).toBe(126);
    if (hostPython) {
      expect(out.py_direct_res).toEqual({ pyDirect: true, echo: 7 });
    }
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
});
