import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runProcess } from '../../../utils/run-process.js';
import semver from 'semver';
import fnetConfig from '@fnet/config';

import which from '../../common/which.js';
import { findProjectReadme } from '../../../utils/readme-file.js';
import { toCrateName } from '../../runtimes/rust/api/init-features.js';
import { stageRustBinDir } from '../../runtimes/rust/api/stage-bin.js';
import { projectRootOf } from '../../../utils/workspace.js';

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
  return runProcess('cargo', args, { cwd, env, stdio: 'capture', streamStderr });
}

/**
 * Return true for any dotfile/dotdir (`.env`, `.env.*`, `.fnet`, `.npmrc`, `.git`, `.workspace`, ...)
 * or `*.fnet` config/secret file that must never be copied into a published crate.
 */
export function isBlockedSecretName(name) {
  const lower = String(name || '').toLowerCase();
  if (!lower) return true;
  if (lower.startsWith('.')) return true;
  if (lower.endsWith('.fnet')) return true;
  return false;
}

/**
 * Resolve `rawOutDir` and guarantee it stays strictly inside `<workspaceDir>/.out/` so
 * `rmSync` on `outDir` can never delete the project root, `.workspace`, or `.workspace/.out` itself.
 */
export function resolveSafeOutDir(workspaceDir, rawOutDir, defaultSubdir, targetName, targetType) {
  const outRoot = path.resolve(workspaceDir, '.out');
  const candidate = rawOutDir !== undefined && rawOutDir !== null && String(rawOutDir).trim() !== ''
    ? path.resolve(workspaceDir, String(rawOutDir).trim())
    : path.join(outRoot, defaultSubdir);

  const rel = path.relative(outRoot, candidate);
  if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(
      `The target '${targetName}' (${targetType}) outDir ${JSON.stringify(rawOutDir)} must stay inside .workspace/.out/ ` +
      `(for example ".out/${defaultSubdir}").`
    );
  }

  // Refuse if `.out` or any existing ancestor inside `.out` is a symlink.
  if (fs.existsSync(outRoot) && fs.lstatSync(outRoot).isSymbolicLink()) {
    throw new Error(`The target '${targetName}' (${targetType}) refuses symlinked .workspace/.out directory.`);
  }
  let cur = outRoot;
  for (const seg of rel.split(path.sep)) {
    cur = path.join(cur, seg);
    if (fs.existsSync(cur) && fs.lstatSync(cur).isSymbolicLink()) {
      throw new Error(`The target '${targetName}' (${targetType}) refuses symlinked outDir component: ${cur}`);
    }
  }

  return candidate;
}

/**
 * Resolve a user-provided project-relative path (for `licenseFile`, `include`, `readme`),
 * guaranteeing it stays strictly inside `projectRootDir` and contains NO symlinks anywhere
 * along its path.
 */
function resolveContainedProjectPath(projectRootDir, rawRelPath, { targetName, fieldName, allowBlockedNames = false }) {
  const rawStr = String(rawRelPath ?? '').trim();
  if (!rawStr) {
    throw new Error(`The target '${targetName}' (crates) has an empty ${fieldName} path.`);
  }
  if (path.isAbsolute(rawStr)) {
    throw new Error(
      `The target '${targetName}' (crates) refuses absolute ${fieldName} path ${JSON.stringify(rawRelPath)}: ` +
      `must be a relative path inside the project root.`
    );
  }
  const normalized = rawStr.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length === 0 || segments.includes('..') || segments.includes('.')) {
    throw new Error(
      `The target '${targetName}' (crates) refuses ${fieldName} path ${JSON.stringify(rawRelPath)}: ` +
      `must stay inside the project root.`
    );
  }
  if (!allowBlockedNames && segments.some(seg => isBlockedSecretName(seg) || seg === 'node_modules' || seg === 'target')) {
    throw new Error(
      `The target '${targetName}' (crates) refuses to include secret, dotfile, or build-artifact path ${JSON.stringify(rawRelPath)} (${fieldName}).`
    );
  }

  const rootResolved = path.resolve(projectRootDir);
  const fullPath = path.resolve(rootResolved, normalized);
  const rel = path.relative(rootResolved, fullPath);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(
      `The target '${targetName}' (crates) refuses ${fieldName} path ${JSON.stringify(rawRelPath)}: ` +
      `escapes the project root.`
    );
  }
  if (!fs.existsSync(fullPath)) {
    throw new Error(`The target '${targetName}' (crates) ${fieldName} path was not found: ${normalized}`);
  }

  // Walk every component from project root to fullPath and refuse symlinks.
  let cur = rootResolved;
  for (const seg of rel.split(path.sep)) {
    cur = path.join(cur, seg);
    const st = fs.lstatSync(cur);
    if (st.isSymbolicLink()) {
      throw new Error(
        `The target '${targetName}' (crates) refuses symlink in ${fieldName}: ${path.relative(rootResolved, cur)}`
      );
    }
  }

  // Refuse hardlinked files (nlink > 1) so outside files cannot be aliased into the crate.
  const finalStat = fs.lstatSync(fullPath);
  if (finalStat.isFile() && finalStat.nlink > 1) {
    throw new Error(
      `The target '${targetName}' (crates) refuses hardlinked file in ${fieldName}: ${normalized}`
    );
  }

  // Double-check with realpath containment.
  const realRoot = fs.realpathSync(rootResolved);
  const realTarget = fs.realpathSync(fullPath);
  const realRel = path.relative(realRoot, realTarget);
  if (!realRel || realRel === '..' || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
    throw new Error(
      `The target '${targetName}' (crates) refuses ${fieldName} path ${JSON.stringify(rawRelPath)}: ` +
      `resolves outside the project root.`
    );
  }

  return { normalized: rel.split(path.sep).join('/'), fullPath };
}

/**
 * Copy an included file or directory into `outDir`, walking directories safely:
 * - Refuses symlinks anywhere inside the included tree.
 * - Drops dotfiles (`.env*`, `.fnet`, `.npmrc`, `.git`, ...), `*.fnet`, `node_modules`, and `target`.
 */
function copyIncludedPathSafe(srcPath, destPath, { projectRootDir, targetName }) {
  const st = fs.lstatSync(srcPath);
  if (st.isSymbolicLink()) {
    throw new Error(
      `The target '${targetName}' (crates) refuses symlink inside params.include: ${path.relative(projectRootDir, srcPath)}`
    );
  }
  if (st.isFile()) {
    if (st.nlink > 1) {
      throw new Error(
        `The target '${targetName}' (crates) refuses hardlinked file inside params.include: ${path.relative(projectRootDir, srcPath)}`
      );
    }
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.copyFileSync(srcPath, destPath);
    return { isDir: false, copiedCount: 1 };
  }
  if (st.isDirectory()) {
    fs.mkdirSync(destPath, { recursive: true });
    let copiedCount = 0;
    for (const entry of fs.readdirSync(srcPath, { withFileTypes: true })) {
      const childSrc = path.join(srcPath, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(
          `The target '${targetName}' (crates) refuses symlink inside params.include: ${path.relative(projectRootDir, childSrc)}`
        );
      }
      if (isBlockedSecretName(entry.name) || entry.name === 'node_modules' || entry.name === 'target') {
        continue;
      }
      const childDest = path.join(destPath, entry.name);
      if (entry.isDirectory()) {
        copiedCount += copyIncludedPathSafe(childSrc, childDest, { projectRootDir, targetName }).copiedCount;
      } else if (entry.isFile()) {
        const fileStat = fs.lstatSync(childSrc);
        if (fileStat.nlink > 1) {
          throw new Error(
            `The target '${targetName}' (crates) refuses hardlinked file inside params.include: ${path.relative(projectRootDir, childSrc)}`
          );
        }
        fs.copyFileSync(childSrc, childDest);
        copiedCount += 1;
      }
    }
    return { isDir: true, copiedCount };
  }
  return { isDir: false, copiedCount: 0 };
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
 * Resolve the crate version to publish, matching npm/atom versioning rules:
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
 * Auto-detect a standard regular (non-symlink) LICENSE file in the project root directory.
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
    if (entry.isFile() && !entry.isSymbolicLink()) {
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
export function readDependenciesFromCargoToml(cargoTomlPath) {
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
 * Guard against crates.io-incompatible dependencies:
 * - Wildcard versions (`*`), which crates.io rejects at upload.
 * - `path` / `git` dependencies without an explicit crates.io `version`.
 */
export function assertPublishableDependencies(depLines, targetName = 'crates') {
  for (const line of depLines) {
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const depName = line.slice(0, eqIdx).trim();
    const spec = line.slice(eqIdx + 1).trim();

    if (spec === '"*"' || /\bversion\s*=\s*"\*"/.test(spec)) {
      throw new Error(
        `The target '${targetName}' (crates) cannot publish wildcard dependency '${depName} = "*"' to crates.io. ` +
        `Pin an explicit version in fnode.yml dependencies.`
      );
    }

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
 * Copy only `.rs` source files from `srcDir` into `destDir`, skipping dotfiles, symlinks,
 * `target`, `node_modules`, and optional excluded filenames at the root level.
 */
function copyRustTree(srcDir, destDir, { skipRootNames = new Set() } = {}) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (
      entry.isSymbolicLink() ||
      entry.name.startsWith('.') ||
      entry.name === 'target' ||
      entry.name === 'node_modules' ||
      skipRootNames.has(entry.name)
    ) {
      continue;
    }
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyRustTree(srcPath, destPath);
    } else if (entry.isFile() && entry.name.endsWith('.rs')) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/**
 * Stage the Rust Core source and its sibling submodules into `<outDir>/src/core/mod.rs`
 * (and sibling `.rs` files/subdirectories beside it in `<outDir>/src/core/`).
 *
 * In `.workspace/src/lib.rs`, `#[path = "../../src/index.rs"] pub mod core;` resolves
 * `mod helper;` inside `src/index.rs` relative to `src/` (i.e. `src/helper.rs` or
 * `src/helper/mod.rs`). Staging the Core as `src/core/mod.rs` with sibling `.rs` files
 * right beside it preserves Rust's module resolution identically for both `mod.rs` and
 * non-`mod.rs` Cores.
 */
const PATH_ATTR_RE = /#\[path\s*=\s*("(?:[^"\\]|\\.)*")\]/g;
const INCLUDE_MACRO_RE = /\binclude_(?:str|bytes)!\s*\(\s*("(?:[^"\\]|\\.)*")\s*\)/g;

function isInsideDir(rootDir, targetPath) {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function walkFilesInDir(dir, extFilter = null) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const walk = (cur) => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && (!extFilter || entry.name.endsWith(extFilter))) out.push(full);
    }
  };
  walk(dir);
  return out;
}

function stripRustComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
}

function stageUserSrcPathTargets({ coreFilePath, destCoreDir, crateRootDir, projectRootDir, copyAssets, targetName }) {
  const userSrcDir = path.join(destCoreDir, 'user_src');
  if (!fs.existsSync(userSrcDir)) return;

  const coreDir = path.dirname(coreFilePath);
  const resolvedCrateRoot = path.resolve(crateRootDir);
  const resolvedProjRoot = projectRootDir ? path.resolve(projectRootDir) : null;
  const copiedPairs = []; // { srcFile, destFile }

  const modRsFiles = walkFilesInDir(userSrcDir, '.rs').filter((f) => path.basename(f) === 'mod.rs');
  for (const stagedModRsPath of modRsFiles) {
    const relFromCore = path.relative(destCoreDir, stagedModRsPath);
    const origModRsDir = path.dirname(path.join(coreDir, relFromCore));
    const originalContent = fs.readFileSync(stagedModRsPath, 'utf8');

    const rewritten = originalContent.replace(PATH_ATTR_RE, (fullMatch, literalStr) => {
      let rawTarget;
      try {
        rawTarget = JSON.parse(literalStr);
      } catch {
        throw new Error(`The target '${targetName}' could not parse #[path] literal ${literalStr} in ${relFromCore}.`);
      }
      if (path.isAbsolute(rawTarget) || path.win32.isAbsolute(rawTarget)) {
        throw new Error(`The target '${targetName}' refuses absolute #[path] ${JSON.stringify(rawTarget)} in ${relFromCore}.`);
      }
      const absTarget = path.resolve(origModRsDir, rawTarget);
      if (!fs.existsSync(absTarget)) {
        throw new Error(`The target '${targetName}' could not find Rust user_src file referenced by #[path = ${literalStr}]: ${absTarget}`);
      }
      if (resolvedProjRoot) {
        const realRoot = fs.realpathSync(resolvedProjRoot);
        const realTarget = fs.realpathSync(absTarget);
        if (!isInsideDir(realRoot, realTarget)) {
          throw new Error(
            `The target '${targetName}' refuses #[path = ${literalStr}] resolving outside the project root (${realTarget}).`
          );
        }
      }

      const relFromProj = resolvedProjRoot && isInsideDir(resolvedProjRoot, absTarget)
        ? path.relative(resolvedProjRoot, absTarget)
        : path.join('src', 'user_src_files', path.basename(absTarget));
      let destFile = path.join(resolvedCrateRoot, relFromProj);
      // Avoid overwriting generated crate files (`src/lib.rs`, `src/core/mod.rs`, `src/bin/cli.rs`)
      if (
        fs.existsSync(destFile) &&
        !isInsideDir(path.join(resolvedCrateRoot, 'src', 'user_src_files'), destFile)
      ) {
        const existingBytes = fs.readFileSync(destFile);
        const targetBytes = fs.readFileSync(absTarget);
        if (!existingBytes.equals(targetBytes)) {
          destFile = path.join(resolvedCrateRoot, 'src', 'user_src_files', relFromProj);
        }
      }

      if (path.basename(absTarget) === 'mod.rs') {
        const srcSubDir = path.dirname(absTarget);
        const destSubDir = path.dirname(destFile);
        copyRustTree(srcSubDir, destSubDir);
        for (const rsFile of walkFilesInDir(srcSubDir, '.rs')) {
          copiedPairs.push({
            srcFile: rsFile,
            destFile: path.join(destSubDir, path.relative(srcSubDir, rsFile)),
          });
        }
      } else {
        fs.mkdirSync(path.dirname(destFile), { recursive: true });
        fs.copyFileSync(absTarget, destFile);
        copiedPairs.push({ srcFile: absTarget, destFile });
      }

      const relToStaged = path.relative(path.dirname(stagedModRsPath), destFile).split(path.sep).join('/');
      return `#[path = ${JSON.stringify(relToStaged)}]`;
    });

    if (rewritten !== originalContent) {
      fs.writeFileSync(stagedModRsPath, rewritten, 'utf8');
    }
  }

  // For binary deploy, copy referenced include_str!/include_bytes! assets safely from projectRootDir
  if (copyAssets && resolvedProjRoot) {
    const copiedAssets = new Set();
    for (const { srcFile, destFile } of copiedPairs) {
      const cleaned = stripRustComments(fs.readFileSync(srcFile, 'utf8'));
      INCLUDE_MACRO_RE.lastIndex = 0;
      let match;
      while ((match = INCLUDE_MACRO_RE.exec(cleaned)) !== null) {
        let assetRel;
        try {
          assetRel = JSON.parse(match[1]);
        } catch {
          continue;
        }
        if (path.isAbsolute(assetRel) || path.win32.isAbsolute(assetRel)) continue;
        const absAsset = path.resolve(path.dirname(srcFile), assetRel);
        if (!fs.existsSync(absAsset)) continue;
        if (!isInsideDir(resolvedProjRoot, absAsset)) {
          throw new Error(
            `The target '${targetName}' refuses asset ${JSON.stringify(assetRel)} referenced by ${path.relative(resolvedProjRoot, srcFile)} (outside project root).`
          );
        }
        const relFromProj = path.relative(resolvedProjRoot, absAsset);
        const checked = resolveContainedProjectPath(resolvedProjRoot, relFromProj, {
          targetName,
          fieldName: 'include_str!/include_bytes! asset',
        });
        const destAsset = path.resolve(path.dirname(destFile), assetRel);
        if (!isInsideDir(resolvedCrateRoot, destAsset)) {
          throw new Error(
            `The target '${targetName}' refuses staged asset destination outside crate root: ${assetRel}`
          );
        }
        if (!copiedAssets.has(destAsset)) {
          fs.mkdirSync(path.dirname(destAsset), { recursive: true });
          fs.copyFileSync(checked.fullPath, destAsset);
          copiedAssets.add(destAsset);
        }
      }
    }
  }

  // Final containment assertion: zero #[path] in staged user_src may escape crateRootDir
  for (const rsFile of walkFilesInDir(userSrcDir, '.rs')) {
    const content = fs.readFileSync(rsFile, 'utf8');
    PATH_ATTR_RE.lastIndex = 0;
    let match;
    while ((match = PATH_ATTR_RE.exec(content)) !== null) {
      const target = JSON.parse(match[1]);
      if (path.isAbsolute(target) || path.win32.isAbsolute(target)) {
        throw new Error(`The target '${targetName}' failed containment check: absolute #[path] ${JSON.stringify(target)} in ${rsFile}.`);
      }
      const resolved = path.resolve(path.dirname(rsFile), target);
      if (!isInsideDir(resolvedCrateRoot, resolved)) {
        throw new Error(`The target '${targetName}' failed containment check: #[path] ${JSON.stringify(target)} escapes crate root in ${rsFile}.`);
      }
    }
  }
}

export function stageRustCoreSources(coreFilePath, destCoreDir, { crateRootDir, projectRootDir, copyAssets = false, targetName = 'crates' } = {}) {
  const coreDir = path.dirname(coreFilePath);
  const coreBase = path.basename(coreFilePath);
  const skipRootNames = new Set([coreBase]);
  // If Core is e.g. `src/index.rs` and an unrelated `src/mod.rs` exists, don't let it overwrite `core/mod.rs`.
  if (coreBase !== 'mod.rs') {
    skipRootNames.add('mod.rs');
  }
  copyRustTree(coreDir, destCoreDir, { skipRootNames });
  fs.copyFileSync(coreFilePath, path.join(destCoreDir, 'mod.rs'));
  if (crateRootDir) {
    stageUserSrcPathTargets({ coreFilePath, destCoreDir, crateRootDir, projectRootDir, copyAssets, targetName });
  }
}

/**
 * Rewrite `VERSION` (and `MCP_SERVER_VERSION` if present) and optional library crate identifier
 * in staged `src/bin/cli.rs` so the compiled binary reports the exact published/release version.
 */
export function rewriteStagedCliSource(cliSource, { version, workspaceLibIdent, stagedLibIdent }) {
  let out = cliSource;
  if (stagedLibIdent && workspaceLibIdent && stagedLibIdent !== workspaceLibIdent) {
    const identRe = new RegExp(`\\b${escapeRegExp(workspaceLibIdent)}::`, 'g');
    out = out.replace(identRe, `${stagedLibIdent}::`);
  }
  if (version) {
    out = out.replace(
      /^const VERSION: &str = "(?:[^"\\]|\\.)*";/m,
      `const VERSION: &str = ${JSON.stringify(version)};`
    );
    out = out.replace(
      /^const MCP_SERVER_VERSION: &str = "(?:[^"\\]|\\.)*";/m,
      `const MCP_SERVER_VERSION: &str = ${JSON.stringify(version)};`
    );
  }
  return out;
}

/**
 * Locate the Rust Core source file either from `atom.coreFilePath` or by reading
 * the `#[path = "..."]` attribute from `.workspace/src/lib.rs`.
 */
export function resolveCoreFilePath(atom, workspaceDir) {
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
 * Check whether credentials are available for live `cargo publish`.
 * Precedence:
 *   0. `params.credentials: 'cargo'` -> skip existence check and let Cargo's credential provider
 *      (keychain, 1Password, cargo-credential-*, etc.) resolve the token.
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

  const credentialsMode = target?.params?.credentials;
  if (credentialsMode !== undefined && credentialsMode !== null) {
    const mode = String(credentialsMode).trim().toLowerCase();
    if (mode === 'cargo') {
      return { source: 'cargo-provider', tokenEnvVar, token: null, registry };
    }
    if (mode !== 'auto' && mode !== '') {
      throw new Error(
        `The target '${targetName}' (crates) has invalid params.credentials: ${JSON.stringify(credentialsMode)}. ` +
        `Use 'auto' (default) or 'cargo' (delegate to Cargo's configured credential provider / keychain).`
      );
    }
  }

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
    `sign in once with \`cargo login${registry ? ` --registry ${registry}` : ''}\` (writes ~/.cargo/credentials.toml), ` +
    `or set params.credentials: cargo when using a Cargo credential provider (e.g. keychain). ` +
    `To verify packaging without credentials, set dryRun: true.`
  );
}

/**
 * Build a self-contained crate directory under `.workspace/.out/<crateName>` so `cargo package` /
 * `cargo publish` works cleanly without external `#[path = "../../..."]` references or stray project files.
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
    const checked = resolveContainedProjectPath(projectRootDir, explicitLicenseFile, {
      targetName,
      fieldName: 'licenseFile',
    });
    if (!fs.lstatSync(checked.fullPath).isFile()) {
      throw new Error(`The target '${targetName}' (crates) licenseFile must be a regular file: ${checked.normalized}`);
    }
    detectedLicensePath = checked.fullPath;
  } else {
    detectedLicensePath = findProjectLicenseFile(projectRootDir);
    if (detectedLicensePath && fs.lstatSync(detectedLicensePath).nlink > 1) {
      throw new Error(
        `The target '${targetName}' (crates) refuses hardlinked license file: ${path.basename(detectedLicensePath)}`
      );
    }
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

  // Validate outDir strictly inside .workspace/.out/ before touching filesystem
  const outDir = resolveSafeOutDir(workspaceDir, params.outDir ?? params.out_dir, crateName, targetName, 'crates');

  // Validate explicit params.include entries before wiping outDir
  const resolvedIncludes = [];
  if (Array.isArray(params.include)) {
    for (const rawEntry of params.include) {
      const checked = resolveContainedProjectPath(projectRootDir, rawEntry, {
        targetName,
        fieldName: 'params.include',
      });
      resolvedIncludes.push(checked);
    }
  }

  // Validate the source root README first (before trusting `.workspace/README.md`, which
  // `fnode build` renders by dereferencing the root README) so a symlinked or hardlinked
  // root README can never leak outside content into the published `.crate`.
  const rootReadme = findProjectReadme(projectRootDir);
  let checkedRootReadme = null;
  if (rootReadme) {
    const rootReadmeRel = path.relative(path.resolve(projectRootDir), rootReadme);
    const checked = resolveContainedProjectPath(projectRootDir, rootReadmeRel, {
      targetName,
      fieldName: 'readme',
    });
    if (fs.lstatSync(checked.fullPath).isFile()) {
      checkedRootReadme = checked.fullPath;
    }
  }

  const wsReadme = path.join(workspaceDir, 'README.md');
  let readmeSrc = null;
  if (fs.existsSync(wsReadme) && !fs.lstatSync(wsReadme).isSymbolicLink() && fs.lstatSync(wsReadme).isFile()) {
    readmeSrc = wsReadme;
  } else if (checkedRootReadme) {
    readmeSrc = checkedRootReadme;
  }

  // Clean & create staged crate directory
  if (fs.existsSync(outDir)) {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
  fs.mkdirSync(path.join(outDir, 'src'), { recursive: true });

  // Stage Core + sibling submodules into src/core/mod.rs (+ sibling .rs files/dirs)
  stageRustCoreSources(coreFilePath, path.join(outDir, 'src', 'core'), {
    crateRootDir: outDir,
    projectRootDir,
    copyAssets: false,
    targetName,
  });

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
    stageRustBinDir({
      workspaceDir,
      destBinDir: path.join(outDir, 'src', 'bin'),
      rewriteCli: (raw) => rewriteStagedCliSource(raw, {
        version,
        workspaceLibIdent,
        stagedLibIdent,
      }),
    });
  }

  // Allowlist of packaged files for Cargo.toml `include`
  const includeList = ['Cargo.toml', 'src/**'];

  // Copy README.md when available
  let hasReadme = false;
  if (readmeSrc) {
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

  // Safely copy any explicit extra files/directories listed in params.include
  for (const { normalized, fullPath } of resolvedIncludes) {
    const destPath = path.join(outDir, normalized);
    const { isDir } = copyIncludedPathSafe(fullPath, destPath, { projectRootDir, targetName });
    const pattern = isDir ? `${normalized}/**` : normalized;
    if (!includeList.includes(pattern)) includeList.push(pattern);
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

  // What include:, the licence and the readme may come from: never guessed.
  const projectRootDir = context?.project?.projectDir || projectRootOf(projectDir);
  if (!projectRootDir) throw new Error(`The crates target cannot tell which project ${projectDir} belongs to.`);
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
  const listArgs = ['package', '--list', '--allow-dirty', '--target-dir', sharedTargetDir];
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

  const crateFileName = `${staged.crateName}-${staged.version}.crate`;
  const locateBuiltCrate = () => {
    const candidates = [
      path.join(sharedTargetDir, 'package', crateFileName),
      path.join(staged.outDir, 'target', 'package', crateFileName),
    ];
    return candidates.find(p => fs.existsSync(p)) || null;
  };

  if (dryRun) {
    // 1. Assemble and verify the `.crate` archive with `cargo package` (guaranteed to emit
    //    `<target-dir>/package/<name>-<version>.crate` across all Cargo versions, including
    //    Cargo 1.95+/1.100 where `cargo publish --dry-run` no longer keeps the `.crate` file).
    const pkgArgs = ['package', '--allow-dirty', '--target-dir', sharedTargetDir];
    if (noVerify) pkgArgs.push('--no-verify');
    if (registry) pkgArgs.push('--registry', registry);
    const pkgRes = await runCargo(pkgArgs, {
      cwd: staged.outDir,
      env: cargoEnv,
      streamStderr: true,
    });
    if (pkgRes.code !== 0) {
      const detail = (pkgRes.stderr || pkgRes.stdout || '').trim();
      throw new Error(
        `cargo package failed for '${staged.crateName}' (exit ${pkgRes.code})${detail ? `:\n${detail}` : '.'}`
      );
    }

    const builtCratePath = locateBuiltCrate();
    if (!builtCratePath) {
      throw new Error(
        `cargo package succeeded for '${staged.crateName}' but produced no archive '${crateFileName}' under ${path.join(sharedTargetDir, 'package')}.`
      );
    }

    const crateArchivePath = path.join(staged.outDir, crateFileName);
    fs.copyFileSync(builtCratePath, crateArchivePath);
    const crateArchiveSize = fs.statSync(crateArchivePath).size;

    // 2. Run `cargo publish --dry-run --no-verify` for Cargo's publish-specific metadata/registry checks
    //    (skipping a redundant second compile since `cargo package` already verified the crate).
    const pubDryArgs = ['publish', '--dry-run', '--no-verify', '--allow-dirty', '--target-dir', sharedTargetDir];
    if (registry) pubDryArgs.push('--registry', registry);
    const pubDryRes = await runCargo(pubDryArgs, {
      cwd: staged.outDir,
      env: cargoEnv,
      streamStderr: true,
    });
    if (pubDryRes.code !== 0) {
      const detail = (pubDryRes.stderr || pubDryRes.stdout || '').trim();
      throw new Error(
        `cargo publish --dry-run failed for '${staged.crateName}' (exit ${pubDryRes.code})${detail ? `:\n${detail}` : '.'}`
      );
    }

    const fileLines = packagedFiles.map(f => `  - ${f}`).join('\n');
    console.log(
      `Dry run: crate ${staged.crateName} ${staged.version} verified (${registry ? `registry ${registry}` : 'crates.io'}).` +
      `\n  Archive: ${crateArchivePath} (${crateArchiveSize} bytes)` +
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

  const publishArgs = ['publish', '--allow-dirty', '--target-dir', sharedTargetDir];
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
      `cargo publish failed for '${staged.crateName}' (exit ${pubRes.code})${detail ? `:\n${detail}` : '.'}`
    );
  }

  const builtCratePath = locateBuiltCrate();
  let crateArchivePath = null;
  let crateArchiveSize = null;
  if (builtCratePath) {
    crateArchivePath = path.join(staged.outDir, crateFileName);
    fs.copyFileSync(builtCratePath, crateArchivePath);
    crateArchiveSize = fs.statSync(crateArchivePath).size;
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
