import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dir, '..', '..');
const REPO_NODE_MODULES = path.join(REPO_ROOT, 'node_modules');

/**
 * Links the repository's `node_modules` into `targetDir/node_modules` via a directory junction
 * (works unprivileged on Windows and as a symlink on POSIX) so importing raw `.workspace/src/...`
 * modules built with `--mode file` resolves workspace dependencies locally without triggering
 * Bun's implicit runtime auto-installer.
 *
 * Always pair with `unlinkRepoNodeModules(targetDir)` in `afterAll` / `finally` BEFORE calling
 * `fs.rmSync(targetDir, { recursive: true, force: true })` so cleanup can never follow the link
 * into the repository's `node_modules`.
 */
export function linkRepoNodeModules(targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  const linkPath = path.join(targetDir, 'node_modules');
  try {
    fs.lstatSync(linkPath);
    return linkPath;
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  fs.symlinkSync(REPO_NODE_MODULES, linkPath, 'junction');
  return linkPath;
}

/**
 * Removes ONLY the `targetDir/node_modules` link created by `linkRepoNodeModules` without ever
 * recursing into the target directory. Safe to call in `afterAll` / `finally` even if the link
 * was never created or was already removed.
 */
export function unlinkRepoNodeModules(targetDir) {
  const linkPath = path.join(targetDir, 'node_modules');
  let st;
  try {
    st = fs.lstatSync(linkPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
  if (!st.isSymbolicLink()) {
    // Refuse to remove a real directory — only unlink junctions/symlinks.
    return false;
  }
  if (process.platform === 'win32') {
    // On Windows, a directory junction is removed non-recursively with rmdirSync (never rmSync recursive).
    try {
      fs.rmdirSync(linkPath);
    } catch (err) {
      if (err?.code === 'ENOTDIR' || err?.code === 'EINVAL') {
        fs.unlinkSync(linkPath);
      } else {
        throw err;
      }
    }
  } else {
    fs.unlinkSync(linkPath);
  }
  return true;
}

/**
 * Prepends `--no-install` to a Bun argv array (`['-e', code]` or `[scriptPath, ...args]`) so Bun
 * can never trigger implicit runtime package auto-installation (which can emit
 * `warn: Slow filesystem detected...` on Windows CI runners and hides missing `node_modules`).
 */
export function bunNoInstallArgs(args = []) {
  return ['--no-install', ...args];
}
