/**
 * Where a project's workspace is, and how to get from one to the other.
 *
 * The workspace is the project's workbench: the project itself with its Core and its Layers, where
 * every tool runs (fnetai/cli#499). This is the one place that knows its name and how deep it lies
 * below the project. Everything else asks here, so that the layout can change in one place
 * (fnetai/cli#484).
 */
import path from 'node:path';

export const WORKSPACE = '.workspace';

/** The workspace of the project in `projectRoot`. */
export function workspaceOf(projectRoot) {
  return path.resolve(projectRoot, WORKSPACE);
}

/**
 * The project a workspace belongs to, or null when `dir` is not a workspace. A folder inside the
 * workspace (dist, .cache) is not one: when workspaces are nested (#484 step 3), this has to tell
 * a workspace from those, and not by its place alone.
 */
export function projectRootOf(dir) {
  const full = path.resolve(dir);
  return path.basename(full) === WORKSPACE ? path.dirname(full) : null;
}

const posix = (value) => value.split(path.sep).join('/');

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
