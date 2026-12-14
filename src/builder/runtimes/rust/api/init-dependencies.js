/**
 * Refuse unquoted numeric YAML versions (e.g. `itertools: 0.10` becomes float `0.1`,
 * losing trailing zeros and selecting the wrong crate release).
 */
function assertStringVersion(name, value) {
  if (typeof value === 'number') {
    throw new Error(
      `Crate "${name}" has an unquoted numeric version (${value}) in fnode.yml. ` +
      `Quote the version as a string (e.g. ${name}: "${value}") because YAML drops trailing zeros (0.10 -> 0.1).`
    );
  }
}

/**
 * Format a single Cargo dependency value into a valid TOML inline value.
 */
function formatCargoSpec(name, spec) {
  assertStringVersion(name, spec);
  if (typeof spec === 'string') {
    return JSON.stringify(spec);
  }
  if (!spec || typeof spec !== 'object') {
    return JSON.stringify('*');
  }

  assertStringVersion(name, spec.version);
  const fields = [];
  if (spec.version !== undefined) fields.push(`version = ${JSON.stringify(String(spec.version))}`);
  if (spec.package !== undefined) fields.push(`package = ${JSON.stringify(String(spec.package))}`);
  if (spec.path !== undefined) fields.push(`path = ${JSON.stringify(String(spec.path))}`);
  if (spec.git !== undefined) fields.push(`git = ${JSON.stringify(String(spec.git))}`);
  if (spec.branch !== undefined) fields.push(`branch = ${JSON.stringify(String(spec.branch))}`);
  if (spec.tag !== undefined) fields.push(`tag = ${JSON.stringify(String(spec.tag))}`);
  if (spec.rev !== undefined) fields.push(`rev = ${JSON.stringify(String(spec.rev))}`);
  if (Array.isArray(spec.features) && spec.features.length > 0) {
    fields.push(`features = [${spec.features.map(f => JSON.stringify(String(f))).join(', ')}]`);
  }
  if (typeof spec['default-features'] === 'boolean') {
    fields.push(`default-features = ${spec['default-features']}`);
  } else if (typeof spec.defaultFeatures === 'boolean') {
    fields.push(`default-features = ${spec.defaultFeatures}`);
  }
  if (typeof spec.optional === 'boolean') {
    fields.push(`optional = ${spec.optional}`);
  }

  return `{ ${fields.join(', ')} }`;
}

/**
 * Merge a base Cargo dependency spec with an optional user override,
 * preserving required features (e.g. `serde/derive`, `tokio/rt-multi-thread`).
 */
function mergeDep(name, base, override) {
  if (override === undefined || override === null) return base;
  assertStringVersion(name, override);
  if (typeof override === 'string') {
    if (typeof base === 'string') return override;
    return { ...base, version: override };
  }
  assertStringVersion(name, override.version);
  const baseObj = typeof base === 'string' ? { version: base } : { ...base };
  const mergedFeatures = Array.from(new Set([
    ...(Array.isArray(baseObj.features) ? baseObj.features : []),
    ...(Array.isArray(override.features) ? override.features : [])
  ]));
  return {
    ...baseObj,
    ...override,
    ...(mergedFeatures.length > 0 ? { features: mergedFeatures } : {})
  };
}

/**
 * Collect base crates (serde, serde_json, and tokio when async) merged with
 * user-declared Cargo dependencies from `fnode.yml` (`dependencies:`).
 */
export default async function initDependenciesRust(apiContext) {
  const { atom, setProgress } = apiContext;
  setProgress('Initializing Rust dependencies...');

  const rust = atom.doc.features.rust;
  const depMap = new Map();

  // Base dependencies required by the Flownet Rust Layers
  depMap.set('serde', { version: '1', features: ['derive'] });
  depMap.set('serde_json', '1');

  if (rust.isAsync) {
    depMap.set('tokio', { version: '1', features: ['rt-multi-thread', 'macros'] });
  }

  // Merge user-declared dependencies from fnode.yml (supports map or array form)
  const rawDeps = atom.doc.dependencies;
  if (Array.isArray(rawDeps)) {
    for (const entry of rawDeps) {
      if (!entry) continue;
      if (typeof entry === 'string') {
        if (!depMap.has(entry)) depMap.set(entry, '*');
      } else if (typeof entry === 'object' && entry.package) {
        const { package: name, repo, type, ...rest } = entry;
        if (repo && repo !== 'crates' && repo !== 'cargo') continue;
        assertStringVersion(name, rest.version);
        const spec = Object.keys(rest).length === 1 && typeof rest.version === 'string'
          ? rest.version
          : rest;
        depMap.set(name, depMap.has(name) ? mergeDep(name, depMap.get(name), spec) : spec);
      }
    }
  } else if (rawDeps && typeof rawDeps === 'object') {
    for (const [name, spec] of Object.entries(rawDeps)) {
      assertStringVersion(name, spec);
      if (spec && typeof spec === 'object') assertStringVersion(name, spec.version);
      depMap.set(name, depMap.has(name) ? mergeDep(name, depMap.get(name), spec) : spec);
    }
  }

  atom.rustDependencies = Array.from(depMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, spec]) => ({
      name,
      tomlLine: `${name} = ${formatCargoSpec(name, spec)}`
    }));
}
