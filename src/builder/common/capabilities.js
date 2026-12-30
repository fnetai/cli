/**
 * Single capability table shared by builders, view modules, and the Runtime x Feature Matrix.
 *
 * `capabilities.json` holds each capability's `id`, `kind`, `inMatrix` flag, per-runtime AND
 * per-kind (`node` | `flow`) `support` status (`'yes' | 'partial' | 'no' | 'n/a'`), and
 * builder-enforced refusal/warning rules — with NO matrix prose, probe, or note block.
 * `matrix/runtime-features.yml` holds matrix presentation metadata keyed by the exact same `id`.
 */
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
 * Returns the recorded support status (`'yes' | 'partial' | 'no' | 'n/a'`) for `id` on `runtime`
 * and project `kind` (`'node' | 'flow'`, defaulting to the entry's `matrixKind` or `'node'`).
 */
export function supports(id, runtime, kind) {
  const cap = BY_ID.get(id);
  if (!cap) throw new Error(`Unknown capability id: '${id}'`);
  const byRt = cap.support?.[runtime];
  if (!byRt) {
    throw new Error(`Capability '${id}' has no support entry for runtime '${runtime}'`);
  }
  const effectiveKind = kind || cap.matrixKind || 'node';
  if (!Object.hasOwn(byRt, effectiveKind)) {
    throw new Error(`Capability '${id}' has no support entry for runtime '${runtime}' kind '${effectiveKind}'`);
  }
  return byRt[effectiveKind];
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

function formatMessage(template, vars = {}) {
  return String(template || '').replace(/\{([a-zA-Z0-9_]+)\}/g, (_, k) =>
    Object.hasOwn(vars, k) ? String(vars[k]) : `{${k}}`
  );
}

function enforceCapability(cap, { runtime, kind, vars = {}, warn = console.warn }) {
  const status = cap.support?.[runtime]?.[kind];
  if (status !== 'no') return;
  const action = cap.whenUnsupported?.[runtime]?.[kind];
  if (!action) return;
  const text = formatMessage(cap.message?.[runtime], vars);
  if (action === 'refuse') {
    throw new Error(text);
  }
  if (action === 'warn' && typeof warn === 'function') {
    warn(text);
  }
}

function readConfigPath(obj, configPath) {
  let cur = obj;
  for (const part of configPath.split('.')) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

/**
 * Returns true when a raw feature value activates `cap` under its declared `cap.on` mode.
 * No default exists: every `configPath` capability must declare how Bun turns it on:
 * - `'enabled'`: `raw === true || raw?.enabled === true`
 * - `'written'`: `raw === true || (raw !== null && typeof raw === 'object' && !Array.isArray(raw) && raw.enabled !== false)`
 * - `'true'`:    `raw === true`
 * - `'truthy'`:  `Boolean(raw) && !isDisablingOnlyFeatureValue(raw)`
 */
export function isFeatureActive(cap, raw) {
  if (!cap.on) {
    throw new Error(`Capability '${cap.id}' with configPath '${cap.configPath}' must declare an explicit 'on' rule ('enabled' | 'written' | 'true' | 'truthy').`);
  }
  switch (cap.on) {
    case 'enabled':
      return raw === true || raw?.enabled === true;
    case 'written':
      return raw === true || (raw !== null && typeof raw === 'object' && !Array.isArray(raw) && raw.enabled !== false);
    case 'true':
      return raw === true;
    case 'truthy':
      return Boolean(raw) && !isDisablingOnlyFeatureValue(raw);
    default:
      throw new Error(`Capability '${cap.id}' has unknown 'on' rule '${cap.on}'.`);
  }
}

/**
 * Evaluates feature-level capabilities (e.g., `cli.a2a`, `removed-node-features`) for the given
 * runtime and kind (`'node' | 'flow'`), throwing on `refuse` and calling `warn` on `warn`.
 */
export function evaluateFeatureCapabilities({ runtime, kind, features, warn = console.warn, skipIds = null }) {
  const f = features || {};
  const skipped = skipIds ? (skipIds instanceof Set ? skipIds : new Set(skipIds)) : null;
  for (const cap of CAPABILITIES) {
    if (skipped && skipped.has(cap.id)) continue;
    if (cap.kind === 'removed_node_feature' && Array.isArray(cap.featureKeys)) {
      const hitKeys = cap.featureKeys.filter(
        (key) => Object.hasOwn(f, key) && !isDisablingOnlyFeatureValue(f[key])
      );
      if (hitKeys.length > 0) {
        enforceCapability(cap, { runtime, kind, vars: { keys: hitKeys.join(', ') }, warn });
      }
      continue;
    }
    if (cap.configPath && !cap.option) {
      const raw = readConfigPath(f, cap.configPath);
      if (isFeatureActive(cap, raw)) {
        enforceCapability(cap, { runtime, kind, warn });
      }
    }
  }
}

/**
 * Evaluates unsupported `copy` target options (e.g., `transform` on Bun).
 */
export function evaluateCopyTargetCapabilities({ runtime, kind, targets, warn = console.warn }) {
  if (!Array.isArray(targets) || targets.length === 0) return;
  for (const cap of CAPABILITIES) {
    if (!cap.option) continue;
    for (const target of targets) {
      if (target && typeof target === 'object' && Reflect.has(target, cap.option)) {
        enforceCapability(cap, {
          runtime,
          kind,
          vars: { option: cap.option, target: JSON.stringify(target.writtenSrc ?? target.src) },
          warn,
        });
      }
    }
  }
}

/**
 * Evaluates a single capability by `id` (e.g. `fnet-deploy`) for `runtime` and `kind`.
 */
export function evaluateCapability(id, { runtime, kind, vars = {}, warn = console.warn }) {
  const cap = BY_ID.get(id);
  if (!cap) throw new Error(`Unknown capability id: '${id}'`);
  enforceCapability(cap, { runtime, kind, vars, warn });
}

/**
 * Evaluates deploy-target support for `(targetType, runtime, kind)` from the single capability table.
 * Legacy alias `type: rust` maps to `rust-warp`.
 */
export function evaluateDeployTargetCapability({ targetType, targetName, runtime = 'bun', kind = 'node', warn = console.warn }) {
  const effectiveType = targetType === 'rust' ? 'rust-warp' : targetType;
  const cap = CAPABILITIES.find((c) => c.deployTarget === effectiveType);
  if (!cap) return;
  const effectiveKind = Object.hasOwn(cap.support?.[runtime] || {}, kind) ? kind : 'node';
  enforceCapability(cap, {
    runtime,
    kind: effectiveKind,
    vars: { name: targetName, type: targetType, runtime },
    warn,
  });
}

/**
 * Evaluates IR-level construct capabilities (`trigger:*`, `flow:*`, `step:*`, `call:*`, `common:*`) for a flow IR node.
 */
export function evaluateIrNodeCapabilities({ runtime, kind = 'flow', key, node, warn = console.warn }) {
  if (!node) return;
  if (node.kind === 'workflow' || node.kind === 'subworkflow') {
    const triggers = node.triggers || {};
    for (const cap of CAPABILITIES) {
      if (cap.irConstruct?.startsWith('trigger:')) {
        const trigName = cap.irConstruct.slice('trigger:'.length);
        if (triggers[trigName]) {
          enforceCapability(cap, { runtime, kind, vars: { name: node.name, key }, warn });
        }
      } else if (cap.irConstruct === `flow:${node.name}`) {
        enforceCapability(cap, { runtime, kind, vars: { name: node.name, key }, warn });
      }
    }
    return;
  }

  for (const cap of CAPABILITIES) {
    if (cap.irConstruct === `step:${node.kind}`) {
      enforceCapability(cap, { runtime, kind, vars: { key }, warn });
    } else if (cap.irConstruct === 'receive:no-ask' && node.kind === 'receive') {
      if (node.payload?.ask === undefined) {
        const flowName = String(key).split('/')[1] || 'main';
        enforceCapability(cap, { runtime, kind, vars: { key, flowName }, warn });
      }
    } else if (cap.irConstruct?.startsWith('call:') && node.kind === 'call') {
      const propName = cap.irConstruct.slice('call:'.length);
      if (node.payload && node.payload[propName] !== undefined) {
        enforceCapability(cap, { runtime, kind, vars: { key }, warn });
      }
    } else if (cap.irConstruct?.startsWith('common:')) {
      const modName = cap.irConstruct.slice('common:'.length);
      if (node.common && Object.hasOwn(node.common, modName)) {
        enforceCapability(cap, { runtime, kind, vars: { key }, warn });
      }
    }
  }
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
      const kind = cap.matrixKind || 'node';
      const cells = {};
      for (const rt of runtimes) {
        const base = feat.cells?.[rt.id] || {};
        cells[rt.id] = {
          ...base,
          status: cap.support[rt.id][kind],
        };
      }
      return { ...feat, cells };
    }),
  };
}
