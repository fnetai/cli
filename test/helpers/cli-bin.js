/**
 * Shared test helper for swapping Flownet CLI script invocations to compiled binaries
 * (e.g. AOT release binaries via `FNET_TEST_CLI_BIN_DIR=<dir>`, fnetai/cli#611).
 *
 * Off by default. When `FNET_TEST_CLI_BIN_DIR` is unset or empty, callers keep their exact
 * default `bun <script> ...` behavior.
 */
import fs from 'node:fs';
import path from 'node:path';

export const CLI_NAMES = ['fnet', 'fnode', 'frun', 'fbin', 'fservice'];
const EXE_EXT = process.platform === 'win32' ? '.exe' : '';

/**
 * Returns the configured binary directory from `env.FNET_TEST_CLI_BIN_DIR`, or `null`.
 */
export function getCliBinDir(env = process.env) {
  const raw = env?.FNET_TEST_CLI_BIN_DIR;
  if (!raw || !String(raw).trim()) return null;
  return path.resolve(String(raw).trim());
}

/**
 * Returns the compiled binary path for `name` inside `binDir`, throwing loudly if missing.
 */
export function resolveCliBinary(name, env = process.env) {
  const binDir = getCliBinDir(env);
  if (!binDir) return null;
  if (!CLI_NAMES.includes(name)) {
    throw new Error(`Unknown Flownet CLI name for FNET_TEST_CLI_BIN_DIR: ${name}`);
  }
  const file = path.join(binDir, `${name}${EXE_EXT}`);
  if (!fs.existsSync(file)) {
    throw new Error(`FNET_TEST_CLI_BIN_DIR binary not found: ${file}`);
  }
  return file;
}

/**
 * Returns `{ cmd, args, isBinary }` for spawning a Flownet CLI (`fnet`, `fnode`, `frun`, `fbin`, `fservice`).
 * When `FNET_TEST_CLI_BIN_DIR` is set, starts `<dir>/<name>[.exe]` directly with `args`.
 * Otherwise starts `bunPath` with `[defaultEntry, ...args]`.
 */
export function cliCommand(name, defaultEntry, args = [], { env = process.env, bunPath = process.execPath } = {}) {
  const bin = resolveCliBinary(name, env);
  if (bin) {
    return { cmd: bin, args: [...args], isBinary: true };
  }
  return { cmd: bunPath, args: [defaultEntry, ...args], isBinary: false };
}
