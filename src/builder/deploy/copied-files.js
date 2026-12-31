/**
 * Shared safe `features.copy` validation, symlink dereferencing, and staging helper
 * used by `features.cli.app` builds and `type: binary`, `type: gcs`, and `type: image`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { findSources } from '../common/copy-targets.js';

export function listFilesRecursive(dir, baseDir = dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full, baseDir));
    else if (entry.isFile()) out.push(path.relative(baseDir, full).split(path.sep).join('/'));
  }
  return out;
}

export function isInsideOrSame(rootDir, targetPath) {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export function isBlockedCopiedFolderEntry(name) {
  const lower = String(name || '').toLowerCase();
  if (lower === '.env' || lower === '.npmrc' || lower === '.git') return true;
  if (lower.startsWith('.env.') && lower !== '.env.example') return true;
  if (lower.endsWith('.fnet')) return true;
  return false;
}

function errorPrefix({ subject, targetName, targetType = 'binary' }) {
  return subject ? `${subject}` : `The target '${targetName}' (${targetType})`;
}

export function copyEntryDereferenced(
  srcPath,
  destPath,
  {
    projectRealRoot,
    workspaceDir,
    targetName,
    targetType = 'binary',
    subject = null,
    displayPath,
    without = [],
    activeDirs = new Set(),
    insideCopiedFolder = false,
    write = true,
  }
) {
  const prefix = errorPrefix({ subject, targetName, targetType });
  if (insideCopiedFolder && isBlockedCopiedFolderEntry(path.basename(srcPath))) {
    throw new Error(
      `${prefix} refuses '${displayPath}' inside a copied folder or wildcard match ` +
      `because it may contain secrets or repository metadata. Exclude it with a '!' pattern ` +
      `in features.copy (for example '!${displayPath}') or list the file directly in src if you intend to ship it.`
    );
  }
  let lstat;
  try {
    lstat = fs.lstatSync(srcPath);
  } catch {
    throw new Error(`${prefix} could not read copied path '${displayPath}'.`);
  }
  let resolved;
  if (lstat.isSymbolicLink()) {
    try {
      resolved = fs.realpathSync(srcPath);
    } catch {
      throw new Error(`${prefix} refuses dangling symlink '${displayPath}' in features.copy.`);
    }
    if (!isInsideOrSame(projectRealRoot, resolved)) {
      throw new Error(
        `${prefix} refuses symlink '${displayPath}' in features.copy because it points outside the project root.`
      );
    }
  } else {
    resolved = fs.realpathSync(srcPath);
    if (!isInsideOrSame(projectRealRoot, resolved)) {
      throw new Error(
        `${prefix} refuses copied path '${displayPath}' because it resolves outside the project root.`
      );
    }
  }
  if (insideCopiedFolder && isBlockedCopiedFolderEntry(path.basename(resolved))) {
    throw new Error(
      `${prefix} refuses '${displayPath}' inside a copied folder or wildcard match ` +
      `because it may contain secrets or repository metadata. Exclude it with a '!' pattern ` +
      `in features.copy (for example '!${displayPath}') or list the file directly in src if you intend to ship it.`
    );
  }

  const stat = fs.statSync(resolved);
  if (stat.isFile()) {
    if (write) {
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.copyFileSync(resolved, destPath);
    }
    return;
  }
  if (stat.isDirectory()) {
    if (activeDirs.has(resolved)) {
      throw new Error(
        `${prefix} refuses symlink cycle '${displayPath}' in features.copy because it points to an ancestor folder.`
      );
    }
    activeDirs.add(resolved);
    try {
      if (write) fs.mkdirSync(destPath, { recursive: true });
      for (const entry of fs.readdirSync(resolved)) {
        const childSrc = path.join(srcPath, entry);
        const childWsRel = path.relative(workspaceDir, childSrc).split(path.sep).join('/');
        if (without.some((glob) => glob.match(childWsRel) || glob.match(`./${childWsRel}`))) continue;
        copyEntryDereferenced(childSrc, path.join(destPath, entry), {
          projectRealRoot,
          workspaceDir,
          targetName,
          targetType,
          subject,
          displayPath: `${displayPath}/${entry}`,
          without,
          activeDirs,
          insideCopiedFolder: true,
          write,
        });
      }
    } finally {
      activeDirs.delete(resolved);
    }
  }
}

/**
 * Recursively copy an already-built directory tree (such as `.page/dist/app`),
 * dereferencing symlinks that stay inside `projectRootDir` and refusing dangling,
 * out-of-project, or cyclic symlinks by path.
 */
export function copyTreeDereferenced(
  srcDir,
  destDir,
  {
    projectRootDir,
    workspaceDir = srcDir,
    targetName,
    targetType = 'binary',
    subject = null,
    insideCopiedFolder = false,
  }
) {
  const projectRealRoot = fs.realpathSync(projectRootDir);
  const activeDirs = new Set();
  const realSrcDir = fs.realpathSync(srcDir);
  activeDirs.add(realSrcDir);
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir)) {
    const childSrc = path.join(srcDir, entry);
    const displayPath = path.relative(projectRootDir, childSrc).split(path.sep).join('/') || entry;
    copyEntryDereferenced(childSrc, path.join(destDir, entry), {
      projectRealRoot,
      workspaceDir,
      targetName,
      targetType,
      subject,
      displayPath,
      activeDirs,
      insideCopiedFolder,
      write: true,
    });
  }
}

/**
 * Check (and when `write: true`, stage) `features.copy` files safely:
 * - Refuses any `dest` escaping `destDir` (`../...` or absolute path), naming it.
 * - Dereferences symlinks pointing inside the project root into real files/dirs.
 * - Refuses dangling, out-of-project, and ancestor-cycle symlinks, naming the path.
 * - Refuses `.env`, `.env.*` (except `.env.example`), `*.fnet`, `.npmrc`, and `.git` inside
 *   copied folders or wildcard matches (unless excluded with `!`), naming the path.
 * - When `archiveBinName` is provided, refuses any top-level entry colliding case-insensitively
 *   with the program name (and `<name>.exe`), naming the file.
 */
export async function stageCopiedFiles({
  copyTargetsList,
  workspaceDir,
  projectRootDir,
  destDir,
  archiveBinName = null,
  targetName,
  targetType = 'binary',
  subject = null,
  write = true,
  warn = console.warn,
}) {
  if (!Array.isArray(copyTargetsList) || copyTargetsList.length === 0) return [];
  const prefix = errorPrefix({ subject, targetName, targetType });
  if (write) fs.mkdirSync(destDir, { recursive: true });
  const projectRealRoot = fs.realpathSync(projectRootDir);
  const blockedTopNames = archiveBinName
    ? new Set([
        archiveBinName.toLowerCase(),
        `${archiveBinName}.exe`.toLowerCase(),
      ])
    : new Set();

  for (const copyTarget of copyTargetsList) {
    const all = [].concat(copyTarget.src ?? []).map(String);
    const sources = all.filter((pattern) => !pattern.startsWith('!'));
    const without = all
      .filter((pattern) => pattern.startsWith('!'))
      .map((pattern) => new Bun.Glob(pattern.slice(1)));
    const dests = [].concat(copyTarget.dest ?? []).map(String);
    const dot = copyTarget.dot === true;

    for (const rawDest of dests) {
      if (path.isAbsolute(rawDest) || path.win32.isAbsolute(rawDest)) {
        throw new Error(
          `${prefix} refuses absolute features.copy dest '${rawDest}': it must stay inside the archive.`
        );
      }
      const resolvedDest = path.resolve(destDir, rawDest);
      if (!isInsideOrSame(destDir, resolvedDest)) {
        throw new Error(
          `${prefix} refuses features.copy dest '${rawDest}': it leaves the archive folder.`
        );
      }
    }

    for (const pattern of sources) {
      const found = await findSources(pattern, dot, workspaceDir, { includeDangling: true });
      if (found.length === 0 && write) warn(`Warning: copy: nothing is at ${pattern}`);
      for (const from of found) {
        if (without.some((glob) => glob.match(from))) continue;
        const absFrom = path.resolve(workspaceDir, from);
        const displayPath = path.relative(projectRootDir, absFrom).split(path.sep).join('/') || from;
        for (const rawDest of dests) {
          const leafName = typeof copyTarget.rename === 'string' ? copyTarget.rename : path.basename(from);
          const to = path.resolve(destDir, rawDest, leafName);
          if (!isInsideOrSame(destDir, to)) {
            throw new Error(
              `${prefix} refuses features.copy destination '${rawDest}/${leafName}': it leaves the archive folder.`
            );
          }
          const relFromDest = path.relative(destDir, to);
          const topName = relFromDest.split(path.sep)[0];
          if (topName && blockedTopNames.has(topName.toLowerCase()) && relFromDest.split(path.sep).length === 1) {
            throw new Error(
              `${prefix} refuses copied file '${displayPath}' because '${topName}' collides with the program's own name '${archiveBinName}'.`
            );
          }
          copyEntryDereferenced(absFrom, to, {
            projectRealRoot,
            workspaceDir,
            targetName,
            targetType,
            subject,
            displayPath,
            without,
            insideCopiedFolder: from !== pattern,
            write,
          });
        }
      }
    }
  }

  return write ? listFilesRecursive(destDir) : [];
}
