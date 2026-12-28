import Ajv from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { inspectSchema } from './read.js';

let _ajvCheck = null;
function getAjvValidator() {
  if (!_ajvCheck) {
    _ajvCheck = new Ajv({ allErrors: true, useDefaults: true, strict: false, logger: false });
    addFormats(_ajvCheck);
  }
  return _ajvCheck;
}

/**
 * Decide which input schema validator backend a runtime uses for a given schema.
 *
 * Pure decision logic: takes only `{ schema, runtime }` (never `atom` or build `context`),
 * so Bun, Rust, and future callers share a single decision point.
 *
 * @param {{ schema?: object|boolean|null, runtime?: 'bun'|'rust' }} [input]
 * @returns {{ mode: 'own'|'library', reasons: string[], notice?: string|null }}
 */
export function decide({ schema, runtime = 'bun' } = {}) {
  if (runtime === 'rust') {
    return { mode: 'library', reasons: ['rust runtime uses library validator'] };
  }
  const check = inspectSchema(schema, { runtime: 'bun' });
  if (!check.ok) {
    // Emit no fallback notice when the schema itself is invalid (Ajv will refuse it next).
    const notice = !check.invalid && check.uncoveredLabels.length > 0
      ? `input: is checked with Ajv, because Flownet's own check does not cover ${check.uncoveredLabels.join(', ')} yet.`
      : null;
    return { mode: 'library', reasons: check.reasons, notice };
  }
  // Keep today's exact build errors for invalid schemas by deferring them to Ajv while Ajv ships.
  if (schema !== null && typeof schema === 'object') {
    try {
      const valid = getAjvValidator().validateSchema(schema);
      if (!valid) {
        return { mode: 'library', reasons: ['schema rejected by Ajv meta-schema'], notice: null };
      }
    } catch {
      return { mode: 'library', reasons: ['schema rejected by Ajv meta-schema'], notice: null };
    }
  }
  return { mode: 'own', reasons: [] };
}
