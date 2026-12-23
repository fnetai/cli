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
import { classifyPlayWritePath, resolveValue } from './project-paths.js';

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
const QUOTED_PARENT_RE = /['"`](\.\.\/(?!\.\.\/)[^'"`\s)]+)['"`]/g;
const CMD_PARENT_RE = /(?<![A-Za-z0-9_./-])(\.\.\/(?!\.\.\/)[^\s'"`;|&)]+)/g;
const CMD_TEST_TOKEN_RE = /(?<![A-Za-z0-9_./-])(\.\.\/[^\s'"`;|&)]+)/g;
const WORKSPACE_CMDS = new Set(['bun', 'cargo', 'with', 'cli', 'cli:dev', 'serve', 'watch', 'app', 'compile', 'cdk', 'aws']);
const REMOVED_CMDS = new Set(['node', 'npm', 'npx']);
const FNET_CMD_RE = /(?:^|\s)(fnode|fnet)\s+([a-z0-9:_-]+)\b/;
const RUST_FLAT_ENTRIES = new Set(['target', 'Cargo.toml', 'Cargo.lock']);
const TSCONFIG_RE = /^tsconfig(\..+)?\.json$/i;
const GLOB_CHAR_RE = /[*?[\]{}]/;
const DEFAULT_FLOWS_FILES = ['fnet/flows.yaml', 'flow.main.yaml', 'src/index.yml', 'src/index.yaml'];
const PLAY_WRITE_INLINE_RE = /^flows\.(?:\$play(?:\.[^.]+)?|\$meta\.play(?:-[^.]+)?)\.steps\.write\.file$/;
const PLAY_WRITE_FLOWS_RE = /^(?:\$play(?:\.[^.]+)?|\$meta\.play(?:-[^.]+)?)\.steps\.write\.file$/;
const posix = (p) => p.split(path.sep).join('/');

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

/** Strip glob suffix (`*`, `?`, `[`, `{`) from a test path token so `bun test` gets a directory. */
function dirWithoutGlob(token) {
  const parts = token.split('/');
  const idx = parts.findIndex((p) => GLOB_CHAR_RE.test(p));
  if (idx < 0) return token;
  const kept = parts.slice(0, idx).join('/');
  return kept || '.';
}

function normalizeBunTestTarget(token) {
  const base = dirWithoutGlob(token);
  if (base.startsWith('../') && !base.startsWith('../../')) return `../${base}`;
  return base;
}

function rewriteYamlFilePaths({ filePath, projectDir, places, dryRun, isRootFile, isFlowsFile }) {
  const text = fs.readFileSync(filePath, 'utf8');
  const lines = new LineCounter();
  const document = parseDocument(text, { lineCounter: lines, keepSourceTokens: true });
  if (document.errors.length > 0) return { changed: [], left: [] };

  const relFile = isRootFile ? undefined : posix(path.relative(projectDir, filePath));
  const edits = [];
  const left = [];
  visit(document, {
    Scalar(key, node, ancestors) {
      if (key === 'key' || typeof node.value !== 'string' || !node.range) return;
      const keys = keysAbove(ancestors);
      let what = null;
      if (isRootFile) {
        const value = kindOf(keys);
        if (value) what = resolveValue(node.value, value, places);
        else if (PLAY_WRITE_INLINE_RE.test(keys)) what = classifyPlayWritePath(node.value, places);
      } else if (isFlowsFile && PLAY_WRITE_FLOWS_RE.test(keys)) {
        what = classifyPlayWritePath(node.value, places);
      }
      if (!what?.now && !what?.notYet && !what?.both) return;
      const [start, end] = node.range;
      const { line } = lines.linePos(start);
      if (what.both) {
        left.push({ ...(relFile ? { file: relFile } : {}), line, from: node.value, reason: 'both' });
        return;
      }
      // An anchor is read in other places too, which need not be paths.
      if (what.notYet || node.anchor) {
        left.push({ ...(relFile ? { file: relFile } : {}), line, from: node.value });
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
  if (edits.length > 0 && !dryRun) fs.writeFileSync(filePath, result);
  return {
    changed: edits.map(({ line, from, to }) => ({ ...(relFile ? { file: relFile } : {}), line, from, to })),
    left,
  };
}

function discoverFlowsFiles(projectDir, rootFilePath) {
  const found = [];
  const seen = new Set();
  const add = (candidate) => {
    const abs = path.resolve(projectDir, candidate);
    if (seen.has(abs) || !fs.existsSync(abs)) return;
    try {
      if (!fs.statSync(abs).isFile()) return;
    } catch {
      return;
    }
    seen.add(abs);
    found.push(abs);
  };
  let text = '';
  try { text = fs.readFileSync(rootFilePath, 'utf8'); } catch { return found; }
  const doc = parseDocument(text);
  if (doc.errors.length === 0) {
    let hasInlineFlows = false;
    let mainPath = null;
    visit(doc, {
      Scalar(key, node, ancestors) {
        if (key === 'key' || typeof node.value !== 'string') return;
        const keys = keysAbove(ancestors);
        if (keys === 'main') mainPath = node.value;
        if ((keys === 'flows' || keys.startsWith('flows.')) && node.value.startsWith('g::file://')) {
          const raw = node.value.slice('g::file://'.length).split('#')[0];
          if (raw) add(raw);
        }
      },
      Map(_key, _node, ancestors) {
        if (keysAbove(ancestors) === 'flows') hasInlineFlows = true;
      },
    });
    if (mainPath) add(mainPath);
    if (!hasInlineFlows && !mainPath) {
      for (const rel of DEFAULT_FLOWS_FILES) {
        const abs = path.resolve(projectDir, rel);
        if (fs.existsSync(abs)) { add(rel); break; }
      }
    }
  }
  return found;
}

/**
 * Rewrites the old paths of the project file in `projectDir`, and (for `fnet`) `write.file` entries in
 * inline or standalone play lists. Returns `{ file, changed, left }`: each change as `{ line, from, to }`
 * (with optional `file` when in a standalone flows file), and in `left` those that have no new form or
 * exist both beside and inside the project. With `dryRun` files stay as they are.
 */
export function migratePaths({ projectDir, kind, dryRun = false }) {
  const found = resolveProjectFile(projectDir, kind, { migrate: false });
  if (!found) return { file: null, changed: [], left: [] };
  const umbrella = workspaceUmbrellaOf(projectDir);
  const places = { projectRoot: projectDir, workspaceDir: umbrella, legacyWorkspaceDir: umbrella };

  const rootRes = rewriteYamlFilePaths({
    filePath: found.path,
    projectDir,
    places,
    dryRun,
    isRootFile: true,
    isFlowsFile: false,
  });
  const changed = [...rootRes.changed];
  const left = [...rootRes.left];

  if (kind === 'fnet') {
    for (const flowsFile of discoverFlowsFiles(projectDir, found.path)) {
      const res = rewriteYamlFilePaths({
        filePath: flowsFile,
        projectDir,
        places,
        dryRun,
        isRootFile: false,
        isFlowsFile: true,
      });
      changed.push(...res.changed);
      left.push(...res.left);
    }
  }
  return { file: found.path, changed, left };
}

function isCommentLine(line) {
  const trimmed = line.trim();
  return trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*') || trimmed.startsWith('#');
}

function shouldScanWorkspaceRefFile(relPosix) {
  const base = path.posix.basename(relPosix);
  if (base === 'package-lock.json' || base === 'bun.lock' || base === 'bun.lockb' || base === 'Cargo.lock') return false;
  if (/^Dockerfile(\.|$)/i.test(base)) return true;
  if (relPosix.startsWith('.github/workflows/') && (base.endsWith('.yml') || base.endsWith('.yaml'))) return true;
  const ext = path.posix.extname(base).toLowerCase();
  if (ext === '.json') {
    return base === 'package.json' || TSCONFIG_RE.test(base) || relPosix.startsWith('.vscode/');
  }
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

    // 1. Flat .workspace/<entry> references in tests, scripts, workflows, package.json, tsconfig*.json, .vscode/*.json, Dockerfiles
    if (shouldScanWorkspaceRefFile(rel)) {
      for (let i = 0; i < fileLines.length; i++) {
        const line = fileLines[i];
        WORKSPACE_REF_RE.lastIndex = 0;
        let match;
        while ((match = WORKSPACE_REF_RE.exec(line)) !== null) {
          const entry = match[1];
          const rt = RUST_FLAT_ENTRIES.has(entry)
            ? 'rust'
            : (entry === '.out' ? '<name>' : defaultRuntime);
          workspaceRefs.push({
            file: rel,
            line: i + 1,
            from: match[0],
            to: `${WORKSPACE}/${rt}/${entry}`,
          });
        }
      }
    }

    // 2. Single-level quoted ../x paths in user source code (programs run in .workspace/<name>/,
    //    so the new form is always ../ + old). Skips imports, require, import.meta, __dirname,
    //    comments, Rust include_str!/include_bytes!/#[path], and already-migrated ../../x paths.
    const ext = path.posix.extname(rel).toLowerCase();
    if (rel.startsWith('src/') && SOURCE_EXTS.has(ext)) {
      for (let i = 0; i < fileLines.length; i++) {
        const line = fileLines[i];
        if (isCommentLine(line)) continue;
        if (IMPORT_OR_META_RE.test(line)) continue;
        const inFileCall = WORKING_FOLDER_CALL_RE.test(line);
        QUOTED_PARENT_RE.lastIndex = 0;
        let match;
        while ((match = QUOTED_PARENT_RE.exec(line)) !== null) {
          const relTarget = match[1];
          const flatExists = fs.existsSync(path.resolve(root, relTarget.slice(3)));
          if (!flatExists && !inFileCall) continue;
          sourcePaths.push({
            file: rel,
            line: i + 1,
            from: relTarget,
            to: `../${relTarget}`,
          });
        }
      }
    }
  }

  // 3. commands: entries invoking fnode/fnet (removed node/npm/npx, bun test globs/depth, other workspace commands)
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
        const { line } = lineCounter.linePos(node.range[0]);
        for (const rawSeg of node.value.split(/&&|\|\||[;|\n]/)) {
          const seg = rawSeg.trim();
          const cmdMatch = FNET_CMD_RE.exec(seg);
          if (!cmdMatch) continue;
          const [, bin, sub] = cmdMatch;
          if (REMOVED_CMDS.has(sub)) {
            if (sub === 'node' && /\s--test\b/.test(seg)) {
              const afterTest = seg.slice(seg.indexOf('--test') + '--test'.length).trim();
              const tokenMatch = /^([^\s'"`;|&]+)/.exec(afterTest);
              const rawTarget = tokenMatch ? tokenMatch[1] : '../tests';
              commandPaths.push({
                file: relFile,
                line,
                from: seg,
                to: `${bin} bun test ${normalizeBunTestTarget(rawTarget)}`,
              });
            } else {
              commandPaths.push({
                file: relFile,
                line,
                from: seg,
                to: `removed command (${bin} ${sub}); see run-npm-node-or-bun-inside-a-project.md`,
              });
            }
            continue;
          }
          if (!WORKSPACE_CMDS.has(sub)) continue;
          if (sub === 'bun' && /\bbun\s+test\b/.test(seg)) {
            const afterTest = seg.slice(seg.search(/\bbun\s+test\b/));
            CMD_TEST_TOKEN_RE.lastIndex = 0;
            let match;
            while ((match = CMD_TEST_TOKEN_RE.exec(afterTest)) !== null) {
              const tok = match[1];
              const next = normalizeBunTestTarget(tok);
              if (next !== tok) {
                commandPaths.push({ file: relFile, line, from: tok, to: next });
              }
            }
            continue;
          }
          CMD_PARENT_RE.lastIndex = 0;
          let match;
          while ((match = CMD_PARENT_RE.exec(seg)) !== null) {
            const relTarget = match[1];
            commandPaths.push({ file: relFile, line, from: relTarget, to: `../${relTarget}` });
          }
        }
      },
    });
  }

  return { workspaceRefs, sourcePaths, commandPaths };
}

/**
 * Format `scanMigrationHints` output as one line per `(file, from, to)` with comma-separated line
 * numbers, ending with a single sentence stating nothing was edited (empty array when no hints).
 */
export function formatMigrationHints(hints) {
  const all = [
    ...(hints?.workspaceRefs ?? []),
    ...(hints?.sourcePaths ?? []),
    ...(hints?.commandPaths ?? []),
  ];
  if (all.length === 0) return [];
  const grouped = new Map();
  for (const item of all) {
    const key = `${item.file}\0${item.from}\0${item.to}`;
    let entry = grouped.get(key);
    if (!entry) {
      entry = { file: item.file, from: item.from, to: item.to, lines: new Set() };
      grouped.set(key, entry);
    }
    entry.lines.add(item.line);
  }
  const lines = Array.from(grouped.values()).map((entry) => {
    const lineNums = Array.from(entry.lines).sort((a, b) => a - b).join(',');
    return `${entry.file}:${lineNums}  ${entry.from} -> ${entry.to}`;
  });
  lines.push('None of the files above were edited; update them by hand.');
  return lines;
}
