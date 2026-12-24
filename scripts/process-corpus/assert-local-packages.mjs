import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Resolves `pkgName` from `fromFile` and fails hard if it resolves into Bun's
 * npm cache (instead of a local worktree symlink / workspace).
 */
export function assertNotNpmCache(pkgName, fromFile) {
  // Use Bun.resolveSync on directory path: on Windows Bun 1.5.0, import.meta.resolve(pkg, fileURL)
  // fails on file:///C:/... URLs and silently falls back to .bun/install/cache.
  const resolvedPath = globalThis.Bun
    ? Bun.resolveSync(pkgName, path.dirname(fromFile))
    : fileURLToPath(import.meta.resolve(pkgName, pathToFileURL(fromFile).href));
  const realPath = fs.existsSync(resolvedPath) ? fs.realpathSync(resolvedPath) : resolvedPath;
  const norm = realPath.replaceAll('\\', '/');
  if (norm.includes('/.bun/install/cache/')) {
    throw new Error(
      `Refusing to run against npm-cached ${pkgName} resolved from ${fromFile}:\n  ${realPath}\n` +
      `Link node_modules/${pkgName} to the local worktree build first.`
    );
  }
  return realPath;
}

/**
 * Asserts a built Bun flow workspace installed the exact local `@fnet/shell-flow`
 * and `@fnet/end-tree` versions served by `local-registry.mjs`.
 */
export function assertBuiltFlowLocalPackages(
  wsDir,
  { expectedEndTree = null, expectedShellFlow = null, usesShell = false, label = wsDir } = {}
) {
  const sfPkgPath = path.join(wsDir, 'node_modules', '@fnet', 'shell-flow', 'package.json');
  if (usesShell && !fs.existsSync(sfPkgPath)) {
    throw new Error(`Built flow ${label} uses shell: but is missing ${sfPkgPath}`);
  }
  if (!fs.existsSync(sfPkgPath)) return;
  const sfVer = JSON.parse(fs.readFileSync(sfPkgPath, 'utf8')).version;
  if (expectedShellFlow && sfVer !== expectedShellFlow) {
    throw new Error(`Built flow ${label} resolved @fnet/shell-flow@${sfVer} (expected ${expectedShellFlow})`);
  }
  if (!expectedEndTree) return;
  const etCandidates = [
    path.join(wsDir, 'node_modules', '@fnet', 'end-tree', 'package.json'),
    path.join(wsDir, 'node_modules', '@fnet', 'shell-flow', 'node_modules', '@fnet', 'end-tree', 'package.json'),
  ];
  const etPkgPath = etCandidates.find((p) => fs.existsSync(p));
  if (!etPkgPath) {
    throw new Error(`Built flow ${label} has @fnet/shell-flow@${sfVer} but no resolvable @fnet/end-tree package.json`);
  }
  const etVer = JSON.parse(fs.readFileSync(etPkgPath, 'utf8')).version;
  if (etVer !== expectedEndTree) {
    throw new Error(`Built flow ${label} resolved @fnet/end-tree@${etVer} (expected ${expectedEndTree})`);
  }
}
