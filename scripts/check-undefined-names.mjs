#!/usr/bin/env bun
/**
 * Fast undefined-name check over src/**\/*.{js,mjs} using the pinned TypeScript compiler.
 *
 * Runs with allowJs + checkJs + noEmit + noResolve + types: [] + typeRoots: [] +
 * moduleDetection: force, filtering diagnostics to ONLY TS2304, TS2552, and TS18004
 * minus an explicit list of runtime globals and a narrow, stale-checked allowlist.
 *
 * Catches accidental ReferenceErrors like dropped `let target` or dropped `const { data: inputs }`
 * in ~0.8 s without needing full type definitions or module resolution.
 */
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const TARGET_CODES = new Set([2304, 2552, 18004]);

export const RUNTIME_GLOBALS = new Set([
  'Bun',
  'process',
  'Buffer',
  'console',
  'fetch',
  'URL',
  'URLSearchParams',
  'setTimeout',
  'clearTimeout',
  'setInterval',
  'clearInterval',
  'setImmediate',
  'clearImmediate',
  'AbortController',
  'AbortSignal',
  'TextEncoder',
  'TextDecoder',
  'structuredClone',
  'performance',
  'globalThis',
  'queueMicrotask',
  'crypto',
  'Blob',
  'File',
  'FormData',
  'Headers',
  'Request',
  'Response',
  'ReadableStream',
  'WritableStream',
  'TransformStream',
  'Event',
  'EventTarget',
  'MessageChannel',
  'MessagePort',
  'WebSocket',
  'atob',
  'btoa',
  'DOMException',
]);

// Narrow, explicit allowlist keyed by "<posixRelPath>:<identifier>".
export const DEFAULT_ALLOWLIST = new Set([
  // Pre-existing generated peggy grammar catch block; error swallowed and result.next is unread in src/builder.
  // Tracked for Part IV (do not fix here).
  'src/builder/expression/grammar.js:parse',
]);

function walkJsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJsFiles(full, out);
    else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) out.push(full);
  }
  return out;
}

function extractName(msg) {
  const m = msg.match(
    /Cannot find name '([^']+)'|No value exists in scope for the shorthand property '([^']+)'/
  );
  return m ? (m[1] || m[2]) : msg;
}

/**
 * Check JS/MJS files for undefined names using TypeScript.
 *
 * @param {object} [opts]
 * @param {string} [opts.rootDir] - Repo root (defaults to parent of scripts/)
 * @param {string[]} [opts.files] - Explicit file list to check (disables stale-allowlist checks)
 * @param {Set<string>} [opts.allowlist] - Allowlist of "<relPath>:<name>" entries
 */
export function checkUndefinedNames({
  rootDir = path.resolve(import.meta.dir, '..'),
  files = null,
  allowlist = DEFAULT_ALLOWLIST,
} = {}) {
  const t0 = performance.now();
  const isFullScan = !Array.isArray(files);
  const targetFiles = isFullScan
    ? walkJsFiles(path.join(rootDir, 'src')).sort()
    : files.map((f) => path.resolve(f));

  const options = {
    allowJs: true,
    checkJs: true,
    noEmit: true,
    noResolve: true,
    types: [],
    typeRoots: [],
    moduleDetection: ts.ModuleDetectionKind.Force,
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
  };

  const program = ts.createProgram(targetFiles, options);
  const errors = [];
  const usedAllowlist = new Set();

  for (const d of ts.getPreEmitDiagnostics(program)) {
    if (!TARGET_CODES.has(d.code)) continue;
    const message = ts.flattenDiagnosticMessageText(d.messageText, ' ');
    const name = extractName(message);
    if (RUNTIME_GLOBALS.has(name)) continue;

    const rawFile = d.file ? d.file.fileName : '<nofile>';
    const relFile = d.file ? path.relative(rootDir, rawFile).split(path.sep).join('/') : '<nofile>';
    const pos = d.file && d.start != null
      ? d.file.getLineAndCharacterOfPosition(d.start)
      : { line: 0, character: 0 };
    const key = `${relFile}:${name}`;
    if (allowlist.has(key)) {
      usedAllowlist.add(key);
      continue;
    }

    errors.push({
      file: relFile,
      line: pos.line + 1,
      column: pos.character + 1,
      code: `TS${d.code}`,
      name,
      message,
    });
  }

  errors.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column);
  const staleAllowlist = isFullScan
    ? [...allowlist].filter((k) => !usedAllowlist.has(k)).sort()
    : [];

  return {
    fileCount: targetFiles.length,
    errors,
    staleAllowlist,
    allowlistedCount: usedAllowlist.size,
    ms: Math.round(performance.now() - t0),
  };
}

if (import.meta.main) {
  const result = checkUndefinedNames();
  if (result.errors.length > 0 || result.staleAllowlist.length > 0) {
    for (const err of result.errors) {
      console.error(`${err.file}:${err.line} [${err.code}] ${err.name}: ${err.message}`);
    }
    for (const stale of result.staleAllowlist) {
      console.error(`Stale allowlist entry: ${stale}`);
    }
    process.exit(1);
  }
  console.log(
    `OK: checked ${result.fileCount} files in ${result.ms}ms ` +
    `(0 undefined names, ${result.allowlistedCount} allowlisted)`
  );
}
