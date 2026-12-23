/**
 * Single capability table shared by builders, view modules, and the Runtime x Feature Matrix.
 *
 * `capabilities.json` holds each capability's `id`, `kind`, `inMatrix` flag, and per-runtime
 * `support` status (`'yes' | 'partial' | 'no' | 'n/a'`) — with NO prose, probe, or note block.
 * `matrix/runtime-features.yml` holds the matrix presentation metadata (group, feature, probe,
 * level, note) keyed by the exact same `id`.
 */
import fs from 'node:fs';
import path from 'node:path';
import rawTable from './capabilities.json' with { type: 'json' };

export const CAPABILITY_TABLE = rawTable;
export const CAPABILITIES = rawTable.capabilities;

const BY_ID = new Map(CAPABILITIES.map((c) => [c.id, c]));

/**
 * Returns the capability entry for `id`, or `null` if unknown.
 */
export function getCapability(id) {
  return BY_ID.get(id) ?? null;
}

/**
 * Returns the recorded support status (`'yes' | 'partial' | 'no' | 'n/a'`) for `id` on `runtime`.
 */
export function supports(id, runtime) {
  const cap = BY_ID.get(id);
  if (!cap) throw new Error(`Unknown capability id: '${id}'`);
  if (!Object.hasOwn(cap.support, runtime)) {
    throw new Error(`Capability '${id}' has no support entry for runtime '${runtime}'`);
  }
  return cap.support[runtime];
}

/**
 * Returns the list of capability IDs declared as belonging to `matrix/runtime-features.yml`.
 */
export function getMatrixCapabilityIds() {
  return CAPABILITIES.filter((c) => c.inMatrix === true).map((c) => c.id);
}

/**
 * Returns true when a feature value only disables the feature (false, null, undefined, or
 * a nested object whose values all disable it). Disabling-only keys never trigger warnings/refusals.
 */
export function isDisablingOnlyFeatureValue(value) {
  if (value === false || value === undefined || value === null) return true;
  if (Array.isArray(value)) return false;
  if (typeof value === 'object') {
    return Object.values(value).every(isDisablingOnlyFeatureValue);
  }
  return false;
}

/**
 * Asserts strict 1-to-1 ID parity between `capabilities.json` (where `inMatrix: true`) and
 * `matrix/runtime-features.yml` (`matrixFeatures`). Throws with the exact missing IDs on either side.
 */
export function assertMatrixCapabilitiesSync(matrixFeatures) {
  const capIds = new Set(getMatrixCapabilityIds());
  const ymlIds = new Set((matrixFeatures || []).map((f) => f.id));

  const missingInYml = [...capIds].filter((id) => !ymlIds.has(id)).sort();
  const missingInCaps = [...ymlIds].filter((id) => !capIds.has(id)).sort();

  if (missingInYml.length > 0 || missingInCaps.length > 0) {
    const parts = [];
    if (missingInYml.length > 0) parts.push(`missing in matrix/runtime-features.yml: ${missingInYml.join(', ')}`);
    if (missingInCaps.length > 0) parts.push(`missing in src/builder/common/capabilities.json: ${missingInCaps.join(', ')}`);
    throw new Error(`Capability/matrix ID mismatch (${parts.join('; ')})`);
  }
}

/**
 * Validates ID parity and injects `cell.status` from `capabilities.json` into a parsed
 * `matrix/runtime-features.yml` object (returning a new object without mutating `matrix`).
 */
export function applyCapabilitiesToMatrix(matrix) {
  assertMatrixCapabilitiesSync(matrix?.features);
  const runtimes = matrix.runtimes || [];
  return {
    ...matrix,
    features: (matrix.features || []).map((feat) => {
      const cap = BY_ID.get(feat.id);
      const cells = {};
      for (const rt of runtimes) {
        const base = feat.cells?.[rt.id] || {};
        cells[rt.id] = {
          ...base,
          status: cap.support[rt.id],
        };
      }
      return { ...feat, cells };
    }),
  };
}

/**
 * Convenience loader for scripts outside `src/` that pass an explicit CLI root.
 */
export function loadCapabilitiesFromRoot(cliRoot) {
  return JSON.parse(fs.readFileSync(path.join(cliRoot, 'src', 'builder', 'common', 'capabilities.json'), 'utf8'));
}
