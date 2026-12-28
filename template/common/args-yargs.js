/**
 * Original undeclared-flag helpers matching measured yargs-parser 22 behavior
 * for Flownet CLI Bun programs (zero process/console/eval dependencies).
 */

const HEX_RE = /^0[xX][0-9a-fA-F]+$/;
const DEC_RE = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const NEG_NUM_RE = /^-(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Coerce a string token to a number using the measured yargs-parser 22 rules:
 * - Hex (`0x10`, `0x0`, `0x20000000000000`) always converts via `Number`.
 * - Decimal / float / scientific strings convert when there is no unsigned leading
 *   zero (`00`, `007`, `08`, `0e5` stay strings) and `Math.floor(parseFloat(raw))`
 *   is a safe integer (`9007199254740991` converts; `9007199254740992` and `1e16`
 *   stay strings).
 * - `-0` normalizes to `0`.
 */
export function parseYargsNumber(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return raw;
  if (HEX_RE.test(raw)) {
    const n = Number(raw);
    return n === 0 ? 0 : n;
  }
  if (!DEC_RE.test(raw)) return raw;
  if (/^0\d/.test(raw) || /^0[eE]/.test(raw)) return raw;
  if (!Number.isSafeInteger(Math.floor(parseFloat(raw)))) return raw;
  const n = Number(raw);
  return n === 0 ? 0 : n;
}

/**
 * True when a token starting with `-` should be treated as a negative numeric
 * value rather than short flags (e.g. `-5`, `-.5`, `-1e3`, but not `-5.`, `-0x10`, `-`).
 */
export function isYargsNegNumber(token) {
  return typeof token === 'string' && NEG_NUM_RE.test(token);
}

/**
 * True when `str` is a pure ASCII/numeric hyphenated token suitable for camel-casing.
 * Matches measured yargs-parser 22 output:
 * - `--foo-bar` -> `fooBar`, `--FOO-BAR` -> `fooBar`, `--a--b` -> `aB`
 * - `--foo-1` -> `foo1`, `--foo-1a` -> `foo1a`, `---a` (`-a`) -> `a`, `--a-` (`a-`) -> `a`
 * - Strings without `-` are returned unchanged (`foo_bar`, `fooBar`).
 */
export function camelCaseYargs(str) {
  if (typeof str !== 'string' || !str.includes('-')) return str;
  const parts = str.split('-').filter((p) => p.length > 0);
  if (parts.length === 0) return '';
  let out = parts[0].toLowerCase();
  for (let i = 1; i < parts.length; i += 1) {
    const word = parts[i].toLowerCase();
    out += word[0].toUpperCase() + word.slice(1);
  }
  return out;
}

export function isUnsafeKey(seg) {
  return UNSAFE_KEYS.has(seg);
}

export function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function stripYargsQuotes(raw) {
  if (typeof raw === 'string' && raw.length >= 2) {
    const first = raw[0];
    const last = raw[raw.length - 1];
    if ((first === "'" && last === "'") || (first === '"' && last === '"')) {
      return raw.slice(1, -1);
    }
  }
  return raw;
}

function assignNested(target, parts, value) {
  if (parts.length === 0) return;
  let cur = target;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const key = parts[i];
    if (isUnsafeKey(key)) return;
    if (!Object.hasOwn(cur, key)) {
      cur[key] = {};
    } else if (!isPlainObject(cur[key])) {
      const nextObj = {};
      if (Array.isArray(cur[key])) cur[key].push(nextObj);
      else cur[key] = [cur[key], nextObj];
      cur = nextObj;
      continue;
    }
    cur = cur[key];
  }
  const leaf = parts[parts.length - 1];
  if (isUnsafeKey(leaf)) return;
  if (!Object.hasOwn(cur, leaf)) {
    cur[leaf] = value;
  } else if (value === 1) {
    // Matches yargs-parser 22's unconditional `+= 1` when an existing key receives numeric `1`.
    cur[leaf] += 1;
  } else if (Array.isArray(cur[leaf])) {
    cur[leaf].push(value);
  } else {
    cur[leaf] = [cur[leaf], value];
  }
}

/**
 * Insert an undeclared flag value into `target` using yargs repeat semantics.
 * When `closed` is false, mirrors hyphenated segments to their camel-cased alias
 * bidirectionally across repeats (e.g. `--foo-bar 1 --fooBar 2`).
 * When `closed` is true, inserts ONLY the written spelling (single validation error).
 */
export function setUndeclaredPath(target, aliasMap, rawParts, value, closed) {
  const parts = rawParts.map((p) => (p === '__proto__' ? '___proto___' : p));
  const rawKey = parts.join('\0');

  if (closed) {
    assignNested(target, parts, value);
    return;
  }

  const camelParts = parts.map(camelCaseYargs);
  const camelKey = camelParts.join('\0');

  if (camelKey !== rawKey) {
    // Only record the first source spelling that created this camel-case target (matches yargs-parser).
    if (!aliasMap.has(camelKey)) {
      aliasMap.set(camelKey, rawParts);
    }
    assignNested(target, parts, value);
    assignNested(target, camelParts, value);
    return;
  }

  assignNested(target, parts, value);
  const backAlias = aliasMap.get(rawKey);
  if (backAlias) {
    assignNested(target, backAlias, value);
  }
}

/**
 * Parse an undeclared short-flag token (e.g. `-abc`, `-x5`, `-ab=3`, `-x foo`, `-x -5`, `-x -`).
 * Calls `emit(key, value)` for each flag emitted and returns whether `nextToken` was consumed.
 */
export function parseUndeclaredShort(rest, nextToken, hasNext, emit) {
  // `-a=b=c` or `-ab=3`
  const eqIdx = rest.indexOf('=');
  if (eqIdx > 0) {
    const flags = rest.slice(0, eqIdx);
    const val = parseYargsNumber(rest.slice(eqIdx + 1));
    for (let i = 0; i < flags.length - 1; i += 1) {
      emit(flags[i], true);
    }
    emit(flags[flags.length - 1], val);
    return false;
  }

  for (let i = 0; i < rest.length; i += 1) {
    const ch = rest[i];
    const tail = rest.slice(i + 1);
    if (tail.length > 0 && /^\d/.test(tail) && (DEC_RE.test(tail) || HEX_RE.test(tail))) {
      emit(ch, parseYargsNumber(tail));
      return false;
    }
    if (i < rest.length - 1) {
      emit(ch, true);
      continue;
    }
    // Last short flag: consumes next token unless it's a flag (except bare `-`, `--`, or negative number).
    if (hasNext && (nextToken === '-' || nextToken === '--' || !nextToken.startsWith('-') || isYargsNegNumber(nextToken))) {
      emit(ch, parseYargsNumber(nextToken));
      return true;
    }
    emit(ch, true);
  }
  return false;
}
