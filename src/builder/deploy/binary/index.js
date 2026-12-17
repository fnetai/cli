import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import semver from 'semver';

import which from '../../common/which.js';
import { sha256 } from '../../../utils/fbin/compile.js';
import { toCrateName } from '../../runtimes/rust/api/init-features.js';
import { findBuiltExecutable, getHostTarget } from '../../runtimes/rust/api/run-cargo-build.js';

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
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(cmd, args, {
      cwd,
      env: env ? { ...process.env, ...env } : process.env,
      stdio: streamStderr ? ['ignore', 'pipe', 'inherit'] : ['ignore', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => resolve({ code: 127, stdout, stderr: stderr || String(error.message) }));
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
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

  // Host shortcut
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

  // Exact known Rust target triple
  if (BY_RUST_TARGET.has(lower)) {
    const t = BY_RUST_TARGET.get(lower);
    return { ...t, host: t.rustTarget === hostRustTarget };
  }

  // Exact fbin-style short name (with optional leading `bun-`)
  const stripped = lower.replace(/^bun-/, '');
  if (BY_LABEL.has(stripped)) {
    const t = BY_LABEL.get(stripped);
    return { ...t, host: t.rustTarget === hostRustTarget };
  }

  // Flexible alias parsing (e.g. `macos-aarch64`, `linux-amd64-musl`, `windows-x86_64`)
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
 * Resolve the release version matching npm/atom/pypi/crates versioning rules:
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

/**
 * Compute standard IEEE 802.3 CRC-32 for pure-JS ZIP fallback.
 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Minimal pure-JS single-file ZIP writer (DEFLATE) used when `zip` CLI is absent.
 */
export function writeSingleFileZip(filePath, entryName, outZipPath) {
  const raw = fs.readFileSync(filePath);
  const compressed = zlib.deflateRawSync(raw, { level: 6 });
  const crc = crc32(raw);
  const nameBuf = Buffer.from(entryName, 'utf8');

  const localHeader = Buffer.alloc(30);
  localHeader.writeUInt32LE(0x04034b50, 0); // local file header signature
  localHeader.writeUInt16LE(20, 4);         // version needed to extract (2.0)
  localHeader.writeUInt16LE(0, 6);          // general purpose bit flag
  localHeader.writeUInt16LE(8, 8);          // compression method: deflate
  localHeader.writeUInt16LE(0, 10);         // mod time
  localHeader.writeUInt16LE(0, 12);         // mod date
  localHeader.writeUInt32LE(crc, 14);       // crc-32
  localHeader.writeUInt32LE(compressed.length, 18);
  localHeader.writeUInt32LE(raw.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  localHeader.writeUInt16LE(0, 28);         // extra field length

  const centralOffset = localHeader.length + nameBuf.length + compressed.length;
  const centralHeader = Buffer.alloc(46);
  centralHeader.writeUInt32LE(0x02014b50, 0); // central dir signature
  centralHeader.writeUInt16LE(20, 4);         // version made by
  centralHeader.writeUInt16LE(20, 6);         // version needed
  centralHeader.writeUInt16LE(0, 8);          // flags
  centralHeader.writeUInt16LE(8, 10);         // deflate
  centralHeader.writeUInt16LE(0, 12);         // mod time
  centralHeader.writeUInt16LE(0, 14);         // mod date
  centralHeader.writeUInt32LE(crc, 16);
  centralHeader.writeUInt32LE(compressed.length, 20);
  centralHeader.writeUInt32LE(raw.length, 24);
  centralHeader.writeUInt16LE(nameBuf.length, 28);
  centralHeader.writeUInt16LE(0, 30);         // extra len
  centralHeader.writeUInt16LE(0, 32);         // comment len
  centralHeader.writeUInt16LE(0, 34);         // disk start
  centralHeader.writeUInt16LE(0, 36);         // internal attrs
  centralHeader.writeUInt32LE(0, 38);         // external attrs
  centralHeader.writeUInt32LE(0, 42);         // local header offset

  const centralSize = centralHeader.length + nameBuf.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);          // end of central dir signature
  eocd.writeUInt16LE(0, 4);                   // disk number
  eocd.writeUInt16LE(0, 6);                   // disk with central dir
  eocd.writeUInt16LE(1, 8);                   // entries on disk
  eocd.writeUInt16LE(1, 10);                  // total entries
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  eocd.writeUInt16LE(0, 20);                  // comment len

  fs.writeFileSync(outZipPath, Buffer.concat([localHeader, nameBuf, compressed, centralHeader, nameBuf, eocd]));
}

async function createArchive({ stageDir, entryName, archivePath, isZip }) {
  if (isZip) {
    if (which('zip')) {
      const res = await runProcess('zip', ['-q', '-j', archivePath, path.join(stageDir, entryName)]);
      if (res.code === 0) return;
    }
    writeSingleFileZip(path.join(stageDir, entryName), entryName, archivePath);
    return;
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

function rubyString(str) {
  return JSON.stringify(String(str ?? ''));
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
  // Fallback to musl Linux builds if no glibc Linux build is present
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
  const rust = atom?.doc?.features?.rust || {};
  const crateName = rust.crateName || toCrateName(atom?.doc?.['cargo::name'] || atom?.doc?.name || atom?.id);
  const workspaceBinName = rust.binName || atom?.doc?.features?.cli?.bin || crateName;
  const archiveBinName = (
    (typeof params.bin === 'string' && params.bin.trim()) ||
    (typeof params.name === 'string' && params.name.trim()) ||
    workspaceBinName
  );
  const profile = String(params.profile || 'release');
  const versionInFilename = params.versionInFilename === true || params.version_in_filename === true;
  const { version, tracksTargetVersion } = resolveBinaryVersion({ target, atom });

  const [hostRustTarget, rustcVersion] = await Promise.all([
    getHostTarget(projectDir),
    getRustcVersion(projectDir),
  ]);
  const buildTargets = resolveRustBinaryTargets(params.targets, hostRustTarget);

  const rawOutDir = params.outDir || params.out_dir || path.join('.out', `${archiveBinName}-binary`);
  const outDir = path.resolve(projectDir, rawOutDir);
  if (fs.existsSync(outDir)) {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
  fs.mkdirSync(outDir, { recursive: true });

  const artifacts = [];
  const tmpStageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rust-bin-'));
  try {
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
        cwd: projectDir,
        streamStderr: true,
      });
      if (res.code !== 0) {
        const detail = (res.stderr || res.stdout || '').trim();
        const hint = !t.host
          ? `\nHint: install the target with \`rustup target add ${t.rustTarget}\` (and configure a cross-linker if cross-compiling).`
          : '';
        throw new Error(
          `cargo build failed for target '${t.rustTarget}' (exit ${res.code})${detail ? `:\n${detail}` : '.'}${hint}`
        );
      }

      const builtPath = findBuiltExecutable(res.stdout, workspaceBinName);
      if (!builtPath || !fs.existsSync(builtPath)) {
        throw new Error(`Cargo succeeded for '${t.rustTarget}' but produced no binary named '${workspaceBinName}'.`);
      }

      const targetStageDir = path.join(tmpStageRoot, t.rustTarget);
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
      const archivePath = path.join(outDir, archiveName);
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
  } finally {
    fs.rmSync(tmpStageRoot, { recursive: true, force: true });
  }

  // Deterministic checksums.txt matching `sha256sum * > checksums.txt`
  const sortedArtifacts = [...artifacts].sort((a, b) => a.archive.localeCompare(b.archive));
  const checksumsPath = path.join(outDir, 'checksums.txt');
  const checksumsContent = sortedArtifacts.map(a => `${a.sha256}  ${a.archive}`).join('\n') + '\n';
  fs.writeFileSync(checksumsPath, checksumsContent, 'utf8');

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
  const manifestPath = path.join(outDir, 'manifest.json');
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  // Optional Homebrew formula matching `fnetai/homebrew-tap` layout
  let formulaPath = null;
  if (params.homebrew) {
    const hb = typeof params.homebrew === 'object' ? params.homebrew : {};
    const formulaDir = path.join(outDir, 'Formula');
    fs.mkdirSync(formulaDir, { recursive: true });
    formulaPath = path.join(formulaDir, `${archiveBinName}.rb`);
    const formulaContent = renderHomebrewFormula({
      binName: archiveBinName,
      version,
      description: hb.desc || hb.description || atom?.doc?.description || rust.description,
      homepage: hb.homepage || atom?.doc?.homepage || atom?.doc?.repo?.url,
      license: hb.license || atom?.doc?.license || rust.license,
      baseUrl: hb.baseUrl || hb.base_url || params.downloadBaseUrl,
      artifacts: sortedArtifacts,
    });
    fs.writeFileSync(formulaPath, formulaContent, 'utf8');
  }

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
}
