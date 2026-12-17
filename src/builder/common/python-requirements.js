const PEP440_OP_RE = /^(===|==|!=|<=|>=|~=|<(?!<)|>(?!>))/;
const PKG_HAS_SPEC_RE = /(===|==|!=|<=|>=|~=|@|<|>)/;

/**
 * Format a single Python dependency entry as a PEP 508 requirement string for `install_requires`.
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
