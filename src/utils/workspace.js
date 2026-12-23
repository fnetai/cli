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
export const WORKSPACE_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;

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
          reason: `Workspace folder ${WORKSPACE}/${path.basename(full)} must not be a symlink. Symlink ${WORKSPACE} instead if you want to relocate workspaces.`,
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
          `Refusing to use symlinked workspace folder: ${fullDir}. Symlink ${WORKSPACE} instead if you want to relocate workspaces.`
        );
      }
    } catch (err) {
      if (err?.isWorkspaceError) throw err;
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') throw err;
    }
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
 * Never falls back to another workspace; throws with the exact build command and lists existing workspaces.
 */
export function assertWorkspaceBuilt({ projectRoot, workspaceDir, workspaceName, runtime, kind }) {
  const sentinel = runtime === 'rust' ? 'Cargo.toml' : 'package.json';
  if (fs.existsSync(path.join(workspaceDir, sentinel))) return;

  const cli = kind === 'fnet' ? 'fnet' : 'fnode';
  const flags = [];
  if (workspaceName !== runtime) flags.push(`--workspace ${workspaceName}`);
  const buildCmd = [cli, 'build', ...flags].join(' ');

  const existing = listWorkspaces(projectRoot);
  const existingNote = existing.length > 0
    ? ` Existing workspaces: ${existing.map((w) => `${w.name} (${w.runtime})`).join(', ')}.`
    : '';
  throw workspaceError(
    `Workspace "${workspaceName}" (${runtime}) is not built yet. Run '${buildCmd}' first.${existingNote}`
  );
}

/**
 * Resolve `{ workspaceName, runtime, workspaceDir }` from CLI flags, `features.workspace`,
 * `runtime.type`, and the current workspace marker when invoked inside `.workspace/<name>/`.
 *
 * Priority: `--workspace` > `features.workspace` > `runtime.type`.
 *
 * When invoked directly inside a workspace (`fromWs.marker` present) without `--workspace`
 * and without `--ftag`:
 * - Non-build commands take BOTH `name` and `runtime` from the marker (so `fnode cli` inside
 *   `.workspace/rust` runs the Rust workspace, never Bun).
 * - Build commands stop if the project without flags resolves to a different workspace/runtime,
 *   because the marker does not record tags.
 */
export function resolveWorkspaceContext({ argv = {}, project, fromWs = null, kind, build = false }) {
  const hasCliWorkspace = argv.workspace !== undefined;
  const cliWorkspace = hasCliWorkspace
    ? validateWorkspaceName(argv.workspace, { source: '--workspace' })
    : undefined;

  const rawFeatureWorkspace = project.projectFileParsed?.features?.workspace;
  const featureWorkspace = rawFeatureWorkspace !== undefined
    ? validateWorkspaceName(rawFeatureWorkspace, { source: 'features.workspace' })
    : undefined;

  const hasExplicitFtag = Array.isArray(argv.ftag)
    ? argv.ftag.length > 0
    : (argv.ftag !== undefined && argv.ftag !== null && argv.ftag !== '');

  if (fromWs?.marker && !hasCliWorkspace && !hasExplicitFtag) {
    const markerName = fromWs.marker.name;
    const markerRuntime = fromWs.marker.runtime;
    if (!build) {
      return {
        workspaceName: markerName,
        runtime: markerRuntime,
        workspaceDir: workspaceOf(project.projectDir, markerName),
      };
    }
    const targetRuntime = project.runtime.type;
    const targetName = featureWorkspace ?? targetRuntime;
    if (targetName !== markerName || targetRuntime !== markerRuntime) {
      const cli = kind === 'fnet' ? 'fnet' : 'fnode';
      const hintFlags = [];
      if (markerRuntime !== targetRuntime) hintFlags.push(`--ftag ${markerRuntime}`);
      if (markerName !== markerRuntime) hintFlags.push(`--workspace ${markerName}`);
      const cmdHint = [cli, 'build', ...hintFlags].join(' ');
      throw workspaceError(
        `Inside workspace "${markerName}" (${markerRuntime}), but without flags this project builds "${targetName}" (${targetRuntime}) ` +
        `(the workspace marker does not store --ftag). Run \`${cmdHint}\`, or run from the project root.`
      );
    }
    return {
      workspaceName: markerName,
      runtime: markerRuntime,
      workspaceDir: workspaceOf(project.projectDir, markerName),
    };
  }

  const runtime = project.runtime.type;
  const workspaceName = cliWorkspace ?? featureWorkspace ?? runtime;
  return {
    workspaceName,
    runtime,
    workspaceDir: workspaceOf(project.projectDir, workspaceName),
  };
}
