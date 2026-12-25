'use strict';
/**
 * Nunjucks branch-coverage instrumenter for scripts/verify-templates-baseline.mjs --coverage.
 *
 * Loaded ONLY from a temporary clone of node_modules/nunjucks/src/compiler.js — never from
 * a worktree checkout. Instruments:
 *   - `<rel>#0`: template entered (skipped for templates starting with `{% extends`)
 *   - `<rel>#<n>`: every `if`, `elif`, `else`, `for`, `macro` branch body entered
 *   - `<rel>#<ifN>:F`: synthetic false side of every `if` / `if...elif...` chain with no `else`
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = process.env.TPL_ROOT;
const USER_ROOT = process.env.TPL_USER_ROOT;
const OUT = process.env.TPL_OUT;

const sha1 = (s) => crypto.createHash('sha1').update(String(s).replace(/\n$/, '')).digest('hex');

let contentIndex;
function walkFiles(dir, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, acc);
    else if (entry.isFile()) acc.push(full);
  }
  return acc.sort();
}

function lookupByContent(src) {
  if (!contentIndex) {
    contentIndex = new Map();
    for (const full of walkFiles(ROOT)) {
      const k = sha1(fs.readFileSync(full, 'utf8'));
      if (!contentIndex.has(k)) contentIndex.set(k, []);
      contentIndex.get(k).push(path.relative(ROOT, full).split(path.sep).join('/'));
    }
  }
  return contentIndex.get(sha1(src));
}

const seen = new Set();
globalThis.__cov = function __cov(id) {
  if (!seen.has(id)) {
    seen.add(id);
    if (OUT) fs.appendFileSync(OUT, id + '\n');
  }
  return '';
};

const TAG_RE =
  /\{#[\s\S]*?#\}|\{%-?\s*raw\s*-?%\}[\s\S]*?\{%-?\s*endraw\s*-?%\}|\{%-?\s*(if|elseif|elif|else|endif|for|endfor|macro)\b(?:'[^']*'|"[^"]*"|[^%'"]|%(?!\}))*?%\}/g;

/**
 * Computes all coverage points for a template source:
 *   - entry points for `if`, `elif`, `else`, `for`, `macro` (`key = String(n)`)
 *   - synthetic false branch points for `if` chains without `else` (`key = `${ifN}:F``)
 */
function analyze(src) {
  const points = [];
  const edits = [];
  const stack = [];
  let seq = 0;

  // Precompute line offsets once for O(log N) line lookup
  const lineStarts = [0];
  for (let i = 0; i < src.length; i++) {
    if (src.charCodeAt(i) === 10) lineStarts.push(i + 1);
  }
  const lineOf = (idx) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= idx) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };

  TAG_RE.lastIndex = 0;
  let m;
  while ((m = TAG_RE.exec(src))) {
    const kw = m[1];
    if (!kw) continue; // comment or raw block
    const rawTag = m[0];
    const start = m.index;
    const end = TAG_RE.lastIndex;
    const trimEnd = /-%\}$/.test(rawTag);
    const trimStart = /^\{%-/.test(rawTag);
    const line = lineOf(start);
    const label = rawTag.replace(/\s+/g, ' ');

    if (kw === 'if') {
      const n = ++seq;
      stack.push({ kind: 'if', hasElse: false, idx: n, line, label });
      points.push({ key: String(n), kind: 'if', line, tag: label });
      edits.push({ pos: end, kind: 'enter', key: String(n), trim: trimEnd });
    } else if (kw === 'elif' || kw === 'elseif') {
      const n = ++seq;
      points.push({ key: String(n), kind: 'elif', line, tag: label });
      edits.push({ pos: end, kind: 'enter', key: String(n), trim: trimEnd });
    } else if (kw === 'else') {
      const n = ++seq;
      const top = stack[stack.length - 1];
      if (top && top.kind === 'if') top.hasElse = true;
      points.push({ key: String(n), kind: 'else', line, tag: label });
      edits.push({ pos: end, kind: 'enter', key: String(n), trim: trimEnd });
    } else if (kw === 'endif') {
      const top = stack[stack.length - 1];
      if (top && top.kind === 'if') {
        stack.pop();
        if (!top.hasElse) {
          const fKey = `${top.idx}:F`;
          points.push({
            key: fKey,
            kind: 'if-false',
            line: top.line,
            tag: `${top.label} [false branch]`,
          });
          edits.push({
            pos: start,
            kind: 'synth-else',
            key: fKey,
            trimStart,
          });
        }
      }
    } else if (kw === 'for') {
      const n = ++seq;
      stack.push({ kind: 'for', idx: n, line, label });
      points.push({ key: String(n), kind: 'for', line, tag: label });
      edits.push({ pos: end, kind: 'enter', key: String(n), trim: trimEnd });
    } else if (kw === 'endfor') {
      const top = stack[stack.length - 1];
      if (top && top.kind === 'for') stack.pop();
    } else if (kw === 'macro') {
      const n = ++seq;
      points.push({ key: String(n), kind: 'macro', line, tag: label });
      edits.push({ pos: end, kind: 'enter', key: String(n), trim: trimEnd });
    }
  }

  return { points, edits };
}

function instrument(src, name) {
  if (!OUT || !ROOT || typeof src !== 'string') return src;

  let rel = null;
  if (name && path.isAbsolute(String(name))) {
    const candidate = path.relative(ROOT, String(name)).split(path.sep).join('/');
    if (candidate && !candidate.startsWith('..') && fs.existsSync(path.join(ROOT, candidate))) {
      rel = candidate;
    }
  }

  const analysis = analyze(src);
  let files;
  if (rel) {
    const diskPoints = analyze(fs.readFileSync(path.join(ROOT, rel), 'utf8')).points;
    if (analysis.points.length !== diskPoints.length) {
      throw new Error(`Coverage point count mismatch for ${rel}: mem=${analysis.points.length} disk=${diskPoints.length}`);
    }
    files = [rel];
  } else {
    files = lookupByContent(src);
  }

  if (!files || files.length === 0) {
    // Skip user-provided additional_template_dir templates living inside the fixture project dir.
    if (USER_ROOT && name && path.isAbsolute(String(name))) {
      const userRel = path.relative(USER_ROOT, String(name));
      if (userRel && !userRel.startsWith('..')) return src;
    }
    fs.appendFileSync(
      OUT + '.unmatched',
      JSON.stringify({ name: String(name || ''), head: src.slice(0, 90) }) + '\n'
    );
    return src;
  }

  const id = files.join('|');
  const callExpr = (key, trim) =>
    (trim ? '{{- ' : '{{ ') + `__cov(${JSON.stringify(`${id}#${key}`)})` + (trim ? ' -}}' : ' }}');

  let out = /^\s*\{%-?\s*extends/.test(src) ? '' : callExpr('0', false);
  let at = 0;
  // Edits are strictly non-decreasing in position
  for (const edit of analysis.edits) {
    out += src.slice(at, edit.pos);
    if (edit.kind === 'enter') {
      out += callExpr(edit.key, edit.trim);
    } else if (edit.kind === 'synth-else') {
      const elseTag = edit.trimStart ? '{%- else -%}' : '{% else %}';
      out += elseTag + callExpr(edit.key, edit.trimStart);
    }
    at = edit.pos;
  }
  out += src.slice(at);
  return out;
}

module.exports = instrument;
module.exports.analyze = analyze;
module.exports.walkFiles = walkFiles;
module.exports.sha1 = sha1;
