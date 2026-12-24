/**
 * The paths a project file writes (fnetai/cli#484).
 *
 * They are read from the project root, the folder of `fnode.yml` or `fnet.yml`. The build works in the
 * workspace, below that folder, so each is rewritten here, once, to what it is from there. The rest of the
 * build and the templates see only workspace paths.
 *
 * Up to 1.71.0 they were read from the workspace, so a file of the project was written with a leading `../`.
 * When that form only exists inside the project (counted from the old flat workspace), the build now stops
 * with a hard error naming the new form and `<kind> migrate`. When it exists both beside and inside the
 * project, the one beside it is taken with a one-line notice naming both.
 */
import fs from 'node:fs';
import path from 'node:path';
import { WORKSPACE, listWorkspaces } from './workspace.js';

const posix = (value) => value.split(path.sep).join('/');
const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const WILDCARD = /[*?[\]{}]/;
/** Files the build writes too. Up to 1.71.0 these names meant the build's, and now the project's when it has them. */
const WRITTEN_TOO = /^(package\.json|tsconfig\.json|src(\/(app|cli|default|host)(\/.*)?)?)$/;

/** What a pattern names for certain: the part before its first wildcard. */
function fixedPart(text) {
  const parts = text.split('/');
  const first = parts.findIndex((part) => WILDCARD.test(part));
  return first < 0 ? text : parts.slice(0, first).join('/') || '.';
}

export const WRITTEN_COPY_SRC = Symbol.for('fnet.writtenCopySrc');

function assertLegacyWorkspaceDir(legacyWorkspaceDir, fnName) {
  if (typeof legacyWorkspaceDir !== 'string' || !legacyWorkspaceDir.trim()) {
    throw new Error(`${fnName} requires legacyWorkspaceDir.`);
  }
}

/**
 * One path of the project file, as it is written from the workspace: `{ path }`. A path of the old form also
 * says how to write it from the project root: `now`, or `notYet` when that would name something else, plus
 * `oldError: true`. When a leading `../` exists both beside and inside the project, the one beside it wins
 * and `both: { beside, inside }` is returned.
 *
 * - `../x` that exists beside AND inside the project: takes the one beside it (`both`).
 * - `../x` that only exists inside the project (counted from the old flat workspace): `oldError: true`
 *   with `now` or `notYet`.
 * - In `copy:` (`copied`), `node_modules/x` and `dist/x` are the workspace's own: what the build installs
 *   and writes.
 * - Anything else is taken from the project root when it is there (`other`: and it was another file before).
 *   What is not there may be a file the build writes into the workspace, so it stays as it is.
 */
export function fromWorkspace(written, { projectRoot, workspaceDir, legacyWorkspaceDir, copied = true }) {
  assertLegacyWorkspaceDir(legacyWorkspaceDir, 'fromWorkspace');
  const text = String(written);
  if (path.isAbsolute(text) || path.win32.isAbsolute(text)) return { path: text };
  const first = path.posix.normalize(text.replaceAll('\\', '/')).split('/')[0];
  const fixed = fixedPart(text);
  const rest = fixed === '.' ? text : text.slice(fixed.length);
  const existing = (dir) => {
    const full = path.resolve(dir, fixed);
    return fs.existsSync(full) ? full : null;
  };
  const relative = (dir, full) => [posix(path.relative(dir, full)), rest.replace(/^\//, '')].filter(Boolean).join('/') || '.';

  if (first === '..') {
    const old = existing(legacyWorkspaceDir);
    // For globs like `../*.md` or `../**/*.md`, `fixed` is just `..` (the parent directory),
    // which always exists and is not a specific matching entry beside the project.
    const there = (fixed === '..' && rest) ? null : existing(projectRoot);
    if (old && there) {
      return {
        path: relative(workspaceDir, there),
        both: {
          beside: relative(projectRoot, there),
          inside: relative(projectRoot, old),
        },
      };
    }
    if (old) {
      const now = relative(projectRoot, old);
      const again = fromWorkspace(now, { projectRoot, workspaceDir, legacyWorkspaceDir, copied });
      const resolvedOld = relative(workspaceDir, old);
      const same = !again.now && !again.notYet && !again.both && path.posix.normalize(again.path) === path.posix.normalize(resolvedOld);
      return same ? { path: resolvedOld, now, oldError: true } : { path: resolvedOld, notYet: now, oldError: true };
    }
  } else if (copied && (first === 'node_modules' || first === 'dist')) {
    return { path: text };
  }
  const there = existing(projectRoot);
  if (!there) return { path: text };
  const other = copied && WRITTEN_TOO.test(posix(path.relative(projectRoot, there)));
  return { path: relative(workspaceDir, there), ...(other ? { other } : {}) };
}

/** The places of a project document that hold a path: `{ key, kind, in, field }`. */
function* pathsOf(doc) {
  const { copy, copy_options: older } = isMap(doc.features) ? doc.features : {};
  for (const targets of [copy?.options?.targets, older?.targets]) {
    for (const target of Array.isArray(targets) ? targets.filter(isMap) : []) {
      if (Array.isArray(target.src)) for (const i of target.src.keys()) yield { key: 'copy', kind: 'src', in: target.src, field: i };
      else yield { key: 'copy', kind: 'src', in: target, field: 'src' };
    }
  }
  const { dependencies } = doc;
  const named = Array.isArray(dependencies)
    ? dependencies.filter(isMap).map((dep) => [dep.package, dep])
    : Object.entries(isMap(dependencies) ? dependencies : {}).filter(([, dep]) => isMap(dep));
  for (const [name, dep] of named) {
    for (const field of ['version', 'path']) yield { key: `dependencies: ${name}`, kind: field, in: dep, field };
  }
}

/**
 * The path in a value, and what stands before it; null when the value holds none.
 * - `src`: `!` takes what the pattern matches out again, and with `**` first it does so wherever a file
 *   comes from, so that counts from no folder.
 * - `version`: `file:` names a folder or an archive, as `./` and `../` do. `link:name` is a package known to
 *   `bun link`, and only `link:./x` is a folder.
 * - `path`: the folder of a crate.
 */
function pathIn(value, kind) {
  if (typeof value !== 'string' || value === '') return null;
  if (kind === 'path') return ['', value];
  const found = kind === 'src' ? /^(!(?!\*\*\/)|(?!!))(.+)$/.exec(value) : /^(file:(?!\/\/)|link:(?=\.)|(?=\.{1,2}\/))(.+)$/.exec(value);
  return found && [found[1], found[2]];
}

function checkUmbrellaTarget(resolvedWorkspacePath, kind) {
  if (kind !== 'version' && kind !== 'path') return null;
  if (!resolvedWorkspacePath) return null;
  const manifest = kind === 'path' ? 'Cargo.toml' : 'package.json';
  const normalized = path.posix.normalize(resolvedWorkspacePath.replaceAll('\\', '/'));
  if (path.posix.basename(normalized) !== WORKSPACE) return null;
  return { manifest };
}

/** What becomes of one value: `{ value, now, notYet, oldError, both, other, umbrellaTarget }`, or null when it holds no path. */
export function resolveValue(value, kind, { projectRoot, workspaceDir, legacyWorkspaceDir }) {
  assertLegacyWorkspaceDir(legacyWorkspaceDir, 'resolveValue');
  const parts = pathIn(value, kind);
  if (!parts) return null;
  const [before, written] = parts;
  const found = fromWorkspace(written, { projectRoot, workspaceDir, legacyWorkspaceDir, copied: kind === 'src' });
  const whole = (text) => (text === undefined ? undefined : before + text);
  let umbrellaTarget;
  if (!found.oldError) {
    const check = checkUmbrellaTarget(found.path, kind);
    if (check) {
      const absTarget = path.resolve(workspaceDir, found.path);
      try {
        if (fs.existsSync(absTarget) && fs.statSync(absTarget).isDirectory() && !fs.existsSync(path.join(absTarget, check.manifest))) {
          const workspaces = listWorkspaces(path.dirname(absTarget));
          umbrellaTarget = {
            manifest: check.manifest,
            targetDir: absTarget,
            workspaces: workspaces.map((w) => ({ name: w.name, runtime: w.runtime })),
          };
        }
      } catch {
        // leave unresolved if unreadable
      }
    }
  }
  return {
    value: before + found.path,
    now: whole(found.now),
    notYet: whole(found.notYet),
    oldError: found.oldError === true,
    both: found.both,
    other: found.other === true,
    ...(umbrellaTarget ? { umbrellaTarget } : {}),
  };
}

function errorFor({ key, written, kind, now, notYet, oldError, umbrellaTarget }) {
  if (oldError && now) {
    return `${key}: "${written}" counts from the old flat workspace folder, not the project root. Write it from the project root: "${now}" (run '${kind} migrate' to rewrite it).`;
  }
  if (oldError && notYet) {
    return `${key}: "${written}" counts from the old flat workspace folder. From the project root it would be "${notYet}", which names something else: give what it names another place or name.`;
  }
  if (umbrellaTarget) {
    const foundList = umbrellaTarget.workspaces.length > 0
      ? `Workspaces found there: ${umbrellaTarget.workspaces.map((w) => `${w.name} (${w.runtime})`).join(', ')}.`
      : `No built workspaces were found there.`;
    return `${key}: "${written}" points to a ${WORKSPACE}/ umbrella folder with no ${umbrellaTarget.manifest}. Point to a specific workspace inside ${WORKSPACE}/<name>/. ${foundList}`;
  }
  return null;
}

function messageFor({ key, written, kind, both, other }) {
  if (both) {
    return `Note: ${key}: "${written}" exists both beside the project ("${both.beside}") and inside it ("${both.inside}"). Using the one beside the project; run '${kind} migrate' to review.`;
  }
  if (other) return `Warning: ${key}: "${written}" is read from the project root. Up to 1.71.0 it was the file of that name the build writes.`;
  return null;
}

/**
 * Classify one `write: { file: ... }` entry from a play list.
 * Unlike `copy.src`, `write:` ALWAYS counts from `projectRoot` whether the target file exists yet or not,
 * so writing a new file never lands inside `.workspace/<name>/` and gets wiped by the next build.
 * For a leading `../`:
 * - If the file (or its parent folder when that is not `..`) exists beside the project: takes the one
 *   beside it (adding a `both` notice when it also exists inside the project).
 * - Otherwise: returns `oldError: true` with `now` so a missing folder never writes above the project silently.
 */
export function classifyPlayWritePath(written, { projectRoot, workspaceDir, legacyWorkspaceDir }) {
  assertLegacyWorkspaceDir(legacyWorkspaceDir, 'classifyPlayWritePath');
  if (path.isAbsolute(written) || path.win32.isAbsolute(written)) return { value: written };
  const norm = path.posix.normalize(written.replaceAll('\\', '/'));
  const first = norm.split('/')[0];
  const hitIn = (baseDir) => {
    if (fs.existsSync(path.resolve(baseDir, norm))) return true;
    const parent = path.posix.dirname(norm);
    return parent !== '.' && parent !== '..' && fs.existsSync(path.resolve(baseDir, parent));
  };
  if (first === '..') {
    const thereHit = hitIn(projectRoot);
    const oldHit = hitIn(legacyWorkspaceDir);
    if (thereHit) {
      return {
        value: posix(path.relative(workspaceDir, path.resolve(projectRoot, norm))),
        ...(oldHit ? {
          both: {
            beside: norm,
            inside: posix(path.relative(projectRoot, path.resolve(legacyWorkspaceDir, norm))),
          },
        } : {}),
      };
    }
    return {
      value: posix(path.relative(workspaceDir, path.resolve(legacyWorkspaceDir, norm))),
      now: posix(path.relative(projectRoot, path.resolve(legacyWorkspaceDir, norm))),
      oldError: true,
    };
  }
  return { value: posix(path.relative(workspaceDir, path.resolve(projectRoot, norm))) };
}

/**
 * Resolve `write: { file: ... }` entries inside parsed play lists.
 * Throws a hard error for old flat-workspace `../` paths (never writes above the project silently)
 * and emits a 1-line notice when a path exists both beside and inside the project.
 */
export function resolvePlayWritePaths(playLists, { projectRoot, workspaceDir, legacyWorkspaceDir, kind = 'fnet', warn = console.warn }) {
  assertLegacyWorkspaceDir(legacyWorkspaceDir, 'resolvePlayWritePaths');
  if (!isMap(playLists)) return playLists;
  const said = new Set();
  for (const [listName, list] of Object.entries(playLists)) {
    if (!isMap(list) || !Array.isArray(list.steps)) continue;
    for (const step of list.steps) {
      if (!isMap(step) || !isMap(step.write) || typeof step.write.file !== 'string' || !step.write.file) continue;
      const written = step.write.file;
      const key = `play (${listName}): write.file`;
      const found = classifyPlayWritePath(written, { projectRoot, workspaceDir, legacyWorkspaceDir });
      if (found.oldError) {
        throw new Error(`${key}: "${written}" counts from the old flat workspace folder, not the project root. Write it from the project root: "${found.now}" (run '${kind} migrate' to rewrite it).`);
      }
      if (found.both) {
        const line = `Note: ${key}: "${written}" exists both beside the project ("${found.both.beside}") and inside it ("${found.both.inside}"). Using the one beside the project; run '${kind} migrate' to review.`;
        if (!said.has(line)) warn(line);
        said.add(line);
      }
      step.write.file = found.value;
    }
  }
  return playLists;
}

/**
 * Rewrites the paths of a parsed project document in place, to what they are from the workspace.
 * Throws hard errors for old flat-workspace `../` paths and bare `.workspace/` umbrella dependency targets.
 * `warn` is called with one line for each `both` notice or `other` warning.
 */
export function resolveProjectPaths(doc, { projectRoot, workspaceDir, legacyWorkspaceDir, kind, warn = console.warn }) {
  assertLegacyWorkspaceDir(legacyWorkspaceDir, 'resolveProjectPaths');
  const said = new Set();
  const done = new Map(); // an alias of YAML gives the same object twice
  const recordedTargets = new WeakSet();
  const recordCopyTargets = (docObj) => {
    const { copy, copy_options: older } = isMap(docObj.features) ? docObj.features : {};
    for (const targets of [copy?.options?.targets, older?.targets]) {
      for (const target of Array.isArray(targets) ? targets.filter(isMap) : []) {
        if (recordedTargets.has(target)) continue;
        recordedTargets.add(target);
        if (Object.hasOwn(target, 'src')) {
          const snapshot = Array.isArray(target.src) ? [...target.src] : target.src;
          Object.defineProperty(target, WRITTEN_COPY_SRC, {
            value: snapshot,
            enumerable: false,
            configurable: true,
          });
        }
      }
    }
  };
  recordCopyTargets(doc ?? {});
  for (const place of pathsOf(doc ?? {})) {
    if (done.get(place.in)?.has(place.field)) continue;
    done.set(place.in, (done.get(place.in) ?? new Set()).add(place.field));
    const written = place.in[place.field];
    const found = resolveValue(written, place.kind, { projectRoot, workspaceDir, legacyWorkspaceDir });
    if (!found) continue;
    const errMsg = errorFor({ ...found, key: place.key, written, kind });
    if (errMsg) throw new Error(errMsg);
    place.in[place.field] = found.value;
    const line = messageFor({ ...found, key: place.key, written, kind });
    if (line && !said.has(line)) warn(line);
    said.add(line);
  }
  return doc;
}
