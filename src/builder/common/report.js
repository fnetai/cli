// WHAT THE BUILD SAYS about a flow that builds but may not do what was written.
//
// These are warnings, not errors: a flow that builds today keeps building, and it does what it
// did. Each message names the step by its path, as the run prints it: /main/load/read.

export function warn(message) {
  console.warn(`Warning: ${message}`);
}

// THE PATH OF A STEP: the names from the flow down to the step. It is the indexKey of the node,
// which is not set yet while the tree is built.
export function stepPath(node) {
  const names = [];
  let current = node;
  while (current?.parent) {
    names.push(current.name);
    current = current.parent;
  }
  return '/' + names.reverse().join('/');
}

function list(keys) {
  return keys.join(', ');
}

// Describe the kind and top-level keys of a value without ever printing its values.
export function describeValueShape(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'a list';
  if (typeof value === 'object') {
    const keys = Object.keys(value);
    return keys.length > 0 ? `a map with keys ${list(keys)}` : 'an empty map';
  }
  return `a ${typeof value}`;
}

// ONE ITEM OF A LIST OF STEPS: `- name:` with the keys of the step under it.
//
//   returns { name, definition }, or nothing for an empty item (it is skipped, as it always was)
//   throws  when the item is not a step, or the step has nothing under it
//   warns   when the item holds a second step: only the first was ever read
//
// `where` is the path of the step, or flow, that holds the list. The same item passes here more
// than once (when the flows file is checked, and when the tree is built): it is reported once.
const reported = new WeakSet();

export function readStepItem({ item, where }) {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) {
    const found = item === null ? 'an empty item' : Array.isArray(item) ? 'a list' : `the ${typeof item} ${JSON.stringify(item)}`;
    throw new Error(`A step in ${where} must be a name with its keys under it, but ${found} was found.`);
  }

  const keys = Object.keys(item);
  if (keys.length === 0) return;

  const name = keys[0];
  const definition = item[name];
  const others = keys.slice(1);

  if (definition === null || definition === undefined) {
    // `- start:` followed by keys at the same level reads as an empty step with extra keys
    const hint = others.length > 0
      ? ` ${list(others)} ${others.length > 1 ? 'are' : 'is'} written at the level of the name, not under it.`
      : '';
    throw new Error(`Step '${name}' in ${where} is empty; check the indentation of the keys under it.${hint}`);
  }

  if (typeof definition !== 'object' || Array.isArray(definition)) {
    const found = Array.isArray(definition) ? 'a list' : `the ${typeof definition} ${JSON.stringify(definition)}`;
    throw new Error(`Step '${name}' in ${where} must have keys under it, such as call or assign, but it holds ${found}.`);
  }

  if (others.length > 0 && !reported.has(item)) {
    reported.add(item);
    warn(
      `a list item in ${where} holds more than one step (${list(keys)}); only '${name}' is read, ` +
      `${others.length > 1 ? 'the others are' : `'${others[0]}' is`} ignored. Start each step with "- ".`
    );
  }

  return { name, definition };
}

// THE SAME ITEM, BEFORE THE TREE IS BUILT. This check passes over every list of the file, also
// those of a flow or a step with `enabled: false`, which are never built. So it stops only for
// what always stopped the build, an empty item or a step with nothing under it, and leaves
// the rest to readStepItem.
//
//   returns false for an item that holds nothing (it is skipped), true otherwise
export function checkStepItem({ item, where }) {
  if (item === null || item === undefined)
    throw new Error(`A step in ${where} must be a name with its keys under it, but an empty item was found.`);

  const keys = Object.keys(item);
  if (keys.length === 0) return false;

  if (Array.isArray(item))
    throw new Error(`A step in ${where} must be a name with its keys under it, but a list was found.`);

  if (typeof item !== 'object') return true;

  const name = keys[0];
  if (item[name] === null || item[name] === undefined) {
    const others = keys.slice(1);
    const hint = others.length > 0
      ? ` ${list(others)} ${others.length > 1 ? 'are' : 'is'} written at the level of the name, not under it.`
      : '';
    throw new Error(`Step '${name}' in ${where} is empty; check the indentation of the keys under it.${hint}`);
  }

  return true;
}

// A LIST ITEM THAT SETS ONE NAME (an item of params, or of assign) but holds several keys:
// only the first was ever read.
export function warnExtraKeys({ item, what, where, advice }) {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) return;
  const keys = Object.keys(item);
  if (keys.length < 2) return;
  warn(`${where} has ${what} with more than one key (${list(keys)}); only '${keys[0]}' is read. ${advice}`);
}

// A param or assign key containing `\` before a plain character (not `.`, `[`, `]`, or `\`).
// In dot-prop paths `\b` means `b`, so a key like `a\b` writes `ab` instead of `a\b`.
export function findPlainBackslashEscape(path) {
  if (typeof path !== 'string' || !path.includes('\\')) return null;
  const chars = Array.from(path);
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] !== '\\') continue;
    if (i + 1 >= chars.length) break; // trailing `\` stays literal in dot-prop v10
    const next = chars[i + 1];
    i++; // consume escaped code point so `\\b` does not trigger on `\b`
    if (next !== '.' && next !== '[' && next !== ']' && next !== '\\') {
      return { seq: `\\${next}`, char: next };
    }
  }
  return null;
}

function doublePlainBackslashes(path) {
  const chars = Array.from(path);
  let out = '';
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] === '\\' && i + 1 < chars.length) {
      const next = chars[i + 1];
      if (next === '.' || next === '[' || next === ']' || next === '\\') {
        out += '\\' + next;
      } else {
        out += '\\\\' + next;
      }
      i++;
    } else {
      out += chars[i];
    }
  }
  return out;
}

export function warnPlainBackslashKey({ key, where }) {
  if (typeof key !== 'string' || /^[a-z]+::/.test(key)) return;
  const hit = findPlainBackslashEscape(key);
  if (!hit) return;
  const suggested = doublePlainBackslashes(key);
  warn(`${where}: key "${key}" — in a path "${hit.seq}" means "${hit.char}"; write "${suggested}" for a literal backslash.`);
}

// THE CLOSEST NAME to one that was not found, for "did you mean". Close means a few letters
// apart, not any name: a wrong guess sends the reader the wrong way.
export function closestName(name, candidates) {
  let best;
  let bestDistance = Infinity;
  for (const candidate of candidates) {
    const d = distance(name, candidate);
    if (d < bestDistance) {
      best = candidate;
      bestDistance = d;
    }
  }
  const limit = Math.max(1, Math.floor(name.length / 3));
  return bestDistance <= limit ? best : undefined;
}

// Edit distance (Levenshtein), two rows.
function distance(a, b) {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    previous = current;
  }
  return previous[b.length];
}

const DEBUG_LOG_LEVELS = new Set(['verbose', 'debug', 'silly']);
const DEBUG_STACK_CATEGORIES = new Set(['debug', 'error', 'stack', 'all', '*']);

/**
 * Whether CLI build/deploy errors should include a full JS stack trace (#370).
 * Off by default so user-facing errors print only the message (plus distinct cause).
 */
export function shouldPrintErrorStack({ verbose = false, env = process.env } = {}) {
  if (verbose === true) return true;
  const level = String(env?.FNET_LOG_LEVEL || '').trim().toLowerCase();
  if (DEBUG_LOG_LEVELS.has(level)) return true;
  const categories = String(env?.FNET_LOG_CATEGORIES || '')
    .split(',')
    .map((c) => c.trim().toLowerCase())
    .filter(Boolean);
  return categories.some((c) => DEBUG_STACK_CATEGORIES.has(c));
}

/**
 * Format a CLI build/deploy error for stderr: concise message (plus distinct cause),
 * with stack trace only when debug/verbose logging is enabled (#370).
 */
export function formatBuildError(prefix, error, { verbose = false, env = process.env } = {}) {
  const message = error?.message || String(error);
  const lines = [prefix ? `${prefix} ${message}` : message];
  const causeMessage = error?.cause?.message || (typeof error?.cause === 'string' ? error.cause : '');
  if (causeMessage && !message.includes(causeMessage)) {
    lines.push(`Caused by: ${causeMessage}`);
  }
  if (shouldPrintErrorStack({ verbose, env })) {
    if (error?.stack) lines.push(error.stack);
    if (error?.cause?.stack) lines.push(`Cause stack:\n${error.cause.stack}`);
  }
  return lines.join('\n');
}

export function reportBuildError(prefix, error, opts = {}) {
  console.error(formatBuildError(prefix, error, opts));
}
