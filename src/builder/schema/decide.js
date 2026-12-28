import { inspectSchema } from './read.js';

/**
 * Decide which input schema validator backend a runtime uses for a given schema.
 *
 * Pure decision logic: takes only `{ schema, runtime }` (never `atom` or build `context`),
 * so Bun, Rust, and future callers share a single decision point.
 *
 * @param {{ schema?: object|boolean|null, runtime?: 'bun'|'rust' }} [input]
 * @returns {{ mode: 'own'|'library', reasons: string[], notice?: string|null, faults?: Array<{ path: string, keyword: string, message: string, invalid: boolean, label: string|null }> }}
 */
export function decide({ schema, runtime = 'bun' } = {}) {
  const check = inspectSchema(schema, { runtime });
  const fallbackLib = runtime === 'rust' ? 'jsonschema' : 'Ajv';
  if (!check.ok) {
    // Emit no fallback notice when the schema itself is invalid (the library will refuse it next).
    const notice = !check.invalid && check.uncoveredLabels.length > 0
      ? `input: is checked with ${fallbackLib}, because Flownet's own check does not cover ${check.uncoveredLabels.join(', ')} yet.`
      : null;
    return { mode: 'library', reasons: check.reasons, notice, faults: check.faults };
  }
  return { mode: 'own', reasons: [] };
}
