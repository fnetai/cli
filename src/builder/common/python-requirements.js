import fs from 'node:fs';
import path from 'node:path';

const PEP440_OP_RE = /^(===|==|!=|<=|>=|~=|<(?!<)|>(?!>))/;
const PKG_HAS_SPEC_RE = /(===|==|!=|<=|>=|~=|@|<|>)/;
const SKIP_SCAN_DIRS = new Set(['__pycache__', '.git', '.conda', '.workspace', 'node_modules', '.venv', 'venv']);
const MAX_NAMESPACE_SCAN_DEPTH = 16;
const MAX_NAMESPACE_SCAN_ENTRIES = 4096;

function readDirEntriesExact(dirPath, cache) {
  if (cache.has(dirPath)) return cache.get(dirPath);
  let entries = null;
  try {
    entries = new Set(fs.readdirSync(dirPath));
  } catch {
    entries = null;
  }
  cache.set(dirPath, entries);
  return entries;
}

function isFileExact(dirPath, fileName, cache) {
  const entries = readDirEntriesExact(dirPath, cache);
  if (!entries || !entries.has(fileName)) return false;
  try {
    return fs.statSync(path.join(dirPath, fileName)).isFile();
  } catch {
    return false;
  }
}

function isDirExact(dirPath, dirName, cache) {
  const entries = readDirEntriesExact(dirPath, cache);
  if (!entries || !entries.has(dirName)) return false;
  try {
    return fs.statSync(path.join(dirPath, dirName)).isDirectory();
  } catch {
    return false;
  }
}

function isPythonModuleFile(dirPath, moduleBase, cache) {
  const entries = readDirEntriesExact(dirPath, cache);
  if (!entries) return false;
  for (const name of entries) {
    const matches =
      name === `${moduleBase}.py` ||
      name === `${moduleBase}.pyw` ||
      name === `${moduleBase}.so` ||
      name === `${moduleBase}.pyd` ||
      (name.startsWith(`${moduleBase}.`) && (name.endsWith('.so') || name.endsWith('.pyd')));
    if (!matches) continue;
    try {
      if (fs.statSync(path.join(dirPath, name)).isFile()) return true;
    } catch {
      // ignore broken symlink
    }
  }
  return false;
}

function isRegularPackageDir(parentDir, dirName, cache) {
  if (!isDirExact(parentDir, dirName, cache)) return false;
  return isFileExact(path.join(parentDir, dirName), '__init__.py', cache);
}

function dirContainsPythonModule(startDir, cache) {
  const visited = new Set();
  const stack = [[startDir, 0]];
  let seen = 0;

  while (stack.length > 0 && seen < MAX_NAMESPACE_SCAN_ENTRIES) {
    const [curDir, depth] = stack.pop();
    if (depth > MAX_NAMESPACE_SCAN_DEPTH) continue;
    let realDir = curDir;
    try {
      realDir = fs.realpathSync(curDir);
    } catch {
      continue;
    }
    if (visited.has(realDir)) continue;
    visited.add(realDir);

    const entries = readDirEntriesExact(curDir, cache);
    if (!entries) continue;
    for (const name of entries) {
      if (++seen > MAX_NAMESPACE_SCAN_ENTRIES) break;
      if (SKIP_SCAN_DIRS.has(name) || name.startsWith('.')) continue;
      const full = path.join(curDir, name);
      let stat;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (stat.isFile()) {
        if (name.endsWith('.py') || name.endsWith('.pyw') || name.endsWith('.so') || name.endsWith('.pyd')) {
          return true;
        }
      } else if (stat.isDirectory() && depth < MAX_NAMESPACE_SCAN_DEPTH) {
        stack.push([full, depth + 1]);
      }
    }
  }
  return false;
}

/**
 * Determine whether a Python import path (e.g. `helper`, `pkg.sub`, `ns_pkg`)
 * resolves to a local module or package under any of `searchRoots`.
 *
 * Uses case-sensitive directory listings (`readdirSync`) to match Python's
 * `importlib` semantics on case-insensitive filesystems (macOS APFS / Windows),
 * and follows PEP 420 namespace package rules (only regular packages with
 * `__init__.py` or `.py` files claim arbitrary dotted subpaths; namespace
 * directories must actually contain Python module files).
 */
export function isLocalPythonModule(moduleName, searchRoots = [], cache = new Map()) {
  if (typeof moduleName !== 'string') return false;
  const trimmed = moduleName.trim();
  if (!trimmed) return false;

  const segments = trimmed.split('.');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\') || seg.includes('\0')) {
      return false;
    }
  }

  for (const rawRoot of searchRoots) {
    if (!rawRoot || typeof rawRoot !== 'string') continue;
    const root = path.resolve(rawRoot);

    // Check 1 & 2 & 3: walk prefix segments checking exact case at every directory level.
    let cur = root;
    let prefixExists = true;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const isLast = i === segments.length - 1;

      if (isPythonModuleFile(cur, seg, cache)) {
        return true;
      }
      if (isRegularPackageDir(cur, seg, cache)) {
        // A regular package (__init__.py) owns its entire dotted subtree in Python.
        return true;
      }
      if (isLast) {
        // Check 4: PEP 420 namespace package directory containing at least one Python module.
        if (isDirExact(cur, seg, cache) && dirContainsPythonModule(path.join(cur, seg), cache)) {
          return true;
        }
      } else {
        if (!isDirExact(cur, seg, cache)) {
          prefixExists = false;
          break;
        }
        cur = path.join(cur, seg);
      }
    }
    if (!prefixExists) continue;
  }

  return false;
}

function addUniqueDir(list, seen, dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return;
  const resolved = path.resolve(dirPath);
  if (!seen.has(resolved)) {
    seen.add(resolved);
    list.push(resolved);
  }
}

function isInsideRoot(dirPath, rootPath) {
  const rel = path.relative(rootPath, dirPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Filter raw `fnet-import-parser` `required['third-party']` entries, dropping any
 * import that resolves to a local module or package in the project's entry directory,
 * source tree, or workspace `src/` directory.
 */
export function filterDetectedPythonImports(thirdPartyEntries = [], {
  entryFile,
  projectSrcDir,
  workspaceSrcDir,
} = {}) {
  const baseRoots = [];
  const baseSeen = new Set();
  const entryDir = entryFile ? path.dirname(path.resolve(entryFile)) : null;

  addUniqueDir(baseRoots, baseSeen, entryDir);
  addUniqueDir(baseRoots, baseSeen, projectSrcDir);
  addUniqueDir(baseRoots, baseSeen, workspaceSrcDir);

  const projectBounds = [];
  for (const r of [entryDir, projectSrcDir, workspaceSrcDir]) {
    if (!r) continue;
    const resolved = path.resolve(r);
    projectBounds.push(resolved);
    try {
      const real = fs.realpathSync(resolved);
      if (real !== resolved) projectBounds.push(real);
    } catch {
      // ignore missing dirs
    }
  }

  const cache = new Map();
  const kept = [];

  for (const pkg of thirdPartyEntries || []) {
    const rawPath = typeof pkg?.path === 'string' ? pkg.path.trim() : '';
    const perImportRoots = [...baseRoots];
    const perImportSeen = new Set(baseSeen);

    // Also include importer directories (and their ancestors up to the project root)
    // so relative/sibling imports from nested local modules are recognized as local.
    for (const imp of pkg?.imported_by || []) {
      if (typeof imp?.path !== 'string' || !imp.path) continue;
      let cur = path.dirname(path.resolve(imp.path));
      const matchedBound = projectBounds.find((b) => isInsideRoot(cur, b));
      if (!matchedBound) continue;
      while (cur && isInsideRoot(cur, matchedBound)) {
        addUniqueDir(perImportRoots, perImportSeen, cur);
        if (cur === matchedBound) break;
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    }

    if (rawPath && isLocalPythonModule(rawPath, perImportRoots, cache)) {
      continue;
    }

    kept.push({
      package: pkg?.metadata?.package || rawPath,
      version: pkg?.metadata?.version || undefined,
      channel: pkg?.metadata?.channel || undefined,
    });
  }

  return kept;
}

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
