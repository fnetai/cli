/**
 * Single-pass O(n) Rust lexer/stripper shared by Rust builder checks (`init-features.js`,
 * `node-builder.js`, and `secrets.js`).
 *
 * Handles line comments, nested block comments, char/byte literals
 * (`'x'`, `b'x'`, `'"'`, `'\''`) while preserving lifetimes (`'a`, `'static`), raw strings
 * (`r"..."`, `r#"..."#`, `br#"..."#`), and normal/byte string literals (`"..."`, `b"..."`).
 */
function scanRust(source, collectStrings) {
  let out = '';
  const strings = collectStrings ? [] : null;
  let i = 0;
  const n = source.length;

  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];

    // Line comment
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && source[i] !== '\n') i++;
      continue;
    }

    // Block comment (Rust allows nested block comments)
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (source[i] === '/' && source[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (source[i] === '*' && source[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      out += ' ';
      continue;
    }

    // Byte char literal b'...' or char literal '...' (preserving lifetimes like 'a or 'static)
    if ((ch === 'b' && next === "'") || ch === "'") {
      const q = ch === 'b' ? i + 1 : i;
      const afterQ = source[q + 1];
      if (afterQ === '\\') {
        let j = q + 2;
        if (j < n) j++;
        while (j < n && source[j] !== "'" && source[j] !== '\n') j++;
        if (j < n && source[j] === "'") {
          i = j + 1;
          out += "' '";
          continue;
        }
      } else if (afterQ !== undefined && afterQ !== "'" && afterQ !== '\n' && source[q + 2] === "'") {
        i = q + 3;
        out += "' '";
        continue;
      }
    }

    // Raw string literal r"...", r#"..."#, br#"..."#
    if ((ch === 'r' || (ch === 'b' && next === 'r')) && (source[i + (ch === 'b' ? 2 : 1)] === '"' || source[i + (ch === 'b' ? 2 : 1)] === '#')) {
      const start = i + (ch === 'b' ? 2 : 1);
      let hashes = 0;
      let j = start;
      while (j < n && source[j] === '#') {
        hashes++;
        j++;
      }
      if (j < n && source[j] === '"') {
        j++;
        const closing = '"' + '#'.repeat(hashes);
        const end = source.indexOf(closing, j);
        i = end === -1 ? n : end + closing.length;
        out += '""';
        continue;
      }
    }

    // Normal string literal "..." (or byte string b"...")
    if (ch === '"' || (ch === 'b' && next === '"')) {
      const isByte = ch === 'b';
      const contentStart = isByte ? i + 2 : i + 1;
      i = contentStart;
      while (i < n) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === '"') {
          break;
        }
        i++;
      }
      const rawContent = collectStrings && !isByte ? source.slice(contentStart, i) : null;
      if (i < n && source[i] === '"') i++;
      if (collectStrings && !isByte) {
        const idx = strings.length;
        strings.push(rawContent);
        out += `"\u0000${idx}\u0000"`;
      } else {
        out += '""';
      }
      continue;
    }

    out += ch;
    i++;
  }

  return { stripped: out, strings };
}

export function stripRustWithStringTable(source) {
  return scanRust(source, true);
}

/**
 * Strip Rust line comments, nested block comments, char literals, and string literals
 * so signature checks never match commented-out or quoted code.
 */
export function stripRustCommentsAndStrings(source) {
  return scanRust(source, false).stripped;
}

/**
 * Return only top-level Rust items (brace depth 0) with comments, strings, char literals,
 * and nested block bodies (`impl`, `mod`, function bodies) collapsed to `{}`.
 */
export function stripRustToTopLevel(source) {
  const stripped = stripRustCommentsAndStrings(source);
  let out = '';
  let depth = 0;
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (ch === '{') {
      if (depth === 0) out += '{';
      depth++;
    } else if (ch === '}') {
      if (depth > 0) depth--;
      if (depth === 0) out += '}';
    } else if (depth === 0) {
      out += ch;
    }
  }
  return out;
}
