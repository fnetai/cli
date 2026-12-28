/*!
 * Undeclared-flag helpers matching yargs-parser 22.0.1 behavior for Flownet
 * CLI Bun programs (zero process/console/eval dependencies).
 *
 * The `camelCaseYargs` and `parseUndeclaredShort` functions below are ported
 * from yargs-parser 22.0.1 (`build/lib/string-utils.js` and
 * `build/lib/yargs-parser.js`), distributed under the ISC license:
 *
 * Copyright (c) 2016, Contributors
 *
 * Permission to use, copy, modify, and/or distribute this software
 * for any purpose with or without fee is hereby granted, provided
 * that the above copyright notice and this permission notice
 * appear in all copies.
 *
 * THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
 * WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES
 * OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE
 * LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES
 * OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS,
 * WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION,
 * ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
 */

const HEX_RE = /^0x[0-9a-f]+$/i;
const DEC_RE = /^[-]?(?:\d+(?:\.\d*)?|\.\d+)(e[-+]?\d+)?$/;
const NEG_NUM_RE = /^-([0-9]+(\.[0-9]+)?|\.[0-9]+)$/;
const UNSAFE_KEYS = /* @__PURE__ */ new Set(['__proto__', 'constructor', 'prototype']);

export function parseYargsNumber(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return raw;
  if (HEX_RE.test(raw)) {
    const n = Number(raw);
    return n === 0 ? 0 : n;
  }
  if (/^0[^.]/.test(raw)) return raw;
  if (!DEC_RE.test(raw)) return raw;
  if (!Number.isSafeInteger(Math.floor(parseFloat(raw)))) return raw;
  const n = Number(raw);
  return n === 0 ? 0 : n;
}

export function isYargsNegNumber(token) {
  return typeof token === 'string' && NEG_NUM_RE.test(token);
}

/**
 * Ported from yargs-parser 22.0.1 `build/lib/string-utils.js` (`camelCase`).
 * Only lowercases when the entire string is all-upper or all-lower case.
 */
export function camelCaseYargs(str) {
  if (typeof str !== 'string') return str;
  const isCamelCase = str !== str.toLowerCase() && str !== str.toUpperCase();
  if (!isCamelCase) {
    str = str.toLowerCase();
  }
  if (str.indexOf('-') === -1 && str.indexOf('_') === -1) {
    return str;
  }
  let camelcase = '';
  let nextChrUpper = false;
  const leadingHyphens = str.match(/^-+/);
  for (let i = leadingHyphens ? leadingHyphens[0].length : 0; i < str.length; i += 1) {
    let chr = str.charAt(i);
    if (nextChrUpper) {
      nextChrUpper = false;
      chr = chr.toUpperCase();
    }
    if (i !== 0 && (chr === '-' || chr === '_')) {
      nextChrUpper = true;
    } else if (chr !== '-' && chr !== '_') {
      camelcase += chr;
    }
  }
  return camelcase;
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
  } else if (Array.isArray(cur[leaf])) {
    cur[leaf].push(value);
  } else {
    cur[leaf] = [cur[leaf], value];
  }
}

/**
 * Insert an undeclared flag value into `target` using yargs-parser 22.0.1
 * repeat & camel-case expansion semantics (when `closed` is true, inserts
 * only the written spelling).
 */
export function setUndeclaredPath(target, aliasMap, rawParts, value, closed) {
  const parts = rawParts.map((p) => (p === '__proto__' ? '___proto___' : p));
  const fullKey = parts.join('\0');

  if (closed) {
    assignNested(target, parts, value);
    return;
  }

  const hasDash = parts.some((p) => p.indexOf('-') !== -1);
  if (hasDash) {
    const camelParts = parts.map(camelCaseYargs);
    const camelKey = camelParts.join('\0');
    if (camelKey !== fullKey) {
      if (!aliasMap.has(fullKey)) aliasMap.set(fullKey, new Set());
      aliasMap.get(fullKey).add(camelKey);
      if (!aliasMap.has(camelKey)) {
        aliasMap.set(camelKey, new Set([fullKey]));
      }
    }
  }

  assignNested(target, parts, value);
  const fullAliases = aliasMap.get(fullKey);
  if (fullAliases) {
    for (const aKey of fullAliases) {
      assignNested(target, aKey.split('\0'), value);
    }
  }
  // Populate aliases of the first element of a dot-notation key (matches yargs-parser 22.0.1).
  if (parts.length > 1) {
    const headAliases = aliasMap.get(parts[0]);
    if (headAliases) {
      const tail = parts.slice(1);
      for (const hKey of headAliases) {
        const expanded = hKey.split('\0').concat(tail);
        const expandedKey = expanded.join('\0');
        if (!fullAliases || !fullAliases.has(expandedKey)) {
          assignNested(target, expanded, value);
        }
      }
    }
  }
}

/**
 * Ported from yargs-parser 22.0.1 `build/lib/yargs-parser.js` (lines 277-365:
 * the two dotted short-flag cases and the short-option group loop, without
 * array/nargs/count/bool options which Flownet never configures).
 * Calls `emit(key, value)` for each flag emitted and returns whether `nextToken`
 * was consumed.
 */
export function parseUndeclaredShort(rest, nextToken, hasNext, emit) {
  const arg = `-${rest}`;

  // dot-notation flag separated by '='.
  if (arg.match(/^-.\..+=/)) {
    const m = arg.match(/^-([^=]+)=([\s\S]*)$/);
    if (m !== null && Array.isArray(m) && m.length >= 3) {
      emit(m[1], parseYargsNumber(stripYargsQuotes(m[2])));
    }
    return false;
  }

  // dot-notation flag separated by space.
  if (arg.match(/^-.\..+/) && !arg.match(NEG_NUM_RE)) {
    const m = arg.match(/^-(.\..+)/);
    if (m !== null && Array.isArray(m) && m.length >= 2) {
      const key = m[1];
      if (hasNext && !nextToken.match(/^-/)) {
        emit(key, parseYargsNumber(nextToken));
        return true;
      }
      emit(key, true);
    }
    return false;
  }

  const letters = arg.slice(1, -1).split('');
  let broken = false;
  for (let j = 0; j < letters.length; j += 1) {
    const next = arg.slice(j + 2);
    if ((letters[j + 1] && letters[j + 1] === '=') || next === '=') {
      const value = arg.slice(j + 3);
      emit(letters[j], parseYargsNumber(value));
      broken = true;
      break;
    }
    if (next === '-') {
      emit(letters[j], next);
      continue;
    }
    // current letter is an alphabetic character and next value is a number
    if (/[A-Za-z]/.test(letters[j]) && /^-?\d+(\.\d*)?(e-?\d+)?$/.test(next)) {
      emit(letters[j], parseYargsNumber(next));
      broken = true;
      break;
    }
    if (letters[j + 1] && letters[j + 1].match(/\W/)) {
      emit(letters[j], parseYargsNumber(next));
      broken = true;
      break;
    }
    emit(letters[j], true);
  }
  const key = arg.slice(-1)[0];
  if (!broken && key !== '-') {
    if (hasNext && (!/^(-|--)[^-]/.test(nextToken) || nextToken.match(NEG_NUM_RE)) && nextToken !== '--') {
      emit(key, parseYargsNumber(nextToken));
      return true;
    }
    if (hasNext && /^(true|false)$/.test(nextToken)) {
      emit(key, parseYargsNumber(nextToken));
      return true;
    }
    emit(key, true);
  }
  return false;
}
