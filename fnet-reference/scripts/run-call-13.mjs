#!/usr/bin/env bun
/**
 * Cross-platform runner for the cross-runtime `call: bin:` showcase (fnet-reference/fnet/call/13.yml).
 *
 * - Requires both `cargo` (Rust) and `conda` (Python) and fails loudly if either is missing.
 * - Isolates `~/.fnet` in a temporary HOME/USERPROFILE directory (never touches the user's real ~/.fnet)
 *   while preserving toolchain caches (CARGO_HOME, RUSTUP_HOME, BUN_INSTALL_CACHE_DIR, CONDA*).
 * - Builds and installs the three showcase nodes (Bun, Rust, Python) into the temporary HOME.
 * - Plays `fnet-reference/fnet/call/13.yml` via `fnet play --ftag call-13`.
 * - Always cleans up the temporary HOME and node `.workspace` directories in `finally`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REF_DIR = path.resolve(SCRIPT_DIR, '..');
const REPO_ROOT = path.resolve(REF_DIR, '..');
const FNODE_CLI = path.join(REPO_ROOT, 'src', 'fnode-cli', 'index.js');
const FNET_CLI = path.join(REPO_ROOT, 'src', 'fnet-cli', 'index.js');

const SHOWCASE_NODES = [
  { dir: path.join(REF_DIR, 'nodes', 'quote-bun'), binName: 'ref-quote-bun', runtime: 'bun' },
  { dir: path.join(REF_DIR, 'nodes', 'tax-rust'), binName: 'ref-tax-rust', runtime: 'rust' },
  { dir: path.join(REF_DIR, 'nodes', 'format-python'), binName: 'ref-format-python', runtime: 'python' },
];

function fail(message) {
  console.error(`✗ call-13 showcase failed: ${message}`);
  process.exit(1);
}

function requireTool(cmd, args, label) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (res.error || res.status !== 0) {
    const detail = res.error?.message || (res.stderr || res.stdout || '').trim() || `exit ${res.status}`;
    fail(`Required toolchain '${label}' (${cmd}) is not available: ${detail}`);
  }
  const version = (res.stdout || res.stderr || '').trim().split(/\r?\n/)[0];
  console.log(`✓ ${label}: ${version}`);
}

function buildIsolatedEnv(tmpHome) {
  const realHome = os.homedir();
  const env = { ...process.env };
  const inheritedPath = process.env.PATH || process.env.Path || '';
  if (process.platform === 'win32') {
    delete env.Path;
    env.PATH = inheritedPath;
  }
  env.HOME = tmpHome;
  env.USERPROFILE = tmpHome;
  env.NO_COLOR = '1';
  env.CARGO_HOME = process.env.CARGO_HOME || path.join(realHome, '.cargo');
  env.RUSTUP_HOME = process.env.RUSTUP_HOME || path.join(realHome, '.rustup');
  env.BUN_INSTALL_CACHE_DIR = process.env.BUN_INSTALL_CACHE_DIR || path.join(realHome, '.bun', 'install', 'cache');
  return env;
}

function runChecked(command, args, { cwd, env, label }) {
  console.log(`\n→ ${label}`);
  const res = spawnSync(command, args, { cwd, env, stdio: 'inherit' });
  if (res.error) {
    fail(`${label}: failed to spawn ${command}: ${res.error.message}`);
  }
  if (res.status !== 0) {
    fail(`${label}: exited with code ${res.status}`);
  }
}

function findRegistryRecord(binaries, binName) {
  const candidates = process.platform === 'win32'
    ? [binName, `${binName}.exe`, `${binName}.cmd`]
    : [binName];
  for (const key of candidates) {
    if (binaries && Object.hasOwn(binaries, key)) {
      return { key, record: binaries[key] };
    }
  }
  return null;
}

// 1. Verify required toolchains loudly (never skip).
requireTool('cargo', ['--version'], 'Rust (cargo)');
requireTool('conda', ['--version'], 'Python (conda)');

if (!fs.existsSync(FNODE_CLI) || !fs.existsSync(FNET_CLI)) {
  fail(`Expected CLI entrypoints at ${FNODE_CLI} and ${FNET_CLI}`);
}

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-call-13-home-'));
const isolatedEnv = buildIsolatedEnv(tmpHome);

try {
  // 2. Build and install all three showcase nodes into the temporary HOME.
  for (const node of SHOWCASE_NODES) {
    runChecked(process.execPath, [FNODE_CLI, 'build'], {
      cwd: node.dir,
      env: isolatedEnv,
      label: `fnode build (${node.runtime}: ${node.binName})`,
    });
    runChecked(process.execPath, [FNODE_CLI, 'install', '--yes'], {
      cwd: node.dir,
      env: isolatedEnv,
      label: `fnode install --yes (${node.runtime}: ${node.binName})`,
    });
  }

  // 3. Verify all three binaries are registered with call/1 protocol in the temporary registry.
  const registryPath = path.join(tmpHome, '.fnet', 'metadata', 'binaries.json');
  if (!fs.existsSync(registryPath)) {
    fail(`Expected fbin registry at ${registryPath}`);
  }
  const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  const binaries = registry?.binaries || {};
  for (const node of SHOWCASE_NODES) {
    const found = findRegistryRecord(binaries, node.binName);
    if (!found) {
      fail(`Binary '${node.binName}' missing from temporary fbin registry (${registryPath})`);
    }
    const protocols = Array.isArray(found.record?.protocols) ? found.record.protocols : [];
    if (!protocols.includes('call/1')) {
      fail(`Binary '${found.key}' is missing 'call/1' protocol in temporary fbin registry: ${JSON.stringify(found.record)}`);
    }
    console.log(`✓ registered ${found.key} (runtime=${found.record?.runtime || node.runtime}, protocols=${JSON.stringify(protocols)})`);
  }

  // 4. Play fnet-reference/fnet/call/13.yml using the temporary HOME.
  runChecked(process.execPath, [FNET_CLI, 'play', '--ftag', 'call-13'], {
    cwd: REF_DIR,
    env: isolatedEnv,
    label: 'fnet play --ftag call-13',
  });

  console.log('\n✓ call-13 cross-runtime showcase passed.');
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
  for (const node of SHOWCASE_NODES) {
    fs.rmSync(path.join(node.dir, '.workspace'), { recursive: true, force: true });
  }
}
