/**
 * The paths a project file writes (fnetai/cli#484).
 *
 * They are read from the project root, the folder of `fnode.yml` or `fnet.yml`. The build works in the
 * workspace, below that folder, so each is rewritten here, once, to what it is from there. The rest of the
 * build and the templates see only workspace paths.
 *
 * Up to 1.71.0 they were read from the workspace, so a file of the project was written with a leading `../`.
 * That form keeps its meaning and is named in a warning.
 */
import fs from 'node:fs';
import path from 'node:path';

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

/**
 * One path of the project file, as it is written from the workspace: `{ path }`. A path of the old form also
 * says how to write it from the project root: `now`, or `notYet` when that would name something else.
 *
 * - `../x` that names something from the workspace has the old form and keeps its meaning.
 * - In `copy:` (`copied`), `node_modules/x` and `dist/x` are the workspace's own: what the build installs
 *   and writes.
 * - Anything else is taken from the project root when it is there (`other`: and it was another file before). What is not there may be a file the build
 *   writes into the workspace, so it stays as it is.
 */
export const WRITTEN_COPY_SRC = Symbol.for('fnet.writtenCopySrc');

function assertLegacyWorkspaceDir(legacyWorkspaceDir, fnName) {
  if (typeof legacyWorkspaceDir !== 'string' || !legacyWorkspaceDir.trim()) {
    throw new Error(`${fnName} requires legacyWorkspaceDir.`);
  }
}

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
    if (old) {
      const now = relative(projectRoot, old);
      const again = fromWorkspace(now, { projectRoot, workspaceDir, legacyWorkspaceDir, copied });
      const resolvedOld = relative(workspaceDir, old);
      const same = !again.now && !again.notYet && path.posix.normalize(again.path) === path.posix.normalize(resolvedOld);
      return same ? { path: resolvedOld, now } : { path: resolvedOld, notYet: now };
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

/** What becomes of one value: `{ value, now, notYet, other }`, or null when it holds no path. */
export function resolveValue(value, kind, { projectRoot, workspaceDir, legacyWorkspaceDir }) {
  assertLegacyWorkspaceDir(legacyWorkspaceDir, 'resolveValue');
  const parts = pathIn(value, kind);
  if (!parts) return null;
  const [before, written] = parts;
  const found = fromWorkspace(written, { projectRoot, workspaceDir, legacyWorkspaceDir, copied: kind === 'src' });
  const whole = (text) => (text === undefined ? undefined : before + text);
  return { value: before + found.path, now: whole(found.now), notYet: whole(found.notYet), other: found.other === true };
}

function messageFor({ key, written, kind, now, notYet, other }) {
  if (now) return `Warning: ${key}: "${written}" counts from the workspace folder. Write it from the project root: "${now}" (${kind} migrate does it). A later version will not take the old form.`;
  if (notYet) return `Warning: ${key}: "${written}" counts from the workspace folder. From the project root it would be "${notYet}", which names something else: give what it names another place or name. A later version will not take the old form.`;
  if (other) return `Warning: ${key}: "${written}" is read from the project root. Up to 1.71.0 it was the file of that name the build writes.`;
  return null;
}

/**
 * Rewrites the paths of a parsed project document in place, to what they are from the workspace.
 * `warn` is called with one line for each path that has the old form.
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
    place.in[place.field] = found.value;
    const line = messageFor({ ...found, key: place.key, written, kind });
    if (line && !said.has(line)) warn(line);
    said.add(line);
  }
  return doc;
}
