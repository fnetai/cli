/**
 * Single build-time parser for `v::` and `for::` member-access paths on the Rust runtime.
 *
 * Accepts:
 * - Optional leading/trailing whitespace.
 * - Root: JS `IdentifierName` (`[\p{ID_Start}$_][\p{ID_Continue}$_\u200C\u200D]*`), optionally
 *   hyphen-joined (`first-name`, `my-key`, `n-1`), refusing leading `-`, trailing `-`, and `--`.
 * - Zero or more steps (with optional whitespace around `.`, `?.`, `[`, and `]`):
 *   - `.key` or `?.key`: JS `IdentifierName` or digit-start/digits/hyphen-joined Rust-compat key
 *     (`a.0` -> index `0`, `o.1x`, `o.my-key`, `o.n-1`; refuses trailing `-`, `--`, leading `-`).
 *   - `[n]` or `?.[n]`: safe non-negative integer (`0`, `-0`, `[1-9][0-9]*` -> index) or negative
 *     integer (`-[1-9][0-9]*` -> string key `"-1"`, matching JS `a[-1]` / `o[-1]`).
 *   - `['key']`, `["key"]`, `` [`key`] `` (and with `?.` before `[`): closed quoted string with JS
 *     backslash escapes (and no `${` interpolation in backticks).
 */

const ID_START = /[\p{ID_Start}$_]/u;
const ID_CONT = /[\p{ID_Continue}$_\u200C\u200D]/u;
const CANONICAL_INDEX = /^(?:0|[1-9][0-9]*)$/;
const DASH_DIGIT = /-[0-9]/;

function isHexDigit(ch) {
  return ch !== undefined && (
    (ch >= '0' && ch <= '9') ||
    (ch >= 'a' && ch <= 'f') ||
    (ch >= 'A' && ch <= 'F')
  );
}

function readCodePointAt(str, idx) {
  const cp = str.codePointAt(idx);
  return cp === undefined ? '' : String.fromCodePoint(cp);
}

function readHyphenJoinedToken(str, startIdx, allowDigitStart) {
  let i = startIdx;
  const n = str.length;
  if (i >= n) return null;

  const first = readCodePointAt(str, i);
  const digitStart = first >= '0' && first <= '9';
  if (!ID_START.test(first) && !(allowDigitStart && digitStart)) {
    return null;
  }
  i += first.length;

  while (i < n) {
    const cp = readCodePointAt(str, i);
    if (ID_CONT.test(cp)) {
      i += cp.length;
      continue;
    }
    if (str[i] === '-') {
      const afterDashIdx = i + 1;
      if (afterDashIdx >= n) return null;
      const afterDash = readCodePointAt(str, afterDashIdx);
      if (!ID_CONT.test(afterDash)) return null;
      i = afterDashIdx + afterDash.length;
      while (i < n) {
        const nextCp = readCodePointAt(str, i);
        if (!ID_CONT.test(nextCp)) break;
        i += nextCp.length;
      }
      continue;
    }
    break;
  }

  return { token: str.slice(startIdx, i), nextIdx: i };
}

function readQuotedKey(str, openIdx) {
  const quote = str[openIdx];
  let i = openIdx + 1;
  const n = str.length;
  let value = '';

  while (i < n) {
    const ch = str[i++];
    if (ch === quote) {
      return { value, nextIdx: i };
    }
    if (quote === '`' && ch === '$' && str[i] === '{') {
      return null;
    }
    if (ch === '\\') {
      if (i >= n) return null;
      const esc = str[i++];
      switch (esc) {
        case 'n': value += '\n'; break;
        case 'r': value += '\r'; break;
        case 't': value += '\t'; break;
        case 'b': value += '\b'; break;
        case 'f': value += '\f'; break;
        case 'v': value += '\v'; break;
        case '0': value += '\0'; break;
        case '\'':
        case '"':
        case '`':
        case '\\':
          value += esc;
          break;
        case '\r':
          if (str[i] === '\n') i++;
          break;
        case '\n':
        case '\u2028':
        case '\u2029':
          break;
        case 'x': {
          const h1 = str[i];
          const h2 = str[i + 1];
          if (!isHexDigit(h1) || !isHexDigit(h2)) return null;
          value += String.fromCharCode(parseInt(h1 + h2, 16));
          i += 2;
          break;
        }
        case 'u': {
          if (str[i] === '{') {
            const closeIdx = str.indexOf('}', i + 1);
            if (closeIdx === -1) return null;
            const hex = str.slice(i + 1, closeIdx);
            if (!hex || !/^[0-9a-fA-F]+$/.test(hex)) return null;
            const code = parseInt(hex, 16);
            if (code > 0x10ffff) return null;
            value += String.fromCodePoint(code);
            i = closeIdx + 1;
          } else {
            const hex = str.slice(i, i + 4);
            if (hex.length !== 4 || !/^[0-9a-fA-F]{4}$/.test(hex)) return null;
            value += String.fromCharCode(parseInt(hex, 16));
            i += 4;
          }
          break;
        }
        default:
          value += esc;
          break;
      }
      continue;
    }
    value += ch;
  }

  return null;
}

/**
 * Parse a `v::` or `for::` member-access path for Rust code generation.
 *
 * @param {string} rawPath
 * @returns {{ ok: true, root: string, steps: Array<{ kind: 'key'|'index', value: string|number, optional: boolean }>, dashDigitNames: string[] } | { ok: false }}
 */
export function parseRustMemberPath(rawPath) {
  if (typeof rawPath !== 'string') return { ok: false };
  const s = rawPath;
  const n = s.length;
  let i = 0;

  const skipWs = () => {
    while (i < n && /\s/.test(s[i])) i++;
  };

  skipWs();
  if (i >= n) return { ok: false };

  const rootParsed = readHyphenJoinedToken(s, i, false);
  if (!rootParsed) return { ok: false };
  const root = rootParsed.token;
  i = rootParsed.nextIdx;

  const steps = [];
  const dashDigitNames = [];
  if (DASH_DIGIT.test(root)) {
    dashDigitNames.push(root);
  }

  while (true) {
    skipWs();
    if (i >= n) break;

    let optional = false;
    if (s[i] === '?' && s[i + 1] === '.') {
      optional = true;
      i += 2;
      skipWs();
      if (i >= n) return { ok: false };
      if (s[i] !== '[') {
        const propParsed = readHyphenJoinedToken(s, i, true);
        if (!propParsed) return { ok: false };
        const tok = propParsed.token;
        i = propParsed.nextIdx;
        if (CANONICAL_INDEX.test(tok)) {
          const idx = Number(tok);
          if (!Number.isSafeInteger(idx)) return { ok: false };
          steps.push({ kind: 'index', value: idx, optional: true });
        } else {
          steps.push({ kind: 'key', value: tok, optional: true });
          if (DASH_DIGIT.test(tok)) dashDigitNames.push(tok);
        }
        continue;
      }
    } else if (s[i] === '.') {
      i += 1;
      skipWs();
      if (i >= n) return { ok: false };
      const propParsed = readHyphenJoinedToken(s, i, true);
      if (!propParsed) return { ok: false };
      const tok = propParsed.token;
      i = propParsed.nextIdx;
      if (CANONICAL_INDEX.test(tok)) {
        const idx = Number(tok);
        if (!Number.isSafeInteger(idx)) return { ok: false };
        steps.push({ kind: 'index', value: idx, optional: false });
      } else {
        steps.push({ kind: 'key', value: tok, optional: false });
        if (DASH_DIGIT.test(tok)) dashDigitNames.push(tok);
      }
      continue;
    }

    if (s[i] === '[') {
      i += 1;
      skipWs();
      if (i >= n) return { ok: false };

      let step;
      if (s[i] === '\'' || s[i] === '"' || s[i] === '`') {
        const quoted = readQuotedKey(s, i);
        if (!quoted) return { ok: false };
        i = quoted.nextIdx;
        step = { kind: 'key', value: quoted.value, optional };
      } else {
        const numStart = i;
        if (s[i] === '-') i++;
        const digitsStart = i;
        while (i < n && s[i] >= '0' && s[i] <= '9') i++;
        if (i === digitsStart) return { ok: false };
        const rawNum = s.slice(numStart, i);
        if (rawNum === '0' || rawNum === '-0') {
          step = { kind: 'index', value: 0, optional };
        } else if (CANONICAL_INDEX.test(rawNum)) {
          const idx = Number(rawNum);
          if (!Number.isSafeInteger(idx)) return { ok: false };
          step = { kind: 'index', value: idx, optional };
        } else if (/^-[1-9][0-9]*$/.test(rawNum)) {
          step = { kind: 'key', value: rawNum, optional };
        } else {
          return { ok: false };
        }
      }

      skipWs();
      if (i >= n || s[i] !== ']') return { ok: false };
      i += 1;
      steps.push(step);
      continue;
    }

    return { ok: false };
  }

  return { ok: true, root, steps, dashDigitNames };
}

export function formatInvalidMemberPathError({ kind, rawPath, location }) {
  const prefix = location ? `${location}: ` : '';
  return (
    `${prefix}'${kind}::${rawPath}' is not a path. ` +
    `After ${kind}:: a Rust flow reads a name, then .key, [0] or ['any key'], each also with ?. before it. ` +
    `Anything else is an e:: expression, which is Rust code here.`
  );
}

export function formatDashDigitWarning({ kind, rawPath, name, location }) {
  const prefix = location ? `${location}: ` : '';
  return (
    `${prefix}'${kind}::${rawPath}' reads the variable or key named '${name}'; ` +
    `to subtract, write an 'e::' expression (which is Rust code here).`
  );
}
