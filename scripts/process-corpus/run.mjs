#!/usr/bin/env bun
/**
 * Process-tree lifecycle corpus runner (fnetai/cli#515).
 *
 * Usage:
 *   bun scripts/process-corpus/run.mjs --runtime bun|rust|both [--case <id>] [--mode all|both|terminal|pty-hangup|no-tty] [--repeats <n>] [--keep-temp] [--json]
 *
 * Rules:
 *   - Negative controls run first to prove the harness catches leaks and broken TTY checks.
 *   - Known failures in known-failures.yml STAY ACTIVE and run every time (never skipped).
 *   - Stale known-failure entries FAIL the run (for races, stale only after 0/N leaks).
 *     `sometimes: true` marks a race that one run may miss: a pass is a PASS, a failure is known.
 *   - Every skipped case/mode/OS and every OS limit is printed honestly in the summary.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import yaml from 'yaml';
import { createCases, helperScripts, RACE_REPEATS_DEFAULT } from './cases.mjs';
import {
  scanMarkerProcesses,
  snapshotHeartbeats,
  diffActiveHeartbeats,
  cleanupMarkerProcesses,
} from './leftovers.mjs';

import { startLocalRegistry } from './local-registry.mjs';
import { assertNotNpmCache } from './assert-local-packages.mjs';
import { cliCommand } from '../../test/helpers/cli-bin.js';

const ROOT = path.resolve(import.meta.dir, '..', '..');
const FNET_CLI = process.env.FNET_CORPUS_FNET_CLI || path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const FNODE_CLI = process.env.FNET_CORPUS_FNODE_CLI || path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const FRUN_CLI = process.env.FNET_CORPUS_FRUN_CLI || path.join(ROOT, 'src', 'frun-cli', 'index.js');
const FBIN_CLI = process.env.FNET_CORPUS_FBIN_CLI || path.join(ROOT, 'src', 'fbin-cli', 'index.js');
const PTY_HELPER = path.join(import.meta.dir, 'pty-helper.py');
const KNOWN_FAILURES_FILE = path.join(import.meta.dir, 'known-failures.yml');
const EXE_EXT = process.platform === 'win32' ? '.exe' : '';
const BUN_INSTALL_CACHE_DIR =
  process.env.BUN_INSTALL_CACHE_DIR || path.join(os.homedir(), '.bun', 'install', 'cache');

function parseArgs(argv) {
  const opts = {
    runtime: 'both',
    cases: [],
    mode: 'all',
    repeats: RACE_REPEATS_DEFAULT,
    keepTemp: false,
    json: false,
    updateKnown: false,
    localEndTree: process.env.FNET_CORPUS_LOCAL_END_TREE || '',
    localShellFlow: process.env.FNET_CORPUS_LOCAL_SHELL_FLOW || '',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--runtime' && argv[i + 1]) opts.runtime = argv[++i];
    else if (a.startsWith('--runtime=')) opts.runtime = a.slice(10);
    else if (a === '--case' && argv[i + 1]) opts.cases.push(argv[++i]);
    else if (a.startsWith('--case=')) opts.cases.push(a.slice(7));
    else if (a === '--mode' && argv[i + 1]) opts.mode = argv[++i];
    else if (a.startsWith('--mode=')) opts.mode = a.slice(7);
    else if (a === '--repeats' && argv[i + 1]) opts.repeats = Number(argv[++i]);
    else if (a.startsWith('--repeats=')) opts.repeats = Number(a.slice(10));
    else if (a === '--local-end-tree' && argv[i + 1]) opts.localEndTree = path.resolve(argv[++i]);
    else if (a.startsWith('--local-end-tree=')) opts.localEndTree = path.resolve(a.slice(17));
    else if (a === '--local-shell-flow' && argv[i + 1]) opts.localShellFlow = path.resolve(argv[++i]);
    else if (a.startsWith('--local-shell-flow=')) opts.localShellFlow = path.resolve(a.slice(19));
    else if (a === '--keep-temp') opts.keepTemp = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--help' || a === '-h') {
      console.log('Usage: bun scripts/process-corpus/run.mjs --runtime bun|rust|both [--case <id>] [--mode all|both|terminal|pty-hangup|no-tty] [--repeats <n>] [--keep-temp] [--json]');
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  if (opts.mode === 'both') opts.mode = 'all';
  if (opts.mode === 'pty') opts.mode = 'pty-hangup';
  return opts;
}

function loadKnownFailures() {
  if (!fs.existsSync(KNOWN_FAILURES_FILE)) return [];
  const doc = yaml.parse(fs.readFileSync(KNOWN_FAILURES_FILE, 'utf8'));
  return Array.isArray(doc?.known_failures) ? doc.known_failures : [];
}

function findKnown(known, { id, runtime, osName, mode }) {
  return known.find((k) =>
    k.case === id &&
    (k.runtime === '*' || k.runtime === runtime) &&
    (k.os === '*' || k.os === osName) &&
    (k.mode === '*' || k.mode === mode)
  ) || null;
}

function runPythonHelper(spec, tmpDir) {
  const specFile = path.join(tmpDir, `spec-${crypto.randomUUID().slice(0, 8)}.json`);
  fs.writeFileSync(specFile, JSON.stringify(spec), 'utf8');
  const res = spawnSync('python3', [PTY_HELPER, specFile], {
    encoding: 'utf8',
    timeout: (spec.timeoutMs || 15000) + 10000,
    maxBuffer: 8 * 1024 * 1024,
  });
  try { fs.rmSync(specFile, { force: true }); } catch {}
  if (res.status !== 0 || !res.stdout?.trim()) {
    throw new Error(`pty-helper failed (exit=${res.status}): ${res.stderr || res.stdout}`);
  }
  const line = res.stdout.trim().split('\n').pop();
  return JSON.parse(line);
}

async function runPythonHelperWithHold(spec, tmpDir, onReportReady) {
  const specFile = path.join(tmpDir, `spec-${crypto.randomUUID().slice(0, 8)}.json`);
  const releaseFile = path.join(tmpDir, `release-${crypto.randomUUID().slice(0, 8)}`);
  const fullSpec = { ...spec, releaseFile };
  try { fs.rmSync(releaseFile, { force: true }); } catch {}
  fs.writeFileSync(specFile, JSON.stringify(fullSpec), 'utf8');

  const child = spawn('python3', [PTY_HELPER, specFile], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdoutBuf = '';
  let stderrBuf = '';
  let report = null;
  let heldResult = null;
  let reportHandled = false;

  const hardTimeout = setTimeout(() => {
    try { fs.writeFileSync(releaseFile, 'timeout\n', 'utf8'); } catch {}
    try { child.kill('SIGKILL'); } catch {}
  }, (spec.timeoutMs || 15000) + 20000);

  try {
    report = await new Promise((resolve, reject) => {
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => { stderrBuf += chunk; });
      child.stdout.on('data', (chunk) => {
        if (reportHandled) return;
        stdoutBuf += chunk;
        const nl = stdoutBuf.indexOf('\n');
        if (nl >= 0) {
          const line = stdoutBuf.slice(0, nl).trim();
          reportHandled = true;
          try {
            resolve(JSON.parse(line));
          } catch (err) {
            reject(new Error(`pty-helper bad JSON: ${err.message} (${line.slice(0, 200)})`));
          }
        }
      });
      child.on('error', reject);
      child.on('close', (code) => {
        if (!reportHandled) {
          reportHandled = true;
          reject(new Error(`pty-helper exited before report (exit=${code}): ${stderrBuf || stdoutBuf}`));
        }
      });
    });

    heldResult = await onReportReady(report);
  } finally {
    try { fs.writeFileSync(releaseFile, 'done\n', 'utf8'); } catch {}
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.killed) {
        resolve();
        return;
      }
      const killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        resolve();
      }, 3000);
      child.once('close', () => {
        clearTimeout(killTimer);
        resolve();
      });
    });
    clearTimeout(hardTimeout);
    try { fs.rmSync(specFile, { force: true }); } catch {}
    try { fs.rmSync(releaseFile, { force: true }); } catch {}
  }

  return heldResult;
}

function sleepSync(ms) {
  Bun.sleepSync(ms);
}

function writeHelperDir(baseDir) {
  const dir = path.join(baseDir, 'helpers');
  fs.mkdirSync(dir, { recursive: true });
  const src = helperScripts();
  const map = {};
  for (const [k, content] of Object.entries(src)) {
    const file = path.join(dir, `${k}.mjs`);
    fs.writeFileSync(file, content.trimStart(), 'utf8');
    map[k] = file;
  }
  return map;
}

let activeRegistry = null;

function corpusCli(name, entry, args = [], { preload = false } = {}) {
  const overrideVar = `FNET_CORPUS_${name.toUpperCase()}_CLI`;
  const hasExplicit = Boolean(process.env[overrideVar]);
  let spec;
  if (hasExplicit) {
    const isScript = /\.(m|c)?(j|t)s$/i.test(entry);
    spec = isScript
      ? { cmd: process.execPath, args: [entry, ...args], isBinary: false }
      : { cmd: entry, args: [...args], isBinary: true };
  } else {
    spec = cliCommand(name, entry, args);
  }
  if (preload && activeRegistry) {
    if (spec.isBinary) {
      throw new Error(`Cannot combine compiled ${name} binary with localRegistry (--preload).`);
    }
    return { cmd: spec.cmd, args: ['--preload', activeRegistry.preloadPath, ...spec.args], isBinary: false };
  }
  return spec;
}

function assertBuiltFlowPackageVersions(ws, name, { usesShell = false } = {}) {
  const sfPkgPath = path.join(ws, 'node_modules', '@fnet', 'shell-flow', 'package.json');
  const etCandidates = [
    path.join(ws, 'node_modules', '@fnet', 'end-tree', 'package.json'),
    path.join(ws, 'node_modules', '@fnet', 'shell-flow', 'node_modules', '@fnet', 'end-tree', 'package.json'),
  ];
  const sfVer = fs.existsSync(sfPkgPath) ? JSON.parse(fs.readFileSync(sfPkgPath, 'utf8')).version : null;
  const etPkgPath = etCandidates.find((p) => fs.existsSync(p));
  const etVer = etPkgPath ? JSON.parse(fs.readFileSync(etPkgPath, 'utf8')).version : null;
  console.log(`[packages] ${name}: @fnet/shell-flow@${sfVer ?? 'none'}, @fnet/end-tree@${etVer ?? 'none'}`);
  if (!activeRegistry) return;
  if (usesShell && !sfVer) {
    throw new Error(`Built flow ${name} has a shell: step but is missing ${sfPkgPath}!`);
  }
  if (sfVer) {
    if (sfVer !== activeRegistry.shellFlowVersion) {
      throw new Error(`Built flow ${name} resolved @fnet/shell-flow@${sfVer} (expected ${activeRegistry.shellFlowVersion})!`);
    }
    if (!etVer) {
      throw new Error(`Built flow ${name} has @fnet/shell-flow@${sfVer} but no resolvable @fnet/end-tree package.json!`);
    }
    if (etVer !== activeRegistry.endTreeVersion) {
      throw new Error(`Built flow ${name} resolved @fnet/end-tree@${etVer} (expected ${activeRegistry.endTreeVersion})!`);
    }
  }
}

function makeEnv(fakeHome, cargoTargetDir, marker, extra = {}) {
  const base = {
    ...process.env,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    CARGO_HOME: process.env.CARGO_HOME || path.join(os.homedir(), '.cargo'),
    RUSTUP_HOME: process.env.RUSTUP_HOME || path.join(os.homedir(), '.rustup'),
    NO_COLOR: '1',
    BUN_INSTALL_CACHE_DIR,
    CARGO_TARGET_DIR: cargoTargetDir,
    FNET_CORPUS_MARKER: marker,
    ...extra,
  };
  if (activeRegistry) {
    return activeRegistry.envFor(base, fakeHome, activeRegistry.cacheDir);
  }
  return base;
}

function buildFlowProject({ projDir, name, runtime, flowsYaml, env, extraFnet = '' }) {
  fs.mkdirSync(path.join(projDir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(projDir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  runtime:\n    type: ${runtime}\n  cli:\n    enabled: true\n${extraFnet}`,
    'utf8'
  );
  fs.writeFileSync(path.join(projDir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');

  if (runtime === 'rust') {
    const c = corpusCli('fnet', FNET_CLI, ['build', '--mode', 'file']);
    const gen = spawnSync(c.cmd, c.args, {
      cwd: projDir, encoding: 'utf8', env, timeout: 60000,
    });
    if (gen.status !== 0) throw new Error(`fnet build --mode file (rust, ${name}) failed:\n${gen.stdout}\n${gen.stderr}`);
    const ws = path.join(projDir, '.workspace', 'rust');
    const cargo = spawnSync('cargo', ['build', '--message-format=json'], {
      cwd: ws, encoding: 'utf8', env, timeout: 240000,
    });
    if (cargo.status !== 0) throw new Error(`cargo build (${name}) failed:\n${cargo.stderr}`);
    let exe = null;
    for (const l of (cargo.stdout || '').split('\n')) {
      if (!l.startsWith('{')) continue;
      try {
        const m = JSON.parse(l);
        if (m.reason === 'compiler-artifact' && m.target?.kind?.includes('bin') && m.executable) exe = m.executable;
      } catch {}
    }
    if (!exe) throw new Error(`no binary produced for ${name}`);
    const binDir = path.join(ws, '.bin');
    fs.mkdirSync(binDir, { recursive: true });
    const binPath = path.join(binDir, `${name}${EXE_EXT}`);
    fs.copyFileSync(exe, binPath);
    if (process.platform !== 'win32') fs.chmodSync(binPath, 0o755);
    return { cmd: [binPath], projDir, ws, binPath };
  }

  const fc = corpusCli('fnet', FNET_CLI, ['build'], { preload: true });
  const built = spawnSync(fc.cmd, fc.args, {
    cwd: projDir, encoding: 'utf8', env, timeout: 120000,
  });
  if (built.status !== 0) throw new Error(`fnet build (bun, ${name}) failed:\n${built.stdout}\n${built.stderr}`);
  const ws = path.join(projDir, '.workspace', 'bun');
  const usesShell = Boolean(flowsYaml && /(^|\s)shell\s*:/.test(flowsYaml));
  assertBuiltFlowPackageVersions(ws, name, { usesShell });
  const entry = path.join(ws, 'dist', 'cli', 'esm', 'index.js');
  return { cmd: [process.execPath, entry], projDir, ws, entry };
}

function buildNodeProject({ projDir, name, runtime, codeJs, codeRs, env, extraFnode = '' }) {
  fs.mkdirSync(path.join(projDir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(projDir, 'fnode.yml'),
    `name: ${name}\nfeatures:\n  runtime:\n    type: ${runtime}\n  cli:\n    enabled: true\n${extraFnode}`,
    'utf8'
  );
  if (runtime === 'rust') {
    fs.writeFileSync(path.join(projDir, 'src', 'index.rs'), codeRs, 'utf8');
    const nc = corpusCli('fnode', FNODE_CLI, ['build']);
    const built = spawnSync(nc.cmd, nc.args, {
      cwd: projDir, encoding: 'utf8', env: { ...env, CARGO_TARGET_DIR: env.CARGO_TARGET_DIR }, timeout: 240000,
    });
    if (built.status !== 0) throw new Error(`fnode build (rust, ${name}) failed:\n${built.stdout}\n${built.stderr}`);
    const ws = path.join(projDir, '.workspace', 'rust');
    const binPath = path.join(ws, '.bin', `${name}${EXE_EXT}`);
    return { cmd: [binPath], projDir, ws, binPath };
  }
  fs.writeFileSync(path.join(projDir, 'src', 'index.js'), codeJs, 'utf8');
  const nc = corpusCli('fnode', FNODE_CLI, ['build']);
  const built = spawnSync(nc.cmd, nc.args, {
    cwd: projDir, encoding: 'utf8', env, timeout: 120000,
  });
  if (built.status !== 0) throw new Error(`fnode build (bun, ${name}) failed:\n${built.stdout}\n${built.stderr}`);
  const ws = path.join(projDir, '.workspace', 'bun');
  const entry = path.join(ws, 'dist', 'cli', 'esm', 'index.js');
  return { cmd: [process.execPath, entry], projDir, ws, entry };
}

function buildCallBinCallee({ calleeDir, name, runtime, env, helpers, marker, hbDir, logFile, readyFile, variant }) {
  const hb = path.join(hbDir, `${marker}.callee.alive`);
  if (variant === 'isolated') {
    const codeJs = `import fs from 'node:fs';
export default async () => {
  const parentPgid = Number(process.env.FNET_FLOW_PGID || 0);
  const myPid = process.pid;
  const r = await import('node:child_process').then(m => m.spawnSync('ps', ['-o', 'pgid=', '-p', String(myPid)], { encoding: 'utf8' }));
  const myPgid = Number((r.stdout || '').trim());
  const iso = myPgid > 0 && parentPgid > 0 && myPgid !== parentPgid;
  fs.appendFileSync(${JSON.stringify(logFile)}, 'ISOLATED_PGID:' + iso + ' my=' + myPgid + ' parent=' + parentPgid + '\\n');
  return { iso, myPgid };
};
`;
    const codeRs = `use std::fs::OpenOptions;
use std::io::Write;
pub fn default(_: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    let parent_pgid: i32 = std::env::var("FNET_FLOW_PGID").ok().and_then(|s| s.parse().ok()).unwrap_or(0);
    let my_pid = std::process::id();
    let out = std::process::Command::new("ps").args(["-o", "pgid=", "-p", &my_pid.to_string()]).output()?;
    let my_pgid: i32 = String::from_utf8_lossy(&out.stdout).trim().parse().unwrap_or(0);
    let iso = my_pgid > 0 && parent_pgid > 0 && my_pgid != parent_pgid;
    let mut f = OpenOptions::new().create(true).append(true).open(${JSON.stringify(logFile)})?;
    writeln!(f, "ISOLATED_PGID:{iso} my={my_pgid} parent={parent_pgid}")?;
    Ok(serde_json::json!({ "iso": iso, "myPgid": my_pgid }))
}
`;
    return buildNodeProject({ projDir: calleeDir, name, runtime, codeJs, codeRs, env });
  }
  if (variant === 'timeout') {
    const codeJs = `import { spawn } from 'node:child_process';
export default async () => {
  const c = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(helpers.deepTree)}, ${JSON.stringify(helpers.worker)}, ${JSON.stringify(marker)}, ${JSON.stringify(hbDir)}, ${JSON.stringify(logFile)}, ${JSON.stringify(readyFile)}, '2'], { stdio: 'ignore', env: { ...process.env, FNET_CORPUS_MARKER: ${JSON.stringify(marker)} } });
  await new Promise((r) => setTimeout(r, 25000));
  return { ok: true };
};
`;
    const codeRs = `pub fn default(_: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    let _ = std::process::Command::new(${JSON.stringify(process.execPath)})
        .args([${JSON.stringify(helpers.deepTree)}, ${JSON.stringify(helpers.worker)}, ${JSON.stringify(marker)}, ${JSON.stringify(hbDir)}, ${JSON.stringify(logFile)}, ${JSON.stringify(readyFile)}, "2"])
        .env("FNET_CORPUS_MARKER", ${JSON.stringify(marker)})
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();
    std::thread::sleep(std::time::Duration::from_secs(25));
    Ok(serde_json::json!({ "ok": true }))
}
`;
    return buildNodeProject({ projDir: calleeDir, name, runtime, codeJs, codeRs, env });
  }
  if (variant === 'ignore-sigterm') {
    const codeJs = `import { spawn } from 'node:child_process';
export default async () => {
  await new Promise((resolve) => {
    const c = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(helpers.worker)}, 'cbign', ${JSON.stringify(marker)}, ${JSON.stringify(hb)}, 'ignore-sigterm', ${JSON.stringify(logFile)}, ${JSON.stringify(readyFile)}, '30000'], { stdio: 'ignore', env: { ...process.env, FNET_CORPUS_MARKER: ${JSON.stringify(marker)} } });
    c.on('close', resolve);
  });
  return { ok: true };
};
`;
    const codeRs = `pub fn default(_: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    let mut c = std::process::Command::new(${JSON.stringify(process.execPath)})
        .args([${JSON.stringify(helpers.worker)}, "cbign", ${JSON.stringify(marker)}, ${JSON.stringify(hb)}, "ignore-sigterm", ${JSON.stringify(logFile)}, ${JSON.stringify(readyFile)}, "30000"])
        .env("FNET_CORPUS_MARKER", ${JSON.stringify(marker)})
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()?;
    let _ = c.wait();
    Ok(serde_json::json!({ "ok": true }))
}
`;
    return buildNodeProject({ projDir: calleeDir, name, runtime, codeJs, codeRs, env });
  }
  if (variant === 'sigkill-group') {
    const codeJs = `import { spawn } from 'node:child_process';
export default async () => {
  await new Promise((resolve) => {
    const c = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(helpers.worker)}, 'cbskg', ${JSON.stringify(marker)}, ${JSON.stringify(hb)}, 'sleep', ${JSON.stringify(logFile)}, ${JSON.stringify(readyFile)}, '30000'], { stdio: 'ignore', env: { ...process.env, FNET_CORPUS_MARKER: ${JSON.stringify(marker)} } });
    c.on('close', resolve);
  });
  return { ok: true };
};
`;
    const codeRs = `pub fn default(_: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    let mut c = std::process::Command::new(${JSON.stringify(process.execPath)})
        .args([${JSON.stringify(helpers.worker)}, "cbskg", ${JSON.stringify(marker)}, ${JSON.stringify(hb)}, "sleep", ${JSON.stringify(logFile)}, ${JSON.stringify(readyFile)}, "30000"])
        .env("FNET_CORPUS_MARKER", ${JSON.stringify(marker)})
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()?;
    let _ = c.wait();
    Ok(serde_json::json!({ "ok": true }))
}
`;
    return buildNodeProject({ projDir: calleeDir, name, runtime, codeJs, codeRs, env });
  }
  // stderr holder
  const codeJs = `import { spawn } from 'node:child_process';
export default async () => {
  spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(helpers.pipeHolder)}, 'cberr', ${JSON.stringify(marker)}, ${JSON.stringify(hb)}, ${JSON.stringify(logFile)}, 'stderr'], { stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, FNET_CORPUS_MARKER: ${JSON.stringify(marker)} } }).unref();
  return { ok: true };
};
`;
  const codeRs = `pub fn default(_: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    let _ = std::process::Command::new(${JSON.stringify(process.execPath)})
        .args([${JSON.stringify(helpers.pipeHolder)}, "cberr", ${JSON.stringify(marker)}, ${JSON.stringify(hb)}, ${JSON.stringify(logFile)}, "stderr"])
        .env("FNET_CORPUS_MARKER", ${JSON.stringify(marker)})
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::inherit())
        .spawn();
    Ok(serde_json::json!({ "ok": true }))
}
`;
  return buildNodeProject({ projDir: calleeDir, name, runtime, codeJs, codeRs, env });
}

function installBuiltBinary(built, name, env) {
  let source = built.binPath;
  if (!source) {
    // Bun node: compile via `fnode cli:compile` so the sidecar gets `protocols: ["call/1"]` and `runtime: "bun"`.
    const cc = corpusCli('fnode', FNODE_CLI, ['cli:compile']);
    const comp = spawnSync(cc.cmd, cc.args, {
      cwd: built.projDir, encoding: 'utf8', env, timeout: 120000,
    });
    if (comp.status !== 0) throw new Error(`fnode cli:compile ${name} failed:\n${comp.stdout}\n${comp.stderr}`);
    source = path.join(built.ws, '.bin', `${name}${EXE_EXT}`);
  }
  const bc = corpusCli('fbin', FBIN_CLI, ['install', source, '--name', name, '--force', '--yes']);
  const inst = spawnSync(bc.cmd, bc.args, {
    cwd: built.ws, encoding: 'utf8', env, timeout: 60000,
  });
  if (inst.status !== 0) throw new Error(`fbin install ${name} failed:\n${inst.stderr}`);
}

function runIdentityUnit(runtime, tmpRoot) {
  const res = spawnSync(process.execPath, ['test', path.join(ROOT, 'test', 'rust-call-1-conformance.test.js')], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, CARGO_TARGET_DIR: path.join(tmpRoot, 'cargo-target') },
    timeout: 180000,
  });
  return {
    ok: res.status === 0,
    detail: res.status === 0 ? 'rust-call-1-conformance.test.js passed' : (res.stderr || res.stdout).slice(-200),
  };
}

async function runSingleExecution({ testCase, runtime, mode, built, helpers, tmpDir, hbDir, logFile, readyFile, marker, fakeHome, cargoTargetDir }) {
  try { fs.rmSync(readyFile, { force: true }); } catch {}
  try { fs.rmSync(logFile, { force: true }); } catch {}

  const env = makeEnv(fakeHome, cargoTargetDir, marker, {
    FNET_CORPUS_HB: path.join(hbDir, `${marker}.hot.alive`),
    FNET_CORPUS_READY: readyFile,
    FNET_CORPUS_LOG: logFile,
  });

  let cmd;
  let cwd = tmpDir;
  if (testCase.projectKind === 'meta') {
    const metaSpec = testCase.runMeta({ helpers, marker, tmpDir, hbDir });
    cmd = metaSpec.cmd;
  } else if (testCase.projectKind === 'frun-raw' || testCase.projectKind === 'frun-parallel' || testCase.projectKind === 'frun-hot' || testCase.projectKind === 'frun-fnet-cli' || testCase.projectKind === 'frun-fork-idle' || testCase.projectKind === 'frun-fork-two-cmds' || testCase.projectKind === 'frun-fork-retry-delay') {
    const rc = corpusCli('frun', FRUN_CLI, ['dev']);
    cmd = [rc.cmd, ...rc.args];
    cwd = built.projDir;
  } else if (testCase.projectKind === 'linux-subreaper-orphan') {
    cmd = ['python3', built.subreaperPy, ...built.cmd];
    cwd = built.projDir;
  } else if (testCase.projectKind === 'fnode-cli') {
    const nc = corpusCli('fnode', FNODE_CLI, ['cli']);
    cmd = [nc.cmd, ...nc.args];
    cwd = built.projDir;
  } else if (testCase.runViaFnetCli) {
    const fc = corpusCli('fnet', FNET_CLI, ['cli']);
    cmd = [fc.cmd, ...fc.args];
    cwd = built.projDir;
  } else if (testCase.projectKind === 'play') {
    const fc = corpusCli('fnet', FNET_CLI, ['play']);
    cmd = [fc.cmd, ...fc.args];
    cwd = built.projDir;
  } else if (testCase.projectKind === 'mcp') {
    cmd = [...built.cmd, '--cli-mode', 'mcp'];
    cwd = built.projDir;
  } else {
    cmd = [...built.cmd, ...(testCase.cmdArgs || [])];
    cwd = built.projDir;
  }

  // For call-bin isolated check, record parent pgid via shell wrapper
  let specEnv = env;
  if (testCase.id === 'call-bin-isolated-no-tty') {
    cmd = ['sh', '-c', 'export FNET_FLOW_PGID=$(ps -o pgid= -p $$ | tr -d " "); exec "$@"', 'sh', ...cmd];
  }

  let stdinInitLines = [];
  if (testCase.projectKind === 'mcp') {
    stdinInitLines = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'corpus', version: '0.1' } } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'main', arguments: {} } }),
    ];
  }

  const spec = {
    cmd,
    cwd,
    env: specEnv,
    mode,
    marker,
    jobDir: tmpDir,
    action: testCase.action,
    readyFile: ['sigint', 'bg-sigint', 'sigint-group', 'sigterm', 'second-sigint', 'sighup', 'sigkill', 'sigkill-group'].includes(testCase.action) || testCase.sendBytesAfterReady ? readyFile : null,
    readyTimeoutMs: 8000,
    signalAfterReadyMs: testCase.signalAfterReadyMs ?? 120,
    secondSignalAfterMs: testCase.secondSignalAfterMs ?? 150,
    sendBytesAfterReady: testCase.sendBytesAfterReady ?? null,
    sendBytesAfterMs: testCase.sendBytesAfterMs ?? 80,
    stdinInitLines,
    timeoutMs: testCase.timeoutMs ?? 12000,
  };

  const inspectAfterExit = (report) => {
    const excludePids = new Set([report.shellPid].filter(Boolean));
    const hbBefore = snapshotHeartbeats(hbDir, marker);
    sleepSync(320);
    const hbAfter = snapshotHeartbeats(hbDir, marker);
    const activeHeartbeats = diffActiveHeartbeats(hbBefore, hbAfter);
    const leftovers = scanMarkerProcesses(marker, { excludePids });
    const logText = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';

    const checkResult = testCase.check({
      report,
      leftovers,
      activeHeartbeats,
      logText,
      logFile,
      marker,
      mode,
      runtime,
    });

    // Always clean up any leaked processes for this exact run marker!
    cleanupMarkerProcesses(marker, { excludePids });
    return { ...checkResult, report, leftovers, activeHeartbeats };
  };

  if (mode === 'terminal') {
    return runPythonHelperWithHold(spec, tmpDir, inspectAfterExit);
  }
  const report = runPythonHelper(spec, tmpDir);
  return inspectAfterExit(report);
}

function buildCaseArtifact({ testCase, runtime, caseDir, helpers, fakeHome, cargoTargetDir, marker, hbDir, logFile, readyFile }) {
  const env = makeEnv(fakeHome, cargoTargetDir, marker);
  const slug = `c515-${testCase.id}-${runtime}`.slice(0, 48).replace(/[^a-z0-9-]/g, '-');

  if (testCase.projectKind === 'meta' || testCase.projectKind === 'unit-identity') {
    return { projDir: caseDir };
  }
  if (testCase.projectKind === 'flow') {
    const flowsYaml = testCase.flows({ helpers, marker, hbDir, logFile, readyFile });
    return buildFlowProject({ projDir: caseDir, name: slug, runtime, flowsYaml, env });
  }
  if (testCase.projectKind === 'fnode-cli') {
    const hb = path.join(hbDir, `${marker}.fnodecli.alive`);
    const codeJs = `import { spawn } from 'node:child_process';
export default async () => {
  await new Promise((resolve) => {
    const c = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(helpers.worker)}, 'fnodecli', ${JSON.stringify(marker)}, ${JSON.stringify(hb)}, 'graceful-sigint', ${JSON.stringify(logFile)}, ${JSON.stringify(readyFile)}, '30000'], { stdio: 'inherit', env: { ...process.env, FNET_CORPUS_MARKER: ${JSON.stringify(marker)} } });
    c.on('close', resolve);
  });
  return { ok: true };
};
`;
    const codeRs = `pub fn default(_: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    let mut c = std::process::Command::new(${JSON.stringify(process.execPath)})
        .args([${JSON.stringify(helpers.worker)}, "fnodecli", ${JSON.stringify(marker)}, ${JSON.stringify(hb)}, "graceful-sigint", ${JSON.stringify(logFile)}, ${JSON.stringify(readyFile)}, "30000"])
        .env("FNET_CORPUS_MARKER", ${JSON.stringify(marker)})
        .spawn()?;
    let _ = c.wait();
    Ok(serde_json::json!({ "ok": true }))
}
`;
    return buildNodeProject({ projDir: caseDir, name: slug, runtime, codeJs, codeRs, env });
  }
  if (testCase.projectKind === 'fnode-cli-bare-exit-unref') {
    const hb = path.join(hbDir, `${marker}.bareexit.alive`);
    const codeJs = `import { spawn } from 'node:child_process';
export default async () => {
  const c = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(helpers.worker)}, 'bareexit', ${JSON.stringify(marker)}, ${JSON.stringify(hb)}, 'sleep', ${JSON.stringify(logFile)}, ${JSON.stringify(readyFile)}, '30000'], { stdio: 'ignore', env: { ...process.env, FNET_CORPUS_MARKER: ${JSON.stringify(marker)} } });
  c.unref();
  await new Promise((resolve) => setTimeout(resolve, 250));
  return { ok: true };
};
`;
    const codeRs = `pub fn default(_: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    let _ = std::process::Command::new(${JSON.stringify(process.execPath)})
        .args([${JSON.stringify(helpers.worker)}, "bareexit", ${JSON.stringify(marker)}, ${JSON.stringify(hb)}, "sleep", ${JSON.stringify(logFile)}, ${JSON.stringify(readyFile)}, "30000"])
        .env("FNET_CORPUS_MARKER", ${JSON.stringify(marker)})
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()?;
    std::thread::sleep(std::time::Duration::from_millis(250));
    Ok(serde_json::json!({ "ok": true }))
}
`;
    return buildNodeProject({ projDir: caseDir, name: slug, runtime, codeJs, codeRs, env });
  }
  if (testCase.projectKind === 'fnode-cli-bare-exit-process-exit') {
    const hb = path.join(hbDir, `${marker}.bareexit.alive`);
    const codeJs = `import { spawn } from 'node:child_process';
export default async () => {
  spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(helpers.worker)}, 'bareexitp', ${JSON.stringify(marker)}, ${JSON.stringify(hb)}, 'sleep', ${JSON.stringify(logFile)}, ${JSON.stringify(readyFile)}, '30000'], { stdio: 'ignore', env: { ...process.env, FNET_CORPUS_MARKER: ${JSON.stringify(marker)} } });
  await new Promise((resolve) => setTimeout(resolve, 250));
  process.exit(0);
};
`;
    const codeRs = `pub fn default(_: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    let _ = std::process::Command::new(${JSON.stringify(process.execPath)})
        .args([${JSON.stringify(helpers.worker)}, "bareexitp", ${JSON.stringify(marker)}, ${JSON.stringify(hb)}, "sleep", ${JSON.stringify(logFile)}, ${JSON.stringify(readyFile)}, "30000"])
        .env("FNET_CORPUS_MARKER", ${JSON.stringify(marker)})
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()?;
    std::thread::sleep(std::time::Duration::from_millis(250));
    std::process::exit(0);
}
`;
    return buildNodeProject({ projDir: caseDir, name: slug, runtime, codeJs, codeRs, env });
  }
  if (testCase.projectKind === 'fnode-cli-own-sigterm') {
    const codeJs = `import fs from 'node:fs';
export default async () => {
  process.on('SIGTERM', () => {
    fs.appendFileSync(${JSON.stringify(logFile)}, 'OWN_SIGTERM_42\\n');
    process.exit(42);
  });
  fs.writeFileSync(${JSON.stringify(readyFile)}, 'ready\\n');
  await new Promise((resolve) => setTimeout(resolve, 15000));
  return { ok: false };
};
`;
    const codeRs = `use std::fs::{self, OpenOptions};
use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
static GOT_TERM: AtomicBool = AtomicBool::new(false);
extern "C" fn on_term(_: i32) {
    GOT_TERM.store(true, Ordering::SeqCst);
}
#[cfg(unix)]
extern "C" {
    fn signal(sig: i32, handler: usize) -> usize;
}
pub fn default(_: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    #[cfg(unix)]
    unsafe {
        let _ = signal(15, on_term as *const () as usize);
    }
    fs::write(${JSON.stringify(readyFile)}, "ready\\n")?;
    for _ in 0..300 {
        if GOT_TERM.load(Ordering::SeqCst) {
            let mut f = OpenOptions::new().create(true).append(true).open(${JSON.stringify(logFile)})?;
            writeln!(f, "OWN_SIGTERM_42")?;
            let _ = f.flush();
            std::process::exit(42);
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    Ok(serde_json::json!({ "ok": false }))
}
`;
    return buildNodeProject({ projDir: caseDir, name: slug, runtime, codeJs, codeRs, env });
  }
  if (testCase.projectKind === 'fnode-cli-cpu-loop') {
    const codeJs = `export default async () => {
  return { ok: false };
};
`;
    const codeRs = `use std::fs;
pub fn default(_: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    fs::write(${JSON.stringify(readyFile)}, "ready\\n")?;
    let mut x: u64 = 0;
    loop {
        x = x.wrapping_add(1);
        std::hint::black_box(x);
    }
}
`;
    return buildNodeProject({ projDir: caseDir, name: slug, runtime, codeJs, codeRs, env });
  }
  if (testCase.projectKind === 'fnode-cli-top-level-spawn') {
    const hb = path.join(hbDir, `${marker}.toplevel.alive`);
    const codeJs = `import { spawn } from 'node:child_process';
const _bg = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(helpers.worker)}, 'toplevel', ${JSON.stringify(marker)}, ${JSON.stringify(hb)}, 'sleep', ${JSON.stringify(logFile)}, ${JSON.stringify(readyFile)}, '30000'], { stdio: 'ignore', env: { ...process.env, FNET_CORPUS_MARKER: ${JSON.stringify(marker)} } });
_bg.unref();
export default async () => {
  await new Promise((resolve) => setTimeout(resolve, 250));
  return { ok: true };
};
`;
    return buildNodeProject({ projDir: caseDir, name: slug, runtime, codeJs, codeRs: '', env });
  }
  if (testCase.projectKind === 'fnode-cli-two-sigint-100ms') {
    const hb = path.join(hbDir, `${marker}.two100.alive`);
    const codeRs = `pub fn default(_: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    let mut c = std::process::Command::new(${JSON.stringify(process.execPath)})
        .args([${JSON.stringify(helpers.worker)}, "two100", ${JSON.stringify(marker)}, ${JSON.stringify(hb)}, "graceful-1s", ${JSON.stringify(logFile)}, ${JSON.stringify(readyFile)}, "30000"])
        .env("FNET_CORPUS_MARKER", ${JSON.stringify(marker)})
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()?;
    let _ = c.wait();
    Ok(serde_json::json!({ "ok": true }))
}
`;
    return buildNodeProject({ projDir: caseDir, name: slug, runtime, codeJs: '', codeRs, env });
  }
  if (testCase.projectKind === 'fnode-cli-rust-signal-during-exit') {
    const hb = path.join(hbDir, `${marker}.sigexit.alive`);
    const codeRs = `pub fn default(_: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    let _ = std::process::Command::new(${JSON.stringify(process.execPath)})
        .args([${JSON.stringify(helpers.worker)}, "sigexit", ${JSON.stringify(marker)}, ${JSON.stringify(hb)}, "graceful-1s", ${JSON.stringify(logFile)}, ${JSON.stringify(readyFile)}, "30000"])
        .env("FNET_CORPUS_MARKER", ${JSON.stringify(marker)})
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()?;
    for _ in 0..200 {
        if std::path::Path::new(${JSON.stringify(readyFile)}).exists() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    Ok(serde_json::json!({ "ok": true }))
}
`;
    return buildNodeProject({ projDir: caseDir, name: slug, runtime, codeJs: '', codeRs, env });
  }
  if (testCase.projectKind === 'fnode-cli-rust-main-returns-during-signal') {
    const hb = path.join(hbDir, `${marker}.mainret.alive`);
    const codeRs = `pub fn default(_: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    let _ = std::process::Command::new(${JSON.stringify(process.execPath)})
        .args([${JSON.stringify(helpers.worker)}, "mainret", ${JSON.stringify(marker)}, ${JSON.stringify(hb)}, "graceful-1s", ${JSON.stringify(logFile)}, ${JSON.stringify(readyFile)}, "30000"])
        .env("FNET_CORPUS_MARKER", ${JSON.stringify(marker)})
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()?;
    for _ in 0..200 {
        if std::path::Path::new(${JSON.stringify(readyFile)}).exists() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    std::thread::sleep(std::time::Duration::from_millis(250));
    Ok(serde_json::json!({ "ok": true }))
}
`;
    return buildNodeProject({ projDir: caseDir, name: slug, runtime, codeJs: '', codeRs, env });
  }
  if (testCase.projectKind === 'fnode-cli-bun-cpu-loop') {
    const codeJs = `import fs from 'node:fs';
export default async () => {
  fs.writeFileSync(${JSON.stringify(readyFile)}, 'ready\\n');
  while (true) {}
};
`;
    return buildNodeProject({ projDir: caseDir, name: slug, runtime, codeJs, codeRs: '', env });
  }
  if (testCase.projectKind === 'frun-raw' || testCase.projectKind === 'frun-hot') {
    const serverFile = testCase.projectKind === 'frun-hot' ? helpers.hotServer : helpers.hotServer;
    const hotFlag = testCase.projectKind === 'frun-hot' ? '--hot ' : '';
    fs.mkdirSync(caseDir, { recursive: true });
    fs.writeFileSync(path.join(caseDir, 'fnode.yml'), `name: ${slug}
commands:
  dev:
    - ${JSON.stringify(`${process.execPath} ${hotFlag}${serverFile}`)}
`, 'utf8');
    return { projDir: caseDir };
  }
  if (testCase.projectKind === 'frun-fork-idle') {
    fs.mkdirSync(caseDir, { recursive: true });
    fs.writeFileSync(path.join(caseDir, 'fnode.yml'), `name: ${slug}
commands:
  dev:
    - fork:
        - ${JSON.stringify(`sleep 2 && echo FORK_FINISHED >> ${JSON.stringify(logFile)}`)}
`, 'utf8');
    return { projDir: caseDir };
  }
  if (testCase.projectKind === 'frun-fork-two-cmds') {
    const hb = path.join(hbDir, `${marker}.frunfk2.alive`);
    fs.mkdirSync(caseDir, { recursive: true });
    fs.writeFileSync(path.join(caseDir, 'fnode.yml'), `name: ${slug}
commands:
  dev:
    - fork:
        - steps:
            - ${JSON.stringify(`${process.execPath} ${helpers.worker} frunfk2 ${marker} ${hb} sleep ${logFile} ${readyFile} 15000`)}
            - ${JSON.stringify(`echo SECOND_RAN >> ${JSON.stringify(logFile)}`)}
`, 'utf8');
    return { projDir: caseDir };
  }
  if (testCase.projectKind === 'frun-fork-retry-delay') {
    fs.mkdirSync(caseDir, { recursive: true });
    fs.writeFileSync(path.join(caseDir, 'fnode.yml'), `name: ${slug}
commands:
  dev:
    - fork:
        - retry:
            attempts: 2
            delay: 3000
            codes: [1]
          steps:
            - ${JSON.stringify(`echo ATTEMPT >> ${JSON.stringify(logFile)}; touch ${JSON.stringify(readyFile)}; exit 1`)}
`, 'utf8');
    return { projDir: caseDir };
  }
  if (testCase.projectKind === 'frun-parallel') {
    fs.mkdirSync(caseDir, { recursive: true });
    fs.writeFileSync(path.join(caseDir, 'fnode.yml'), `name: ${slug}
commands:
  dev:
    - fork:
        - ${JSON.stringify(`${process.execPath} ${helpers.worker} frunfk ${marker} ${path.join(hbDir, `${marker}.frunfk.alive`)} sleep ${logFile} ${readyFile} 30000`)}
    - parallel:
        - ${JSON.stringify(`${process.execPath} ${helpers.worker} frunp1 ${marker} ${path.join(hbDir, `${marker}.frunp1.alive`)} sleep ${logFile} '' 30000`)}
        - ${JSON.stringify(`${process.execPath} ${helpers.worker} frunp2 ${marker} ${path.join(hbDir, `${marker}.frunp2.alive`)} sleep ${logFile} '' 30000`)}
`, 'utf8');
    return { projDir: caseDir };
  }
  if (testCase.projectKind === 'nested-shell-flow' || testCase.projectKind === 'nested-pipeline-flow') {
    const innerDir = path.join(caseDir, 'inner');
    const hb = path.join(hbDir, `${marker}.nested.alive`);
    const innerFlows = `main:
  steps:
    - p:
        pipeline: ${JSON.stringify(process.execPath)}
        args:
          - ${JSON.stringify(helpers.worker)}
          - nested
          - ${JSON.stringify(marker)}
          - ${JSON.stringify(hb)}
          - graceful-1s
          - ${JSON.stringify(logFile)}
          - ${JSON.stringify(readyFile)}
          - "30000"
    - done:
        return: ok
`;
    const innerBuilt = buildFlowProject({ projDir: innerDir, name: `${slug}-in`, runtime, flowsYaml: innerFlows, env });
    const outerDir = path.join(caseDir, 'outer');
    const outerFlows = testCase.projectKind === 'nested-shell-flow'
      ? `main:
  steps:
    - s:
        shell:
          commands:
            - ${JSON.stringify(innerBuilt.cmd.join(' '))}
        result: res
    - done:
        return: ok
`
      : `main:
  steps:
    - p:
        pipeline: ${JSON.stringify(innerBuilt.cmd[0])}
${innerBuilt.cmd.length > 1 ? `        args:\n${innerBuilt.cmd.slice(1).map((a) => `          - ${JSON.stringify(a)}`).join('\n')}\n` : ''}    - done:
        return: ok
`;
    return buildFlowProject({ projDir: outerDir, name: `${slug}-out`, runtime, flowsYaml: outerFlows, env });
  }
  if (testCase.projectKind === 'frun-fnet-cli') {
    const hb = path.join(hbDir, `${marker}.frunfnet.alive`);
    const worker = [helpers.worker, 'frunfnet', marker, hb, 'graceful-1s', logFile, readyFile, '30000'];
    const step = testCase.step === 'shell'
      ? `    - s:
        shell:
          commands:
            - ${JSON.stringify([process.execPath, ...worker].join(' '))}
        result: res
`
      : `    - p:
        pipeline: ${JSON.stringify(process.execPath)}
        args:
${worker.map((a) => `          - ${JSON.stringify(a)}`).join('\n')}
`;
    const flowsYaml = `main:
  steps:
${step}    - done:
        return: ok
`;
    // `fnet cli` runs what was built: without a build it ends at once, and nothing is measured.
    buildFlowProject({ projDir: caseDir, name: slug, runtime, flowsYaml, env });
    const fc = corpusCli('fnet', FNET_CLI, ['cli']);
    fs.appendFileSync(
      path.join(caseDir, 'fnet.yml'),
      `commands:\n  dev:\n    - ${JSON.stringify([fc.cmd, ...fc.args].join(' '))}\n`,
      'utf8'
    );
    return { projDir: caseDir };
  }
  if (testCase.projectKind === 'linux-subreaper-orphan') {
    const subreaperPy = path.join(caseDir, 'subreaper.py');
    fs.writeFileSync(subreaperPy, `#!/usr/bin/env python3
import ctypes, os, signal, subprocess, sys, time

PR_SET_CHILD_SUBREAPER = 36
libc = ctypes.CDLL("libc.so.6", use_errno=True)
rc = libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0)
log_file = ${JSON.stringify(logFile)}
with open(log_file, "a", encoding="utf-8") as fh:
    fh.write(f"SUBREAPER_RC={rc} SUBREAPER_PID={os.getpid()}\\n")

# Ignore SIGINT in the subreaper itself so the flow handles Ctrl+C and we stay alive to adopt orphans.
signal.signal(signal.SIGINT, signal.SIG_IGN)
# Not inherited by the flow: it would then ignore Ctrl+C, as would everything it starts.
child = subprocess.Popen(sys.argv[1:], preexec_fn=lambda: signal.signal(signal.SIGINT, signal.SIG_DFL))
code = child.wait()
time.sleep(0.35)
reaped_alive = []
for entry in os.listdir("/proc"):
    if not entry.isdigit():
        continue
    pid = int(entry)
    if pid == os.getpid():
        continue
    try:
        stat = open(f"/proc/{pid}/stat", "r", encoding="utf-8").read()
        rparen = stat.rfind(")")
        fields = stat[rparen + 2:].split()
        state = fields[0]
        ppid = int(fields[1])
        if ppid == os.getpid() and state != "Z":
            reaped_alive.append(pid)
    except Exception:
        pass
with open(log_file, "a", encoding="utf-8") as fh:
    fh.write(f"SUBREAPER_ORPHANS={len(reaped_alive)} PIDS={reaped_alive}\\n")
for pid in reaped_alive:
    try:
        os.kill(pid, signal.SIGKILL)
    except Exception:
        pass
sys.exit(code if code >= 0 else 128 + (-code))
`, 'utf8');
    fs.chmodSync(subreaperPy, 0o755);
    const flowsYaml = `main:
  steps:
    - p:
        pipeline: ${JSON.stringify(process.execPath)}
        format: text
        args:
          - ${JSON.stringify(helpers.fastExitSpawner)}
          - ${JSON.stringify(helpers.worker)}
          - ${JSON.stringify(marker)}
          - ${JSON.stringify(hbDir)}
          - ${JSON.stringify(logFile)}
          - ${JSON.stringify(readyFile)}
          - nosetsid
    - hold:
        pipeline: ${JSON.stringify(process.execPath)}
        args:
          - ${JSON.stringify(helpers.worker)}
          - subhold
          - ${JSON.stringify(marker)}
          - ${JSON.stringify(path.join(hbDir, `${marker}.subhold.alive`))}
          - sleep
          - ${JSON.stringify(logFile)}
          - ""
          - "30000"
`;
    const built = buildFlowProject({ projDir: caseDir, name: slug, runtime, flowsYaml, env });
    return { ...built, subreaperPy };
  }
  if (
    testCase.projectKind === 'call-bin' ||
    testCase.projectKind === 'call-bin-timeout' ||
    testCase.projectKind === 'call-bin-stderr' ||
    testCase.projectKind === 'call-bin-sigterm-ignored' ||
    testCase.projectKind === 'call-bin-sigkill-group'
  ) {
    const variant =
      testCase.projectKind === 'call-bin' ? 'isolated'
        : testCase.projectKind === 'call-bin-timeout' ? 'timeout'
          : testCase.projectKind === 'call-bin-sigterm-ignored' ? 'ignore-sigterm'
            : testCase.projectKind === 'call-bin-sigkill-group' ? 'sigkill-group'
              : 'stderr';
    const calleeName = `cb515-${variant}-${runtime}`.slice(0, 40);
    const calleeDir = path.join(caseDir, 'callee');
    const calleeBuilt = buildCallBinCallee({ calleeDir, name: calleeName, runtime, env, helpers, marker, hbDir, logFile, readyFile, variant });
    installBuiltBinary(calleeBuilt, calleeName, env);
    const callerDir = path.join(caseDir, 'caller');
    const timeoutLine = variant === 'timeout' ? '        timeout: "400ms"\n        onerror: continue\n' : '';
    const flowsYaml = `main:
  steps:
    - cb:
        call: bin:${calleeName}
${timeoutLine}    - done:
        return: ok
`;
    return buildFlowProject({ projDir: callerDir, name: `${slug}-caller`, runtime, flowsYaml, env });
  }
  if (testCase.projectKind === 'mcp') {
    const hb = path.join(hbDir, `${marker}.mcp.alive`);
    const flowsYaml = `main:
  tool:
    description: test mcp tool
  steps:
    - s:
        shell:
          commands:
            - ${JSON.stringify(`${process.execPath} ${helpers.worker} mcp ${marker} ${hb} sleep ${logFile} ${readyFile} 30000`)}
        result: res
`;
    const built = buildFlowProject({
      projDir: caseDir, name: slug, runtime, flowsYaml, env,
      extraFnet: '  mcp:\n    enabled: true\n',
    });
    // Wait a moment via shell wrapper sending initialize or just ready file from flow
    return built;
  }
  if (testCase.projectKind === 'play') {
    const hb = path.join(hbDir, `${marker}.play.alive`);
    const flowsYaml = `main:
  steps:
    - s:
        shell:
          commands:
            - ${JSON.stringify(`${process.execPath} ${helpers.worker} play ${marker} ${hb} sleep ${logFile} '' 200`)}
        result: res
    - done:
        return: ok
$play:
  smoke:
    entry: library
    steps:
      - returns: ok
`;
    fs.mkdirSync(path.join(caseDir, 'fnet'), { recursive: true });
    fs.writeFileSync(path.join(caseDir, 'fnet.yml'), `name: ${slug}\nfeatures:\n  runtime:\n    type: ${runtime}\n  cli:\n    enabled: true\n`, 'utf8');
    fs.writeFileSync(path.join(caseDir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
    return { projDir: caseDir };
  }
  throw new Error(`Unsupported projectKind: ${testCase.projectKind}`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const osName = process.platform;
  const runtimes = opts.runtime === 'both' ? ['bun', 'rust'] : [opts.runtime];
  const allCases = createCases().filter((c) => opts.cases.length === 0 || opts.cases.includes(c.id));
  const known = loadKnownFailures();

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-proc-corpus-'));
  const fakeHome = path.join(tmpRoot, 'home');
  const cargoTargetDir = path.join(tmpRoot, 'cargo-target');
  const hbDir = path.join(tmpRoot, 'hb');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(cargoTargetDir, { recursive: true });
  fs.mkdirSync(hbDir, { recursive: true });
  const helpers = writeHelperDir(tmpRoot);

  if (Boolean(opts.localEndTree) !== Boolean(opts.localShellFlow)) {
    throw new Error('Pass BOTH --local-end-tree and --local-shell-flow together (refusing to silently fall back to npm for one of them).');
  }
  if (opts.localEndTree && opts.localShellFlow) {
    assertNotNpmCache('@fnet/end-tree', FNET_CLI);
    assertNotNpmCache('@fnet/shell-flow', FNET_CLI);
    activeRegistry = await startLocalRegistry({
      endTreeDir: opts.localEndTree,
      shellFlowDir: opts.localShellFlow,
    });
    activeRegistry.cacheDir = path.join(tmpRoot, 'bun-cache');
    fs.mkdirSync(activeRegistry.cacheDir, { recursive: true });
    console.log(`Local registry active at ${activeRegistry.url} (@fnet/end-tree@${activeRegistry.endTreeVersion}, @fnet/shell-flow@${activeRegistry.shellFlowVersion})`);
  } else {
    console.log('Registry: default npm (no --local-end-tree / --local-shell-flow; using published package versions)');
  }

  const results = [];
  const skipped = [];
  const matchedKnown = new Set();

  try {
    // 1. Negative controls FIRST
    const metaCases = allCases.filter((c) => c.projectKind === 'meta');
    for (const tc of metaCases) {
      for (const mode of tc.modes) {
        if (opts.mode !== 'all' && opts.mode !== mode) {
          skipped.push({ id: tc.id, runtime: '-', mode, os: osName, reason: `filtered by --mode ${opts.mode}` });
          continue;
        }
        const marker = `FNET_PT_${crypto.randomUUID().replace(/-/g, '')}`;
        const caseDir = path.join(tmpRoot, 'meta', tc.id, mode);
        fs.mkdirSync(caseDir, { recursive: true });
        const r = await runSingleExecution({
          testCase: tc, runtime: 'meta', mode, built: { projDir: caseDir }, helpers,
          tmpDir: caseDir, hbDir, logFile: path.join(caseDir, 'log.txt'), readyFile: path.join(caseDir, 'ready'),
          marker, fakeHome, cargoTargetDir,
        });
        results.push({ id: tc.id, rule: tc.rule, runtime: 'meta', mode, os: osName, status: r.ok ? 'PASS' : 'FAIL', detail: r.detail, isKnown: false });
        console.log(`[${r.ok ? 'PASS' : 'FAIL'}] ${tc.id} (meta, ${mode}): ${r.detail}`);
        if (!r.ok) {
          throw new Error(`Negative control failed (${tc.id}): ${r.detail}`);
        }
      }
    }

    // 2. Main cases
    for (const tc of allCases.filter((c) => c.projectKind !== 'meta')) {
      if (!tc.oses.includes(osName)) {
        skipped.push({ id: tc.id, runtime: runtimes.join(','), mode: tc.modes.join(','), os: osName, reason: `not applicable on ${osName}` });
        continue;
      }
      const isDoorNoRuntime = ['frun-raw', 'frun-parallel', 'frun-hot', 'frun-fork-idle', 'frun-fork-two-cmds', 'frun-fork-retry-delay'].includes(tc.projectKind);
      const caseRuntimes = isDoorNoRuntime ? ['bun'] : runtimes;

      for (const runtime of caseRuntimes) {
        if (tc.projectKind === 'unit-identity' && runtime === 'bun') {
          skipped.push({ id: tc.id, runtime, mode: 'no-tty', os: osName, reason: 'tested in fnetai/end-tree, whose file a Bun flow carries' });
          continue;
        }
        if (tc.projectKind === 'unit-identity') {
          const u = runIdentityUnit(runtime, tmpRoot);
          results.push({ id: tc.id, rule: tc.rule, runtime, mode: 'no-tty', os: osName, status: u.ok ? 'PASS' : 'FAIL', detail: u.detail, isKnown: false });
          console.log(`[${u.ok ? 'PASS' : 'FAIL'}] ${tc.id} (${runtime}, unit): ${u.detail}`);
          continue;
        }

        const limitMsg = tc.osLimitOn?.(osName) || null;
        for (const mode of tc.modes) {
          if (opts.mode !== 'all' && opts.mode !== mode) {
            skipped.push({ id: tc.id, runtime, mode, os: osName, reason: `filtered by --mode ${opts.mode}` });
            continue;
          }
          if (tc.id === 'fnet-play-cleanup' && runtime === 'rust') {
            skipped.push({ id: tc.id, runtime, mode, os: osName, reason: 'fnet play is Bun-only' });
            continue;
          }
          if (tc.id === 'fnode-sync-rust-cpu-loop-ctrlc' && runtime === 'bun') {
            skipped.push({ id: tc.id, runtime, mode, os: osName, reason: 'sync CPU-loop signal test targets sync Rust fnode (no Tokio)' });
            continue;
          }
          if (['root-top-level-core-spawn', 'fnode-bun-cpu-loop-ctrlc'].includes(tc.id) && runtime === 'rust') {
            skipped.push({ id: tc.id, runtime, mode, os: osName, reason: 'Bun-specific fnode CLI proof case' });
            continue;
          }
          if (['root-two-sigint-100ms-still-first', 'root-rust-signal-during-exit', 'root-rust-main-returns-during-signal'].includes(tc.id) && runtime === 'bun') {
            skipped.push({ id: tc.id, runtime, mode, os: osName, reason: 'Rust root-sync.rs.njk proof case' });
            continue;
          }

          const kf = findKnown(known, { id: tc.id, runtime, osName, mode });
          if (kf) matchedKnown.add(`${kf.case}|${kf.runtime}|${kf.os}|${kf.mode}`);

          const runs = tc.isRace ? opts.repeats : 1;
          const marker = `FNET_PT_${crypto.randomUUID().replace(/-/g, '')}`;
          const caseDir = path.join(tmpRoot, 'cases', `${tc.id}-${runtime}-${mode}`);
          const logFile = path.join(caseDir, 'log.txt');
          const readyFile = path.join(caseDir, 'ready');
          fs.mkdirSync(caseDir, { recursive: true });

          let built;
          try {
            built = buildCaseArtifact({ testCase: tc, runtime, caseDir, helpers, fakeHome, cargoTargetDir, marker, hbDir, logFile, readyFile });
          } catch (err) {
            const status = kf ? 'KNOWN_FAIL' : (limitMsg ? 'OS_LIMIT' : 'FAIL');
            results.push({ id: tc.id, rule: tc.rule, runtime, mode, os: osName, status, detail: `build error: ${err.message.split('\n')[0]}`, isKnown: Boolean(kf) });
            console.log(`[${status}] ${tc.id} (${runtime}, ${mode}): build error: ${err.message.split('\n')[0]}`);
            continue;
          }

          let passCount = 0;
          let leakCount = 0;
          let lastDetail = '';
          for (let i = 0; i < runs; i++) {
            const r = await runSingleExecution({
              testCase: tc, runtime, mode, built, helpers, tmpDir: caseDir, hbDir, logFile, readyFile, marker, fakeHome, cargoTargetDir,
            });
            if (r.ok) passCount++;
            if (r.leaked) leakCount++;
            lastDetail = r.detail;
          }

          const allPassed = passCount === runs;
          let status;
          if (limitMsg && !allPassed) status = 'OS_LIMIT';
          else if (allPassed && kf && !kf.sometimes) status = 'STALE_KNOWN';
          else if (allPassed) status = 'PASS';
          else if (kf) status = 'KNOWN_FAIL';
          else status = 'FAIL';

          const metric = tc.isRace ? `leaked ${leakCount}/${runs} (${passCount}/${runs} ok)` : lastDetail;
          const detail = limitMsg && !allPassed ? `${metric} — OS limit: ${limitMsg}` : (tc.isRace && !allPassed ? `${metric} — ${lastDetail}` : metric);
          results.push({ id: tc.id, rule: tc.rule, runtime, mode, os: osName, status, detail, isKnown: Boolean(kf) });
          console.log(`[${status}] ${tc.id} (${runtime}, ${mode}): ${detail}`);
        }
      }
    }

    // Check for unused known-failure entries matching this OS/runtime filter
    const staleEntries = [];
    for (const kf of known) {
      const key = `${kf.case}|${kf.runtime}|${kf.os}|${kf.mode}`;
      if (kf.os !== '*' && kf.os !== osName) continue;
      if (opts.runtime !== 'both' && kf.runtime !== '*' && kf.runtime !== opts.runtime) continue;
      if (opts.cases.length > 0 && !opts.cases.includes(kf.case)) continue;
      if (!matchedKnown.has(key)) staleEntries.push(kf);
    }

    // Markdown summary table
    console.log('\n## Process-tree corpus summary (' + osName + ', repeats=' + opts.repeats + ')\n');
    console.log('| Rule | Case | Runtime | Mode | Status | Detail |');
    console.log('|---|---|---|---|---|---|');
    for (const r of results) {
      console.log(`| ${r.rule} | \`${r.id}\` | ${r.runtime} | ${r.mode} | **${r.status}** | ${r.detail.replace(/\|/g, '\\|')} |`);
    }

    if (skipped.length > 0) {
      console.log('\n### Not run / skipped\n');
      for (const s of skipped) {
        console.log(`- \`${s.id}\` (${s.runtime}, ${s.mode}, ${s.os}): ${s.reason}`);
      }
    }

    const unexpectedFails = results.filter((r) => r.status === 'FAIL');
    const staleKnown = results.filter((r) => r.status === 'STALE_KNOWN');
    const knownFails = results.filter((r) => r.status === 'KNOWN_FAIL');
    const osLimits = results.filter((r) => r.status === 'OS_LIMIT');
    const passes = results.filter((r) => r.status === 'PASS');

    console.log(`\nTotals: pass=${passes.length}, known_fail=${knownFails.length}, os_limit=${osLimits.length}, fail=${unexpectedFails.length}, stale_known=${staleKnown.length + staleEntries.length}, skipped=${skipped.length}`);

    if (opts.json) {
      console.log('__CORPUS_JSON__' + JSON.stringify({ os: osName, repeats: opts.repeats, results, skipped, staleEntries }));
    }

    if (unexpectedFails.length > 0 || staleKnown.length > 0 || staleEntries.length > 0) {
      process.exitCode = 1;
    }
  } finally {
    if (activeRegistry) {
      await activeRegistry.close();
      activeRegistry = null;
    }
    if (!opts.keepTemp) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } else {
      console.log(`Kept temp dir: ${tmpRoot}`);
    }
  }
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});
