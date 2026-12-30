/**
 * Build, launch, and bundle the Tauri 2 window crate inside `.workspace/<ws>/.window/`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { runInPlace } from '../../../utils/cli-utils.js';
import { compileBinary } from '../../../utils/fbin/compile.js';
import { getCliProcessManager, runProcess } from '../../../utils/run-process.js';

export function windowBundleTargetsForPlatform(platform = process.platform, { isRust = true } = {}) {
  if (platform === 'darwin') return 'app';
  if (platform === 'win32') return 'nsis';
  // linuxdeploy runs patchelf on sidecars, which corrupts Bun-compiled standalone ELF binaries.
  if (platform === 'linux') return isRust ? 'deb,appimage' : 'deb';
  throw new Error(`fnet window:compile does not support platform "${platform}".`);
}

export function findWindowsRcExe({ env = process.env, arch = process.arch } = {}) {
  if (env.RC) return env.RC;
  const sub = arch === 'arm64' ? 'arm64' : arch === 'ia32' ? 'x86' : 'x64';
  const roots = [
    env['ProgramFiles(x86)'],
    env.ProgramFiles,
    'C:\\Program Files (x86)',
    'C:\\Program Files',
  ].filter(Boolean);
  for (const root of new Set(roots)) {
    const binDir = path.win32.join(root, 'Windows Kits', '10', 'bin');
    if (!fs.existsSync(binDir)) continue;
    let versions;
    try {
      versions = fs.readdirSync(binDir).filter((v) => /^\d+\.\d+\.\d+\.\d+$/.test(v));
    } catch {
      continue;
    }
    versions.sort((a, b) => {
      const pa = a.split('.').map(Number);
      const pb = b.split('.').map(Number);
      for (let i = 0; i < 4; i++) {
        if (pa[i] !== pb[i]) return pb[i] - pa[i];
      }
      return 0;
    });
    for (const ver of versions) {
      const candidate = path.win32.join(binDir, ver, sub, 'rc.exe');
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export function buildWindowToolEnv(platform = process.platform, env = process.env, arch = process.arch) {
  const next = { ...env };
  if (platform === 'linux' && next.APPIMAGE_EXTRACT_AND_RUN === undefined) {
    next.APPIMAGE_EXTRACT_AND_RUN = '1';
  }
  if (platform === 'win32' && !next.RC) {
    const rcExe = findWindowsRcExe({ env: next, arch });
    if (rcExe) next.RC = rcExe;
  }
  return next;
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
    env: buildWindowToolEnv(),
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
  aot = false,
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
    aot: aot === true,
    windows: { hideConsole: true },
    inherit: true,
  });
  fs.rmSync(`${outPath}.fbin.json`, { force: true });
  return { sidecarExternalBin: 'binaries/fnet-program', bundledName: `fnet-program${ext}` };
}

export async function compileWindowBundle({ windowDir, bunPath, platform = process.platform, isRust = true }) {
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

  const bundles = windowBundleTargetsForPlatform(platform, { isRust });
  await runInPlace(bunPath, [tauriScript, 'build', '--bundles', bundles], {
    cwd: windowDir,
    env: buildWindowToolEnv(platform),
    processManager: pm,
  });
}
