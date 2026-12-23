/**
 * Where a project's workspace is, and how to get from one to the other.
 *
 * The workspace is the project's workbench: the project itself with its Core and its Layers, where
 * every tool runs (fnetai/cli#499). This is the one place that knows its name, its marker file,
 * and how deep it lies below the project. Everything else asks here, so that the layout can change
 * in one place (fnetai/cli#484).
 */
import fs from 'node:fs';
import path from 'node:path';
import fnetListFiles from '@fnet/list-files';
import { detectProjectType, resolveProjectFile } from './project-file.js';

export const WORKSPACE = '.workspace';
export const WORKSPACE_MARKER = '.fnet-workspace.json';
export const WORKSPACE_MARKER_VERSION = 1;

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

/** The umbrella folder `.workspace` that holds a project's named workspaces. */
export function workspaceUmbrellaOf(projectRoot) {
  return path.resolve(projectRoot, WORKSPACE);
}

/** The named workspace workbench of the project in `projectRoot` (`.workspace/<name>`). */
export function workspaceOf(projectRoot, name) {
  if (typeof name !== 'string' || !name.trim()) {
    throw new Error('workspaceOf requires a non-empty workspace name.');
  }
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
