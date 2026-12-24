/**
 * Where a project's workspace is, and how to get from one to the other.
 *
 * The workspace is the project's workbench: the project itself with its Core and its Layers, where
 * every tool runs (fnetai/cli#499). This is the one place that knows its name, its marker file,
 * and how deep it lies below the project. Everything else asks here, so that the layout can change
 * in one place (fnetai/cli#484).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import fnetListFiles from '@fnet/list-files';
import { detectProjectType, resolveProjectFile } from './project-file.js';

export const WORKSPACE = '.workspace';
export const WORKSPACE_MARKER = '.fnet-workspace.json';
export const WORKSPACE_MARKER_VERSION = 1;
export const WORKSPACE_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;
const RUNTIME_NAMES = new Set(['bun', 'rust']);
const FLAT_TRASH_RE = /^\.old-\d+-\d+-(.+)$/;
let cleanSeq = 0;

function isBusyFsError(err) {
  return err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES' || err?.code === 'ENOTEMPTY';
}

function hasInFlightMarker(dirPath) {
  try {
    return fs.readdirSync(dirPath).some((n) => n.startsWith(`${WORKSPACE_MARKER}.`) && n.endsWith('.tmp'));
  } catch {
    return false;
  }
}

/**
 * Clean legacy flat 1.72.0 (or pre-nesting 3b) entries directly inside `<projectRoot>/.workspace/`.
 *
 * - Never removes `.workspace` itself (works safely when `.workspace` is a symlink/junction).
 * - Always keeps `.workspace/.bin/` and names it when flat entries are cleaned.
 * - Never removes child folders that hold a valid workspace marker (or are `targetName` / in-flight).
 * - Leaves unrecognized user files/folders untouched and names them.
 * - Safe under concurrent first builds via atomic rename to `.old-<pid>-<seq>-<name>` (no lock file,
 *   no PID check, no waiting). Busy entries (e.g. open handles on Windows) are reported and retried
 *   on the next build.
 */
export function cleanFlatWorkspace(projectRoot, { targetName, runtime, warn = console.warn, info = console.log } = {}) {
  const umbrella = workspaceUmbrellaOf(projectRoot);
  if (!fs.existsSync(umbrella)) {
    return { cleaned: false, removed: [], busy: [], keptBin: false, unrecognized: [] };
  }
  let entries;
  try {
    entries = fs.readdirSync(umbrella, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { cleaned: false, removed: [], busy: [], keptBin: false, unrecognized: [] };
    }
    throw err;
  }
  let hasBin = false;
  const toRemove = [];
  const leftovers = [];
  const unrecognized = [];
  for (const entry of entries) {
    if (entry.name === '.bin') {
      hasBin = true;
      continue;
    }
    const trashMatch = FLAT_TRASH_RE.exec(entry.name);
    if (trashMatch) {
      leftovers.push({ name: trashMatch[1], path: path.join(umbrella, entry.name) });
      continue;
    }
    const entryPath = path.join(umbrella, entry.name);
    let stat;
    try {
      stat = fs.lstatSync(entryPath);
    } catch (err) {
      if (err?.code === 'ENOENT') continue;
      throw err;
    }
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      if (entry.name === targetName || readWorkspaceMarker(entryPath).status === 'valid' || hasInFlightMarker(entryPath)) {
        continue;
      }
    }
    if (FLAT_WORKSPACE_ENTRIES.has(entry.name)) {
      toRemove.push({ name: entry.name, path: entryPath });
    } else {
      unrecognized.push(entry.name);
    }
  }
  if (toRemove.length === 0 && leftovers.length === 0) {
    return { cleaned: false, removed: [], busy: [], keptBin: hasBin, unrecognized: unrecognized.sort() };
  }

  const removed = [];
  const carriedOver = [];
  const busy = [];

  // Carry over .cache and Cargo.lock (on Rust) into the replacement workspace
  // BEFORE cleaning old flat entries, and only when the destination has none yet.
  // bun.lock/bun.lockb are intentionally dropped on every Bun build (matching 1.72.0)
  // so patch updates inside the cached range arrive automatically.
  const carryNames = new Set(['.cache']);
  if (runtime === 'rust') {
    carryNames.add('Cargo.lock');
  }
  const remainingToRemove = [];
  if (targetName && toRemove.length > 0) {
    const targetDir = path.join(umbrella, targetName);
    for (const item of toRemove) {
      if (!carryNames.has(item.name)) {
        remainingToRemove.push(item);
        continue;
      }
      const destPath = path.join(targetDir, item.name);
      let destExists = false;
      try {
        fs.lstatSync(destPath);
        destExists = true;
      } catch (err) {
        if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') throw err;
      }
      if (destExists) {
        remainingToRemove.push(item);
        continue;
      }
      try {
        fs.mkdirSync(targetDir, { recursive: true });
        fs.renameSync(item.path, destPath);
        carriedOver.push(item.name);
      } catch (err) {
        if (err?.code === 'ENOENT') continue;
        if (err?.code === 'EEXIST' || err?.code === 'ENOTEMPTY') {
          let raced = false;
          try {
            fs.lstatSync(destPath);
            raced = true;
          } catch {}
          if (raced) continue;
        }
        if (isBusyFsError(err)) {
          busy.push(item.name);
          continue;
        }
        throw err;
      }
    }
  } else {
    remainingToRemove.push(...toRemove);
  }

  for (const item of leftovers) {
    try {
      fs.rmSync(item.path, { recursive: true, force: true });
      removed.push(item.name);
    } catch (err) {
      if (err?.code === 'ENOENT') continue;
      if (isBusyFsError(err)) {
        busy.push(item.name);
        continue;
      }
      throw err;
    }
  }

  for (const item of remainingToRemove) {
    const trashPath = path.join(umbrella, `.old-${process.pid}-${cleanSeq++}-${item.name}`);
    let moved = false;
    try {
      fs.renameSync(item.path, trashPath);
      moved = true;
    } catch (err) {
      if (err?.code === 'ENOENT') continue;
      if (isBusyFsError(err)) {
        busy.push(item.name);
        continue;
      }
      throw err;
    }
    if (moved) {
      try {
        fs.rmSync(trashPath, { recursive: true, force: true });
        removed.push(item.name);
      } catch (err) {
        if (err?.code === 'ENOENT') continue;
        if (isBusyFsError(err)) {
          busy.push(item.name);
          continue;
        }
        throw err;
      }
    }
  }

  const uniqRemoved = [...new Set(removed)].sort();
  const uniqCarried = [...new Set(carriedOver)].sort();
  const uniqBusy = [...new Set(busy)].sort();
  const uniqUnrecognized = unrecognized.sort();

  if (uniqCarried.length > 0) {
    info(`Carried over from old flat ${WORKSPACE}/ to ${WORKSPACE}/${targetName}/: ${uniqCarried.join(', ')}.`);
  }
  if (uniqRemoved.length > 0) {
    info(`Cleaned old flat ${WORKSPACE}/ layout (removed ${uniqRemoved.length} entries).`);
  }
  if (uniqBusy.length > 0) {
    warn(`Could not remove old flat ${WORKSPACE}/ entries (busy or in use, will retry on next build): ${uniqBusy.join(', ')}.`);
  }
  if (hasBin && (uniqRemoved.length > 0 || uniqBusy.length > 0 || uniqCarried.length > 0)) {
    info(`Kept ${WORKSPACE}/.bin/ (existing local binaries).`);
  }
  if (uniqUnrecognized.length > 0 && (uniqRemoved.length > 0 || uniqBusy.length > 0 || uniqCarried.length > 0)) {
    warn(`Left unrecognized entries in ${WORKSPACE}/ untouched: ${uniqUnrecognized.join(', ')}.`);
  }
  return {
    cleaned: uniqRemoved.length > 0 || uniqCarried.length > 0,
    removed: uniqRemoved,
    carriedOver: uniqCarried,
    busy: uniqBusy,
    keptBin: hasBin,
    unrecognized: uniqUnrecognized,
  };
}
export const FLAT_WORKSPACE_ENTRIES = new Set([
  // Files written/kept by 1.72.0 and pre-nesting 3b flat workspaces
  'package.json', 'Cargo.toml', 'Cargo.lock', 'bun.lock', 'bun.lockb',
  'tsconfig.json', 'build.js', 'README.md', 'readme.md', '.gitignore',
  'fnode.yml', 'fnet.yml', 'fnode.yaml', 'fnet.yaml', 'flow.ir.json',
  '.npmrc', WORKSPACE_MARKER, 'Dockerfile', '.dockerignore',
  // Directories written/kept by 1.72.0 flat workspaces (`.bin` is intentionally kept!)
  'src', 'dist', 'types', 'play', 'node_modules', 'target',
  '.cache', '.dev', '.out', '.package', 'fnet', '.conda', 'app', 'cli', 'src-core',
]);



const WINDOWS_RESERVED_NAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);

function workspaceError(message) {
  const err = new Error(message);
  err.isWorkspaceError = true;
  return err;
}

/**
 * Validate a workspace name used under `.workspace/<name>/`.
 * Rejects non-strings (booleans, arrays, numbers), empty names, uppercase letters,
 * path separators, trailing dots, characters outside `[a-z0-9._-]`, and Windows reserved names.
 */
export function validateWorkspaceName(name, { source = 'workspace name' } = {}) {
  if (typeof name !== 'string') {
    throw workspaceError(
      `Invalid ${source}: expected a single non-empty string, got ${Array.isArray(name) ? 'multiple values' : typeof name} (${JSON.stringify(name)}).`
    );
  }
  if (!name || name !== name.trim()) {
    throw workspaceError(
      `Invalid ${source} (${JSON.stringify(name)}): must be non-empty without leading or trailing whitespace.`
    );
  }
  if (name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    throw workspaceError(
      `Invalid ${source} (${JSON.stringify(name)}): must not contain path separators or be "." / "..".`
    );
  }
  if (name.endsWith('.')) {
    throw workspaceError(
      `Invalid ${source} (${JSON.stringify(name)}): must not end with ".".`
    );
  }
  if (!WORKSPACE_NAME_RE.test(name)) {
    throw workspaceError(
      `Invalid ${source} (${JSON.stringify(name)}): must start with lowercase letter or digit and contain only [a-z0-9._-].`
    );
  }
  const baseName = name.split('.')[0];
  if (WINDOWS_RESERVED_NAMES.has(baseName)) {
    throw workspaceError(
      `Invalid ${source} (${JSON.stringify(name)}): "${baseName}" is a reserved Windows device name.`
    );
  }
  return name;
}

const posix = (value) => value.split(path.sep).join('/');

function isAbsoluteAny(p) {
  return path.isAbsolute(p) || path.win32.isAbsolute(p);
}

function realpathSafe(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/**
 * Resolve the Cargo target directory for a Rust workspace.
 *
 * - When `CARGO_TARGET_DIR` is unset/empty: `<workspaceDir>/target`.
 * - Relative `CARGO_TARGET_DIR` values are resolved from `workspaceDir` (not `process.cwd()`).
 * - Default workspace (`workspaceName === runtime`, e.g. `rust`): returns the resolved dir verbatim
 *   so CI / shared target caches stay fast.
 * - Named workspace (`workspaceName !== runtime`): appends `<name>-<hash8>` below the resolved dir
 *   so different workspaces never share one Cargo target directory.
 */
export function cargoTargetDirOf({ workspaceDir, workspaceName, runtime, env = process.env }) {
  const fullWs = path.resolve(workspaceDir);
  const raw = typeof env?.CARGO_TARGET_DIR === 'string' ? env.CARGO_TARGET_DIR.trim() : '';
  if (!raw) return path.join(fullWs, 'target');

  const base = path.resolve(fullWs, raw);
  let name = workspaceName;
  let rt = runtime;
  if (!name || !rt) {
    const markerRes = readWorkspaceMarker(fullWs);
    if (markerRes.status === 'valid') {
      name = name || markerRes.marker.name;
      rt = rt || markerRes.marker.runtime;
    } else {
      name = name || path.basename(fullWs);
      rt = rt || 'rust';
    }
  }
  if (name === rt) return base;
  const hash8 = crypto.createHash('sha256').update(fullWs).digest('hex').slice(0, 8);
  return path.join(base, `${name}-${hash8}`);
}

/** The umbrella folder `.workspace` that holds a project's named workspaces. */
export function workspaceUmbrellaOf(projectRoot) {
  return path.resolve(projectRoot, WORKSPACE);
}

/** The named workspace workbench of the project in `projectRoot` (`.workspace/<name>`). */
export function workspaceOf(projectRoot, name) {
  if (typeof name !== 'string' || !name.trim()) {
    throw workspaceError('workspaceOf requires a non-empty workspace name.');
  }
  validateWorkspaceName(name);
  return path.resolve(projectRoot, WORKSPACE, name);
}

/**
 * Read and validate `.fnet-workspace.json` inside `dir`.
 *
 * Returns one of:
 * - `{ status: 'missing' }` — no marker file exists in `dir`
 * - `{ status: 'invalid', reason }` — marker exists (or is unreadable/symlinked/stale/copied)
 * - `{ status: 'valid', marker, projectRoot, markerPath }` — marker points to a real project
 *   whose resolved workspace realpath equals `realpath(dir)`
 */
export function readWorkspaceMarker(dir) {
  if (!dir || typeof dir !== 'string' || !dir.trim()) {
    return { status: 'missing' };
  }
  const full = path.resolve(dir);
  if (path.basename(path.dirname(full)) === WORKSPACE) {
    try {
      if (fs.lstatSync(full).isSymbolicLink()) {
        return {
          status: 'invalid',
          reason: `Workspace folder ${WORKSPACE}/${path.basename(full)} must not be a symlink.`,
        };
      }
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return { status: 'missing' };
      return { status: 'invalid', reason: `Cannot inspect workspace folder ${full}: ${err.message}` };
    }
  }
  const markerPath = path.join(full, WORKSPACE_MARKER);
  let stat;
  try {
    stat = fs.lstatSync(markerPath);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return { status: 'missing' };
    return { status: 'invalid', reason: `Cannot inspect ${WORKSPACE_MARKER}: ${err.message}` };
  }
  if (stat.isSymbolicLink()) {
    return { status: 'invalid', reason: `Workspace marker ${WORKSPACE_MARKER} must not be a symlink.` };
  }
  if (!stat.isFile()) {
    return { status: 'invalid', reason: `Workspace marker ${WORKSPACE_MARKER} must be a regular file.` };
  }

  let data;
  try {
    data = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  } catch (err) {
    return { status: 'invalid', reason: `Invalid JSON in ${WORKSPACE_MARKER}: ${err.message}` };
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { status: 'invalid', reason: `Workspace marker ${WORKSPACE_MARKER} must be a JSON object.` };
  }
  if (data.version !== WORKSPACE_MARKER_VERSION) {
    return { status: 'invalid', reason: `Unsupported ${WORKSPACE_MARKER} version: ${JSON.stringify(data.version)}.` };
  }
  if (typeof data.name !== 'string' || !data.name.trim()) {
    return { status: 'invalid', reason: `Workspace marker ${WORKSPACE_MARKER} is missing a valid "name".` };
  }
  if (data.kind !== 'fnode' && data.kind !== 'fnet') {
    return { status: 'invalid', reason: `Workspace marker ${WORKSPACE_MARKER} has invalid "kind": ${JSON.stringify(data.kind)}.` };
  }
  if (typeof data.runtime !== 'string' || !data.runtime.trim()) {
    return { status: 'invalid', reason: `Workspace marker ${WORKSPACE_MARKER} is missing a valid "runtime".` };
  }
  if (
    typeof data.projectRoot !== 'string' ||
    !data.projectRoot.trim() ||
    isAbsoluteAny(data.projectRoot)
  ) {
    return { status: 'invalid', reason: `Workspace marker ${WORKSPACE_MARKER} "projectRoot" must be a non-empty relative path.` };
  }

  const realDir = realpathSafe(full);
  if (!realDir) {
    return { status: 'invalid', reason: `Workspace marker ${WORKSPACE_MARKER} points to a missing projectRoot (${data.projectRoot}).` };
  }

  // Try realDir first (handles POSIX symlinks across asymmetric depths from either path),
  // then logical `full` (handles Windows cross-drive junctions where projectRoot is `..`).
  const baseCandidates = realDir === full ? [realDir] : [realDir, full];
  let matchedRoot = null;
  let failureReason = null;
  for (const base of baseCandidates) {
    const candidateRoot = realpathSafe(path.resolve(base, data.projectRoot));
    if (!candidateRoot) {
      if (!failureReason) {
        failureReason = `Workspace marker ${WORKSPACE_MARKER} points to a missing projectRoot (${data.projectRoot}).`;
      }
      continue;
    }
    if (!resolveProjectFile(candidateRoot, data.kind, { migrate: false })) {
      failureReason = `Workspace marker ${WORKSPACE_MARKER} projectRoot (${data.projectRoot}) has no ${data.kind} project file.`;
      continue;
    }
    const expectedWs = realpathSafe(workspaceOf(candidateRoot, data.name));
    if (!expectedWs || expectedWs !== realDir) {
      failureReason = `Workspace marker ${WORKSPACE_MARKER} points to ${data.projectRoot}, whose workspace is not this folder (copied or moved workspace).`;
      continue;
    }
    matchedRoot = candidateRoot;
    break;
  }
  if (!matchedRoot) {
    return { status: 'invalid', reason: failureReason };
  }

  return { status: 'valid', marker: data, projectRoot: matchedRoot, markerPath };
}

/**
 * Atomically write `.fnet-workspace.json` inside `dir` with a relative POSIX `projectRoot`
 * (never an absolute path or machine name, keeping builds reproducible across machines).
 */
export function writeWorkspaceMarker(dir, { name, kind, runtime, projectRoot }) {
  const fullDir = path.resolve(dir);
  const absRoot = path.resolve(projectRoot);
  const markerPath = path.join(fullDir, WORKSPACE_MARKER);
  let existing = null;
  try {
    existing = fs.lstatSync(markerPath);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new Error(`Refusing to write workspace marker: ${WORKSPACE_MARKER} is a symlink.`);
    }
    if (!existing.isFile()) {
      throw new Error(`Refusing to write workspace marker: ${WORKSPACE_MARKER} is not a regular file.`);
    }
  }

  const realDir = realpathSafe(fullDir) || fullDir;
  const realRoot = realpathSafe(absRoot) || absRoot;
  let rel = path.relative(realDir, realRoot);
  if (isAbsoluteAny(rel)) {
    // On Windows, path.relative across different drives returns an absolute path (e.g. a
    // .workspace junction pointing to another drive). Fall back to the logical relative path.
    rel = path.relative(fullDir, absRoot);
  }
  if (!rel || isAbsoluteAny(rel)) {
    throw new Error(
      `Refusing to write workspace marker: projectRoot cannot be expressed as a relative path from workspace (${fullDir} -> ${absRoot}).`
    );
  }
  const relRoot = posix(rel);
  const payload = {
    version: WORKSPACE_MARKER_VERSION,
    name,
    kind,
    runtime,
    projectRoot: relRoot,
  };

  const tmpPath = path.join(fullDir, `${WORKSPACE_MARKER}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, markerPath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
  return payload;
}

/**
 * Prepare a workspace directory in one shared place: ensure `dir` exists (preserving `.workspace`
 * symlinks), write `.fnet-workspace.json` FIRST (so a failed first build still leaves the marker),
 * clean everything outside `keep` (plus the marker), and create requested subdirectories.
 */
export function prepareWorkspace(dir, { keep = [], marker, mkdir = [] }) {
  const fullDir = path.resolve(dir);
  if (path.basename(path.dirname(fullDir)) === WORKSPACE) {
    try {
      if (fs.lstatSync(fullDir).isSymbolicLink()) {
        throw workspaceError(
          `Refusing to use symlinked workspace folder: ${fullDir}.`
        );
      }
    } catch (err) {
      if (err?.isWorkspaceError) throw err;
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') throw err;
    }
  }
  const existing = readWorkspaceMarker(fullDir);
  if (existing.status === 'valid' && marker?.runtime && existing.marker.runtime !== marker.runtime) {
    throw workspaceError(
      `Refusing to overwrite ${existing.marker.runtime} workspace "${existing.marker.name}" (${fullDir}) with a ${marker.runtime} build. ` +
      `Re-run with the --ftag for ${existing.marker.runtime}, choose another --fworkspace name, or delete ${fullDir} first.`
    );
  }
  if (marker?.projectRoot) {
    cleanFlatWorkspace(marker.projectRoot, { targetName: marker.name, runtime: marker.runtime });
  }
  fs.mkdirSync(dir, { recursive: true });
  writeWorkspaceMarker(dir, marker);

  const ignore = [...new Set([...keep, WORKSPACE_MARKER])];
  const assets = fnetListFiles({ dir, ignore, absolute: true });
  for (const asset of assets) {
    fs.rmSync(asset, { recursive: true, force: true });
  }

  for (const sub of mkdir) {
    fs.mkdirSync(path.join(dir, sub), { recursive: true });
  }
}

/**
 * The project a workspace belongs to, or null when `dir` is not a workspace.
 *
 * Reads `.fnet-workspace.json` when present (never falling back on an invalid marker).
 * For workspaces built by 1.72.0 or older (no marker), accepts a flat `.workspace` folder
 * whose parent holds a project file.
 */
export function projectRootOf(dir, { strict = false } = {}) {
  if (!dir || typeof dir !== 'string' || !dir.trim()) return null;
  const full = path.resolve(dir);
  const res = readWorkspaceMarker(full);
  if (res.status === 'valid') return res.projectRoot;
  if (res.status === 'invalid') {
    if (strict) throw new Error(res.reason);
    console.warn(`Warning: invalid workspace marker in ${full}: ${res.reason}`);
    return null;
  }
  // Legacy flat workspace created by 1.72.0 or older (no marker file yet).
  if (path.basename(full) === WORKSPACE && detectProjectType(path.dirname(full)) !== null) {
    return path.dirname(full);
  }
  return null;
}

/**
 * Resolve the owning project root when a CLI command is invoked directly inside a workspace
 * folder (exact `cwd` match only — never searches upward). Throws `isWorkspaceError = true`
 * for an invalid marker or when `expectedKind` does not match the workspace's project kind.
 *
 * Standing directly inside the `.workspace/` umbrella (no marker, or an old flat 3b marker
 * whose `projectRoot` is `".."`) resolves to the owning project root.
 */
export function resolveWorkspaceFromCwd(cwd, expectedKind) {
  const full = path.resolve(cwd);
  const res = readWorkspaceMarker(full);
  if (res.status === 'valid') {
    if (expectedKind && res.marker.kind !== expectedKind) {
      const err = new Error(
        `This workspace belongs to an ${res.marker.kind} project (${res.projectRoot}), not ${expectedKind}. ` +
        `Run ${res.marker.kind} instead, or run from the project root.`
      );
      err.isWorkspaceError = true;
      throw err;
    }
    return { projectDir: res.projectRoot, marker: res.marker, fromWorkspace: true };
  }
  // Standing in the umbrella `.workspace/` (legacy 1.72.0 without marker, or pre-nesting 3b flat marker).
  if (path.basename(full) === WORKSPACE) {
    const parent = path.dirname(full);
    if (expectedKind && resolveProjectFile(parent, expectedKind, { migrate: false })) {
      return { projectDir: parent, marker: null, fromWorkspace: true };
    }
    const otherKind = expectedKind === 'fnode' ? 'fnet' : expectedKind === 'fnet' ? 'fnode' : null;
    if (otherKind && resolveProjectFile(parent, otherKind, { migrate: false })) {
      const err = new Error(
        `This workspace belongs to an ${otherKind} project (${parent}), not ${expectedKind}. ` +
        `Run ${otherKind} instead, or run from the project root.`
      );
      err.isWorkspaceError = true;
      throw err;
    }
  }
  if (res.status === 'invalid') {
    const err = new Error(`Invalid workspace marker in ${full}: ${res.reason}`);
    err.isWorkspaceError = true;
    throw err;
  }
  return null;
}

/**
 * The paths between a workspace and its project that generated files hold, with forward slashes:
 * - `rootFromWorkspace`: the project, from the workspace (`..`)
 * - `rootFromEntry`: the project, from a folder of an entry: `src/cli`, `src/app` or `src/host`
 *   (`../../..`)
 * - `workspaceFromRoot`: the workspace, from the project (`.workspace`)
 */
export function workspacePaths({ workspaceDir, projectRoot }) {
  return {
    rootFromWorkspace: posix(path.relative(workspaceDir, projectRoot)),
    rootFromEntry: posix(path.relative(path.join(workspaceDir, 'src', 'cli'), projectRoot)),
    workspaceFromRoot: posix(path.relative(projectRoot, workspaceDir)),
  };
}

/**
 * List built/initialized named workspaces under `<projectRoot>/.workspace/` whose markers
 * are valid and point back to `projectRoot`.
 * Skips symlinks, regular files, and `.bin`.
 */
export function listWorkspaces(projectRoot) {
  const umbrella = workspaceUmbrellaOf(projectRoot);
  const realRoot = realpathSafe(projectRoot) || path.resolve(projectRoot);
  let entries;
  try {
    entries = fs.readdirSync(umbrella, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return [];
    throw err;
  }
  const found = [];
  for (const entry of entries) {
    if (entry.name === '.bin') continue;
    const entryPath = path.join(umbrella, entry.name);
    let stat;
    try {
      stat = fs.lstatSync(entryPath);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    const res = readWorkspaceMarker(entryPath);
    if (res.status !== 'valid') continue;
    if (res.projectRoot !== realRoot) continue;
    if (res.marker.name !== entry.name) continue;
    found.push({
      name: res.marker.name,
      runtime: res.marker.runtime,
      kind: res.marker.kind,
      dir: entryPath,
    });
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Ensure a workspace has been built (by checking `Cargo.toml` for Rust or `package.json` for Bun).
 * Never falls back to another workspace, never guesses a runtime for an unbuilt/missing name,
 * and repeats the user's own `--ftag` and `--fworkspace` flags verbatim.
 */
export function assertWorkspaceBuilt({
  projectRoot,
  workspaceDir,
  workspaceName,
  runtime,
  kind,
  userFtags = [],
  cliWorkspace,
}) {
  const markerRes = readWorkspaceMarker(workspaceDir);
  const isBuilt = markerRes.status === 'valid'
    ? fs.existsSync(path.join(workspaceDir, markerRes.marker.runtime === 'rust' ? 'Cargo.toml' : 'package.json'))
    : (cliWorkspace !== undefined && userFtags.length === 0)
      ? (fs.existsSync(path.join(workspaceDir, 'package.json')) || fs.existsSync(path.join(workspaceDir, 'Cargo.toml')))
      : fs.existsSync(path.join(workspaceDir, runtime === 'rust' ? 'Cargo.toml' : 'package.json'));
  if (isBuilt) return;

  const cli = kind === 'fnet' ? 'fnet' : 'fnode';
  const flags = [];
  for (const tag of userFtags) flags.push(`--ftag ${tag}`);
  if (cliWorkspace !== undefined) flags.push(`--fworkspace ${cliWorkspace}`);
  const buildCmd = [cli, 'build', ...flags].join(' ');

  const label = markerRes.status === 'valid'
    ? `Workspace "${workspaceName}" (${markerRes.marker.runtime})`
    : `Workspace "${workspaceName}"`;
  const existing = listWorkspaces(projectRoot);
  const existingNote = existing.length > 0
    ? ` Existing workspaces: ${existing.map((w) => `${w.name} (${w.runtime})`).join(', ')}.`
    : '';
  throw workspaceError(
    `${label} is not built yet. Run '${buildCmd}' first.${existingNote}`
  );
}

/**
 * Resolve `{ workspaceName, runtime, workspaceDir }` from CLI flags, `features.workspace`,
 * `runtime.type`, and the current workspace marker when invoked inside `.workspace/<name>/`
 * or with `--fworkspace <name>`.
 *
 * Priority: `--fworkspace` > `features.workspace` > `runtime.type`.
 *
 * Runtime ownership rules:
 * - Names `bun` and `rust` belong exclusively to their runtime (even when the folder does not exist yet).
 * - Builds refuse to overwrite an existing workspace whose marker records a different runtime.
 * - Non-build commands inside a workspace (no flags) or with `--fworkspace <name>` (no `--ftag`)
 *   read `name` and `runtime` from that workspace's marker; passing an `--ftag` for a different
 *   runtime than the marker refuses.
 * - Build commands inside a workspace without flags stop if the project without flags resolves to
 *   a different workspace/runtime, without ever inventing an `--ftag`.
 */
export function resolveWorkspaceContext({ argv = {}, project, fromWs = null, kind, build = false }) {
  const hasCliWorkspace = argv.fworkspace !== undefined;
  const cliWorkspace = hasCliWorkspace
    ? validateWorkspaceName(argv.fworkspace, { source: '--fworkspace' })
    : undefined;

  const rawFeatureWorkspace = project.projectFileParsed?.features?.workspace;
  const featureWorkspace = rawFeatureWorkspace !== undefined
    ? validateWorkspaceName(rawFeatureWorkspace, { source: 'features.workspace' })
    : undefined;

  const hasExplicitFtag = Array.isArray(argv.ftag)
    ? argv.ftag.length > 0
    : (argv.ftag !== undefined && argv.ftag !== null && argv.ftag !== '');

  const cli = kind === 'fnet' ? 'fnet' : 'fnode';

  if (featureWorkspace && RUNTIME_NAMES.has(featureWorkspace) && featureWorkspace !== project.runtime.type) {
    throw workspaceError(
      `Workspace name "${featureWorkspace}" in features.workspace belongs to the ${featureWorkspace} runtime, not ${project.runtime.type}.`
    );
  }

  // Standing directly inside a workspace without --fworkspace or --ftag
  if (fromWs?.marker && !hasCliWorkspace && !hasExplicitFtag) {
    const markerName = fromWs.marker.name;
    const markerRuntime = fromWs.marker.runtime;
    const markerDir = workspaceOf(project.projectDir, markerName);
    if (!build) {
      return {
        workspaceName: markerName,
        runtime: markerRuntime,
        workspaceDir: markerDir,
      };
    }
    const targetRuntime = project.runtime.type;
    const targetName = featureWorkspace ?? targetRuntime;
    if (targetName !== markerName || targetRuntime !== markerRuntime) {
      if (markerRuntime !== targetRuntime) {
        throw workspaceError(
          `Inside workspace "${markerName}" (${markerRuntime}), but without flags this project builds "${targetName}" (${targetRuntime}) ` +
          `(the workspace marker does not store --ftag). Re-run with the --ftag it was built with, or run from the project root.`
        );
      }
      throw workspaceError(
        `Inside workspace "${markerName}" (${markerRuntime}), but without flags this project builds "${targetName}" (${targetRuntime}). ` +
        `Run '${cli} build --fworkspace ${markerName}', or run from the project root.`
      );
    }
    return {
      workspaceName: markerName,
      runtime: markerRuntime,
      workspaceDir: markerDir,
    };
  }

  const runtime = project.runtime.type;
  const workspaceName = cliWorkspace ?? featureWorkspace ?? runtime;
  const workspaceDir = workspaceOf(project.projectDir, workspaceName);
  const existing = readWorkspaceMarker(workspaceDir);

  if (build) {
    if (RUNTIME_NAMES.has(workspaceName) && workspaceName !== runtime) {
      throw workspaceError(
        `Workspace name "${workspaceName}" belongs to the ${workspaceName} runtime, not ${runtime}. ` +
        `Use the --ftag for ${workspaceName} or choose another --fworkspace name.`
      );
    }
    if (existing.status === 'valid' && existing.marker.runtime !== runtime) {
      throw workspaceError(
        `Refusing to overwrite ${existing.marker.runtime} workspace "${workspaceName}" (${workspaceDir}) with a ${runtime} build. ` +
        `Re-run with the --ftag for ${existing.marker.runtime}, choose another --fworkspace name, or delete ${workspaceDir} first.`
      );
    }
    return { workspaceName, runtime, workspaceDir };
  }

  // Non-build command with --fworkspace <name>
  if (hasCliWorkspace && existing.status === 'valid') {
    if (existing.marker.kind !== kind) {
      throw workspaceError(
        `Workspace "${workspaceName}" belongs to an ${existing.marker.kind} project (${existing.projectRoot}), not ${kind}.`
      );
    }
    if (!hasExplicitFtag) {
      return {
        workspaceName,
        runtime: existing.marker.runtime,
        workspaceDir,
      };
    }
    if (existing.marker.runtime !== runtime) {
      throw workspaceError(
        `Workspace "${workspaceName}" (${workspaceDir}) is a ${existing.marker.runtime} workspace, ` +
        `but the given --ftag selects ${runtime}.`
      );
    }
  }

  return { workspaceName, runtime, workspaceDir };
}
