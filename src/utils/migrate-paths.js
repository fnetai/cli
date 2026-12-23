/**
 * The second part of fnode migrate / fnet migrate: paths of the project file that count from the workspace
 * folder (`../template`) are written from the project root (`template`); see utils/project-paths.js for the
 * rule (fnetai/cli#484). Only the values change, so comments, order and quotes stay.
 *
 * Also provides `scanMigrationHints` (read-only: never edits user source) to list:
 * - flat `.workspace/<old-entry>` references in tests, scripts, workflows, package.json, Dockerfiles
 * - working-folder `../` paths in user source code (skipping relative imports, import.meta.dir, __dirname, include_str!)
 * - `commands:` entries in fnode.yml / fnet.yml that contain `../`
 */
import fs from 'node:fs';
import path from 'node:path';
import { parse, parseDocument, visit, isScalar, isPair, LineCounter } from 'yaml';
import { resolveProjectFile } from './project-file.js';
import { FLAT_WORKSPACE_ENTRIES, WORKSPACE, workspaceUmbrellaOf } from './workspace.js';
import { resolveValue } from './project-paths.js';

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const FLAT_ENTRY_ALT = [...FLAT_WORKSPACE_ENTRIES]
  .filter((name) => name !== '.fnet-workspace.json')
  .sort((a, b) => b.length - a.length)
  .map(escapeRe)
  .join('|');
const WORKSPACE_REF_RE = new RegExp(`(?<![\\w.-])${escapeRe(WORKSPACE)}\\/(${FLAT_ENTRY_ALT})(?![\\w.-])`, 'g');

const SKIP_DIRS = new Set(['node_modules', WORKSPACE, 'target', '.git', 'dist', 'build', '.out', '.cache', '.package']);
const SCAN_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.sh', '.bash', '.py', '.yml', '.yaml', '.json']);
const SOURCE_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.rs']);

const IMPORT_OR_META_RE = /\b(import\s+[\s\S]*?\bfrom\b|export\s+[\s\S]*?\bfrom\b|import\s*\(|require\s*\(|import\.meta\.(dir|dirname|url)|__dirname|__filename|fileURLToPath|include_str!\s*\(|include_bytes!\s*\(|#\[path\b|^\s*(use|mod)\s+)/;
const WORKING_FOLDER_CALL_RE = /\b(fs\.|readFile|writeFile|existsSync|readdir|mkdir|rmSync|unlink|statSync|lstatSync|copyFile|createReadStream|createWriteStream|Bun\.file|Bun\.write|path\.resolve\s*\(|process\.cwd\s*\(|std::fs::|File::open|Path::new|PathBuf::from)/;
const QUOTED_PARENT_RE = /['"`](\.\.\/[^'"`\s)]+)['"`]/g;
const CMD_PARENT_RE = /(?<![A-Za-z0-9_./-])(\.\.\/[^\s'"`;|&)]+)/g;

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
 * `{ line, from, to }`, and in `left` those that have no new form or exist both beside and inside the project.
 * With `dryRun` the file stays as it is.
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
      if (!what?.now && !what?.notYet && !what?.both) return;
      const [start, end] = node.range;
      const { line } = lines.linePos(start);
      if (what.both) {
        left.push({ line, from: node.value, reason: 'both' });
        return;
      }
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

function isCommentLine(line) {
  const trimmed = line.trim();
  return trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*') || trimmed.startsWith('#');
}

function shouldScanWorkspaceRefFile(relPosix) {
  const base = path.posix.basename(relPosix);
  if (base === 'package-lock.json' || base === 'bun.lock' || base === 'bun.lockb' || base === 'Cargo.lock') return false;
  if (/^Dockerfile(\.|$)/i.test(base)) return true;
  if (base === 'package.json') return true;
  if (relPosix.startsWith('.github/workflows/') && (base.endsWith('.yml') || base.endsWith('.yaml'))) return true;
  const ext = path.posix.extname(base).toLowerCase();
  return SCAN_EXTS.has(ext);
}

function walkProjectFiles(rootDir) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(path.join(dir, entry.name));
      } else if (entry.isFile()) {
        const full = path.join(dir, entry.name);
        out.push({ full, rel: path.relative(rootDir, full).split(path.sep).join('/') });
      }
    }
  };
  walk(rootDir);
  return out;
}

/**
 * Read-only migration hint scanner. Never edits any file.
 * Returns `{ workspaceRefs, sourcePaths, commandPaths }`.
 */
export function scanMigrationHints(projectDir, { defaultRuntime = 'bun' } = {}) {
  const workspaceRefs = [];
  const sourcePaths = [];
  const commandPaths = [];
  const root = path.resolve(projectDir);
  const files = walkProjectFiles(root);

  for (const { full, rel } of files) {
    let text;
    try {
      const stat = fs.statSync(full);
      if (stat.size > 1024 * 1024) continue;
      text = fs.readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    if (text.includes('\0')) continue;
    const fileLines = text.split(/\r?\n/);

    // 1. Flat .workspace/<entry> references in tests, scripts, workflows, package.json, Dockerfiles
    if (shouldScanWorkspaceRefFile(rel)) {
      for (let i = 0; i < fileLines.length; i++) {
        const line = fileLines[i];
        WORKSPACE_REF_RE.lastIndex = 0;
        let match;
        while ((match = WORKSPACE_REF_RE.exec(line)) !== null) {
          const entry = match[1];
          const rt = (entry === 'target' || entry === 'Cargo.toml' || entry === 'Cargo.lock') ? 'rust' : defaultRuntime;
          workspaceRefs.push({
            file: rel,
            line: i + 1,
            from: match[0],
            to: `${WORKSPACE}/${rt}/${entry}`,
          });
        }
      }
    }

    // 2. Working-folder ../ paths in user source code (NEVER relative imports, import.meta.dir, __dirname, include_str!)
    const ext = path.posix.extname(rel).toLowerCase();
    if (rel.startsWith('src/') && SOURCE_EXTS.has(ext)) {
      for (let i = 0; i < fileLines.length; i++) {
        const line = fileLines[i];
        if (isCommentLine(line)) continue;
        if (IMPORT_OR_META_RE.test(line)) continue;
        if (!WORKING_FOLDER_CALL_RE.test(line)) continue;
        QUOTED_PARENT_RE.lastIndex = 0;
        let match;
        while ((match = QUOTED_PARENT_RE.exec(line)) !== null) {
          const relTarget = match[1];
          const stripped = relTarget.slice(3);
          const insideExists = stripped && fs.existsSync(path.resolve(root, stripped));
          sourcePaths.push({
            file: rel,
            line: i + 1,
            from: relTarget,
            to: insideExists ? stripped : `check path (runs from project root or workspace)`,
          });
        }
      }
    }
  }

  // 3. commands: entries in fnode.yml / fnet.yml containing ../
  for (const kind of ['fnode', 'fnet']) {
    const found = resolveProjectFile(root, kind, { migrate: false });
    if (!found) continue;
    let text;
    try {
      text = fs.readFileSync(found.path, 'utf8');
    } catch {
      continue;
    }
    const lineCounter = new LineCounter();
    const doc = parseDocument(text, { lineCounter });
    if (doc.errors.length > 0) continue;
    const relFile = path.relative(root, found.path).split(path.sep).join('/');
    visit(doc, {
      Scalar(key, node, ancestors) {
        if (key === 'key' || typeof node.value !== 'string' || !node.range) return;
        const keys = keysAbove(ancestors);
        if (!keys.startsWith('commands.')) return;
        CMD_PARENT_RE.lastIndex = 0;
        let match;
        while ((match = CMD_PARENT_RE.exec(node.value)) !== null) {
          const relTarget = match[1];
          const { line } = lineCounter.linePos(node.range[0]);
          const stripped = relTarget.slice(3);
          const inRoot = stripped && fs.existsSync(path.resolve(root, stripped));
          const inParent = fs.existsSync(path.resolve(root, relTarget));
          const note = inRoot && !inParent
            ? `suggested: ${stripped}`
            : 'verify: commands run from the project root, not the workspace';
          commandPaths.push({ file: relFile, line, from: relTarget, note });
        }
      },
    });
  }

  return { workspaceRefs, sourcePaths, commandPaths };
}
