#!/usr/bin/env bun
/**
 * Windows process-tree corpus runner (fnetai/cli#527).
 *
 * Usage (on Windows):
 *   bun scripts/process-corpus/run-windows.mjs --runtime bun|rust|both [--local-end-tree <dir>] [--local-shell-flow <dir>] [--case <id>] [--keep-temp]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { startLocalRegistry } from './local-registry.mjs';

if (process.platform !== 'win32') {
  console.error('run-windows.mjs must be run on Windows (win32).');
  process.exit(2);
}

const ROOT = path.resolve(import.meta.dir, '..', '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const FRUN_CLI = path.join(ROOT, 'src', 'frun-cli', 'index.js');
const HELPER_RS = path.join(import.meta.dir, 'win-pty-helper.rs');
const q = JSON.stringify;

function parseArgs(argv) {
  const opts = {
    runtime: 'both',
    cases: [],
    localEndTree: process.env.FNET_CORPUS_LOCAL_END_TREE || '',
    localShellFlow: process.env.FNET_CORPUS_LOCAL_SHELL_FLOW || '',
    keepTemp: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--runtime' && argv[i + 1]) opts.runtime = argv[++i];
    else if (a === '--case' && argv[i + 1]) opts.cases.push(argv[++i]);
    else if (a === '--local-end-tree' && argv[i + 1]) opts.localEndTree = path.resolve(argv[++i]);
    else if (a === '--local-shell-flow' && argv[i + 1]) opts.localShellFlow = path.resolve(argv[++i]);
    else if (a === '--keep-temp') opts.keepTemp = true;
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const runtimes = opts.runtime === 'both' ? ['bun', 'rust'] : [opts.runtime];
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-win527-'));
const trackedPids = new Set();

function isAlive(pid) {
  if (!pid || !Number.isFinite(pid)) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}

function killPid(pid) {
  if (!isAlive(pid)) return;
  spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
}

function readPid(file) {
  if (!fs.existsSync(file)) return 0;
  const n = Number(fs.readFileSync(file, 'utf8').trim());
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function readLog(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

function runHelper(helperExe, args) {
  const res = spawnSync(helperExe, args, { encoding: 'utf8', windowsHide: true });
  if (res.status !== 0 && !res.stdout.trim()) {
    throw new Error(`win-pty-helper failed (${res.status}): ${res.stderr}`);
  }
  return JSON.parse(res.stdout.trim().split('\n').pop());
}

const WORKER_RS = `
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

static GOT: AtomicBool = AtomicBool::new(false);
static GOT_CLOSE: AtomicBool = AtomicBool::new(false);
static LOG_FILE: std::sync::OnceLock<String> = std::sync::OnceLock::new();
static T0: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();

fn log(msg: &str) {
    let ms = T0.get().map(|t| t.elapsed().as_millis()).unwrap_or(0);
    if let Some(p) = LOG_FILE.get() {
        if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(p) {
            let _ = writeln!(f, "+{ms}ms {msg}");
            let _ = f.flush();
        }
    }
}

#[link(name = "kernel32")]
extern "system" {
    fn SetConsoleCtrlHandler(handler: Option<extern "system" fn(u32) -> i32>, add: i32) -> i32;
    fn GetConsoleWindow() -> usize;
}

extern "system" fn handler(ctrl_type: u32) -> i32 {
    let name = match ctrl_type { 0 => "CTRL_C", 1 => "CTRL_BREAK", 2 => "CTRL_CLOSE", _ => "OTHER" };
    log(&format!("EVENT:{name}:pid={}", std::process::id()));
    GOT.store(true, Ordering::SeqCst);
    if ctrl_type == 2 {
        GOT_CLOSE.store(true, Ordering::SeqCst);
        std::thread::sleep(Duration::from_millis(8000));
    }
    1
}

fn main() {
    let _ = T0.set(Instant::now());
    let args: Vec<String> = std::env::args().collect();
    let ready = &args[1];
    let log_file = args[2].clone();
    let mode = args.get(3).map(|s| s.as_str()).unwrap_or("tidy");
    let ms: u64 = args.get(4).and_then(|s| s.parse().ok()).unwrap_or(600);
    let _ = LOG_FILE.set(log_file);
    unsafe { SetConsoleCtrlHandler(Some(handler), 1); }
    let hwnd = unsafe { GetConsoleWindow() };
    let _ = fs::write(ready, format!("{}\\n", std::process::id()));
    log(&format!("READY:mode={mode}:pid={}:hwnd=0x{hwnd:x}", std::process::id()));
    if mode == "probe-console" { return; }
    let deadline = Instant::now() + Duration::from_secs(30);
    while Instant::now() < deadline {
        if GOT.load(Ordering::SeqCst) && mode == "tidy" && !GOT_CLOSE.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(ms));
            log(&format!("TIDY:pid={}", std::process::id()));
            std::process::exit(0);
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}
`;

function waitForFileSync(file, ms = 8000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim()) return fs.readFileSync(file, 'utf8').trim();
    Bun.sleepSync(25);
  }
  return '';
}

function buildFlow(name, runtime, files, localRegistry) {
  const dir = path.join(tmpRoot, `proj-${runtime}-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  const env = { ...process.env };
  const args = [FNET_CLI, 'build'];
  if (runtime === 'rust') args.push('--mode', 'file');
  if (runtime === 'bun' && localRegistry) {
    const fakeHome = path.join(tmpRoot, `home-${name}`);
    const bunCache = path.join(tmpRoot, `cache-${name}`);
    Object.assign(env, localRegistry.envFor(process.env, fakeHome, bunCache));
    args.unshift('--preload', localRegistry.preloadPath);
  }
  const res = spawnSync(process.execPath, args, { cwd: dir, env, encoding: 'utf8', windowsHide: true });
  if (res.status !== 0) {
    throw new Error(`fnet build failed for ${name} (${runtime}):\n${res.stdout}\n${res.stderr}`);
  }
  if (runtime === 'rust') {
    const ws = path.join(dir, '.workspace');
    const targetDir = path.join(tmpRoot, 'cargo-target');
    const cargo = spawnSync('cargo', ['build', '--message-format=json'], {
      cwd: ws,
      env: { ...process.env, CARGO_TARGET_DIR: targetDir },
      encoding: 'utf8',
      windowsHide: true,
    });
    if (cargo.status !== 0) {
      throw new Error(`cargo build failed for ${name}:\n${cargo.stdout}\n${cargo.stderr}`);
    }
    const exe = path.join(targetDir, 'debug', `${name}.exe`);
    if (!fs.existsSync(exe)) throw new Error(`Missing built binary: ${exe}`);
    return { dir, cmd: `"${exe}"`, exe };
  }
  const entry = path.join(dir, '.workspace', 'dist', 'default', 'esm', 'index.js');
  const runner = path.join(dir, 'run-flow.mjs');
  fs.writeFileSync(runner, `import flow from ${q(pathToFileURL(entry).href)}; await flow({});\n`, 'utf8');
  return { dir, cmd: `"${process.execPath}" "${runner}"`, exe: process.execPath, runner };
}

function buildCmd(bin, args) {
  return `"${bin}" ${args.map((a) => (a.includes(' ') ? `"${a}"` : a)).join(' ')}`;
}

async function main() {
  let localRegistry = null;
  const results = [];
  const record = (id, runtime, ok, detail) => {
    results.push({ id, runtime, ok, detail });
    console.log(`${ok ? 'PASS' : 'FAIL'} [${runtime}] ${id} — ${detail}`);
  };
  const shouldRun = (id) => opts.cases.length === 0 || opts.cases.includes(id);

  try {
    if (opts.localEndTree || opts.localShellFlow) {
      localRegistry = await startLocalRegistry({
        endTreeDir: opts.localEndTree,
        shellFlowDir: opts.localShellFlow,
      });
      console.log(`Local registry at ${localRegistry.url}`);
    }

    const helperExe = path.join(tmpRoot, 'win-pty-helper.exe');
    const r1 = spawnSync('rustc', ['-O', HELPER_RS, '-o', helperExe], { encoding: 'utf8', windowsHide: true });
    if (r1.status !== 0) throw new Error(`rustc win-pty-helper failed:\n${r1.stderr}`);

    const workerRsFile = path.join(tmpRoot, 'win-worker.rs');
    const workerExe = path.join(tmpRoot, 'win-worker.exe');
    fs.writeFileSync(workerRsFile, WORKER_RS, 'utf8');
    const r2 = spawnSync('rustc', ['-O', workerRsFile, '-o', workerExe], { encoding: 'utf8', windowsHide: true });
    if (r2.status !== 0) throw new Error(`rustc win-worker failed:\n${r2.stderr}`);

    for (const runtime of runtimes) {
      const runtimeYaml = runtime === 'rust' ? `  s::runtime.type: rust\n` : '';
      const fnetBase = (name, extra = '') => `name: ${name}\nfeatures:\n  s::cli.enabled: true\n  s::app.enabled: false\n${runtimeYaml}${extra}`;

      // G1-win-ctrlc-tidy (shared-console pipeline: Ctrl+C -> TIDY -> 130, proves M4!)
      if (shouldRun('G1-win-ctrlc-tidy')) {
        const ready = path.join(tmpRoot, `g1-tidy-${runtime}.ready`);
        const log = path.join(tmpRoot, `g1-tidy-${runtime}.log`);
        const proj = buildFlow(`g1-tidy-${runtime}`, runtime, {
          'fnet.yml': fnetBase(`g1-tidy-${runtime}`),
          'fnet/flows.yaml': `main:\n  steps:\n    - s:\n        pipeline: ${q(workerExe)}\n        args: [${q(ready)}, ${q(log)}, tidy, "600"]\n        format: text\n`,
        }, localRegistry);
        const r = runHelper(helperExe, ['conpty', proj.cmd, proj.dir, ready, 'ctrlc', '0', '8000']);
        const wpid = readPid(ready);
        if (wpid) trackedPids.add(wpid);
        Bun.sleepSync(200);
        const txt = readLog(log);
        const ok = r.exitCode === 130 && wpid > 0 && txt.includes('TIDY:') && !isAlive(wpid) && !r.timedOut;
        record('G1-win-ctrlc-tidy', runtime, ok, `exit=${r.exitCode} ms=${r.elapsedMs} timedOut=${r.timedOut} wpid=${wpid} alive=${isAlive(wpid)} tidy=${txt.includes('TIDY:')}`);
      }

      // G1-win-cmd-shim (.cmd shim -> worker writes TIDY, exits 130, no Terminate batch job hang)
      if (shouldRun('G1-win-cmd-shim')) {
        const ready = path.join(tmpRoot, `g1-cmd-${runtime}.ready`);
        const log = path.join(tmpRoot, `g1-cmd-${runtime}.log`);
        const shim = path.join(tmpRoot, `g1-cmd-${runtime}.cmd`);
        fs.writeFileSync(shim, `@echo off\r\n"${workerExe}" "${ready}" "${log}" tidy 600\r\n`, 'utf8');
        const proj = buildFlow(`g1-cmd-${runtime}`, runtime, {
          'fnet.yml': fnetBase(`g1-cmd-${runtime}`),
          'fnet/flows.yaml': `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - ${q(`"${shim}"`)}\n`,
        }, localRegistry);
        const r = runHelper(helperExe, ['conpty', proj.cmd, proj.dir, ready, 'ctrlc', '0', '8000']);
        const wpid = readPid(ready);
        if (wpid) trackedPids.add(wpid);
        Bun.sleepSync(200);
        const txt = readLog(log);
        const ok = r.exitCode === 130 && wpid > 0 && txt.includes('TIDY:') && !isAlive(wpid) && r.elapsedMs < 3500 && !r.timedOut;
        record('G1-win-cmd-shim', runtime, ok, `exit=${r.exitCode} ms=${r.elapsedMs} wpid=${wpid} alive=${isAlive(wpid)} tidy=${txt.includes('TIDY:')}`);
      }

      // G1-win-ctrl-close (ClosePseudoConsole -> finishes under 4s cap, 0 leftovers)
      if (shouldRun('G1-win-ctrl-close')) {
        const ready = path.join(tmpRoot, `g1-close-${runtime}.ready`);
        const log = path.join(tmpRoot, `g1-close-${runtime}.log`);
        const proj = buildFlow(`g1-close-${runtime}`, runtime, {
          'fnet.yml': fnetBase(`g1-close-${runtime}`),
          'fnet/flows.yaml': `main:\n  steps:\n    - s:\n        pipeline: ${q(workerExe)}\n        args: [${q(ready)}, ${q(log)}, stubborn, "8000"]\n        format: text\n`,
        }, localRegistry);
        const r = runHelper(helperExe, ['conpty', proj.cmd, proj.dir, ready, 'close', '0', '7000']);
        const wpid = readPid(ready);
        if (wpid) trackedPids.add(wpid);
        Bun.sleepSync(250);
        const txt = readLog(log).replace(/\r?\n/g, ' | ');
        const ok = r.exitCode === 130 && wpid > 0 && !isAlive(wpid) && r.elapsedMs < 5500 && !r.timedOut;
        record('G1-win-ctrl-close', runtime, ok, `exit=${r.exitCode} ms=${r.elapsedMs} wpid=${wpid} alive=${isAlive(wpid)} timedOut=${r.timedOut} log=[${txt}]`);
      }

      // G2-win-orphan-start-b (cmd /c start /B worker stays alive while flow runs, dead at normal end & TerminateProcess)
      if (shouldRun('G2-win-orphan-start-b')) {
        for (const mode of ['normal', 'killed']) {
          const ready = path.join(tmpRoot, `g2-orphan-${runtime}-${mode}.ready`);
          const log = path.join(tmpRoot, `g2-orphan-${runtime}-${mode}.log`);
          const mid = path.join(tmpRoot, `g2-orphan-${runtime}-${mode}.mid`);
          const pauseMs = mode === 'normal' ? '1500' : '20000';
          const midScript = path.join(tmpRoot, `g2-mid-${runtime}-${mode}.mjs`);
          fs.writeFileSync(midScript, `import fs from 'node:fs'; setTimeout(() => fs.writeFileSync(${q(mid)}, '1'), 400); setTimeout(() => {}, ${pauseMs});\n`, 'utf8');
          const proj = buildFlow(`g2-orphan-${runtime}-${mode}`, runtime, {
            'fnet.yml': fnetBase(`g2-orphan-${runtime}-${mode}`),
            'fnet/flows.yaml': `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - ${q(`cmd /c start "" /B "${workerExe}" "${ready}" "${log}" stubborn 0 >nul 2>&1`)}\n            - ${q(`"${process.execPath}" "${midScript}"`)}\n`,
          }, localRegistry);
          const child = Bun.spawn(runtime === 'rust' ? [proj.exe] : [process.execPath, proj.runner], {
            cwd: proj.dir,
            stdout: 'ignore',
            stderr: 'ignore',
            windowsHide: true,
          });
          waitForFileSync(ready, 10000);
          const wpid = readPid(ready);
          if (wpid) trackedPids.add(wpid);
          const midOk = Boolean(waitForFileSync(mid, 10000));
          const aliveMid = isAlive(wpid);
          if (mode === 'killed') {
            spawnSync('taskkill', ['/PID', String(child.pid), '/F'], { stdio: 'ignore', windowsHide: true });
          }
          await child.exited;
          Bun.sleepSync(350);
          const aliveEnd = isAlive(wpid);
          const ok = midOk && aliveMid && !aliveEnd;
          record(`G2-win-orphan-start-b-${mode}`, runtime, ok, `wpid=${wpid} midOk=${midOk} aliveMid=${aliveMid} aliveEnd=${aliveEnd}`);
        }
      }

      // G3-win-nested-frun-flow (frun -> flow -> pipeline worker, one Ctrl+C -> TIDY, 130, 0 leftovers)
      if (shouldRun('G3-win-nested-frun-flow')) {
        const ready = path.join(tmpRoot, `g3-nested-${runtime}.ready`);
        const log = path.join(tmpRoot, `g3-nested-${runtime}.log`);
        const proj = buildFlow(`g3-nested-${runtime}`, runtime, {
          'fnet.yml': fnetBase(`g3-nested-${runtime}`),
          'fnet/flows.yaml': `main:\n  steps:\n    - s:\n        pipeline: ${q(workerExe)}\n        args: [${q(ready)}, ${q(log)}, tidy, "600"]\n        format: text\n`,
        }, localRegistry);
        fs.writeFileSync(
          path.join(proj.dir, 'fnet.yml'),
          fs.readFileSync(path.join(proj.dir, 'fnet.yml'), 'utf8') + `commands:\n  nested:\n    - ${q(proj.cmd)}\n`,
          'utf8'
        );
        const frunCmd = buildCmd(process.execPath, [FRUN_CLI, 'nested']);
        const r = runHelper(helperExe, ['conpty', frunCmd, proj.dir, ready, 'ctrlc', '0', '9000']);
        const wpid = readPid(ready);
        if (wpid) trackedPids.add(wpid);
        Bun.sleepSync(250);
        const txt = readLog(log);
        const ok = r.exitCode === 130 && wpid > 0 && txt.includes('TIDY:') && !isAlive(wpid) && !r.timedOut;
        record('G3-win-nested-frun-flow', runtime, ok, `exit=${r.exitCode} ms=${r.elapsedMs} wpid=${wpid} alive=${isAlive(wpid)} tidy=${txt.includes('TIDY:')}`);
      }

      // G4-win-second-ctrlc-hurry (Ctrl+C + 2nd Ctrl+C AND Ctrl+C + Ctrl+Break at 600ms)
      if (shouldRun('G4-win-second-ctrlc-hurry')) {
        {
          const ready = path.join(tmpRoot, `g4-twice-${runtime}.ready`);
          const log = path.join(tmpRoot, `g4-twice-${runtime}.log`);
          const proj = buildFlow(`g4-twice-${runtime}`, runtime, {
            'fnet.yml': fnetBase(`g4-twice-${runtime}`),
            'fnet/flows.yaml': `main:\n  steps:\n    - s:\n        pipeline: ${q(workerExe)}\n        args: [${q(ready)}, ${q(log)}, stubborn, "8000"]\n        format: text\n`,
          }, localRegistry);
          const r = runHelper(helperExe, ['conpty', proj.cmd, proj.dir, ready, 'ctrlc-twice', '600', '7000']);
          const wpid = readPid(ready);
          if (wpid) trackedPids.add(wpid);
          Bun.sleepSync(200);
          const ok = r.exitCode === 130 && wpid > 0 && !isAlive(wpid) && r.elapsedMs < 2500 && !r.timedOut;
          record('G4-win-second-ctrlc-hurry-2x-ctrlc', runtime, ok, `exit=${r.exitCode} ms=${r.elapsedMs} wpid=${wpid} alive=${isAlive(wpid)}`);
        }
        {
          const ready = path.join(tmpRoot, `g4-brk-${runtime}.ready`);
          const log = path.join(tmpRoot, `g4-brk-${runtime}.log`);
          const resFile = path.join(tmpRoot, `g4-brk-${runtime}.json`);
          const proj = buildFlow(`g4-brk-${runtime}`, runtime, {
            'fnet.yml': fnetBase(`g4-brk-${runtime}`),
            'fnet/flows.yaml': `main:\n  steps:\n    - s:\n        pipeline: ${q(workerExe)}\n        args: [${q(ready)}, ${q(log)}, stubborn, "8000"]\n        format: text\n`,
          }, localRegistry);
          const r = runHelper(helperExe, ['isolated-ctrlc-break', proj.cmd, proj.dir, ready, resFile, '600', '7000']);
          const wpid = readPid(ready);
          if (wpid) trackedPids.add(wpid);
          Bun.sleepSync(200);
          const ok = r.exitCode === 130 && wpid > 0 && !isAlive(wpid) && r.elapsedMs < 2500 && !r.timedOut;
          record('G4-win-second-ctrlc-hurry-break', runtime, ok, `exit=${r.exitCode} ms=${r.elapsedMs} wpid=${wpid} alive=${isAlive(wpid)}`);
        }
      }

      // G5-win-no-console-hide (parent with CREATE_NO_WINDOW -> pipeline child reports hwnd=0x0)
      if (shouldRun('G5-win-no-console-hide')) {
        const ready = path.join(tmpRoot, `g5-hide-${runtime}.ready`);
        const log = path.join(tmpRoot, `g5-hide-${runtime}.log`);
        const proj = buildFlow(`g5-hide-${runtime}`, runtime, {
          'fnet.yml': fnetBase(`g5-hide-${runtime}`),
          'fnet/flows.yaml': `main:\n  steps:\n    - s:\n        pipeline: ${q(workerExe)}\n        args: [${q(ready)}, ${q(log)}, probe-console, "0"]\n        format: text\n`,
        }, localRegistry);
        const r = runHelper(helperExe, ['no-console', proj.cmd, proj.dir, '10000']);
        const txt = readLog(log);
        const ok = r.exitCode === 0 && txt.includes('hwnd=0x0') && !r.timedOut;
        record('G5-win-no-console-hide', runtime, ok, `exit=${r.exitCode} log=${txt.trim()}`);
      }

      // G6-win-timeout-immediate (shell timeout 1 -> 124, pipeline timeout 1000 -> TIMEOUT)
      if (shouldRun('G6-win-timeout-immediate')) {
        {
          const ready = path.join(tmpRoot, `g6-sh-${runtime}.ready`);
          const log = path.join(tmpRoot, `g6-sh-${runtime}.log`);
          const proj = buildFlow(`g6-sh-${runtime}`, runtime, {
            'fnet.yml': fnetBase(`g6-sh-${runtime}`),
            'fnet/flows.yaml': `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - ${q(`"${workerExe}" "${ready}" "${log}" stubborn 0`)}\n          timeout: 1\n`,
          }, localRegistry);
          const t0 = Date.now();
          const res = spawnSync(runtime === 'rust' ? proj.exe : process.execPath, runtime === 'rust' ? [] : [proj.runner], {
            cwd: proj.dir,
            encoding: 'utf8',
            windowsHide: true,
          });
          const ms = Date.now() - t0;
          const wpid = readPid(ready);
          if (wpid) trackedPids.add(wpid);
          Bun.sleepSync(200);
          const ok = res.status !== 0 && wpid > 0 && !isAlive(wpid) && ms < 4000 && (res.status === 124 || /124|timed out/i.test(res.stdout + res.stderr));
          record('G6-win-timeout-shell', runtime, ok, `exit=${res.status} ms=${ms} wpid=${wpid} alive=${isAlive(wpid)}`);
        }
        {
          const ready = path.join(tmpRoot, `g6-pipe-${runtime}.ready`);
          const log = path.join(tmpRoot, `g6-pipe-${runtime}.log`);
          const proj = buildFlow(`g6-pipe-${runtime}`, runtime, {
            'fnet.yml': fnetBase(`g6-pipe-${runtime}`),
            'fnet/flows.yaml': `main:\n  steps:\n    - s:\n        pipeline: ${q(workerExe)}\n        args: [${q(ready)}, ${q(log)}, stubborn, "0"]\n        format: text\n        timeout: 1000ms\n`,
          }, localRegistry);
          const t0 = Date.now();
          const res = spawnSync(runtime === 'rust' ? proj.exe : process.execPath, runtime === 'rust' ? [] : [proj.runner], {
            cwd: proj.dir,
            encoding: 'utf8',
            windowsHide: true,
          });
          const ms = Date.now() - t0;
          const wpid = readPid(ready);
          if (wpid) trackedPids.add(wpid);
          Bun.sleepSync(200);
          const ok = res.status !== 0 && wpid > 0 && !isAlive(wpid) && ms < 4000 && /TIMEOUT|timed out/i.test(res.stdout + res.stderr);
          record('G6-win-timeout-pipeline', runtime, ok, `exit=${res.status} ms=${ms} wpid=${wpid} alive=${isAlive(wpid)}`);
        }
      }
    }

    const passed = results.filter((r) => r.ok).length;
    const failed = results.length - passed;
    console.log(`\nWindows corpus summary: ${passed} passed, ${failed} failed (total ${results.length})`);
    if (failed > 0) process.exitCode = 1;
  } finally {
    for (const pid of trackedPids) killPid(pid);
    if (localRegistry) await localRegistry.close();
    if (!opts.keepTemp) {
      try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
    } else {
      console.log(`Kept temp dir: ${tmpRoot}`);
    }
  }
}

await main();
