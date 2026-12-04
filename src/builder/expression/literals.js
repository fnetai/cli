import { parseExpression } from '@babel/parser';

// Control characters other than the line breaks
const CONTROL_NOT_BREAK = /[\u0000-\u0009\u000b\u000c\u000e-\u001f]/g;
const LINE_BREAK = /[\n\r]/;
const LITERALS = new Set(['StringLiteral', 'RegExpLiteral', 'TemplateElement', 'DirectiveLiteral']);
const SKIP = new Set(['loc', 'extra', 'leadingComments', 'trailingComments', 'innerComments']);
const UNTERMINATED = new Set(['UnterminatedString', 'UnterminatedRegExp']);

/**
 * The [start, end) ranges of the strings, the text parts of template literals and the regular
 * expressions of a JavaScript expression, in order, or null when it does not parse.
 *
 * The text may hold control characters where JavaScript does not allow them: a line break inside
 * a string or a regular expression, from a YAML double-quoted value. Each of these is read as a
 * space, so the text keeps its length and the ranges hold for the text given. The other line
 * breaks are kept: a `//` comment ends at its line break.
 *
 * @param {string} text - A JavaScript expression.
 * @returns {Array<[number, number]>|null}
 */
export default function literalRanges(text) {
  const ast = parse(text);
  if (!ast) return null;

  const ranges = [];
  const walk = node => {
    if (!node || typeof node.type !== 'string') return;
    if (LITERALS.has(node.type)) ranges.push([node.start, node.end]);
    for (const key of Object.keys(node)) {
      if (SKIP.has(key)) continue;
      const value = node[key];
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === 'object') walk(value);
    }
  };
  walk(ast);
  return ranges.sort((a, b) => a[0] - b[0]);
}

function parse(text) {
  let probe = text.replace(CONTROL_NOT_BREAK, ' ');

  // One more try for each line break that sits inside a string or a regular expression
  for (let tries = text.length; tries >= 0; tries--) {
    try {
      return parseExpression(probe, { allowAwaitOutsideFunction: true, errorRecovery: false });
    } catch (error) {
      // The parser names the literal that did not end and where it starts. The line break that
      // ended it is the first one after that: read it as a space and parse again.
      if (!UNTERMINATED.has(error.reasonCode) || typeof error.pos !== 'number') return null;
      const offset = probe.slice(error.pos).search(LINE_BREAK);
      if (offset < 0) return null;
      const at = error.pos + offset;
      probe = `${probe.slice(0, at)} ${probe.slice(at + 1)}`;
    }
  }
  return null;
}

/**
 * Whether a position falls inside one of the ranges.
 *
 * @param {Array<[number, number]>} ranges
 * @param {number} position
 * @returns {boolean}
 */
export function inRanges(ranges, position) {
  return ranges.some(([start, end]) => start <= position && position < end);
}
