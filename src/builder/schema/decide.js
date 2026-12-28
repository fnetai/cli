import { inspectSchema } from './read.js';

/**
 * Shared switch for whether project `input:` schema validation is enabled.
 * Single source of truth for both Bun and Rust builders.
 */
export function isInputValidationEnabled(features) {
  return features?.runtime?.validate_input !== false;
}

/**
 * Format all schema faults with JSON Pointer path, keyword, and message.
 * When any fault is an uncovered feature, note how to opt out with `features.runtime.validate_input: false`.
 */
export function formatSchemaBuildError(check, { runtime = 'bun', mcpChecksInput = false } = {}) {
  const faults = Array.isArray(check?.faults) && check.faults.length > 0
    ? check.faults
    : (check?.reasons || []).map((message) => ({ path: '', keyword: 'schema', message, invalid: Boolean(check?.invalid) }));
  const hasUncovered = faults.some((f) => !f.invalid);
  const lines = faults.map((f) => `  - ${f.path || '/'} (${f.keyword}): ${f.message}`);
  const header = hasUncovered
    ? `Input schema uses features not covered by Flownet's ${runtime} validator:`
    : `Input schema is invalid:`;
  const hint = hasUncovered
    ? (mcpChecksInput
        ? `\nAn MCP server always checks its arguments, so features.runtime.validate_input: false does not help while features.cli.mcp.enabled is true. Write the schema without this keyword.`
        : `\nTo skip input schema validation, set features.runtime.validate_input: false.`)
    : '';
  return `${header}\n${lines.join('\n')}${hint}`;
}

/**
 * Decide which input schema validator backend a runtime uses for a given schema.
 *
 * Pure decision logic: takes only `{ schema, runtime }` (never `atom` or build `context`),
 * so Bun, Rust, and future callers share a single decision point.
 *
 * @param {{ schema?: object|boolean|null, runtime?: 'bun'|'rust', mcpChecksInput?: boolean }} [input]
 * @returns {{ mode: 'own'|'error', reasons: string[], faults?: Array<{ path: string, keyword: string, message: string, invalid: boolean, label: string|null }>, invalid?: boolean, errorMessage?: string }}
 */
export function decide({ schema, runtime = 'bun', mcpChecksInput = false } = {}) {
  const check = inspectSchema(schema, { runtime });
  if (!check.ok) {
    return {
      mode: 'error',
      reasons: check.reasons,
      faults: check.faults,
      invalid: check.invalid,
      errorMessage: formatSchemaBuildError(check, { runtime, mcpChecksInput }),
    };
  }
  return { mode: 'own', reasons: [] };
}
