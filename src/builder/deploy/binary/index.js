import fs from 'node:fs';
import path from 'node:path';
import { runProcess as sharedRunProcess } from '../../../utils/run-process.js';
import semver from 'semver';

import which from '../../common/which.js';
import { assertSingleDeployBin } from '../../common/deploy-bin.js';
import { stageRustBinDir } from '../../runtimes/rust/api/stage-bin.js';
import { sha256 } from '../../../utils/fbin/compile.js';
import { cargoTargetDirOf, projectRootOf } from '../../../utils/workspace.js';
import { toCrateName } from '../../runtimes/rust/api/init-features.js';
import { findBuiltExecutable, getHostTarget } from '../../runtimes/rust/api/run-cargo-build.js';
import {
  resolveSafeOutDir,
  resolveCoreFilePath,
  readDependenciesFromCargoToml,
  stageRustCoreSources,
  rewriteStagedCliSource,
} from '../crates/index.js';

const CANONICAL_TARGETS = [
  { label: 'darwin-arm64', os: 'darwin', arch: 'arm64', musl: false, exe: false, rustTarget: 'aarch64-apple-darwin' },
  { label: 'darwin-x64', os: 'darwin', arch: 'x64', musl: false, exe: false, rustTarget: 'x86_64-apple-darwin' },
  { label: 'linux-x64', os: 'linux', arch: 'x64', musl: false, exe: false, rustTarget: 'x86_64-unknown-linux-gnu' },
  { label: 'linux-arm64', os: 'linux', arch: 'arm64', musl: false, exe: false, rustTarget: 'aarch64-unknown-linux-gnu' },
  { label: 'linux-x64-musl', os: 'linux', arch: 'x64', musl: true, exe: false, rustTarget: 'x86_64-unknown-linux-musl' },
  { label: 'linux-arm64-musl', os: 'linux', arch: 'arm64', musl: true, exe: false, rustTarget: 'aarch64-unknown-linux-musl' },
  { label: 'windows-x64', os: 'windows', arch: 'x64', musl: false, exe: true, rustTarget: 'x86_64-pc-windows-msvc' },
  { label: 'windows-arm64', os: 'windows', arch: 'arm64', musl: false, exe: true, rustTarget: 'aarch64-pc-windows-msvc' },
];

const BY_LABEL = new Map(CANONICAL_TARGETS.map(t => [t.label, t]));
const BY_RUST_TARGET = new Map(CANONICAL_TARGETS.map(t => [t.rustTarget, t]));

const OS_ALIAS = {
  darwin: 'darwin', macos: 'darwin', mac: 'darwin',
  linux: 'linux',
  windows: 'windows', win32: 'windows', win: 'windows',
};
const ARCH_ALIAS = {
  x64: 'x64', amd64: 'x64', x86_64: 'x64',
  arm64: 'arm64', aarch64: 'arm64',
};
const KNOWN_RUST_ARCHES = new Set([
  'x86_64', 'aarch64', 'arm', 'arm64ec', 'armv5te', 'armv7', 'armv7a', 'armv7r',
  'i586', 'i686', 'loongarch64', 'mips', 'mips64', 'mips64el', 'mipsel',
  'powerpc', 'powerpc64', 'powerpc64le', 'riscv32gc', 'riscv32i', 'riscv32imac',
  'riscv64gc', 'riscv64imac', 's390x', 'sparc', 'sparc64', 'sparcv9',
  'thumbv6m', 'thumbv7em', 'thumbv7m', 'thumbv8m', 'wasm32', 'wasm64',
]);

function runProcess(cmd, args, { cwd, env, streamStderr = false } = {}) {
  return sharedRunProcess(cmd, args, { cwd, env, stdio: 'capture', streamStderr });
}

/**
 * Extract a concise human-readable Cargo/rustc failure summary without dumping raw
 * `--message-format=json-render-diagnostics` artifact JSON streams.
 */
export function summarizeCargoError(stderr, stdout) {
  const errLines = String(stderr || '')
    .split(/\r?\n/)
    .map(l => l.trimEnd())
    .filter(l => l.trim().length > 0);
  if (errLines.length > 0) {
    return errLines.slice(-25).join('\n');
  }

  const compilerErrors = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const msg = JSON.parse(trimmed);
      if (msg.reason === 'compiler-message' && msg.message?.level === 'error') {
        compilerErrors.push(String(msg.message.rendered || msg.message.message || '').trim());
      }
    } catch {
      // ignore non-JSON lines
    }
  }
  if (compilerErrors.length > 0) {
    return compilerErrors.slice(-5).join('\n');
  }
  return '';
}

async function getRustcVersion(cwd) {
  const res = await runProcess('rustc', ['--version'], { cwd });
  return res.code === 0 ? res.stdout.trim() : null;
}

/**
 * Describe a Rust target triple or fbin-style `<os>-<arch>[-musl]` shorthand.
 */
export function resolveRustBinaryTarget(rawInput, hostRustTarget) {
  const text = String(rawInput ?? 'auto').trim();
  const lower = text.toLowerCase();

  if (!lower || lower === 'auto' || lower === 'host') {
    const knownHost = BY_RUST_TARGET.get(hostRustTarget);
    if (knownHost) {
      return { ...knownHost, host: true };
    }
    const osName = OS_ALIAS[process.platform] || process.platform;
    const archName = ARCH_ALIAS[process.arch] || process.arch;
    const label = `${osName}-${archName}`;
    return {
      label,
      os: osName,
      arch: archName,
      musl: String(hostRustTarget).includes('musl'),
      exe: osName === 'windows',
      rustTarget: hostRustTarget || label,
      host: true,
    };
  }

  if (BY_RUST_TARGET.has(lower)) {
    const t = BY_RUST_TARGET.get(lower);
    return { ...t, host: t.rustTarget === hostRustTarget };
  }

  const stripped = lower.replace(/^bun-/, '');
  if (BY_LABEL.has(stripped)) {
    const t = BY_LABEL.get(stripped);
    return { ...t, host: t.rustTarget === hostRustTarget };
  }

  const parts = stripped.split('-');
  if (parts.length >= 2 && parts.length <= 3) {
    const osPart = OS_ALIAS[parts[0]];
    const archPart = ARCH_ALIAS[parts[1]];
    const muslPart = parts[2] === 'musl';
    if (osPart && archPart && (parts.length === 2 || muslPart)) {
      if (muslPart && osPart !== 'linux') {
        throw new Error(`Invalid binary target '${rawInput}': musl is only valid for Linux.`);
      }
      const key = `${osPart}-${archPart}${muslPart ? '-musl' : ''}`;
      const t = BY_LABEL.get(key);
      if (t) return { ...t, host: t.rustTarget === hostRustTarget };
    }
  }

  // Arbitrary Rust target triple (3-4 dash-separated segments with a known Rust arch, e.g. x86_64-pc-windows-gnu)
  if (/^[a-z0-9_]+-[a-z0-9_]+-[a-z0-9_]+(?:-[a-z0-9_]+)?$/.test(lower)) {
    const segs = lower.split('-');
    if (KNOWN_RUST_ARCHES.has(segs[0])) {
      const isWindows = segs.includes('windows');
      const isDarwin = segs.includes('darwin') || segs.includes('apple');
      const isLinux = segs.includes('linux');
      const isMusl = segs.some(s => s.includes('musl'));
      const osName = isWindows ? 'windows' : isDarwin ? 'darwin' : isLinux ? 'linux' : segs[2];
      const archName = ARCH_ALIAS[segs[0]] || segs[0];
      return {
        label: lower,
        os: osName,
        arch: archName,
        musl: isMusl,
        exe: isWindows,
        rustTarget: lower,
        host: lower === hostRustTarget,
      };
    }
  }

  throw new Error(
    `Invalid binary target '${rawInput}'. Use 'auto', a Flownet target (darwin-arm64, darwin-x64, ` +
    `linux-x64, linux-arm64, linux-x64-musl, linux-arm64-musl, windows-x64, windows-arm64), ` +
    `or a Rust target triple (e.g. aarch64-apple-darwin, x86_64-unknown-linux-gnu).`
  );
}

/**
 * Resolve a target list (array, comma-separated string, or omitted -> host).
 */
export function resolveRustBinaryTargets(input, hostRustTarget) {
  const list = Array.isArray(input)
    ? input
    : (input === undefined || input === null || String(input).trim() === '')
      ? ['auto']
      : String(input).split(',');
  const seen = new Map();
  for (const raw of list.map(s => String(s).trim()).filter(Boolean)) {
    const resolved = resolveRustBinaryTarget(raw, hostRustTarget);
    seen.set(resolved.rustTarget, resolved);
  }
  return seen.size > 0 ? [...seen.values()] : [resolveRustBinaryTarget('auto', hostRustTarget)];
}

/**
 * Resolve the release version matching npm/atom/crates versioning rules:
 * - When `target.version` is set: patch-bump and track for live persist.
 * - When `target.version` is omitted: use root `cargo::version` / `version` verbatim
 *   without ever mutating `fnode.yml` root `version:`.
 */
export function resolveBinaryVersion({ target, atom }) {
  const targetName = target?.name || 'binary';
  const rawTargetVersion = target?.version;
  if (rawTargetVersion !== undefined && rawTargetVersion !== null && String(rawTargetVersion).trim() !== '') {
    const nextVersion = semver.inc(String(rawTargetVersion).trim(), 'patch');
    if (!nextVersion) {
      throw new Error(
        `The target '${targetName}' (binary) has version: ${JSON.stringify(rawTargetVersion)}, which is not a valid semver version (x.y.z).`
      );
    }
    return { version: nextVersion, tracksTargetVersion: true };
  }

  const rootVersion = String(
    atom?.doc?.['cargo::version'] ||
    atom?.doc?.features?.rust?.version ||
    atom?.doc?.version ||
    '0.1.0'
  ).trim();
  if (!semver.valid(rootVersion)) {
    throw new Error(
      `The target '${targetName}' (binary) resolved invalid root version ${JSON.stringify(rootVersion)}. Set a valid semver version (x.y.z).`
    );
  }
  return { version: rootVersion, tracksTargetVersion: false };
}

/**
 * Compute release archive filename matching `.github/workflows/release-binaries.yml`:
 * - Default: `<bin>-<os>-<arch>[-musl].tar.gz` (or `.zip` on Windows)
 * - Opt-in `versionInFilename: true`: `<bin>-v<version>-<os>-<arch>[-musl].tar.gz` (or `.zip`)
 */
export function formatArchiveFilename({ binName, version, target, versionInFilename = false }) {
  const ext = target.exe ? '.zip' : '.tar.gz';
  const prefix = versionInFilename ? `${binName}-v${version}` : binName;
  return `${prefix}-${target.label}${ext}`;
}

function isZipMagic(filePath) {
  if (!fs.existsSync(filePath)) return false;
  const fd = fs.openSync(filePath, 'r');
  try {
    const header = Buffer.alloc(4);
    const n = fs.readSync(fd, header, 0, 4, 0);
    return n === 4 && header.readUInt32LE(0) === 0x04034b50;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Package a single staged binary into `.tar.gz` (Unix) or `.zip` (Windows).
 * For `.zip`, uses `zip` first, then `tar -a -cf` (bsdtar on macOS and Windows 10+),
 * and otherwise fails with an actionable error.
 */
export async function createArchive({ stageDir, entryName, archivePath, isZip }) {
  if (isZip) {
    if (which('zip')) {
      const res = await runProcess('zip', ['-q', '-j', archivePath, path.join(stageDir, entryName)]);
      if (res.code === 0 && isZipMagic(archivePath)) return;
      if (fs.existsSync(archivePath)) fs.rmSync(archivePath, { force: true });
    }
    if (which('tar')) {
      const res = await runProcess('tar', ['-a', '-cf', archivePath, '-C', stageDir, entryName], {
        env: { COPYFILE_DISABLE: '1' },
      });
      if (res.code === 0 && isZipMagic(archivePath)) return;
      if (fs.existsSync(archivePath)) fs.rmSync(archivePath, { force: true });
    }
    throw new Error(
      `Could not create ${path.basename(archivePath)}: neither 'zip' nor a zip-capable 'tar' (bsdtar) ` +
      `was found on the PATH. Install 'zip' to package Windows release archives.`
    );
  }

  // Unix .tar.gz: set COPYFILE_DISABLE=1 so macOS never embeds AppleDouble `._*` junk files.
  if (which('tar')) {
    const res = await runProcess('tar', ['-czf', archivePath, '-C', stageDir, entryName], {
      env: { COPYFILE_DISABLE: '1' },
    });
    if (res.code !== 0) {
      throw new Error(`tar failed while creating ${path.basename(archivePath)}: ${(res.stderr || res.stdout).trim()}`);
    }
    return;
  }

  if (typeof globalThis.Bun?.Archive === 'function') {
    const data = fs.readFileSync(path.join(stageDir, entryName));
    const archive = new globalThis.Bun.Archive({ [entryName]: data }, { compress: 'gzip' });
    const bytes = await archive.bytes();
    fs.writeFileSync(archivePath, bytes);
    return;
  }

  throw new Error(`Could not create ${path.basename(archivePath)}: 'tar' was not found on the PATH.`);
}

async function ensureMacOsSignature(filePath, target) {
  if (target.os !== 'darwin' || process.platform !== 'darwin') return;
  const verify = await runProcess('/usr/bin/codesign', ['--verify', '--strict', filePath]);
  if (verify.code === 0) return;
  const sign = await runProcess('/usr/bin/codesign', ['--force', '--sign', '-', filePath]);
  const again = await runProcess('/usr/bin/codesign', ['--verify', '--strict', filePath]);
  if (sign.code !== 0 || again.code !== 0) {
    throw new Error(
      `The signature of ${filePath} does not match it, and ad-hoc signing failed: ${(again.stderr || sign.stderr).trim()}.`
    );
  }
}

function toRubyClassName(binName) {
  return String(binName)
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join('') || 'FnodeBinary';
}

/**
 * Format a safe Ruby double-quoted string literal, escaping interpolation sigils (`#{`, `#$`, `#@`).
 */
export function rubyString(str) {
  return JSON.stringify(String(str ?? '')).replace(/#(?=[{$@])/g, '\\#');
}

/**
 * Render a Homebrew formula matching `fnetai/homebrew-tap` conventions for any
 * darwin/linux artifacts present in the build.
 */
export function renderHomebrewFormula({ binName, version, description, homepage, license, baseUrl, artifacts }) {
  const byPlatform = new Map();
  for (const art of artifacts) {
    if ((art.os === 'darwin' || art.os === 'linux') && !art.musl) {
      byPlatform.set(`${art.os}-${art.arch}`, art);
    }
  }
  for (const art of artifacts) {
    if (art.os === 'linux' && art.musl && !byPlatform.has(`linux-${art.arch}`)) {
      byPlatform.set(`linux-${art.arch}`, art);
    }
  }

  const normalizedBase = String(baseUrl || `https://github.com/OWNER/REPO/releases/download/v${version}`).replace(/\/+$/, '');
  const lines = [
    `class ${toRubyClassName(binName)} < Formula`,
    `  desc ${rubyString(description || `${binName} CLI`)}`,
    `  homepage ${rubyString(homepage || 'https://flownet.ai')}`,
    `  version ${rubyString(version)}`,
  ];
  if (license) lines.push(`  license ${rubyString(license)}`);
  lines.push('');

  const darwinArm = byPlatform.get('darwin-arm64');
  const darwinX64 = byPlatform.get('darwin-x64');
  if (darwinArm || darwinX64) {
    lines.push('  on_macos do');
    if (darwinArm) {
      lines.push('    on_arm do');
      lines.push(`      url ${rubyString(`${normalizedBase}/${darwinArm.archive}`)}`);
      lines.push(`      sha256 ${rubyString(darwinArm.sha256)}`);
      lines.push('    end');
    }
    if (darwinX64) {
      lines.push('    on_intel do');
      lines.push(`      url ${rubyString(`${normalizedBase}/${darwinX64.archive}`)}`);
      lines.push(`      sha256 ${rubyString(darwinX64.sha256)}`);
      lines.push('    end');
    }
    lines.push('  end');
    lines.push('');
  }

  const linuxArm = byPlatform.get('linux-arm64');
  const linuxX64 = byPlatform.get('linux-x64');
  if (linuxArm || linuxX64) {
    lines.push('  on_linux do');
    if (linuxArm) {
      lines.push('    on_arm do');
      lines.push(`      url ${rubyString(`${normalizedBase}/${linuxArm.archive}`)}`);
      lines.push(`      sha256 ${rubyString(linuxArm.sha256)}`);
      lines.push('    end');
    }
    if (linuxX64) {
      lines.push('    on_intel do');
      lines.push(`      url ${rubyString(`${normalizedBase}/${linuxX64.archive}`)}`);
      lines.push(`      sha256 ${rubyString(linuxX64.sha256)}`);
      lines.push('    end');
    }
    lines.push('  end');
    lines.push('');
  }

  lines.push(
    '  def install',
    `    bin.install ${rubyString(binName)}`,
    '  end',
    '',
    '  test do',
    `    assert_predicate bin/${rubyString(binName)}, :exist?`,
    '  end',
    'end',
    ''
  );
  return lines.join('\n');
}

/**
 * Stage a temporary Rust build crate with the bumped release `version` written into both
 * `Cargo.toml` and `src/bin/cli.rs` (`VERSION`), so `--version`, archive name, manifest,
 * and Homebrew formula all agree.
 */
function stageBinaryBuildCrate({
  atom,
  workspaceDir,
  crateDir,
  crateName,
  libIdent,
  workspaceBinName,
  version,
  targetName,
}) {
  const wsLibRsPath = path.join(workspaceDir, 'src', 'lib.rs');
  const wsCliRsPath = path.join(workspaceDir, 'src', 'bin', 'cli.rs');
  if (!fs.existsSync(wsLibRsPath) || !fs.existsSync(wsCliRsPath)) {
    throw new Error(
      `The target '${targetName}' (binary) could not find built Rust workspace sources under ${workspaceDir}/src. Run fnode build first.`
    );
  }
  const coreFilePath = resolveCoreFilePath(atom, workspaceDir);
  if (!coreFilePath || !fs.existsSync(coreFilePath)) {
    throw new Error(`The target '${targetName}' (binary) could not locate the Rust Core source file.`);
  }

  fs.mkdirSync(path.join(crateDir, 'src', 'bin'), { recursive: true });
  stageRustCoreSources(coreFilePath, path.join(crateDir, 'src', 'core'), {
    crateRootDir: crateDir,
    projectRootDir: projectRootOf(workspaceDir) || workspaceDir,
    targetName,
  });

  const wsLibRs = fs.readFileSync(wsLibRsPath, 'utf8');
  const stagedLibRs = wsLibRs.replace(
    /^#\[path\s*=\s*"(?:[^"\\]|\\.)*"\]\r?\n(pub\s+mod\s+core;)/m,
    '$1'
  );
  fs.writeFileSync(path.join(crateDir, 'src', 'lib.rs'), stagedLibRs, 'utf8');

  stageRustBinDir({
    workspaceDir,
    destBinDir: path.join(crateDir, 'src', 'bin'),
    rewriteCli: (raw) => rewriteStagedCliSource(raw, {
      version,
      workspaceLibIdent: libIdent,
      stagedLibIdent: libIdent,
    }),
  });

  const rust = atom?.doc?.features?.rust || {};
  const edition = String(rust.edition || '2021');
  const depLines = Array.isArray(atom?.rustDependencies) && atom.rustDependencies.length > 0
    ? atom.rustDependencies.map(d => d.tomlLine)
    : readDependenciesFromCargoToml(path.join(workspaceDir, 'Cargo.toml'));
  const unixDepLines = Array.isArray(atom?.rustUnixDependencies)
    ? atom.rustUnixDependencies.map(d => d.tomlLine)
    : readDependenciesFromCargoToml(path.join(workspaceDir, 'Cargo.toml'), "[target.'cfg(unix)'.dependencies]");

  const cargoTomlLines = [
    '[package]',
    `name = ${JSON.stringify(crateName)}`,
    `version = ${JSON.stringify(version)}`,
    `edition = ${JSON.stringify(edition)}`,
    '',
    '[lib]',
    `name = ${JSON.stringify(libIdent)}`,
    'path = "src/lib.rs"',
    '',
    '[[bin]]',
    `name = ${JSON.stringify(workspaceBinName)}`,
    'path = "src/bin/cli.rs"',
    '',
    '[dependencies]',
    ...depLines,
  ];
  if (unixDepLines.length > 0) {
    cargoTomlLines.push(
      '',
      "[target.'cfg(unix)'.dependencies]",
      ...unixDepLines,
    );
  }
  if (atom?.doc?.features?.cli?.trim !== false) {
    cargoTomlLines.push(
      '',
      '[profile.dist]',
      'inherits = "release"',
      'strip = true',
      'codegen-units = 1',
    );
  }
  cargoTomlLines.push('');
  fs.writeFileSync(path.join(crateDir, 'Cargo.toml'), cargoTomlLines.join('\n'), 'utf8');

  // Copy Cargo.lock if present so Cargo reuses the exact resolved dependency graph.
  const wsLock = path.join(workspaceDir, 'Cargo.lock');
  if (fs.existsSync(wsLock)) {
    fs.copyFileSync(wsLock, path.join(crateDir, 'Cargo.lock'));
  }
}

export default async function deployToBinary({
  atom,
  target,
  onProgress,
  projectDir,
  deploymentProject,
  yamlTarget,
}) {
  const targetName = target?.name || 'binary';
  const runtimeType = atom?.doc?.features?.runtime?.type;
  if (runtimeType !== 'rust') {
    throw new Error(
      `The target '${targetName}' (binary) currently supports Rust nodes (features.runtime.type: rust); ` +
      `this project uses runtime '${runtimeType || 'bun'}'.`
    );
  }

  if (atom?.doc?.features?.cli?.enabled === false) {
    throw new Error(
      `The target '${targetName}' (binary) requires a CLI binary (features.cli cannot be false).`
    );
  }

  if (!which('cargo')) {
    throw new Error('cargo was not found on the PATH. Install Rust from https://rustup.rs');
  }

  const dryRun = target?.dryRun === true;
  if (onProgress) {
    await onProgress({
      message: dryRun
        ? 'Staging Rust release binaries and checksums (dry-run; no version bumped).'
        : 'Building Rust release binaries and checksums.',
    });
  }

  const params = target?.params || {};
  assertSingleDeployBin(params.bin, targetName, 'binary');
  const rust = atom?.doc?.features?.rust || {};
  const crateName = rust.crateName || toCrateName(atom?.doc?.['cargo::name'] || atom?.doc?.name || atom?.id);
  const libIdent = rust.libIdent || crateName.replace(/-/g, '_');
  const workspaceBinName = rust.binName || atom?.doc?.features?.cli?.bin || crateName;
  const archiveBinName = (
    (typeof params.bin === 'string' && params.bin.trim()) ||
    (typeof params.name === 'string' && params.name.trim()) ||
    workspaceBinName
  );
  const defaultProfile = atom?.doc?.features?.cli?.trim === false ? 'release' : 'dist';
  const profile = String(params.profile || defaultProfile);
  const versionInFilename = params.versionInFilename === true || params.version_in_filename === true;
  const { version, tracksTargetVersion } = resolveBinaryVersion({ target, atom });

  // Validate outDir stays strictly inside .workspace/<name>/.out/ before building anything.
  const outDir = resolveSafeOutDir(
    projectDir,
    params.outDir ?? params.out_dir,
    `${archiveBinName}-binary`,
    targetName,
    'binary'
  );

  const [hostRustTarget, rustcVersion] = await Promise.all([
    getHostTarget(projectDir),
    getRustcVersion(projectDir),
  ]);
  const buildTargets = resolveRustBinaryTargets(params.targets, hostRustTarget);

  const sharedTargetDir = cargoTargetDirOf({ workspaceDir: projectDir });
  const cargoEnv = { CARGO_TARGET_DIR: sharedTargetDir };

  // Stage temporary build crate and outputs inside `.workspace/<name>/.out/` so Cargo's normal
  // parent-directory `.cargo/config.toml` lookup (including monorepo configs and relative
  // paths) continues to work identically to the workspace build.
  const outRoot = path.resolve(projectDir, '.out');
  fs.mkdirSync(outRoot, { recursive: true });
  const artifacts = [];
  const tmpRoot = fs.mkdtempSync(path.join(outRoot, '.bin-stage-'));
  const stagedCrateDir = path.join(tmpRoot, 'crate');
  const stagedOutDir = path.join(tmpRoot, 'out');
  fs.mkdirSync(stagedOutDir, { recursive: true });

  let formulaRelative = null;

  try {
    stageBinaryBuildCrate({
      atom,
      workspaceDir: projectDir,
      crateDir: stagedCrateDir,
      crateName,
      libIdent,
      workspaceBinName,
      version,
      targetName,
    });

    for (const t of buildTargets) {
      const cargoArgs = ['build', '--message-format=json-render-diagnostics'];
      if (profile === 'release') {
        cargoArgs.push('--release');
      } else if (profile !== 'debug' && profile !== 'dev') {
        cargoArgs.push('--profile', profile);
      }
      if (!t.host) {
        cargoArgs.push('--target', t.rustTarget);
      }
      if (Array.isArray(params.cargoArgs) && params.cargoArgs.length > 0) {
        cargoArgs.push(...params.cargoArgs.map(String));
      }

      const res = await runProcess('cargo', cargoArgs, {
        cwd: stagedCrateDir,
        env: cargoEnv,
        streamStderr: true,
      });
      if (res.code !== 0) {
        const summary = summarizeCargoError(res.stderr, res.stdout);
        const hint = !t.host
          ? `\nHint: install the target with \`rustup target add ${t.rustTarget}\` (and configure a cross-linker if cross-compiling).`
          : '';
        throw new Error(
          `cargo build failed for target '${t.rustTarget}' (exit ${res.code})${summary ? `:\n${summary}` : '.'}${hint}`
        );
      }

      const builtPath = findBuiltExecutable(res.stdout, workspaceBinName);
      if (!builtPath || !fs.existsSync(builtPath)) {
        throw new Error(`Cargo succeeded for '${t.rustTarget}' but produced no binary named '${workspaceBinName}'.`);
      }

      const targetStageDir = path.join(tmpRoot, 'bins', t.rustTarget);
      fs.mkdirSync(targetStageDir, { recursive: true });
      const entryName = `${archiveBinName}${t.exe ? '.exe' : ''}`;
      const stagedExe = path.join(targetStageDir, entryName);
      fs.copyFileSync(builtPath, stagedExe);
      if (!t.exe && process.platform !== 'win32') {
        fs.chmodSync(stagedExe, 0o755);
      }
      await ensureMacOsSignature(stagedExe, t);

      const archiveName = formatArchiveFilename({
        binName: archiveBinName,
        version,
        target: t,
        versionInFilename,
      });
      const archivePath = path.join(stagedOutDir, archiveName);
      await createArchive({
        stageDir: targetStageDir,
        entryName,
        archivePath,
        isZip: t.exe,
      });

      const [hash, stat] = await Promise.all([
        sha256(archivePath),
        Promise.resolve(fs.statSync(archivePath)),
      ]);

      artifacts.push({
        target: t.label,
        rustTarget: t.rustTarget,
        os: t.os,
        arch: t.arch,
        musl: t.musl,
        host: t.host,
        archive: archiveName,
        sha256: hash,
        size: stat.size,
      });
    }

    // Deterministic checksums.txt matching `sha256sum * > checksums.txt`
    const sortedArtifacts = [...artifacts].sort((a, b) => a.archive.localeCompare(b.archive));
    const checksumsContent = sortedArtifacts.map(a => `${a.sha256}  ${a.archive}`).join('\n') + '\n';
    fs.writeFileSync(path.join(stagedOutDir, 'checksums.txt'), checksumsContent, 'utf8');

    // Machine-readable release manifest
    const manifest = {
      name: atom?.doc?.name || crateName,
      bin: archiveBinName,
      version,
      runtime: 'rust',
      profile,
      rustc: rustcVersion,
      cli: process.env.FNET_CLI_VERSION ?? null,
      builtAt: new Date().toISOString(),
      artifacts: sortedArtifacts,
    };
    fs.writeFileSync(path.join(stagedOutDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    // Optional Homebrew formula matching `fnetai/homebrew-tap` layout
    if (params.homebrew) {
      const hb = typeof params.homebrew === 'object' ? params.homebrew : {};
      const formulaDir = path.join(stagedOutDir, 'Formula');
      fs.mkdirSync(formulaDir, { recursive: true });
      formulaRelative = path.join('Formula', `${archiveBinName}.rb`);
      const formulaContent = renderHomebrewFormula({
        binName: archiveBinName,
        version,
        description: hb.desc || hb.description || atom?.doc?.description || rust.description,
        homepage: hb.homepage || atom?.doc?.homepage || atom?.doc?.repo?.url,
        license: hb.license || atom?.doc?.license || rust.license,
        baseUrl: hb.baseUrl || hb.base_url || params.downloadBaseUrl,
        artifacts: sortedArtifacts,
      });
      fs.writeFileSync(path.join(stagedOutDir, formulaRelative), formulaContent, 'utf8');
    }

    // All targets succeeded: atomically commit staged outputs into outDir (same filesystem, no partial outDir on failure).
    if (fs.existsSync(outDir)) {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
    fs.mkdirSync(path.dirname(outDir), { recursive: true });
    fs.renameSync(stagedOutDir, outDir);

    const checksumsPath = path.join(outDir, 'checksums.txt');
    const manifestPath = path.join(outDir, 'manifest.json');
    const formulaPath = formulaRelative ? path.join(outDir, formulaRelative) : null;

    const artifactLines = sortedArtifacts
      .map(a => `  - ${a.archive} (${a.size} bytes, sha256: ${a.sha256})`)
      .join('\n');

    if (dryRun) {
      console.log(
        `Dry run: staged ${sortedArtifacts.length} release binary archive(s) for ${archiveBinName} ${version} in ${outDir}:\n` +
        `${artifactLines}\n` +
        `  Checksums: ${checksumsPath}` +
        (formulaPath ? `\n  Homebrew formula: ${formulaPath}` : '') +
        `\n  No version was bumped.`
      );
      return {
        dryRun: true,
        bin: archiveBinName,
        version,
        outDir,
        checksumsPath,
        manifestPath,
        formulaPath,
        artifacts: sortedArtifacts,
      };
    }

    console.log(
      `Staged ${sortedArtifacts.length} release binary archive(s) for ${archiveBinName} ${version} in ${outDir}:\n` +
      `${artifactLines}\n` +
      `  Checksums: ${checksumsPath}` +
      (formulaPath ? `\n  Homebrew formula: ${formulaPath}` : '')
    );

    if (tracksTargetVersion) {
      target.version = version;
      yamlTarget?.set('version', version);
      if (deploymentProject) deploymentProject.isDirty = true;
    }

    return {
      dryRun: false,
      bin: archiveBinName,
      version,
      outDir,
      checksumsPath,
      manifestPath,
      formulaPath,
      artifacts: sortedArtifacts,
    };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}
