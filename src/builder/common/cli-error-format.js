/**
 * Valid CLI error output formats for `--cli-error-format` / `features.cli.error_format`.
 */
export const CLI_ERROR_FORMATS = Object.freeze(['text', 'json']);

/**
 * Validate and return `features.cli.error_format` without mutating `cliFeatures`.
 * Missing or null values default to `'text'`.
 */
export function normalizeCliErrorFormat(cliFeatures) {
  const raw = cliFeatures?.error_format;
  if (raw === undefined || raw === null) return 'text';
  if (raw === 'text' || raw === 'json') return raw;
  throw new Error(
    `cli.error_format must be "text" or "json", not ${JSON.stringify(raw)}.`
  );
}
