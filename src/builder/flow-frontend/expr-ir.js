import { parseFlowExpression } from '../expression/index.js';
import literalRanges, { inRanges } from '../expression/literals.js';

export const EXPR_KINDS = new Set(['v', 'for', 'm', 'f', 'e', 'raw-e', 'object']);

const SIMPLE_MARKERS = new Set(['v', 'for', 'm', 'f']);

/**
 * Returns true if `value` is a tagged ExprIR descriptor node.
 */
export function isExprIR(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof value.$expr === 'string' &&
    EXPR_KINDS.has(value.$expr)
  );
}

/**
 * Parse a YAML value into a runtime-independent, JSON-serialisable ExprIR tree.
 *
 * - `v::path`, `for::path`, `m::path`, `f::path` -> `{ $expr: '<kind>', path }`
 * - `e::source` -> `{ $expr: 'e', source }` (verbatim in the flow's runtime language; never translated)
 * - `{ 'e::key': raw }` -> key `'key'` with `{ $expr: 'raw-e', source: String(raw) }` (preserving
 *   exact delete-and-set key order semantics for Bun byte-parity)
 * - Plain objects that happen to contain a literal `$expr` key are wrapped as
 *   `{ $expr: 'object', entries: [[k, v], ...] }` to avoid tag collision.
 * - Arrays, plain objects, and JSON primitives are traversed/kept recursively.
 */
export function parseExprIR(value) {
  if (Array.isArray(value)) {
    return value.map((item) => parseExprIR(item));
  }

  if (value !== null && typeof value === 'object') {
    const out = {};
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const exp = parseFlowExpression({ expression: key });
      if (exp && exp.processor === 'e') {
        const raw = value[key];
        // Match historical transformValue semantics: `value[exp.statement] = ...; delete value[key]`
        out[exp.statement] = { $expr: 'raw-e', source: String(raw) };
      } else {
        out[key] = parseExprIR(value[key]);
      }
    }
    if (Object.prototype.hasOwnProperty.call(out, '$expr')) {
      return {
        $expr: 'object',
        entries: Object.entries(out),
      };
    }
    return out;
  }

  if (typeof value === 'string') {
    const expResult = parseFlowExpression({ expression: value });
    if (expResult) {
      const { processor, statement, next } = expResult;
      if (SIMPLE_MARKERS.has(processor) && !next) {
        return { $expr: processor, path: statement };
      }
      if (processor === 'e' || SIMPLE_MARKERS.has(processor)) {
        return { $expr: 'e', source: statement };
      }
    }
  }

  return value;
}

function scanStringLiteralRanges(source, language) {
  const ranges = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    if (language === 'rust') {
      // Raw Rust string literal: r"...", r#"..."#, br#"..."#
      if ((source[i] === 'r' || (source[i] === 'b' && source[i + 1] === 'r')) && (i === 0 || !/[A-Za-z0-9_]/.test(source[i - 1]))) {
        let j = source[i] === 'b' ? i + 2 : i + 1;
        let hashes = 0;
        while (j < len && source[j] === '#') { hashes++; j++; }
        if (source[j] === '"') {
          const start = i;
          j++;
          const close = '"' + '#'.repeat(hashes);
          const endIdx = source.indexOf(close, j);
          if (endIdx !== -1) {
            i = endIdx + close.length;
            ranges.push([start, i]);
            continue;
          }
        }
      }
      if (source[i] === '"') {
        const start = i++;
        while (i < len && source[i] !== '"') {
          if (source[i] === '\\') i++;
          i++;
        }
        if (i < len) i++;
        ranges.push([start, i]);
        continue;
      }
    } else if (language === 'python') {
      const ch = source[i];
      if (ch === "'" || ch === '"') {
        const start = i;
        const triple = source.slice(i, i + 3) === ch.repeat(3);
        if (triple) {
          i += 3;
          const endIdx = source.indexOf(ch.repeat(3), i);
          i = endIdx === -1 ? len : endIdx + 3;
        } else {
          i++;
          while (i < len && source[i] !== ch) {
            if (source[i] === '\\') i++;
            i++;
          }
          if (i < len) i++;
        }
        ranges.push([start, i]);
        continue;
      }
    }
    i++;
  }
  return ranges;
}

/**
 * Substitute embedded Flownet variable markers (`v::`, `for::`, `m::`, `f::`) inside an `e::`
 * expression string using backend-supplied templates/functions, while protecting string,
 * template, and regex literals and preserving dash subtraction (`count-v::total`).
 *
 * Each runtime backend calls this with its own access syntax (e.g. Bun `v.x`, Rust serde_json
 * lookup, Python `v["x"]`) and emits the rest of the expression verbatim in the flow's language.
 *
 * @param {string} source
 * @param {Record<string, string | ((stmt: string) => string)>} markerMap
 * @param {{ language?: 'js' | 'rust' | 'python' }} [options]
 */
export function substituteMarkers(source, markerMap, { language = 'js' } = {}) {
  if (typeof source !== 'string') return String(source);
  const processorPattern = /([a-z][a-z0-9_-]*)::([a-zA-Z_$][a-zA-Z0-9_$]*)/g;
  let literals = null;
  if (language === 'js') {
    if (/['"`/]/.test(source)) {
      literals = literalRanges(source.replace(processorPattern, (_match, proc, stmt) => `${proc.replace(/-/g, '_')}__${stmt}`));
    }
  } else if (/['"]/.test(source)) {
    literals = scanStringLiteralRanges(source, language);
  }

  return source.replace(processorPattern, (match, proc, stmt, offset) => {
    if (literals && inRanges(literals, offset)) return match;

    let before = '';
    if (!markerMap[proc] && proc.includes('-')) {
      const last = proc.slice(proc.lastIndexOf('-') + 1);
      if (markerMap[last]) {
        before = proc.slice(0, proc.length - last.length);
        proc = last;
      }
    }

    const handler = markerMap[proc];
    if (typeof handler === 'function') return before + handler(stmt);
    if (typeof handler === 'string') return before + handler.replace(/\{stmt\}/g, stmt);
    return match;
  });
}
