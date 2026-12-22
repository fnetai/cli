/**
 * fnode migrate / fnet migrate: moves a project from the removed node runtime (or no explicit
 * runtime line) to bun (`runtime.type: bun`), verifying that the project builds on bun before
 * updating the project file in place. Edits only the lines it needs so comments and order stay.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resolveProjectFile } from './project-file.js';
import { WORKSPACE, workspaceOf } from './workspace.js';

const SKIPPED = new Set([WORKSPACE, 'node_modules', '.git', '.fnet', '.out', '.package', '.cache', '.dev', '.bin', 'target']);

/** The untagged runtime.type the project file says, and where. */
export function readRuntime(text) {
  const lines = text.split(/\r?\n/);
  let featuresAt = -1;
  let featuresEmptyMap = false;
  const found = { type: null, line: -1, blockEnd: -1, featuresAt: -1, featuresEmptyMap: false, form: null, cjsLine: -1, cjsValue: null };

  for (let i = 0; i < lines.length; i++) {
    const topRuntime = lines[i].match(/^(s::)?features\.runtime\.type:\s*["']?([A-Za-z]+)["']?\s*(#.*)?$/);
    if (topRuntime) {
      found.type = topRuntime[2];
      found.line = i;
      found.form = 'top';
    }
    const topCjs = lines[i].match(/^(s::)?features\.cjs:\s*["']?(true|false)["']?\s*(#.*)?$/i);
    if (topCjs) {
      found.cjsLine = i;
      found.cjsValue = topCjs[2].toLowerCase();
    }
    const feat = lines[i].match(/^features:\s*(\{\s*\})?\s*(#.*)?$/);
    if (feat && featuresAt < 0) {
      featuresAt = i;
      featuresEmptyMap = Boolean(feat[1]);
    }
  }
  found.featuresAt = featuresAt;
  found.featuresEmptyMap = featuresEmptyMap;
  if (featuresAt < 0 || featuresEmptyMap) return found;

  let featuresIndent = null;
  for (let i = featuresAt + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^\S/.test(line)) break; // the next top-level key
    if (featuresIndent === null && line.trim() && !line.trim().startsWith('#')) {
      featuresIndent = line.length - line.trimStart().length;
    }
    const flat = line.match(/^(\s+)(s::)?runtime\.type:\s*["']?([A-Za-z]+)["']?\s*(#.*)?$/);
    if (flat && flat[1].length === featuresIndent) {
      found.type = flat[3];
      found.line = i;
      found.blockEnd = i;
      found.form = 'flat';
    }
    const block = line.match(/^(\s+)(s::)?runtime:\s*(#.*)?$/);
    if (block && block[1].length === featuresIndent) {
      const indent = block[1].length;
      let lastInBlock = i;
      for (let j = i + 1; j < lines.length; j++) {
        const inner = lines[j];
        if (inner.trim() === '' || inner.trim().startsWith('#')) continue;
        if (inner.length - inner.trimStart().length <= indent) break;
        lastInBlock = j;
        const type = inner.match(/^\s+type:\s*["']?([A-Za-z]+)["']?\s*(#.*)?$/);
        if (type) {
          found.type = type[1];
          found.line = j;
          found.form = 'block';
        }
      }
      if (found.form === 'block' && found.line > i && found.line <= lastInBlock) {
        found.blockEnd = lastInBlock;
      }
    }
    // cjs: directly under features, not a key of the same name deeper down.
    if (line.length - line.trimStart().length === featuresIndent) {
      const cjsMatch = line.match(/^\s+(s::)?cjs:\s*["']?(true|false)["']?\s*(#.*)?$/i);
      if (cjsMatch) {
        found.cjsLine = i;
        found.cjsValue = cjsMatch[2].toLowerCase();
      }
    }
  }
  return found;
}

/** The project file with runtime.type: bun, and cjs: true when asked; the lines it touched. */
export function rewriteProjectFile(text, { cjs }) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const at = readRuntime(text);
  const changed = [];

  if (at.form === 'top' && at.line >= 0) {
    lines[at.line] = lines[at.line].replace(/(type:\s*)["']?[A-Za-z]+["']?/, '$1bun');
    changed.push(lines[at.line].trim());
    if (cjs) {
      if (at.cjsLine >= 0) {
        lines[at.cjsLine] = lines[at.cjsLine].replace(/(cjs:\s*)["']?(?:true|false)["']?/i, '$1true');
        changed.push(lines[at.cjsLine].trim());
      } else {
        lines.splice(at.line + 1, 0, 's::features.cjs: true');
        changed.push('s::features.cjs: true');
      }
    } else if (cjs === false && at.cjsLine >= 0 && at.cjsValue === 'true') {
      lines[at.cjsLine] = lines[at.cjsLine].replace(/(cjs:\s*)["']?(?:true|false)["']?/i, '$1false');
      changed.push(lines[at.cjsLine].trim());
    }
    return { text: lines.join(eol), changed };
  }

  if (at.featuresAt < 0) {
    const tail = lines.length && lines[lines.length - 1] === '' ? lines.length - 1 : lines.length;
    const added = ['features:', '  s::runtime.type: bun', ...(cjs ? ['  s::cjs: true'] : [])];
    lines.splice(tail, 0, ...added);
    changed.push(...added);
    return { text: lines.join(eol), changed };
  }

  if (at.featuresEmptyMap) {
    lines[at.featuresAt] = lines[at.featuresAt].replace(/^features:\s*\{\s*\}/, 'features:');
  }

  const indentOf = () => {
    for (let i = at.featuresAt + 1; i < lines.length; i++) {
      if (lines[i].trim() && !lines[i].trim().startsWith('#')) return lines[i].match(/^(\s*)/)[1] || '  ';
      if (/^\S/.test(lines[i])) break;
    }
    return '  ';
  };
  const indent = indentOf();
  if (at.line >= 0) {
    const before = lines[at.line];
    lines[at.line] = before.replace(/(type:\s*)["']?[A-Za-z]+["']?/, '$1bun');
    changed.push(lines[at.line].trim());
  } else {
    lines.splice(at.featuresAt + 1, 0, `${indent}s::runtime.type: bun`);
    changed.push('s::runtime.type: bun');
  }
  const now = readRuntime(lines.join(eol));
  if (cjs) {
    if (now.cjsLine >= 0) {
      lines[now.cjsLine] = lines[now.cjsLine].replace(/(cjs:\s*)["']?(?:true|false)["']?/i, '$1true');
      changed.push(lines[now.cjsLine].trim());
    } else {
      const after = now.blockEnd >= 0 ? now.blockEnd + 1 : (now.line >= 0 ? now.line + 1 : at.featuresAt + 1);
      lines.splice(after, 0, `${indent}s::cjs: true`);
      changed.push('s::cjs: true');
    }
  } else if (cjs === false && now.cjsLine >= 0 && now.cjsValue === 'true') {
    lines[now.cjsLine] = lines[now.cjsLine].replace(/(cjs:\s*)["']?(?:true|false)["']?/i, '$1false');
    changed.push(lines[now.cjsLine].trim());
  }
  return { text: lines.join(eol), changed };
}

function copyProject(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (SKIPPED.has(entry.name)) continue;
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) copyProject(source, target);
    else if (entry.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(source), target);
    else fs.copyFileSync(source, target);
  }
}

/** This CLI, as a command: the compiled binary, or bun and the script run from source. */
function self() {
  const script = process.argv[1];
  if (script && !script.startsWith('/$bunfs') && fs.existsSync(script)) return [process.execPath, [script]];
  return [process.execPath, []];
}

function build(dir) {
  const [command, args] = self();
  return new Promise((resolve) => {
    const child = spawn(command, [...args, 'build'], {
      cwd: dir,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    child.stdout.on('data', (chunk) => { log += chunk; });
    child.stderr.on('data', (chunk) => { log += chunk; });
    child.on('close', (code) => resolve({ code, log }));
  });
}

function filesUnder(dir, base = dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...filesUnder(full, base));
    else out.push(path.relative(base, full));
  }
  return out.sort();
}

function surfaceOf(dir) {
  const workspace = workspaceOf(dir);
  const pkgFile = path.join(workspace, 'package.json');
  if (!fs.existsSync(pkgFile)) throw new Error(`The build wrote no package.json (${pkgFile}), so there is nothing to compare.`);
  // Source maps and how the types are laid out differ by bundler and are not the package's surface.
  const dist = filesUnder(path.join(workspace, 'dist'), workspace)
    .map((file) => file.split(path.sep).join('/'))
    .filter((file) => !file.endsWith('.map') && !file.includes('/types/'));
  return { dist };
}

/**
 * Moves the project in projectDir to bun. Returns { status, changed, file }.
 * status: 'moved', 'shown' (dry run), 'already'.
 */
export async function migrateToBun({ projectDir, kind, cjs, dryRun = false, log = console.log }) {
  const found = resolveProjectFile(projectDir, kind, { migrate: false });
  if (!found) throw new Error(`No ${kind === 'fnet' ? 'fnet.yml' : 'fnode.yml'} in ${projectDir}.`);
  const text = fs.readFileSync(found.path, 'utf8');
  const rt = readRuntime(text);
  const explicit = rt.type;
  if (explicit === 'bun') return { status: 'already', file: found.path, changed: [] };
  if (explicit && explicit !== 'node') {
    throw Object.assign(new Error(`This project builds with the ${explicit} runtime; migrate moves projects to bun.`), { otherRuntime: explicit });
  }

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-migrate-'));
  try {
    const afterDir = path.join(work, 'after');
    const keepCjs = cjs === false ? false : (cjs === true ? true : rt.cjsValue !== 'false');
    const rewritten = rewriteProjectFile(text, { cjs: keepCjs });
    copyProject(projectDir, afterDir);
    fs.writeFileSync(path.join(afterDir, path.basename(found.path)), rewritten.text);
    log(`Building on bun${keepCjs ? ' with a CommonJS library (cjs: true)' : ''}...`);
    const builtAfter = await build(afterDir);
    if (builtAfter.code !== 0) {
      throw new Error(`The project does not build on bun yet; the project file is not changed:\n${builtAfter.log.trim().split('\n').slice(-12).join('\n')}`);
    }
    const after = surfaceOf(afterDir);

    log('');
    log(`${path.basename(found.path)} would say: ${rewritten.changed.join(', ')}`);
    if (after.dist.length) log(`Bun build outputs: ${after.dist.join(', ')}`);

    if (dryRun) return { status: 'shown', file: found.path, changed: rewritten.changed };
    fs.writeFileSync(found.path, rewritten.text);
    return { status: 'moved', file: found.path, changed: rewritten.changed };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
