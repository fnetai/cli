import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dir, '..', '..');
const REPO_NODE_MODULES = path.join(REPO_ROOT, 'node_modules');

/**
 * Links the repository's `node_modules` into `targetDir/node_modules` via a directory junction
 * (works unprivileged on Windows and as a symlink on POSIX) so importing raw `.workspace/src/...`
 * modules built with `--mode file` resolves workspace dependencies locally without triggering
 * Bun's implicit runtime auto-installer.
 */
export function linkRepoNodeModules(targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  const linkPath = path.join(targetDir, 'node_modules');
  if (fs.existsSync(linkPath)) return linkPath;
  fs.symlinkSync(REPO_NODE_MODULES, linkPath, 'junction');
  return linkPath;
}

/**
 * Prepends `--no-install` to a Bun argv array (`['-e', code]` or `[scriptPath, ...args]`) so Bun
 * can never trigger implicit runtime package auto-installation (which can emit
 * `warn: Slow filesystem detected...` on Windows CI runners and hides missing `node_modules`).
 */
export function bunNoInstallArgs(args = []) {
  return ['--no-install', ...args];
}
