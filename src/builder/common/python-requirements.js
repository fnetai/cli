const PEP440_OP_RE = /^(===|==|!=|<=|>=|~=|<(?!<)|>(?!>))/;
const PKG_HAS_SPEC_RE = /(===|==|!=|<=|>=|~=|@|<|>)/;

/**
 * Format a single Python dependency entry as a PEP 508 requirement string for `install_requires`.
 * - Auto-detected deps (`detected: true`, from `fnet-import-parser`) stay unpinned (`"numpy"`),
 *   preserving existing PyPI metadata and avoiding unintended hard pins downstream.
 * - Plain name `{ package: "requests" }` -> `"requests"`
 * - Bare version `{ package: "h11", version: "0.16.0" }` -> `"h11==0.16.0"`
 * - Operator specifier `{ package: "h11", version: ">=0.16.0,<0.17" }` -> `"h11>=0.16.0,<0.17"`
 * - Embedded specifier `{ package: "requests>=2.31" }` or string `"requests==2.32.0"` -> preserved verbatim
 */
export function formatPythonRequirement(dep) {
  if (typeof dep === 'string') {
    const trimmed = dep.trim();
    return trimmed || null;
  }
  if (!dep || typeof dep !== 'object') return null;

  const pkg = typeof dep.package === 'string' ? dep.package.trim() : '';
  if (!pkg) return null;

  if (dep.detected === true) {
    return pkg.split(/[=<>!~@\s]/)[0] || pkg;
  }

  if (PKG_HAS_SPEC_RE.test(pkg)) {
    return pkg;
  }

  const rawVersion = dep.version !== undefined && dep.version !== null
    ? String(dep.version).trim()
    : '';
  if (!rawVersion) return pkg;

  if (PEP440_OP_RE.test(rawVersion)) {
    return `${pkg}${rawVersion}`;
  }
  return `${pkg}==${rawVersion}`;
}

/**
 * Merge user-declared (or feature-gated) Python dependencies with auto-detected imports.
 * Returns:
 * - `condaPackages`: raw entries for `@fnet/auto-conda-env` (preserves detected metadata/versions for conda).
 * - `setupDependencies`: normalized entries for `setup.py` `install_requires` where only
 *   user-declared / feature-gated dependencies carry version specifiers and auto-detected deps stay unpinned.
 */
export function mergePythonDependencies(rawUserDeps, detectedDeps = [], featureDeps = []) {
  const userList = Array.isArray(rawUserDeps)
    ? rawUserDeps.map(dep => (dep && typeof dep === 'object' ? { ...dep } : dep))
    : normalizePythonDependencies(rawUserDeps);

  const condaPackages = [...userList];
  const setupInput = [...userList];

  const pkgNameOf = (dep) => (
    typeof dep === 'string'
      ? dep.trim().split(/[=<>!~@\s]/)[0].toLowerCase()
      : (typeof dep?.package === 'string' ? dep.package.trim().split(/[=<>!~@\s]/)[0].toLowerCase() : '')
  );

  // Feature-gated dependencies (e.g. jsonschema==4.26.0 when validate_input: true):
  // pinned in both conda and setup.py unless the user already declared the same package.
  for (const dep of featureDeps || []) {
    const name = pkgNameOf(dep);
    if (!name) continue;
    if (!condaPackages.some(existing => pkgNameOf(existing) === name)) {
      const entry = dep && typeof dep === 'object' ? { ...dep } : { package: name };
      condaPackages.push(entry);
      setupInput.push({ ...entry });
    }
  }

  for (const dep of detectedDeps || []) {
    const name = pkgNameOf(dep);
    if (!name) continue;
    if (!condaPackages.some(existing => pkgNameOf(existing) === name)) {
      condaPackages.push(dep);
      setupInput.push(dep && typeof dep === 'object' ? { ...dep, detected: true } : { package: name, detected: true });
    }
  }

  return {
    condaPackages,
    setupDependencies: normalizePythonDependencies(setupInput),
  };
}

/**
 * Normalize a Python dependency list (array of objects/strings or `{ pkg: version }` map)
 * into objects carrying both `package` and formatted PEP 508 `requirement`.
 */
export function normalizePythonDependencies(deps) {
  if (!deps) return [];

  const items = [];
  if (Array.isArray(deps)) {
    for (const entry of deps) {
      if (typeof entry === 'string') {
        const req = formatPythonRequirement(entry);
        if (req) items.push({ package: req.split(/[=<>!~@\s]/)[0], requirement: req });
      } else if (entry && typeof entry === 'object') {
        const req = formatPythonRequirement(entry);
        if (req) items.push({ ...entry, package: entry.package.trim(), requirement: req });
      }
    }
  } else if (typeof deps === 'object') {
    for (const [pkg, spec] of Object.entries(deps)) {
      const entry = (spec && typeof spec === 'object')
        ? { package: pkg, ...spec }
        : { package: pkg, ...(spec !== undefined && spec !== null && String(spec).trim() !== '' ? { version: String(spec) } : {}) };
      const req = formatPythonRequirement(entry);
      if (req) items.push({ ...entry, package: pkg.trim(), requirement: req });
    }
  }

  return items;
}
