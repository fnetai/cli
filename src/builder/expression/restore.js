import literalRanges from './literals.js';

const CONTROL = /[\u0000-\u001f]/;

/**
 * Restore the text of an expression that went through JSON.stringify.
 *
 * The builder puts an expression into the generated code as the marker "$::<text>::" inside a
 * JSON string, so the text arrives JSON-escaped: `\` as `\\`, `"` as `\"`, a line break as `\n`.
 * Written into the code as it is, a backslash is doubled, a double-quoted string does not build,
 * and a line break between the parts of the expression does not build (fnetai/cli#13).
 *
 * This gives the code the text as it was written, with one exception kept from before: a control
 * character (a line break, a tab) inside a string, a template literal or a regular expression is
 * written as its escape, as JSON wrote it. A raw line break is not allowed inside a string or a
 * regular expression, and as an escape it has the same value. A control character between the
 * parts of the expression is written as it is, so an expression can span lines.
 *
 * Where a control character sits is told by the Babel parser. When the text does not parse, every
 * control character keeps its escape, as before.
 *
 * @param {string} inner - The text between "$:: and ::", JSON-escaped.
 * @returns {string} - The expression for the generated code.
 */
export function restoreControlChars(text) {
  if (!CONTROL.test(text)) return text;

  const literals = literalRanges(text);

  let out = '';
  let r = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch >= ' ') {
      out += ch;
      continue;
    }
    let inLiteral = true;
    if (literals) {
      while (r < literals.length && literals[r][1] <= i) r++;
      inLiteral = r < literals.length && literals[r][0] <= i;
    }
    out += inLiteral ? JSON.stringify(ch).slice(1, -1) : ch;
  }
  return out;
}

export default function restoreExpression(inner) {
  let text;
  try {
    text = JSON.parse(`"${inner}"`);
  } catch {
    // Not a whole JSON string body: leave it as it was
    return inner;
  }

  return restoreControlChars(text);
}
