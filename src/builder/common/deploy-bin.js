/**
 * Shared validation and resolution for deploy target `params.bin`.
 */

function validateBinList(list, targetName) {
  const names = [];
  const seen = new Set();
  for (const entry of list) {
    if (typeof entry !== 'string' || !entry.trim()) {
      throw new Error(`The target '${targetName}' (npm) params.bin list entries must be non-empty strings.`);
    }
    const name = entry.trim();
    if (seen.has(name)) {
      throw new Error(`The target '${targetName}' (npm) params.bin list contains duplicate command name '${name}'.`);
    }
    seen.add(name);
    names.push(name);
  }
  return names;
}

/**
 * Resolve `params.bin` for an `npm` deploy target into an array of command names.
 * Supports: string, `{ name, enabled }`, or a list of unique non-empty strings.
 */
export function resolveNpmBinNames(bin, targetName = 'npm') {
  if (bin === undefined || bin === null || bin === false) return [];
  if (typeof bin === 'string') {
    return bin ? [bin] : [];
  }
  if (Array.isArray(bin)) {
    return validateBinList(bin, targetName);
  }
  if (typeof bin === 'object') {
    if (bin.enabled === false) return [];
    const raw = bin.name;
    if (Array.isArray(raw)) {
      return validateBinList(raw, targetName);
    }
    if (typeof raw === 'string' && raw) {
      return [raw];
    }
  }
  return [];
}

/**
 * Refuse a list for `params.bin` on deploy targets that accept only one command name.
 */
export function assertSingleDeployBin(bin, targetName, targetType) {
  if (Array.isArray(bin) || (bin && typeof bin === 'object' && Array.isArray(bin.name))) {
    throw new Error(`The target '${targetName}' (${targetType}) accepts only one command name in params.bin, not a list.`);
  }
}
