/**
 * Decide which input schema validator backend a runtime uses for a given schema.
 *
 * Pure function: takes only `{ schema, runtime }` (never `atom` or build `context`),
 * so Bun, Rust, and future callers share a single decision point.
 *
 * @param {{ schema?: object|boolean|null, runtime?: string }} [input]
 * @returns {{ mode: 'library', reasons: string[] }}
 */
export function decide({ schema: _schema, runtime: _runtime } = {}) {
  return { mode: 'library', reasons: [] };
}
