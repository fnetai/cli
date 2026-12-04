import { parseExpression } from '@babel/parser';

const CONTROL = /[\u0000-\u001f]/;
const CONTROL_ALL = /[\u0000-\u001f]/g;
const LITERALS = new Set(['StringLiteral', 'RegExpLiteral', 'TemplateElement', 'DirectiveLiteral']);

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
export default function restoreExpression(inner) {
  let text;
  try {
    text = JSON.parse(`"${inner}"`);
  } catch {
    // Not a whole JSON string body: leave it as it was
    return inner;
  }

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

/**
 * The [start, end) ranges of the strings, template literal parts and regular expressions of an
 * expression, in order, or null when it does not parse.
 */
function literalRanges(text) {
  let ast;
  try {
    // Same length, so the ranges hold for the text; a control character inside a literal would
    // not parse as it is
    ast = parseExpression(text.replace(CONTROL_ALL, ' '), {
      allowAwaitOutsideFunction: true,
      errorRecovery: false,
    });
  } catch {
    return null;
  }

  const ranges = [];
  const walk = node => {
    if (!node || typeof node.type !== 'string') return;
    if (LITERALS.has(node.type)) ranges.push([node.start, node.end]);
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'extra' || key === 'leadingComments' || key === 'trailingComments' || key === 'innerComments') continue;
      const value = node[key];
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === 'object') walk(value);
    }
  };
  walk(ast);
  return ranges.sort((a, b) => a[0] - b[0]);
}
