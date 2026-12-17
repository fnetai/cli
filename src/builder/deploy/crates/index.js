import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import semver from 'semver';
import fnetConfig from '@fnet/config';

import which from '../../common/which.js';
import { findProjectReadme } from '../../../utils/readme-file.js';
import { toCrateName } from '../../runtimes/rust/api/init-features.js';

const CRATE_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const WINDOWS_RESERVED_NAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);
const KEYWORD_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,19}$/;
const LICENSE_CANDIDATES = [
  'license',
  'license.md',
  'license.txt',
  'license-mit',
  'license-apache',
  'copying',
  'unlicense',
];

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function runCargo(args, { cwd, env, streamStderr = false } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const child = spawn('cargo', args, {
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

/**
 * Validate a Cargo crate name against crates.io rules.
 */
export function validateCrateName(name, targetName = 'crates') {
  if (typeof name !== 'string' || !name.trim()) {
    throw new Error(`The target '${targetName}' (crates) needs a valid crate name.`);
  }
  const trimmed = name.trim();
  if (!CRATE_NAME_RE.test(trimmed) || WINDOWS_RESERVED_NAMES.has(trimmed.toLowerCase())) {
    throw new Error(
      `The target '${targetName}' (crates) has invalid crate name ${JSON.stringify(name)}. ` +
      `crates.io names must start with an ASCII letter, use only [a-zA-Z0-9_-], and be at most 64 characters.`
    );
  }
  return trimmed;
}

/**
 * Resolve the crate version to publish, matching npm/atom/pypi versioning rules:
 * - When `target.version` is set: patch-bump it and track it for persistence on live publish.
 * - When `target.version` is omitted: use `fnode.yml` `cargo::version` / `version` verbatim
 *   without ever mutating the root `version:` field.
 */
export function resolveCrateVersion({ target, atom }) {
  const targetName = target?.name || 'crates';
  const rawTargetVersion = target?.version;
  if (rawTargetVersion !== undefined && rawTargetVersion !== null && String(rawTargetVersion).trim() !== '') {
    const nextVersion = semver.inc(String(rawTargetVersion).trim(), 'patch');
    if (!nextVersion) {
      throw new Error(
        `The target '${targetName}' (crates) has version: ${JSON.stringify(rawTargetVersion)}, which is not a valid semver version (x.y.z).`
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
      `The target '${targetName}' (crates) resolved invalid root version ${JSON.stringify(rootVersion)}. Set a valid semver version (x.y.z).`
    );
  }
  return { version: rootVersion, tracksTargetVersion: false };
}

/**
 * Auto-detect a standard LICENSE file in the project root directory.
 */
export function findProjectLicenseFile(projectRootDir) {
  if (!projectRootDir || !fs.existsSync(projectRootDir)) return null;
  let entries;
  try {
    entries = fs.readdirSync(projectRootDir, { withFileTypes: true });
  } catch {
    return null;
  }
  const byLower = new Map();
  for (const entry of entries) {
    if (entry.isFile()) {
      byLower.set(entry.name.toLowerCase(), entry.name);
    }
  }
  for (const candidate of LICENSE_CANDIDATES) {
    if (byLower.has(candidate)) {
      return path.join(projectRootDir, byLower.get(candidate));
    }
  }
  return null;
}

/**
 * Extract the `[dependencies]` section lines from `.workspace/Cargo.toml` when
 * `atom.rustDependencies` is not populated (e.g. direct deployer invocations in tests).
 */
function readDependenciesFromCargoToml(cargoTomlPath) {
  if (!fs.existsSync(cargoTomlPath)) return [];
  const lines = fs.readFileSync(cargoTomlPath, 'utf8').split(/\r?\n/);
  const out = [];
  let inDeps = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[.*\]$/.test(trimmed)) {
      inDeps = trimmed === '[dependencies]';
      continue;
    }
    if (inDeps && trimmed && !trimmed.startsWith('#')) {
      out.push(trimmed);
    }
  }
  return out;
}

/**
 * Guard against path/git dependencies that lack an explicit crates.io `version`,
 * which crates.io unconditionally refuses at publish time.
 */
export function assertPublishableDependencies(depLines, targetName = 'crates') {
  for (const line of depLines) {
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const depName = line.slice(0, eqIdx).trim();
    const spec = line.slice(eqIdx + 1).trim();
    const hasPathOrGit = /\b(path|git)\s*=/.test(spec);
    const hasVersion = /\bversion\s*=/.test(spec);
    if (hasPathOrGit && !hasVersion) {
      throw new Error(
        `The target '${targetName}' (crates) cannot publish dependency '${depName}' to crates.io: ` +
        `path/git dependencies must also specify a crates.io version.`
      );
    }
  }
}

/**
 * Copy only `.rs` source files from a submodule directory recursively, never copying
 * secrets/dotfiles (`.fnet`, `.env*`, `.git`, `.workspace`, `target`, `node_modules`).
 */
function copyRustSubmodules(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (
      entry.name.startsWith('.') ||
      entry.name === 'target' ||
      entry.name === 'node_modules'
    ) {
      continue;
    }
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyRustSubmodules(srcPath, destPath);
    } else if (entry.isFile() && entry.name.endsWith('.rs')) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/**
 * Locate the Rust Core source file either from `atom.coreFilePath` or by reading
 * the `#[path = "..."]` attribute from `.workspace/src/lib.rs`.
 */
function resolveCoreFilePath(atom, workspaceDir) {
  if (atom?.coreFilePath && fs.existsSync(atom.coreFilePath)) {
    return atom.coreFilePath;
  }
  const libRsPath = path.join(workspaceDir, 'src', 'lib.rs');
  if (fs.existsSync(libRsPath)) {
    const match = /#\[path\s*=\s*("(?:[^"\\]|\\.)*")\]/.exec(fs.readFileSync(libRsPath, 'utf8'));
    if (match) {
      try {
        const resolved = path.resolve(path.join(workspaceDir, 'src'), JSON.parse(match[1]));
        if (fs.existsSync(resolved)) return resolved;
      } catch {
        // fall through
      }
    }
  }
  return null;
}

/**
 * Validate a safe relative path for `params.include` (cannot escape the project root
 * or pull in `.fnet` / `.env` files).
 */
function assertSafeIncludeRelPath(relPath, targetName) {
  const normalized = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized || path.isAbsolute(normalized) || normalized.split('/').includes('..')) {
    throw new Error(`The target '${targetName}' (crates) has invalid params.include path ${JSON.stringify(relPath)}: must be a relative path inside the project.`);
  }
  const segments = normalized.split('/');
  if (segments.some(seg => seg === '.fnet' || seg === '.env' || seg.startsWith('.env.'))) {
    throw new Error(`The target '${targetName}' (crates) refuses to include secret/config file ${JSON.stringify(relPath)} in a crates.io package.`);
  }
  return normalized;
}

/**
 * Check whether credentials are available for live `cargo publish`.
 * Precedence:
 *   1. `.fnet/<config>.fnet` (`env.<TOKEN_VAR>`)
 *   2. `process.env[TOKEN_VAR]`
 *   3. Existence of `$CARGO_HOME/credentials.toml` (or `$CARGO_HOME/credentials`) — NEVER read!
 */
export async function resolveCratesCredentials({ target, projectDir, tags, env = process.env, homeDir = os.homedir() }) {
  const targetName = target?.name || 'crates';
  const registry = typeof target?.params?.registry === 'string' && target.params.registry.trim()
    ? target.params.registry.trim()
    : null;
  const tokenEnvVar = registry
    ? `CARGO_REGISTRIES_${registry.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_TOKEN`
    : 'CARGO_REGISTRY_TOKEN';

  const configName = target?.config || 'crates';
  const cfg = (await fnetConfig({
    name: configName,
    dir: projectDir,
    tags,
    optional: true,
    transferEnv: false,
  }))?.data;
  const fromConfig = cfg?.env?.[tokenEnvVar];
  if (typeof fromConfig === 'string' && fromConfig.trim()) {
    return { source: 'config', tokenEnvVar, token: fromConfig.trim(), registry };
  }

  const fromEnv = env?.[tokenEnvVar];
  if (typeof fromEnv === 'string' && fromEnv.trim()) {
    return { source: 'env', tokenEnvVar, token: fromEnv.trim(), registry };
  }

  const cargoHome = env?.CARGO_HOME || path.join(homeDir, '.cargo');
  const hasCredentialsFile =
    fs.existsSync(path.join(cargoHome, 'credentials.toml')) ||
    fs.existsSync(path.join(cargoHome, 'credentials'));
  if (hasCredentialsFile) {
    // Only check existence; never read credentials.toml.
    return { source: 'cargo-credentials', tokenEnvVar, token: null, registry };
  }

  throw new Error(
    `The target '${targetName}' (crates) has no credentials for ${registry ? `registry '${registry}'` : 'crates.io'}. ` +
    `Provide ${tokenEnvVar} in .fnet/${configName}.fnet (under env:), set the ${tokenEnvVar} environment variable, ` +
    `or sign in once with \`cargo login${registry ? ` --registry ${registry}` : ''}\` (writes ~/.cargo/credentials.toml). ` +
    `To verify packaging without credentials, set dryRun: true.`
  );
}

/**
 * Build a self-contained crate directory under `outDir` so `cargo package` / `cargo publish`
 * works cleanly without external `#[path = "../../..."]` references or stray project files.
 */
export function stageCrate({
  atom,
  target,
  workspaceDir,
  projectRootDir,
}) {
  const targetName = target?.name || 'crates';
  const params = target?.params || {};
  const rust = atom?.doc?.features?.rust || {};

  // Crate name: validate explicit params.name strictly; normalize fallback from fnode.yml name.
  const crateName = params.name
    ? validateCrateName(params.name, targetName)
    : validateCrateName(toCrateName(atom?.doc?.['cargo::name'] || rust.crateName || atom?.doc?.name || atom?.id), targetName);
  const stagedLibIdent = crateName.replace(/-/g, '_');
  const workspaceLibIdent = rust.libIdent || toCrateName(atom?.doc?.['cargo::name'] || atom?.doc?.name || crateName).replace(/-/g, '_');

  const { version, tracksTargetVersion } = resolveCrateVersion({ target, atom });
  const edition = String(params.edition || rust.edition || '2021');
  const description = String(
    params.description ??
    atom?.doc?.description ??
    atom?.doc?.title ??
    rust.description ??
    ''
  ).trim();
  if (!description) {
    throw new Error(
      `The target '${targetName}' (crates) needs a non-empty description for crates.io (set description: in fnode.yml or target params).`
    );
  }

  // License: SPDX expression or explicit/auto-detected LICENSE file — never assume MIT.
  const spdxLicense = typeof (params.license ?? atom?.doc?.license ?? rust.license) === 'string'
    ? String(params.license ?? atom?.doc?.license ?? rust.license).trim()
    : '';
  const explicitLicenseFile = params.licenseFile || params['license-file'] || null;
  let detectedLicensePath = null;
  if (explicitLicenseFile) {
    const resolved = path.resolve(projectRootDir, String(explicitLicenseFile));
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      throw new Error(`The target '${targetName}' (crates) licenseFile was not found: ${resolved}`);
    }
    detectedLicensePath = resolved;
  } else {
    detectedLicensePath = findProjectLicenseFile(projectRootDir);
  }

  if (!spdxLicense && !detectedLicensePath) {
    throw new Error(
      `The target '${targetName}' (crates) cannot publish to crates.io without a license. ` +
      `Set license: (SPDX expression, e.g. "MIT" or "Apache-2.0") in fnode.yml or target params, ` +
      `or add a LICENSE file in the project root.`
    );
  }

  // Optional crates.io metadata with upfront validation
  const rustVersion = params.rustVersion || params['rust-version'] || atom?.doc?.features?.runtime?.rust_version || null;
  const repository = params.repository || atom?.doc?.repo?.url || null;
  const homepage = params.homepage || atom?.doc?.homepage || null;
  const documentation = params.documentation || null;

  const rawKeywords = params.keywords ?? atom?.doc?.keywords ?? null;
  let keywords = null;
  if (rawKeywords !== null && rawKeywords !== undefined) {
    if (!Array.isArray(rawKeywords)) {
      throw new Error(`The target '${targetName}' (crates) keywords must be a list of strings.`);
    }
    keywords = rawKeywords.map(k => String(k).trim()).filter(Boolean);
    if (keywords.length > 5) {
      throw new Error(`The target '${targetName}' (crates) has ${keywords.length} keywords; crates.io allows at most 5.`);
    }
    for (const kw of keywords) {
      if (!KEYWORD_RE.test(kw)) {
        throw new Error(`The target '${targetName}' (crates) has invalid crates.io keyword ${JSON.stringify(kw)} (must start with an ASCII letter, use [a-zA-Z0-9_-], max 20 chars).`);
      }
    }
  }

  const rawCategories = params.categories ?? atom?.doc?.categories ?? null;
  let categories = null;
  if (rawCategories !== null && rawCategories !== undefined) {
    if (!Array.isArray(rawCategories)) {
      throw new Error(`The target '${targetName}' (crates) categories must be a list of strings.`);
    }
    categories = rawCategories.map(c => String(c).trim()).filter(Boolean);
    if (categories.length > 5) {
      throw new Error(`The target '${targetName}' (crates) has ${categories.length} categories; crates.io allows at most 5.`);
    }
  }

  // Dependencies
  const depLines = Array.isArray(atom?.rustDependencies) && atom.rustDependencies.length > 0
    ? atom.rustDependencies.map(d => d.tomlLine)
    : readDependenciesFromCargoToml(path.join(workspaceDir, 'Cargo.toml'));
  assertPublishableDependencies(depLines, targetName);

  // Locate workspace src/lib.rs & Core source file
  const wsLibRsPath = path.join(workspaceDir, 'src', 'lib.rs');
  if (!fs.existsSync(wsLibRsPath)) {
    throw new Error(`The target '${targetName}' (crates) could not find built Rust workspace file ${wsLibRsPath}. Run fnode build first.`);
  }
  const coreFilePath = resolveCoreFilePath(atom, workspaceDir);
  if (!coreFilePath || !fs.existsSync(coreFilePath)) {
    throw new Error(`The target '${targetName}' (crates) could not locate the Rust Core source file.`);
  }

  // Clean & create staged crate directory
  const rawOutDir = params.outDir || params.out_dir || path.join('.out', crateName);
  const outDir = path.resolve(workspaceDir, rawOutDir);
  if (fs.existsSync(outDir)) {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
  fs.mkdirSync(path.join(outDir, 'src'), { recursive: true });

  // Copy Core source(s) inside staged src/
  const coreBase = path.basename(coreFilePath);
  if (coreBase === 'mod.rs') {
    copyRustSubmodules(path.dirname(coreFilePath), path.join(outDir, 'src', 'core'));
  } else {
    fs.copyFileSync(coreFilePath, path.join(outDir, 'src', 'core.rs'));
    const siblingDir = path.join(path.dirname(coreFilePath), path.basename(coreFilePath, '.rs'));
    if (fs.existsSync(siblingDir) && fs.statSync(siblingDir).isDirectory()) {
      copyRustSubmodules(siblingDir, path.join(outDir, 'src', 'core'));
    }
  }

  // Rewrite src/lib.rs so #[path = "../../..."] becomes local `pub mod core;`
  const wsLibRs = fs.readFileSync(wsLibRsPath, 'utf8');
  const stagedLibRs = wsLibRs.replace(
    /^#\[path\s*=\s*"(?:[^"\\]|\\.)*"\]\r?\n(pub\s+mod\s+core;)/m,
    '$1'
  );
  if (/#\[path\s*=\s*"\.\.\//.test(stagedLibRs)) {
    throw new Error(`The target '${targetName}' (crates) failed to rewrite external #[path] in src/lib.rs.`);
  }
  fs.writeFileSync(path.join(outDir, 'src', 'lib.rs'), stagedLibRs, 'utf8');

  // Copy src/bin/cli.rs when CLI is enabled (and not disabled via params.bin: false)
  const wsCliRsPath = path.join(workspaceDir, 'src', 'bin', 'cli.rs');
  const cliRequested = params.bin !== false && atom?.doc?.features?.cli?.enabled !== false && fs.existsSync(wsCliRsPath);
  let binName = null;
  if (cliRequested) {
    binName = (typeof params.bin === 'string' && params.bin.trim())
      ? params.bin.trim()
      : (params.bin && typeof params.bin === 'object' && typeof params.bin.name === 'string' && params.bin.name.trim())
        ? params.bin.name.trim()
        : (rust.binName || atom?.doc?.features?.cli?.bin || crateName);
    let cliSource = fs.readFileSync(wsCliRsPath, 'utf8');
    if (stagedLibIdent !== workspaceLibIdent) {
      const identRe = new RegExp(`\\b${escapeRegExp(workspaceLibIdent)}::`, 'g');
      cliSource = cliSource.replace(identRe, `${stagedLibIdent}::`);
    }
    fs.mkdirSync(path.join(outDir, 'src', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(outDir, 'src', 'bin', 'cli.rs'), cliSource, 'utf8');
  }

  // Allowlist of packaged files for Cargo.toml `include`
  const includeList = ['Cargo.toml', 'src/**'];

  // Copy README.md (prefer built .workspace/README.md, fallback to project root readme)
  const wsReadme = path.join(workspaceDir, 'README.md');
  const rootReadme = findProjectReadme(projectRootDir);
  const readmeSrc = fs.existsSync(wsReadme) ? wsReadme : rootReadme;
  let hasReadme = false;
  if (readmeSrc && fs.existsSync(readmeSrc)) {
    fs.copyFileSync(readmeSrc, path.join(outDir, 'README.md'));
    includeList.push('README.md');
    hasReadme = true;
  }

  // Copy LICENSE* file when present
  let licenseFileName = null;
  if (detectedLicensePath) {
    licenseFileName = path.basename(detectedLicensePath);
    fs.copyFileSync(detectedLicensePath, path.join(outDir, licenseFileName));
    includeList.push(licenseFileName);
  }

  // Copy any explicit extra files listed in params.include
  if (Array.isArray(params.include)) {
    for (const rawEntry of params.include) {
      const rel = assertSafeIncludeRelPath(rawEntry, targetName);
      const srcPath = path.resolve(projectRootDir, rel);
      if (!fs.existsSync(srcPath)) {
        throw new Error(`The target '${targetName}' (crates) params.include entry does not exist: ${rel}`);
      }
      const destPath = path.join(outDir, rel);
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.cpSync(srcPath, destPath, { recursive: true });
      if (!includeList.includes(rel)) includeList.push(rel);
    }
  }

  // Generate staged Cargo.toml
  const tomlLines = [
    '[package]',
    `name = ${JSON.stringify(crateName)}`,
    `version = ${JSON.stringify(version)}`,
    `edition = ${JSON.stringify(edition)}`,
    `description = ${JSON.stringify(description)}`,
  ];
  if (spdxLicense) {
    tomlLines.push(`license = ${JSON.stringify(spdxLicense)}`);
  } else if (licenseFileName) {
    tomlLines.push(`license-file = ${JSON.stringify(licenseFileName)}`);
  }
  if (hasReadme) tomlLines.push('readme = "README.md"');
  if (rustVersion) tomlLines.push(`rust-version = ${JSON.stringify(String(rustVersion))}`);
  if (repository) tomlLines.push(`repository = ${JSON.stringify(String(repository))}`);
  if (homepage) tomlLines.push(`homepage = ${JSON.stringify(String(homepage))}`);
  if (documentation) tomlLines.push(`documentation = ${JSON.stringify(String(documentation))}`);
  if (keywords && keywords.length > 0) {
    tomlLines.push(`keywords = [${keywords.map(k => JSON.stringify(k)).join(', ')}]`);
  }
  if (categories && categories.length > 0) {
    tomlLines.push(`categories = [${categories.map(c => JSON.stringify(c)).join(', ')}]`);
  }
  tomlLines.push(`include = [${includeList.map(p => JSON.stringify(p)).join(', ')}]`);

  tomlLines.push(
    '',
    '[lib]',
    `name = ${JSON.stringify(stagedLibIdent)}`,
    'path = "src/lib.rs"',
  );

  if (binName) {
    tomlLines.push(
      '',
      '[[bin]]',
      `name = ${JSON.stringify(binName)}`,
      'path = "src/bin/cli.rs"',
    );
  }

  tomlLines.push('', '[dependencies]');
  for (const depLine of depLines) {
    tomlLines.push(depLine);
  }
  tomlLines.push('');

  fs.writeFileSync(path.join(outDir, 'Cargo.toml'), tomlLines.join('\n'), 'utf8');

  return {
    outDir,
    crateName,
    libIdent: stagedLibIdent,
    binName,
    version,
    tracksTargetVersion,
    includeList,
  };
}

export default async function deployToCrates({
  atom,
  target,
  onProgress,
  projectDir,
  context,
  deploymentProject,
  yamlTarget,
}) {
  const targetName = target?.name || 'crates';
  const runtimeType = atom?.doc?.features?.runtime?.type;
  if (runtimeType !== 'rust') {
    throw new Error(
      `The target '${targetName}' (crates) can only publish a Rust node (features.runtime.type: rust); ` +
      `this project uses runtime '${runtimeType || 'bun'}'.`
    );
  }

  if (!which('cargo')) {
    throw new Error('cargo was not found on the PATH. Install Rust from https://rustup.rs');
  }

  const dryRun = target?.dryRun === true;
  if (onProgress) {
    await onProgress({
      message: dryRun
        ? 'Staging Rust crate for crates.io (dry-run; nothing uploaded or bumped).'
        : 'Publishing Rust crate to crates.io.',
    });
  }

  const projectRootDir = context?.project?.projectDir || path.dirname(projectDir);
  const registry = typeof target?.params?.registry === 'string' && target.params.registry.trim()
    ? target.params.registry.trim()
    : null;
  const noVerify = target?.params?.noVerify === true || target?.params?.no_verify === true;

  // Live publish checks credentials up front (never prompted, never printed, never reads credentials.toml).
  let creds = null;
  if (!dryRun) {
    creds = await resolveCratesCredentials({
      target,
      projectDir,
      tags: context?.tags,
    });
  }

  const staged = stageCrate({
    atom,
    target,
    workspaceDir: projectDir,
    projectRootDir,
  });

  // Share the workspace Cargo target dir so already-compiled dependencies are reused
  // (respecting an externally configured CARGO_TARGET_DIR if set).
  const sharedTargetDir = process.env.CARGO_TARGET_DIR
    ? path.resolve(process.env.CARGO_TARGET_DIR)
    : path.join(projectDir, 'target');
  const cargoEnv = { CARGO_TARGET_DIR: sharedTargetDir };

  // Always verify `cargo package --list` on the staged crate so the exact file manifest is known.
  const listArgs = ['package', '--list', '--allow-dirty'];
  if (registry) listArgs.push('--registry', registry);
  const listRes = await runCargo(listArgs, { cwd: staged.outDir, env: cargoEnv });
  if (listRes.code !== 0) {
    const detail = (listRes.stderr || listRes.stdout || '').trim();
    throw new Error(`cargo package --list failed for '${staged.crateName}' (exit ${listRes.code})${detail ? `:\n${detail}` : '.'}`);
  }
  const packagedFiles = listRes.stdout
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);

  const publishArgs = ['publish', '--allow-dirty'];
  if (dryRun) publishArgs.push('--dry-run');
  if (noVerify) publishArgs.push('--no-verify');
  if (registry) publishArgs.push('--registry', registry);

  if (creds?.token) {
    cargoEnv[creds.tokenEnvVar] = creds.token;
  }

  const pubRes = await runCargo(publishArgs, {
    cwd: staged.outDir,
    env: cargoEnv,
    streamStderr: true,
  });
  if (pubRes.code !== 0) {
    const detail = (pubRes.stderr || pubRes.stdout || '').trim();
    throw new Error(
      `cargo publish${dryRun ? ' --dry-run' : ''} failed for '${staged.crateName}' (exit ${pubRes.code})${detail ? `:\n${detail}` : '.'}`
    );
  }

  // Copy the built .crate archive into the staged directory for inspection.
  const builtCratePath = path.join(sharedTargetDir, 'package', `${staged.crateName}-${staged.version}.crate`);
  let crateArchivePath = null;
  let crateArchiveSize = null;
  if (fs.existsSync(builtCratePath)) {
    crateArchivePath = path.join(staged.outDir, `${staged.crateName}-${staged.version}.crate`);
    fs.copyFileSync(builtCratePath, crateArchivePath);
    crateArchiveSize = fs.statSync(crateArchivePath).size;
  }

  if (dryRun) {
    const fileLines = packagedFiles.map(f => `  - ${f}`).join('\n');
    console.log(
      `Dry run: crate ${staged.crateName} ${staged.version} verified (${registry ? `registry ${registry}` : 'crates.io'}).` +
      (crateArchivePath ? `\n  Archive: ${crateArchivePath} (${crateArchiveSize} bytes)` : '') +
      `\n  Packaged files (${packagedFiles.length}):\n${fileLines}` +
      `\n  Nothing was uploaded and no version was bumped.`
    );
    return {
      dryRun: true,
      crateName: staged.crateName,
      version: staged.version,
      outDir: staged.outDir,
      crateArchive: crateArchivePath,
      crateArchiveSize,
      packagedFiles,
    };
  }

  console.log(
    `Published crate ${staged.crateName} ${staged.version} to ${registry ? `registry '${registry}'` : 'crates.io'}` +
    (crateArchiveSize !== null ? ` (${packagedFiles.length} files, ${crateArchiveSize} bytes)` : '') +
    `.`
  );

  if (staged.tracksTargetVersion) {
    target.version = staged.version;
    yamlTarget?.set('version', staged.version);
    if (deploymentProject) deploymentProject.isDirty = true;
  }

  return {
    dryRun: false,
    crateName: staged.crateName,
    version: staged.version,
    outDir: staged.outDir,
    crateArchive: crateArchivePath,
    crateArchiveSize,
    packagedFiles,
  };
}
