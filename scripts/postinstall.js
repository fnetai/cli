#!/usr/bin/env node

/**
 * Postinstall script for @fnet/cli
 *
 * Downloads pre-compiled native binaries from GitHub Releases
 * and installs them to the package's own bin/ directory.
 *
 * Fail-safe: if download fails (offline, CI, unsupported platform, etc.),
 * installation still succeeds and falls back to the Bun JS entrypoint (bin/*).
 */

import { createWriteStream, mkdirSync, chmodSync, unlinkSync } from 'fs';
import { join, dirname } from 'path';
import { platform, arch } from 'os';
import { execSync, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = 'fnetai/cli';
const BINARIES = ['frun', 'fbin', 'fservice', 'fnode', 'fnet'];
const INSTALL_DIR = join(__dirname, '..', 'bin');

function getPlatform() {
  const p = platform();
  switch (p) {
    case 'darwin': return 'darwin';
    case 'linux': return 'linux';
    case 'win32': return 'windows';
    default: return null;
  }
}

function getArch() {
  const a = arch();
  switch (a) {
    case 'arm64': return 'arm64';
    case 'x64': return 'x64';
    default: return null;
  }
}

async function download(url, dest) {
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const fileStream = createWriteStream(dest);
  const reader = response.body.getReader();

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      fileStream.write(value);
    }
  } finally {
    fileStream.end();
    await new Promise((resolve) => fileStream.on('close', resolve));
  }
}

async function extractTarGz(archive, destDir) {
  execSync(`tar -xzf "${archive}" -C "${destDir}"`, { stdio: 'ignore' });
}

async function extractZip(archive, destDir) {
  execSync(`unzip -o "${archive}" -d "${destDir}"`, { stdio: 'ignore' });
}

function hasBun() {
  try {
    return spawnSync('bun', ['--version'], { stdio: 'ignore' }).status === 0;
  } catch {
    return false;
  }
}

function warnIfNoBun() {
  if (!hasBun()) {
    console.warn('\n  Flownet CLI: native binaries could not be installed and `bun` is not on PATH. Install Bun (https://bun.sh) or download the standalone release binaries from https://github.com/fnetai/cli/releases.\n');
  }
}

async function main() {
  const os = getPlatform();
  const architecture = getArch();

  if (!os || !architecture) {
    warnIfNoBun();
    return;
  }

  // Read version from package.json
  let version;
  try {
    const { createRequire } = await import('module');
    const require = createRequire(import.meta.url);
    const pkg = require('../package.json');
    version = pkg.version;
  } catch {
    warnIfNoBun();
    return;
  }

  const tag = `v${version}`;
  const ext = os === 'windows' ? 'zip' : 'tar.gz';

  // Create install directory inside the package
  mkdirSync(INSTALL_DIR, { recursive: true });

  const baseUrl = `https://github.com/${REPO}/releases/download/${tag}`;

  console.log(`\n  Flownet CLI: installing native binaries (${os}-${architecture})...\n`);

  let installed = 0;

  for (const bin of BINARIES) {
    const archiveName = `${bin}-${os}-${architecture}.${ext}`;
    const url = `${baseUrl}/${archiveName}`;
    const tmpFile = join(INSTALL_DIR, archiveName);

    try {
      await download(url, tmpFile);

      if (ext === 'tar.gz') {
        await extractTarGz(tmpFile, INSTALL_DIR);
      } else {
        await extractZip(tmpFile, INSTALL_DIR);
      }

      // Set executable permission (non-windows)
      if (os !== 'windows') {
        chmodSync(join(INSTALL_DIR, bin), 0o755);
      }

      // Cleanup archive
      unlinkSync(tmpFile);
      console.log(`    ✓ ${bin}`);
      installed++;
    } catch {
      // Download failed — fall back to Bun JS entrypoint (warn below if bun is missing)
      try { unlinkSync(tmpFile); } catch {}
    }
  }

  if (installed > 0) {
    console.log(`\n  ${installed} binaries installed.\n`);
  }
  // On Windows, npm's cmd-shim runs bin/* via #!/usr/bin/env bun rather than the extracted .exe.
  if (installed < BINARIES.length || os === 'windows') {
    warnIfNoBun();
  }
}

main().catch(() => {
  warnIfNoBun();
});
