/**
 * Self-contained Rust box crate stager shared by `type: binary` (and `type: image`).
 * Works for both Rust nodes and Rust flows:
 * - Nodes: stages Core sources (+ sibling submodules + `include_str!`/`include_bytes!` assets),
 *   strips `#[path = "..."]` on `pub mod core;` in `src/lib.rs`, and copies `src/bin/`.
 * - Flows: copies workspace `src/` (including `flow_core.rs`, `flow_engine.rs`, `flows/`, `bin/`,
 *   `user_src/`), pulls every `#[path = "..."]` target from `src/user_src/` inside the crate
 *   (plus any relative `include_str!`/`include_bytes!` assets beside them), and copies
 *   `.page/dist/app/esm` when present so `cli_support/app_assets.rs` compiles unchanged.
 * - Updates only `[package].version` in `Cargo.toml` (the single home read by
 *   `env!("CARGO_PKG_VERSION")`), stages any local `path = "..."` crate dependencies, and
 *   copies `Cargo.lock` when present.
 */
import fs from 'node:fs';
import path from 'node:path';
import { stageRustBinDir } from '../runtimes/rust/api/stage-bin.js';
import { projectRootOf } from '../../utils/workspace.js';
import {
  isBlockedSecretName,
  resolveCoreFilePath,
  stageRustCoreSources,
} from './crates/index.js';

const PATH_ATTR_RE = /#\[path\s*=\s*("(?:[^"\\]|\\.)*")\]/g;
const INCLUDE_ASSET_RE = /\b(include_str|include_bytes)!\(\s*("(?:[^"\\]|\\.)*")\s*\)/g;

function isInsideDir(rootDir, targetPath) {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isCargoTargetDir(parentDir, entryName) {
  return entryName === 'target' && fs.existsSync(path.join(parentDir, 'Cargo.toml'));
}

function assertSafeProjectAsset(filePath, { projectRootDir, targetName, label }) {
  const resolvedRoot = path.resolve(projectRootDir);
  const resolvedFile = path.resolve(filePath);
  if (!fs.existsSync(resolvedFile)) {
    throw new Error(`The target '${targetName}' could not find ${label}: ${resolvedFile}`);
  }
  const rel = path.relative(resolvedRoot, resolvedFile);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`The target '${targetName}' refuses ${label} resolving outside project root: ${resolvedFile}`);
  }
  const segments = rel.split(path.sep);
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const parent = path.join(resolvedRoot, ...segments.slice(0, i));
    if (isBlockedSecretName(seg) || seg === 'node_modules' || isCargoTargetDir(parent, seg)) {
      throw new Error(`The target '${targetName}' refuses dotfile, secret, or build-artifact ${label}: ${rel}`);
    }
  }
  let cur = resolvedRoot;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    if (fs.lstatSync(cur).isSymbolicLink()) {
      throw new Error(`The target '${targetName}' refuses symlink in ${label}: ${path.relative(resolvedRoot, cur)}`);
    }
  }
  const realRoot = fs.realpathSync(resolvedRoot);
  const realFile = fs.realpathSync(resolvedFile);
  if (!isInsideDir(realRoot, realFile)) {
    throw new Error(`The target '${targetName}' refuses ${label} resolving outside project root: ${rel}`);
  }
}

function copyTreeFiltered(srcDir, destDir, { skipSymlinks = true, skipBlocked = true, extFilter = null } = {}) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (skipSymlinks && entry.isSymbolicLink()) continue;
    if (skipBlocked && (isBlockedSecretName(entry.name) || entry.name === 'node_modules' || isCargoTargetDir(srcDir, entry.name))) {
      continue;
    }
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyTreeFiltered(srcPath, destPath, { skipSymlinks, skipBlocked, extFilter });
    } else if (entry.isFile() && (!extFilter || entry.name.endsWith(extFilter))) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function walkRsFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const walk = (cur) => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.rs')) out.push(full);
    }
  };
  walk(dir);
  return out;
}

/**
 * Copy relative `include_str!("...")` / `include_bytes!("...")` targets referenced by
 * `stagedFilePath`, resolving against `origFilePath`'s directory and keeping files inside
 * `crateRootDir`. Returns any newly copied `{ staged, orig }` `.rs` pairs if encountered.
 */
function stageIncludeAssetsForFile({ stagedFilePath, origFilePath, crateRootDir, projectRootDir, targetName }) {
  const content = fs.readFileSync(stagedFilePath, 'utf8');
  const origDir = path.dirname(origFilePath);
  const stagedDir = path.dirname(stagedFilePath);
  const resolvedCrate = path.resolve(crateRootDir);

  let changed = false;
  const rewritten = content.replace(INCLUDE_ASSET_RE, (full, macroName, literalStr) => {
    let rawRel;
    try {
      rawRel = JSON.parse(literalStr);
    } catch {
      return full;
    }
    if (!rawRel || path.isAbsolute(rawRel) || path.win32.isAbsolute(rawRel)) {
      return full;
    }
    const alreadyStaged = path.resolve(stagedDir, rawRel);
    if (isInsideDir(resolvedCrate, alreadyStaged) && fs.existsSync(alreadyStaged)) {
      return full;
    }
    const origAsset = path.resolve(origDir, rawRel);
    if (!fs.existsSync(origAsset)) {
      return full;
    }
    assertSafeProjectAsset(origAsset, {
      projectRootDir,
      targetName,
      label: `${macroName}!(${literalStr})`,
    });
    const relFromProj = path.relative(path.resolve(projectRootDir), origAsset);
    let destAsset = path.resolve(stagedDir, rawRel);
    if (!isInsideDir(resolvedCrate, destAsset)) {
      destAsset = path.join(resolvedCrate, relFromProj);
    }
    fs.mkdirSync(path.dirname(destAsset), { recursive: true });
    fs.copyFileSync(origAsset, destAsset);
    const nextRel = path.relative(stagedDir, destAsset).split(path.sep).join('/');
    if (nextRel !== rawRel) {
      changed = true;
      return `${macroName}!(${JSON.stringify(nextRel)})`;
    }
    return full;
  });

  if (changed) {
    fs.writeFileSync(stagedFilePath, rewritten, 'utf8');
  }
}

/**
 * Copy a Rust source tree preserving sibling `.rs` files and returning `{ staged, orig }` pairs
 * so `include_str!`/`include_bytes!` assets can be staged right after.
 */
function copyRustTreeTracked(srcDir, destDir, tracked, { skipRootNames = new Set() } = {}) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (
      entry.isSymbolicLink() ||
      entry.name.startsWith('.') ||
      isCargoTargetDir(srcDir, entry.name) ||
      entry.name === 'node_modules' ||
      skipRootNames.has(entry.name)
    ) {
      continue;
    }
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyRustTreeTracked(srcPath, destPath, tracked);
    } else if (entry.isFile() && entry.name.endsWith('.rs')) {
      fs.copyFileSync(srcPath, destPath);
      tracked.push({ staged: destPath, orig: srcPath });
    }
  }
}

/**
 * Stage `#[path = "..."]` targets referenced by a flow's `src/user_src/** /mod.rs` files
 * inside `crateDir`, keeping every file strictly inside `crateDir`, and tracking every
 * copied `.rs` file so sibling `include_str!`/`include_bytes!` calls resolve too.
 */
function stageFlowUserSrcTargets({ workspaceDir, crateDir, projectRootDir, targetName }) {
  const wsUserSrc = path.join(workspaceDir, 'src', 'user_src');
  const stagedUserSrc = path.join(crateDir, 'src', 'user_src');
  if (!fs.existsSync(wsUserSrc) || !fs.existsSync(stagedUserSrc)) return [];

  const resolvedCrate = path.resolve(crateDir);
  const resolvedProj = path.resolve(projectRootDir);
  const tracked = [];

  const modFiles = walkRsFiles(stagedUserSrc).filter((f) => path.basename(f) === 'mod.rs');
  for (const stagedMod of modFiles) {
    const relFromUserSrc = path.relative(stagedUserSrc, stagedMod);
    const origModDir = path.dirname(path.join(wsUserSrc, relFromUserSrc));
    const originalContent = fs.readFileSync(stagedMod, 'utf8');

    const rewritten = originalContent.replace(PATH_ATTR_RE, (_full, literalStr) => {
      let rawTarget;
      try {
        rawTarget = JSON.parse(literalStr);
      } catch {
        throw new Error(`The target '${targetName}' could not parse #[path] literal ${literalStr} in ${relFromUserSrc}.`);
      }
      if (path.isAbsolute(rawTarget) || path.win32.isAbsolute(rawTarget)) {
        throw new Error(`The target '${targetName}' refuses absolute #[path] ${JSON.stringify(rawTarget)} in ${relFromUserSrc}.`);
      }
      const absTarget = path.resolve(origModDir, rawTarget);
      if (!fs.existsSync(absTarget)) {
        throw new Error(`The target '${targetName}' could not find Rust user_src file referenced by #[path = ${literalStr}]: ${absTarget}`);
      }
      if (!isInsideDir(fs.realpathSync(resolvedProj), fs.realpathSync(absTarget))) {
        throw new Error(`The target '${targetName}' refuses #[path = ${literalStr}] resolving outside the project root.`);
      }

      const relFromProj = isInsideDir(resolvedProj, absTarget)
        ? path.relative(resolvedProj, absTarget)
        : path.join('src', 'user_src_files', path.basename(absTarget));
      let destFile = path.join(resolvedCrate, relFromProj);
      if (
        fs.existsSync(destFile) &&
        !isInsideDir(path.join(resolvedCrate, 'src', 'user_src_files'), destFile) &&
        !fs.readFileSync(destFile).equals(fs.readFileSync(absTarget))
      ) {
        destFile = path.join(resolvedCrate, 'src', 'user_src_files', relFromProj);
      }

      if (path.basename(absTarget) === 'mod.rs') {
        copyRustTreeTracked(path.dirname(absTarget), path.dirname(destFile), tracked);
      } else {
        fs.mkdirSync(path.dirname(destFile), { recursive: true });
        fs.copyFileSync(absTarget, destFile);
        tracked.push({ staged: destFile, orig: absTarget });
      }
      const nextRel = path.relative(path.dirname(stagedMod), destFile).split(path.sep).join('/');
      return `#[path = ${JSON.stringify(nextRel)}]`;
    });

    if (rewritten !== originalContent) {
      fs.writeFileSync(stagedMod, rewritten, 'utf8');
    }
  }

  for (const rsFile of walkRsFiles(stagedUserSrc)) {
    const content = fs.readFileSync(rsFile, 'utf8');
    PATH_ATTR_RE.lastIndex = 0;
    let match;
    while ((match = PATH_ATTR_RE.exec(content)) !== null) {
      const target = JSON.parse(match[1]);
      if (
        path.isAbsolute(target) ||
        path.win32.isAbsolute(target) ||
        !isInsideDir(resolvedCrate, path.resolve(path.dirname(rsFile), target))
      ) {
        throw new Error(`The target '${targetName}' failed containment check: #[path] ${JSON.stringify(target)} escapes crate root in ${rsFile}.`);
      }
    }
  }

  return tracked;
}

/**
 * Rewrite only `[package].version` in `Cargo.toml` and stage any local `path = "..."`
 * dependencies pointing outside `workspaceDir` into `<crateDir>/.deps/<name>`.
 */
function stageCargoToml({ workspaceDir, crateDir, projectRootDir, version, targetName }) {
  const wsCargoPath = path.join(workspaceDir, 'Cargo.toml');
  const rawToml = fs.readFileSync(wsCargoPath, 'utf8');
  const resolvedWs = path.resolve(workspaceDir);
  const resolvedProj = path.resolve(projectRootDir);
  const lines = rawToml.split(/\r?\n/);

  let section = '';
  let updatedVersion = false;
  let depSeq = 0;
  const out = [];

  for (const line of lines) {
    const secMatch = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (secMatch) {
      section = secMatch[1].trim();
      out.push(line);
      continue;
    }

    if (section === 'package' && /^\s*version\s*=\s*"(?:[^"\\]|\\.)*"/.test(line) && !updatedVersion) {
      out.push(`version = ${JSON.stringify(version)}`);
      updatedVersion = true;
      continue;
    }

    if (section.endsWith('dependencies') && /\bpath\s*=\s*"(?:[^"\\]|\\.)*"/.test(line)) {
      const rewrittenLine = line.replace(/\bpath\s*=\s*("(?:[^"\\]|\\.)*")/, (full, lit) => {
        let rawPath;
        try {
          rawPath = JSON.parse(lit);
        } catch {
          return full;
        }
        const absDep = path.resolve(resolvedWs, rawPath);
        if (!fs.existsSync(absDep)) return full;
        if (isInsideDir(resolvedWs, absDep)) return full;
        if (!isInsideDir(fs.realpathSync(resolvedProj), fs.realpathSync(absDep))) {
          throw new Error(`The target '${targetName}' refuses path dependency resolving outside project root: ${rawPath}`);
        }
        const safeName = `${path.basename(absDep).replace(/[^a-zA-Z0-9_-]/g, '_')}-${depSeq++}`;
        const destDep = path.join(crateDir, '.deps', safeName);
        copyTreeFiltered(absDep, destDep, { skipSymlinks: true, skipBlocked: true });
        return `path = ${JSON.stringify(`.deps/${safeName}`)}`;
      });
      out.push(rewrittenLine);
      continue;
    }

    out.push(line);
  }

  fs.writeFileSync(path.join(crateDir, 'Cargo.toml'), `${out.join('\n')}`, 'utf8');

  const wsLock = path.join(workspaceDir, 'Cargo.lock');
  if (fs.existsSync(wsLock)) {
    fs.copyFileSync(wsLock, path.join(crateDir, 'Cargo.lock'));
  }
}

/**
 * Stage a self-contained Rust crate (for either a node or a flow) into `crateDir` with
 * `version` written into `[package].version` in `Cargo.toml`.
 * Returns `{ isFlow, crateDir }`.
 */
export function stageRustBoxCrate({ atom, workspaceDir, crateDir, version, targetName = 'binary' }) {
  const wsSrcDir = path.join(workspaceDir, 'src');
  const wsLibRsPath = path.join(wsSrcDir, 'lib.rs');
  const wsCliRsPath = path.join(wsSrcDir, 'bin', 'cli.rs');
  if (!fs.existsSync(wsLibRsPath) || !fs.existsSync(wsCliRsPath)) {
    throw new Error(
      `The target '${targetName}' could not find built Rust workspace sources under ${wsSrcDir}. Run fnode/fnet build first.`
    );
  }
  const projectRootDir = projectRootOf(workspaceDir) || workspaceDir;
  const isFlow = fs.existsSync(path.join(wsSrcDir, 'flow_core.rs'));

  fs.mkdirSync(path.join(crateDir, 'src', 'bin'), { recursive: true });

  if (isFlow) {
    // Generated workspace src/ is ours: copy without name filtering (symlinks still skipped).
    copyTreeFiltered(wsSrcDir, path.join(crateDir, 'src'), { skipSymlinks: true, skipBlocked: false });
    // Stage user_src #[path] targets inside crateDir and track original file locations
    const trackedUserFiles = stageFlowUserSrcTargets({ workspaceDir, crateDir, projectRootDir, targetName });
    for (const pair of trackedUserFiles) {
      stageIncludeAssetsForFile({
        stagedFilePath: pair.staged,
        origFilePath: pair.orig,
        crateRootDir: crateDir,
        projectRootDir,
        targetName,
      });
    }
    // Copy embedded page assets if built with features.cli.app.enabled: true
    const wsPageEsm = path.join(workspaceDir, '.page', 'dist', 'app', 'esm');
    if (fs.existsSync(wsPageEsm)) {
      const destPageEsm = path.join(crateDir, '.page', 'dist', 'app', 'esm');
      copyTreeFiltered(wsPageEsm, destPageEsm, { skipSymlinks: true, skipBlocked: false });
    }
  } else {
    const coreFilePath = resolveCoreFilePath(atom, workspaceDir);
    if (!coreFilePath || !fs.existsSync(coreFilePath)) {
      throw new Error(`The target '${targetName}' could not locate the Rust Core source file.`);
    }
    stageRustCoreSources(coreFilePath, path.join(crateDir, 'src', 'core'), {
      crateRootDir: crateDir,
      projectRootDir,
      targetName,
    });

    // Track original paths for Core + siblings so include_str!/include_bytes! resolve cleanly.
    const coreDir = path.dirname(coreFilePath);
    const coreBase = path.basename(coreFilePath);
    const stagedCoreDir = path.join(crateDir, 'src', 'core');
    stageIncludeAssetsForFile({
      stagedFilePath: path.join(stagedCoreDir, 'mod.rs'),
      origFilePath: coreFilePath,
      crateRootDir: crateDir,
      projectRootDir,
      targetName,
    });
    for (const stagedRs of walkRsFiles(stagedCoreDir)) {
      const rel = path.relative(stagedCoreDir, stagedRs);
      if (rel === 'mod.rs') continue;
      if (rel === coreBase) continue;
      const origRs = path.join(coreDir, rel);
      if (fs.existsSync(origRs)) {
        stageIncludeAssetsForFile({
          stagedFilePath: stagedRs,
          origFilePath: origRs,
          crateRootDir: crateDir,
          projectRootDir,
          targetName,
        });
      }
    }

    const wsLibRs = fs.readFileSync(wsLibRsPath, 'utf8');
    const stagedLibRs = wsLibRs.replace(
      /^#\[path\s*=\s*"(?:[^"\\]|\\.)*"\]\r?\n(pub\s+mod\s+core;)/m,
      '$1'
    );
    fs.writeFileSync(path.join(crateDir, 'src', 'lib.rs'), stagedLibRs, 'utf8');
    stageRustBinDir({ workspaceDir, destBinDir: path.join(crateDir, 'src', 'bin') });
  }

  stageCargoToml({ workspaceDir, crateDir, projectRootDir, version, targetName });
  return { isFlow, crateDir };
}
