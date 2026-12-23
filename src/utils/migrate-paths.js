/**
 * The second part of fnode migrate / fnet migrate: paths of the project file that count from the workspace
 * folder (`../template`) are written from the project root (`template`); see utils/project-paths.js for the
 * rule (fnetai/cli#484). Only the values change, so comments, order and quotes stay.
 */
import fs from 'node:fs';
import { parse, parseDocument, visit, isScalar, isPair, LineCounter } from 'yaml';
import { resolveProjectFile } from './project-file.js';
import { workspaceUmbrellaOf } from './workspace.js';
import { resolveValue } from './project-paths.js';

/** The keys above a value, as one text without their tags: `features.copy.options.targets.src`. */
const keysAbove = (ancestors) => ancestors
  .filter((one) => isPair(one) && isScalar(one.key))
  .map((one) => String(one.key.value).replace(/^(?:t::[^:]+::|s::)+/, ''))
  .join('.');

/** What kind of path is below these keys, or null. Only these: a step of a flow may have a `copy:` of its own. */
function kindOf(keys) {
  if (/^features\.copy(\.options|_options)\.targets\.src$/.test(keys)) return 'src';
  return /^dependencies\.(?:.+\.)?(version|path)$/.exec(keys)?.[1] ?? null;
}

/** A value as it is written without quotes, in quotes when YAML would read it as something else (`*.md`). */
function plain(value) {
  let read;
  try {
    read = parse(`[${value}]`)?.[0];
  } catch {
    read = undefined;
  }
  return read === value ? value : `'${value.replaceAll("'", "''")}'`;
}

/**
 * Rewrites the old paths of the project file in `projectDir`. Returns `{ file, changed, left }`: each change as
 * `{ line, from, to }`, and in `left` those that have no new form (the warning of the build says why). With
 * `dryRun` the file stays as it is.
 */
export function migratePaths({ projectDir, kind, dryRun = false }) {
  const found = resolveProjectFile(projectDir, kind, { migrate: false });
  if (!found) return { file: null, changed: [], left: [] };
  const text = fs.readFileSync(found.path, 'utf8');
  const lines = new LineCounter();
  const document = parseDocument(text, { lineCounter: lines, keepSourceTokens: true });
  if (document.errors.length > 0) return { file: found.path, changed: [], left: [] };

  const umbrella = workspaceUmbrellaOf(projectDir);
  const places = { projectRoot: projectDir, workspaceDir: umbrella, legacyWorkspaceDir: umbrella };
  const edits = [];
  const left = [];
  visit(document, {
    Scalar(key, node, ancestors) {
      if (key === 'key' || typeof node.value !== 'string' || !node.range) return;
      const value = kindOf(keysAbove(ancestors));
      const what = value && resolveValue(node.value, value, places);
      if (!what?.now && !what?.notYet) return;
      const [start, end] = node.range;
      const { line } = lines.linePos(start);
      // An anchor is read in other places too, which need not be paths.
      if (what.notYet || node.anchor) {
        left.push({ line, from: node.value });
        return;
      }
      const written = text.slice(start, end);
      const at = written.indexOf(node.value);
      if (at < 0) return; // written with escapes or over several lines: the build goes on naming it
      const now = node.type === 'PLAIN' ? plain(what.now) : what.now;
      edits.push({ start: start + at, end: start + at + node.value.length, now, line, from: node.value, to: what.now });
    },
  });
  edits.sort((a, b) => a.start - b.start);

  let result = '';
  let last = 0;
  for (const edit of edits) {
    result += text.slice(last, edit.start) + edit.now;
    last = edit.end;
  }
  result += text.slice(last);
  if (edits.length > 0 && !dryRun) fs.writeFileSync(found.path, result);
  return { file: found.path, changed: edits.map(({ line, from, to }) => ({ line, from, to })), left };
}
