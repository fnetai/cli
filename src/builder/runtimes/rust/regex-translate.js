/**
 * Allowlist token-by-token translator from JS Unicode regex syntax (`/pattern/u`)
 * to Rust `regex` crate syntax. Anything not explicitly known is sent to fallback.
 */

const JS_WS_CLASS_BODY =
  ' \\t\\n\\r\\x0c\\x0b\\u{00a0}\\u{1680}\\u{2000}-\\u{200a}\\u{2028}\\u{2029}\\u{202f}\\u{205f}\\u{3000}\\u{feff}';
const JS_DOT_EQUIV = '[^\\n\\r\\u{2028}\\u{2029}]';

const MAX_SINGLE_REPEAT = 256;
const MAX_TOTAL_SIZE = 1024;

const LITERAL_PUNCT_ESCAPES = new Set([
  '\\', '/', '.', '-', '^', '$', '*', '+', '?', '(', ')', '[', ']', '{', '}', '|', '&', '~',
]);

function isHex(ch) {
  return ch !== undefined && /^[0-9a-fA-F]$/.test(ch);
}

function isDigit(ch) {
  return ch !== undefined && ch >= '0' && ch <= '9';
}

function parseHexEscape(pattern, i, len) {
  const hex = pattern.slice(i, i + len);
  if (hex.length !== len) return { ok: false, reason: 'truncated hex escape' };
  for (let k = 0; k < len; k++) {
    if (!isHex(hex[k])) return { ok: false, reason: 'invalid hex escape' };
  }
  const cp = parseInt(hex, 16);
  if (cp >= 0xd800 && cp <= 0xdfff) return { ok: false, reason: 'surrogate code point escape' };
  return { ok: true, cp, next: i + len };
}

function parseBracedUnicodeEscape(pattern, i) {
  if (pattern[i] !== '{') return { ok: false, reason: 'missing { in \\u escape' };
  const close = pattern.indexOf('}', i + 1);
  if (close === -1) return { ok: false, reason: 'unterminated \\u{} escape' };
  const hex = pattern.slice(i + 1, close);
  if (hex.length === 0) return { ok: false, reason: 'empty \\u{} escape' };
  for (let k = 0; k < hex.length; k++) {
    if (!isHex(hex[k])) return { ok: false, reason: 'invalid \\u{} escape' };
  }
  const cp = parseInt(hex, 16);
  if (cp > 0x10ffff) return { ok: false, reason: 'code point out of range in \\u{}' };
  if (cp >= 0xd800 && cp <= 0xdfff) return { ok: false, reason: 'surrogate code point in \\u{}' };
  return { ok: true, cp, next: close + 1 };
}

function formatCodePointRust(cp) {
  return `\\u{${cp.toString(16)}}`;
}

function parseEscape(pattern, slashIdx) {
  const ch = pattern[slashIdx + 1];
  if (ch === undefined) return { ok: false, reason: 'trailing backslash' };
  if (ch === 'n') return { ok: true, cp: 0x0a, out: '\\n', next: slashIdx + 2 };
  if (ch === 'r') return { ok: true, cp: 0x0d, out: '\\r', next: slashIdx + 2 };
  if (ch === 't') return { ok: true, cp: 0x09, out: '\\t', next: slashIdx + 2 };
  if (ch === 'f') return { ok: true, cp: 0x0c, out: '\\x0c', next: slashIdx + 2 };
  if (ch === 'v') return { ok: true, cp: 0x0b, out: '\\x0b', next: slashIdx + 2 };
  if (ch === '0') {
    if (isDigit(pattern[slashIdx + 2])) {
      return { ok: false, reason: 'octal or backreference escape' };
    }
    return { ok: true, cp: 0x00, out: '\\x00', next: slashIdx + 2 };
  }
  if (ch === 'x') {
    const parsed = parseHexEscape(pattern, slashIdx + 2, 2);
    if (!parsed.ok) return parsed;
    return { ok: true, cp: parsed.cp, out: `\\x${parsed.cp.toString(16).padStart(2, '0')}`, next: parsed.next };
  }
  if (ch === 'u') {
    if (pattern[slashIdx + 2] === '{') {
      const parsed = parseBracedUnicodeEscape(pattern, slashIdx + 2);
      if (!parsed.ok) return parsed;
      return { ok: true, cp: parsed.cp, out: formatCodePointRust(parsed.cp), next: parsed.next };
    }
    const parsed = parseHexEscape(pattern, slashIdx + 2, 4);
    if (!parsed.ok) return parsed;
    return { ok: true, cp: parsed.cp, out: formatCodePointRust(parsed.cp), next: parsed.next };
  }
  if (ch === '/') return { ok: true, cp: 0x2f, out: '/', next: slashIdx + 2 };
  if (LITERAL_PUNCT_ESCAPES.has(ch)) {
    return { ok: true, cp: ch.charCodeAt(0), out: `\\${ch}`, next: slashIdx + 2 };
  }
  return { ok: false, reason: `unsupported escape \\${ch}` };
}

function escapeClassLiteralChar(c) {
  if (c === '\\' || c === '[' || c === ']' || c === '&' || c === '~' || c === '-' || c === '^') {
    return `\\${c}`;
  }
  return c;
}

function parseClassAtom(pattern, i) {
  const c = pattern[i];
  const cc = pattern.charCodeAt(i);
  if (cc >= 0xd800 && cc <= 0xdfff) {
    const nextCc = pattern.charCodeAt(i + 1);
    if (cc <= 0xdbff && nextCc >= 0xdc00 && nextCc <= 0xdfff) {
      const cp = pattern.codePointAt(i);
      return { ok: true, kind: 'char', cp, out: formatCodePointRust(cp), next: i + 2 };
    }
    return { ok: false, reason: 'lone surrogate in character class' };
  }
  if (c === '\\') {
    const cn = pattern[i + 1];
    if (cn === 'd') return { ok: true, kind: 'shorthand', out: '0-9', next: i + 2 };
    if (cn === 'w') return { ok: true, kind: 'shorthand', out: '0-9A-Za-z_', next: i + 2 };
    if (cn === 's') return { ok: true, kind: 'shorthand', out: JS_WS_CLASS_BODY, next: i + 2 };
    if (cn === 'D' || cn === 'W' || cn === 'S') {
      return { ok: false, reason: `unsupported negated shorthand \\${cn} inside character class` };
    }
    const esc = parseEscape(pattern, i);
    if (!esc.ok) return esc;
    return { ok: true, kind: 'char', cp: esc.cp, out: esc.out, next: esc.next };
  }
  return { ok: true, kind: 'char', cp: cc, out: escapeClassLiteralChar(c), next: i + 1 };
}

function parseQuantifier(pattern, braceIdx) {
  let i = braceIdx + 1;
  let minStr = '';
  while (isDigit(pattern[i])) {
    minStr += pattern[i];
    i++;
  }
  if (minStr.length === 0) return null;
  let maxVal = Number(minStr);
  if (pattern[i] === ',') {
    i++;
    let maxStr = '';
    while (isDigit(pattern[i])) {
      maxStr += pattern[i];
      i++;
    }
    if (maxStr.length > 0) {
      maxVal = Number(maxStr);
    }
  }
  if (pattern[i] !== '}') return null;
  const minVal = Number(minStr);
  if (!Number.isSafeInteger(minVal) || !Number.isSafeInteger(maxVal)) {
    return { ok: false, reason: 'repetition count too large' };
  }
  if (maxVal < minVal) {
    return { ok: false, reason: 'invalid repetition range' };
  }
  return { ok: true, raw: pattern.slice(braceIdx, i + 1), max: maxVal, next: i + 1 };
}

/**
 * Translate a JS Unicode regex pattern (`new RegExp(pattern, 'u')`) into an equivalent Rust
 * `regex::Regex` pattern using a strict allowlist. Any unrecognized syntax, empty character class,
 * lookaround, backreference, Unicode property, or large counted repetition returns `{ ok: false }`.
 *
 * @param {string} pattern
 * @returns {{ ok: true, pattern: string } | { ok: false, reason: string }}
 */
export function translateJsRegexToRust(pattern) {
  if (typeof pattern !== 'string') {
    return { ok: false, reason: 'pattern must be a string' };
  }

  let out = '';
  let i = 0;
  // Stack of group frames tracking additive sequence size and last atom size across nested groups.
  const groupStack = [{ altSum: 0, curSeq: 0, lastAtom: 0 }];

  const addAtom = (cost) => {
    const frame = groupStack[groupStack.length - 1];
    frame.curSeq += cost;
    frame.lastAtom = cost;
    if (frame.altSum + frame.curSeq > MAX_TOTAL_SIZE) {
      return { ok: false, reason: `expanded pattern size exceeds limit ${MAX_TOTAL_SIZE}` };
    }
    return { ok: true };
  };

  while (i < pattern.length) {
    const ch = pattern[i];
    const code = pattern.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdfff) {
      const nextCode = pattern.charCodeAt(i + 1);
      if (code <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) {
        const cp = pattern.codePointAt(i);
        out += formatCodePointRust(cp);
        i += 2;
        const checked = addAtom(1);
        if (!checked.ok) return checked;
        continue;
      }
      return { ok: false, reason: 'lone surrogate in pattern' };
    }

    if (ch === '\\') {
      const next = pattern[i + 1];
      if (next === 'd') { out += '[0-9]'; i += 2; const c = addAtom(1); if (!c.ok) return c; continue; }
      if (next === 'D') { out += '[^0-9]'; i += 2; const c = addAtom(1); if (!c.ok) return c; continue; }
      if (next === 'w') { out += '[0-9A-Za-z_]'; i += 2; const c = addAtom(1); if (!c.ok) return c; continue; }
      if (next === 'W') { out += '[^0-9A-Za-z_]'; i += 2; const c = addAtom(1); if (!c.ok) return c; continue; }
      if (next === 's') { out += `[${JS_WS_CLASS_BODY}]`; i += 2; const c = addAtom(4); if (!c.ok) return c; continue; }
      if (next === 'S') { out += `[^${JS_WS_CLASS_BODY}]`; i += 2; const c = addAtom(4); if (!c.ok) return c; continue; }
      if (next === 'b') { out += '(?-u:\\b)'; i += 2; groupStack[groupStack.length - 1].lastAtom = 0; continue; }
      if (next === 'B') { out += '(?-u:\\B)'; i += 2; groupStack[groupStack.length - 1].lastAtom = 0; continue; }
      const esc = parseEscape(pattern, i);
      if (!esc.ok) return esc;
      out += esc.out;
      i = esc.next;
      const checked = addAtom(1);
      if (!checked.ok) return checked;
      continue;
    }

    if (ch === '.') {
      out += JS_DOT_EQUIV;
      i++;
      const checked = addAtom(1);
      if (!checked.ok) return checked;
      continue;
    }

    if (ch === '[') {
      let cls = '[';
      i++;
      if (pattern[i] === '^') {
        cls += '^';
        i++;
      }
      if (pattern[i] === ']') {
        return { ok: false, reason: 'empty character class' };
      }
      let closed = false;
      while (i < pattern.length) {
        if (pattern[i] === ']') {
          cls += ']';
          i++;
          closed = true;
          break;
        }
        const first = parseClassAtom(pattern, i);
        if (!first.ok) return first;
        i = first.next;
        if (pattern[i] === '-' && pattern[i + 1] !== undefined && pattern[i + 1] !== ']') {
          const second = parseClassAtom(pattern, i + 1);
          if (!second.ok) return second;
          if (first.kind !== 'char' || second.kind !== 'char') {
            return { ok: false, reason: 'character class range cannot include shorthand' };
          }
          if (first.cp > second.cp) {
            return { ok: false, reason: 'character class range out of order' };
          }
          cls += `${first.out}-${second.out}`;
          i = second.next;
          continue;
        }
        cls += first.out;
      }
      if (!closed) return { ok: false, reason: 'unterminated character class' };
      out += cls;
      const checked = addAtom(4);
      if (!checked.ok) return checked;
      continue;
    }

    if (ch === '(') {
      if (pattern[i + 1] === '?') {
        if (pattern[i + 2] === ':') {
          out += '(?:';
          i += 3;
          groupStack.push({ altSum: 0, curSeq: 0, lastAtom: 0 });
          continue;
        }
        return { ok: false, reason: 'unsupported group construct (?(...))' };
      }
      out += '(';
      i++;
      groupStack.push({ altSum: 0, curSeq: 0, lastAtom: 0 });
      continue;
    }

    if (ch === ')') {
      if (groupStack.length <= 1) return { ok: false, reason: 'unmatched closing parenthesis' };
      const finished = groupStack.pop();
      const groupSize = Math.max(1, finished.altSum + finished.curSeq);
      out += ')';
      i++;
      const checked = addAtom(groupSize);
      if (!checked.ok) return checked;
      continue;
    }

    if (ch === '|') {
      const frame = groupStack[groupStack.length - 1];
      frame.altSum += frame.curSeq;
      frame.curSeq = 0;
      frame.lastAtom = 0;
      if (frame.altSum > MAX_TOTAL_SIZE) {
        return { ok: false, reason: `expanded pattern size exceeds limit ${MAX_TOTAL_SIZE}` };
      }
      out += '|';
      i++;
      continue;
    }

    if (ch === '{') {
      const q = parseQuantifier(pattern, i);
      if (q === null) {
        return { ok: false, reason: 'unsupported brace syntax in pattern' };
      }
      if (!q.ok) return q;
      const frame = groupStack[groupStack.length - 1];
      if (frame.lastAtom <= 0) {
        return { ok: false, reason: 'quantifier has no preceding atom' };
      }
      if (q.max > MAX_SINGLE_REPEAT) {
        return { ok: false, reason: `repetition count ${q.max} exceeds limit ${MAX_SINGLE_REPEAT}` };
      }
      const mult = Math.max(1, q.max);
      const extra = frame.lastAtom * (mult - 1);
      frame.curSeq += extra;
      frame.lastAtom = frame.lastAtom * mult;
      if (frame.altSum + frame.curSeq > MAX_TOTAL_SIZE) {
        return { ok: false, reason: `expanded pattern size exceeds limit ${MAX_TOTAL_SIZE}` };
      }
      out += q.raw;
      i = q.next;
      continue;
    }

    if (ch === '}' || ch === ']') {
      return { ok: false, reason: `unmatched '${ch}' in pattern` };
    }

    if (ch === '^' || ch === '$') {
      out += ch;
      i++;
      const frame = groupStack[groupStack.length - 1];
      frame.lastAtom = 0;
      continue;
    }

    if (ch === '*' || ch === '+' || ch === '?') {
      // Preserve lastAtom so ((a{100})+){100} and lazy a{2}? still account for atom expansion.
      out += ch;
      i++;
      continue;
    }

    out += ch;
    i++;
    const checked = addAtom(1);
    if (!checked.ok) return checked;
  }

  if (groupStack.length !== 1) {
    return { ok: false, reason: 'unclosed parenthesis in pattern' };
  }
  return { ok: true, pattern: out };
}
