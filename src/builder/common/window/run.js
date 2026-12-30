/**
 * Build, launch, and bundle the Tauri 2 window crate inside `.workspace/<ws>/.window/`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { runInPlace } from '../../../utils/cli-utils.js';
import { compileBinary } from '../../../utils/fbin/compile.js';
import { getCliProcessManager, runProcess } from '../../../utils/run-process.js';

export function windowBundleTargetsForPlatform(platform = process.platform) {
  if (platform === 'darwin') return 'app';
  if (platform === 'win32') return 'nsis';
  if (platform === 'linux') return 'deb,appimage';
  throw new Error(`fnet window:compile does not support platform "${platform}".`);
}

export async function getHostTargetTriple() {
  const res = await runProcess('rustc', ['-vV'], {
    stdio: 'capture',
  });
  if (res.code !== 0) {
    throw new Error('Could not determine host target triple from `rustc -vV`.');
  }
  const m = /^host:\s*(\S+)/m.exec(String(res.stdout || ''));
  if (!m) {
    throw new Error('Could not parse host triple from `rustc -vV`.');
  }
  return m[1];
}

function resolveWindowBinary(windowDir) {
  const exe = process.platform === 'win32' ? 'fnet-window.exe' : 'fnet-window';
  const targetRoot = process.env.CARGO_TARGET_DIR
    ? path.resolve(windowDir, process.env.CARGO_TARGET_DIR)
    : path.join(windowDir, 'target');
  for (const profile of ['debug', 'release']) {
    const candidate = path.join(targetRoot, profile, exe);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  throw new Error(`Compiled window binary not found under ${targetRoot}.`);
}

export async function buildAndRunWindow({ windowDir, cwd = windowDir }) {
  const pm = getCliProcessManager();
  await runInPlace('cargo', ['build', '--locked'], {
    cwd: windowDir,
    processManager: pm,
  });
  if ((process.exitCode ?? 0) !== 0) return;

  const binPath = resolveWindowBinary(windowDir);
  await runInPlace(binPath, [], {
    cwd,
    processManager: pm,
  });
}

export async function prepareBundledProgram({
  windowDir,
  workspaceDir = path.dirname(windowDir),
  isRust,
  rustBinPath,
  bunEntryPath,
  triple,
}) {
  const ext = process.platform === 'win32' ? '.exe' : '';
  const binDir = path.join(windowDir, 'binaries');
  fs.mkdirSync(binDir, { recursive: true });
  const outPath = path.join(binDir, `fnet-program-${triple}${ext}`);

  if (isRust) {
    if (!fs.existsSync(rustBinPath)) {
      throw new Error(`Compiled Rust program not found at ${rustBinPath}. Run fnet build first.`);
    }
    fs.copyFileSync(rustBinPath, outPath);
    if (process.platform !== 'win32') fs.chmodSync(outPath, 0o755);
    return { sidecarExternalBin: 'binaries/fnet-program', bundledName: `fnet-program${ext}` };
  }

  if (!fs.existsSync(bunEntryPath)) {
    throw new Error(`Built Bun CLI entry not found at ${bunEntryPath}. Run fnet build first.`);
  }
  await compileBinary({
    entry: bunEntryPath,
    outfile: outPath,
    cwd: workspaceDir,
    windows: { hideConsole: true },
    inherit: true,
  });
  fs.rmSync(`${outPath}.fbin.json`, { force: true });
  return { sidecarExternalBin: 'binaries/fnet-program', bundledName: `fnet-program${ext}` };
}

export async function compileWindowBundle({ windowDir, bunPath, platform = process.platform }) {
  const pm = getCliProcessManager();
  await runInPlace(bunPath, ['install', '--frozen-lockfile'], {
    cwd: windowDir,
    processManager: pm,
  });
  if ((process.exitCode ?? 0) !== 0) return;

  const tauriScript = path.join(windowDir, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');
  if (!fs.existsSync(tauriScript)) {
    throw new Error(`Local @tauri-apps/cli entry missing at ${tauriScript}.`);
  }

  const bundles = windowBundleTargetsForPlatform(platform);
  await runInPlace(bunPath, [tauriScript, 'build', '--bundles', bundles], {
    cwd: windowDir,
    processManager: pm,
  });
}
