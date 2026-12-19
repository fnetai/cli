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
 * - `Date` (`!!timestamp`) -> ISO 8601 string (or `null` for invalid Date), matching JSON serialization
 *   (including when used as the value of an `e::` object key, so build output never depends on
 *   the build machine's local time zone).
 * - `v::path`, `for::path`, `m::path`, `f::path` -> `{ $expr: '<kind>', path }`.
 * - `e::source` -> `{ $expr: 'e', source }` (verbatim in the flow's runtime language; never translated).
 * - `{ 'e::key': raw }` -> replays legacy `value[stmt] = raw; delete value[key]` ordering and
 *   overwrite-in-place semantics (`{ e::a: '1+1', a: 5 }` -> `{ a: { $expr: 'raw-e', source: '1+1' } }`,
 *   and new `e::` keys move after plain keys).
 * - Plain objects that contain a literal `$expr` or own `__proto__` key are encoded as
 *   `{ $expr: 'object', entries: [[k, v], ...] }` so they survive JSON serialization and
 *   `structuredClone` without tag collision or prototype mutation.
 * - Arrays, plain objects, and JSON primitives are traversed/kept recursively.
 */
export function parseExprIR(value) {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }

  if (Array.isArray(value)) {
    return value.map((item) => parseExprIR(item));
  }

  if (value !== null && typeof value === 'object') {
    // Use a null-prototype map so own '__proto__' keys behave as normal properties while
    // preserving exact JS own-key ordering (array-index keys ascending, then insertion order).
    const map = Object.create(null);
    const originalKeys = Object.keys(value);
    for (let i = 0; i < originalKeys.length; i++) {
      const k = originalKeys[i];
      map[k] = value[k];
    }

    const rawEKeys = new Set();
    for (let i = 0; i < originalKeys.length; i++) {
      const key = originalKeys[i];
      const exp = parseFlowExpression({ expression: key });
      if (exp && exp.processor === 'e') {
        const raw = map[key];
        // Match historical transformValue semantics: `value[exp.statement] = ...; delete value[key]`.
        // Drop `e::__proto__`: assigning a string to `__proto__` on a plain object is a no-op in
        // base, and flow expressions must never set an object's prototype at runtime.
        if (exp.statement !== '__proto__') {
          if (raw instanceof Date) {
            map[exp.statement] = Number.isNaN(raw.getTime()) ? null : raw.toISOString();
          } else {
            map[exp.statement] = { $expr: 'raw-e', source: String(raw) };
          }
          rawEKeys.add(exp.statement);
        }
        delete map[key];
      } else if (!rawEKeys.has(key)) {
        map[key] = parseExprIR(map[key]);
      }
    }

    const entries = Object.entries(map);
    if (
      Object.prototype.hasOwnProperty.call(map, '$expr') ||
      Object.prototype.hasOwnProperty.call(map, '__proto__')
    ) {
      return {
        $expr: 'object',
        entries,
      };
    }

    const out = {};
    for (let i = 0; i < entries.length; i++) {
      out[entries[i][0]] = entries[i][1];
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

/**
 * Substitute embedded Flownet variable markers (`v::`, `for::`, `m::`, `f::`) inside a JS `e::`
 * expression string using backend-supplied templates/functions, while protecting JS string,
 * template, and regex literals via `literals.js` and preserving dash subtraction (`count-v::total`).
 *
 * Note: In Phase 8a.2 this helper implements JS literal protection only; non-JS backends
 * (Rust) supply their own language-aware literal lexers in Phase 8b.
 *
 * @param {string} source
 * @param {Record<string, string | ((stmt: string) => string)>} markerMap
 */
export function substituteMarkers(source, markerMap) {
  if (typeof source !== 'string') return String(source);
  const processorPattern = /([a-z][a-z0-9_-]*)::([a-zA-Z_$][a-zA-Z0-9_$]*)/g;
  const literals = /['"`/]/.test(source)
    ? literalRanges(source.replace(processorPattern, (_match, proc, stmt) => `${proc.replace(/-/g, '_')}__${stmt}`))
    : null;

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
