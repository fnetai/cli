/**
 * Prerequisite checks for `fnet window` and `fnet window:compile` (W4).
 * Keeps rustc-missing vs rustc-too-old and pkg-config-missing vs webkit2gtk-4.1-missing distinct.
 */
import { runProcess } from '../../../utils/run-process.js';
import needBun from '../need-bun.js';
import { parseRustcVersion } from '../../runtimes/rust/api/run-cargo-build.js';

export const MIN_WINDOW_RUSTC = { major: 1, minor: 92, patch: 0 };

function compareSemver(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

export function checkRustcOutput(versionOutput, { exists = true } = {}) {
  if (!exists || !versionOutput) {
    return {
      ok: false,
      code: 'RUSTC_MISSING',
      message:
        'fnet window requires Rust (rustc 1.92.0 or newer), but rustc was not found on PATH.\n' +
        'Install Rust via rustup: https://rustup.rs',
    };
  }
  const parsed = parseRustcVersion(versionOutput);
  if (!parsed) {
    return {
      ok: false,
      code: 'RUSTC_UNPARSABLE',
      message:
        `fnet window could not parse rustc version from "${String(versionOutput).trim()}".\n` +
        'Install or update Rust 1.92.0+ via: rustup update',
    };
  }
  if (compareSemver(parsed, MIN_WINDOW_RUSTC) < 0) {
    return {
      ok: false,
      code: 'RUSTC_TOO_OLD',
      message:
        `fnet window requires rustc 1.92.0 or newer (found ${parsed.major}.${parsed.minor}.${parsed.patch}).\n` +
        'Upgrade Rust with: rustup update',
    };
  }
  return { ok: true, version: parsed };
}

export function checkCargoOutput(versionOutput, { exists = true } = {}) {
  if (!exists || !versionOutput) {
    return {
      ok: false,
      code: 'CARGO_MISSING',
      message:
        'fnet window requires Cargo, but cargo was not found on PATH.\n' +
        'Install Rust and Cargo via rustup: https://rustup.rs',
    };
  }
  return { ok: true };
}

export function checkLinuxDepsOutput({ hasPkgConfig = false, hasWebkit = false } = {}) {
  if (!hasPkgConfig) {
    return {
      ok: false,
      code: 'PKG_CONFIG_MISSING',
      message:
        'fnet window on Linux requires pkg-config to locate WebKitGTK 4.1 headers, but pkg-config was not found on PATH.\n' +
        'Install it with:\n' +
        '  Debian/Ubuntu: sudo apt-get install pkg-config\n' +
        '  Fedora:        sudo dnf install pkgconf-pkg-config\n' +
        '  Arch:          sudo pacman -S pkgconf',
    };
  }
  if (!hasWebkit) {
    return {
      ok: false,
      code: 'WEBKITGTK_MISSING',
      message:
        'fnet window on Linux requires WebKitGTK 4.1 development headers (webkit2gtk-4.1), which were not found via pkg-config.\n' +
        'Install them with:\n' +
        '  Debian/Ubuntu: sudo apt-get install libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev\n' +
        '  Fedora:        sudo dnf install webkit2gtk4.1-devel gtk3-devel libayatana-appindicator-gtk3-devel librsvg2-devel\n' +
        '  Arch:          sudo pacman -S webkit2gtk-4.1 gtk3 libayatana-appindicator librsvg',
    };
  }
  return { ok: true };
}

async function runProbe(cmd, args) {
  try {
    const res = await runProcess(cmd, args, {
      stdio: 'capture',
      rejectOnSpawnError: true,
    });
    return {
      exists: true,
      status: res.code ?? -1,
      stdout: String(res.stdout || '').trim(),
      stderr: String(res.stderr || '').trim(),
    };
  } catch {
    return { exists: false, status: -1, stdout: '', stderr: '' };
  }
}

export async function checkWindowPrereqs({ platform = process.platform, needTauriCli = false } = {}) {
  const cargoProbe = await runProbe('cargo', ['--version']);
  const cargoCheck = checkCargoOutput(cargoProbe.stdout, { exists: cargoProbe.exists && cargoProbe.status === 0 });
  if (!cargoCheck.ok) throw new Error(cargoCheck.message);

  const rustcProbe = await runProbe('rustc', ['--version']);
  const rustcCheck = checkRustcOutput(rustcProbe.stdout, { exists: rustcProbe.exists && rustcProbe.status === 0 });
  if (!rustcCheck.ok) throw new Error(rustcCheck.message);

  if (platform === 'linux') {
    const pkgProbe = await runProbe('pkg-config', ['--version']);
    const hasPkgConfig = pkgProbe.exists && pkgProbe.status === 0;
    let hasWebkit = false;
    if (hasPkgConfig) {
      const wkProbe = await runProbe('pkg-config', ['--exists', 'webkit2gtk-4.1']);
      hasWebkit = wkProbe.exists && wkProbe.status === 0;
    }
    const linuxCheck = checkLinuxDepsOutput({ hasPkgConfig, hasWebkit });
    if (!linuxCheck.ok) throw new Error(linuxCheck.message);
  }

  const bunPath = needTauriCli ? needBun('to compile the window with Tauri') : null;
  return { bunPath, rustcVersion: rustcCheck.version };
}
