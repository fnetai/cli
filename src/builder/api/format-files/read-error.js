import { stripVTControlCharacters } from 'node:util';

/**
 * What `bun fmt` says about a file it cannot read, as { file, line, reason, code }; the first when
 * there are several, and undefined when it says something else. It writes:
 *
 *   119 | flow.set("b",1 +* 2);
 *                         ^
 *   error: Expression expected.
 *       at src/default/blocks/B_0_1_assign.js:119:17
 *
 * `line` is a string, `code` is the line of the file (undefined when it is not shown).
 */
export function readFormatterError(said) {
  const lines = stripVTControlCharacters(String(said)).split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    const at = /^\s+at (.+):(\d+):\d+$/.exec(lines[i]);
    const error = at && /^error: (.+)$/.exec(lines[i - 1]);
    if (!error) continue;
    const [, file, line] = at;
    const shown = lines.slice(0, i).reverse().map((one) => /^\s*(\d+) \|(.*)$/.exec(one)).find((one) => one?.[1] === line);
    return {
      file: file.replaceAll('\\', '/'),
      line,
      reason: error[1].replace(/\.$/, ''),
      code: shown?.[2].trim() || undefined,
    };
  }
  return undefined;
}
