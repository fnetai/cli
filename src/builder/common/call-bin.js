// call: bin:<name> and pipeline: (fnetai/cli#317): build-time helpers and generator for
// src/default/call-bin.js and end-tree.js. Projects without such a step get neither.

import fs from 'node:fs';
import path from 'node:path';

import resolveTemplatePath from '../../utils/resolve-template-path.js';
import { createPartialEnv, renderPartialFile } from './render-template.js';

// Valid binary names: static, single filename segment, no path separators, traversal, whitespace,
// control characters, or Flownet expression syntax (::).
const INVALID_BIN_NAME = /[\\/\s\x00-\x1f\x7f]/;

/** True when a step target string uses the bin: protocol. */
export function isBinTarget(value) {
  return typeof value === 'string' && value.startsWith('bin:');
}

/**
 * Validates a static `bin:<name>` target and returns `<name>`.
 * Throws a clear build-time error for empty, dynamic, or malformed names.
 */
export function parseBinTarget(value, where) {
  const prefix = where ? `Step ${where} has ` : '';
  if (!isBinTarget(value)) {
    throw new Error(`${prefix}invalid binary target ${JSON.stringify(value)}. Expected bin:<name>.`);
  }
  const name = value.slice(4);
  if (!name) {
    throw new Error(`${prefix}call: bin: with no binary name. Write call: bin:<name> (for example, call: bin:fx-rate).`);
  }
  if (name.includes('::')) {
    throw new Error(`${prefix}call: ${value}. call: bin:<name> is static; dynamic binary names are not supported.`);
  }
  if (name === '.' || name === '..' || name.includes('..') || INVALID_BIN_NAME.test(name)) {
    throw new Error(`${prefix}call: ${value} with invalid binary name ${JSON.stringify(name)}. Use a plain fbin binary name without path separators or whitespace.`);
  }
  return name;
}

const DURATION_RE = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h)\s*$/;
const DURATION_UNITS = {
  ms: 1,
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
};
const MAX_TIMEOUT_MS = 2147483647; // max 32-bit signed int for setTimeout

/**
 * Parses a positive duration (number in ms or string like "500ms", "30s", "2m", "1h")
 * into positive integer milliseconds, or returns null when invalid.
 */
export function parseDurationMs(value) {
  let ms;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    ms = Math.round(value);
  } else if (typeof value === 'string') {
    const match = DURATION_RE.exec(value);
    if (!match) return null;
    const amount = Number(match[1]);
    if (!Number.isFinite(amount) || amount <= 0) return null;
    ms = Math.round(amount * DURATION_UNITS[match[2]]);
  } else {
    return null;
  }
  if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_TIMEOUT_MS) return null;
  return ms;
}

/**
 * Writes src/default/call-bin.js for a project that has at least one call: bin:<name>
 * or pipeline: step, and beside it src/default/end-tree.js, by which both end their programs.
 * Nothing is written when neither call_bin_enabled nor pipeline_enabled is true.
 * @param {Object} options
 * @param {Object} options.atom - The project.
 * @param {string} options.projectDir - The workspace.
 */
export async function createCallBin({ atom, projectDir }) {
  if (atom.doc.features?.call_bin_enabled !== true && atom.doc.features?.pipeline_enabled !== true) return;
  const from = resolveTemplatePath('./template/common/call-bin.js.njk');
  const env = createPartialEnv(path.dirname(from), { autoescape: false });
  const secretsEnabled = atom.doc.features?.secrets_enabled === true;
  const text = await renderPartialFile(from, env, { secretsEnabled }, 'template/common/call-bin.js.njk');
  const to = path.resolve(projectDir, 'src', 'default', 'call-bin.js');
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, text, 'utf8');
  // How programs end: the built file of @fnet/end-tree, so that a flow needs no package for it.
  fs.copyFileSync(resolveTemplatePath('./template/common/end-tree.js'), path.join(path.dirname(to), 'end-tree.js'));
}
