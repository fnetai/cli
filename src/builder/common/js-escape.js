import nunjucks from 'nunjucks';

/**
 * Escapes line terminators so interpolated text stays strictly inside a single-line JS `//`
 * comment (preventing comment breakout / live JS injection on `\r`, `\n`, `\u2028`, `\u2029`).
 * Counterpart to Rust's `escapeRustComment` (`rustComment`).
 *
 * @param {unknown} value
 * @returns {string}
 */
export function jsComment(value) {
  return String(value ?? '')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Emits a double-quoted JS string literal (`"..."`) with `JSON.stringify` escaping plus
 * `\u2028`/`\u2029` line-terminator escaping so output stays single-line and parse-safe.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function jsDoubleString(value) {
  const str = value == null ? '' : String(value);
  return JSON.stringify(str).replace(/[\u2028\u2029]/g, (ch) =>
    ch === '\u2028' ? '\\u2028' : '\\u2029'
  );
}

/**
 * Emits a single-quoted JS string literal (`'...'`) with `JSON.stringify` escaping semantics
 * inside single quotes (escaping `\`, `'`, control characters, lone surrogates, `\u2028`, `\u2029`,
 * while leaving unescaped `"` untouched so normal strings stay byte-identical to `'{{x}}'`).
 *
 * @param {unknown} value
 * @returns {string}
 */
export function jsSingleString(value) {
  const str = value == null ? '' : String(value);
  const inner = JSON.stringify(str)
    .slice(1, -1)
    .replace(/\\(.)|'|[\u2028\u2029]/g, (match, esc) => {
      if (esc === '"') return '"';
      if (esc !== undefined) return match;
      if (match === "'") return "\\'";
      return match === '\u2028' ? '\\u2028' : '\\u2029';
    });
  return `'${inner}'`;
}

/**
 * Escapes content destined for inside a JS template literal (`` `...` ``): escapes `\`, `` ` ``,
 * `${`, a leading `{` (so a preceding `$` in surrounding template text cannot form `${`), control
 * characters, lone surrogates, and `\r`/`\n`/`\u2028`/`\u2029` line terminators so output stays
 * single-line, stable, and non-injectable.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function jsTemplatePart(value) {
  const str = value == null ? '' : String(value);
  const escaped = JSON.stringify(str)
    .slice(1, -1)
    .replace(/\\(.)|`|\$\{|[\u2028\u2029]/g, (match, esc) => {
      if (esc === '"') return '"';
      if (esc !== undefined) return match;
      if (match === '`') return '\\`';
      if (match === '${') return '\\${';
      return match === '\u2028' ? '\\u2028' : '\\u2029';
    });
  return escaped.startsWith('{') ? '\\' + escaped : escaped;
}

/**
 * Emits a complete backtick JS template literal (`` `...` ``) using `jsTemplatePart`.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function jsTemplateString(value) {
  return '`' + jsTemplatePart(value) + '`';
}

/**
 * Emits a single-quoted JS string literal safe inside an HTML `<script>` element by also
 * escaping `<` as `\u003c` so user data cannot close `</script>` or open `<!--` / `<script>`.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function jsScriptSingleString(value) {
  return jsSingleString(value).replace(/</g, '\\u003c');
}

/**
 * Registers all JS escaping filters on a Nunjucks Environment.
 * Returns `nunjucks.runtime.SafeString` so `autoescape: true` environments never HTML-escape
 * quotes, ampersands, or angle brackets inside already-escaped JS literals or comments.
 *
 * @param {Object} env - Nunjucks Environment instance
 * @returns {Object} env
 */
export function registerJsEscapeFilters(env) {
  env.addFilter('jsComment', (v) => new nunjucks.runtime.SafeString(jsComment(v)));
  env.addFilter('jsSingleString', (v) => new nunjucks.runtime.SafeString(jsSingleString(v)));
  env.addFilter('jsScriptSingleString', (v) => new nunjucks.runtime.SafeString(jsScriptSingleString(v)));
  env.addFilter('jsDoubleString', (v) => new nunjucks.runtime.SafeString(jsDoubleString(v)));
  env.addFilter('jsTemplatePart', (v) => new nunjucks.runtime.SafeString(jsTemplatePart(v)));
  env.addFilter('jsTemplateString', (v) => new nunjucks.runtime.SafeString(jsTemplateString(v)));
  return env;
}
