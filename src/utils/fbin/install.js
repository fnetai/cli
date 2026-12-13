/**
 * Installing a binary into ~/.fnet/bin, and taking it away.
 *
 * A binary is installed by writing a new file beside the old one and renaming it over it, never
 * by writing into the old one. An installed binary may be running (a service fservice keeps):
 * Linux refuses to write a running executable (ETXTBSY), and on macOS a file written in place
 * while it ran is killed the next time it starts (tried on macOS 27: exit 137, SIGKILL; the
 * kernel keeps the old file's signature for it). So the service that was restarted to run the
 * new version would be killed at every start. Renamed into place, the running program keeps its
 * old file until it ends, and the next start runs the new one. Windows cannot rename over a running .exe, but can rename the running one
 * aside: it is moved to <name>.old-<time>.exe and removed when it no longer runs.
 *
 * Nothing is run to learn a binary's version: it comes from the record fbin compile wrote
 * beside the binary (<binary>.fbin.json), and is 0.0.0, as before, for a binary compiled
 * elsewhere.
 *
 * queries: how does fbin install a binary · replace a binary a service runs · fbin version 0.0.0
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BinErrorCode, fail } from './errors.js';
import { readCompileRecord, sha256 } from './compile.js';
import { readProject } from './project.js';
import { binDirectory, readRegistry, writeRegistry } from './registry.js';

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Removes Windows' set-aside copies that no longer run. */
const sweepAside = (dir) => {
  for (const entry of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (/\.old-\d+(\.exe)?$/i.test(entry)) {
      try {
        fs.rmSync(path.join(dir, entry), { force: true });
      } catch {
        // Still running; removed next time.
      }
    }
  }
};

/** Puts a file at a path by renaming, also where a running binary is. */
const replaceWith = (temporary, target) => {
  try {
    fs.renameSync(temporary, target);
  } catch (error) {
    if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
    const aside = target.replace(/(\.exe)?$/i, (ext) => `.old-${Date.now()}${ext}`);
    fs.renameSync(target, aside);
    fs.renameSync(temporary, target);
  }
};

/**
 * @param {Object} options
 * @param {string} options.source - the binary
 * @param {string} [options.name] - the name it is installed as (default: the file's name)
 * @param {boolean} [options.symlink=false] - a link to the source instead of a copy
 * @param {boolean} [options.replace=false] - replace an installed binary of that name
 * @param {string} [options.cwd]
 * @returns {Promise<{ name: string, path: string, record: object, previous: object|null }>}
 */
export const installBinary = async ({ source, name, symlink = false, replace = false, cwd = process.cwd() }) => {
  const sourcePath = path.resolve(cwd, source);
  if (!fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isFile()) {
    fail(BinErrorCode.NOT_FOUND, `The binary to install is not there: ${sourcePath}`);
  }

  let binaryName = name || path.basename(sourcePath);
  if (process.platform === 'win32' && !binaryName.toLowerCase().endsWith('.exe')) binaryName += '.exe';
  if (!NAME.test(binaryName)) {
    fail(BinErrorCode.INVALID, `'${binaryName}' cannot be a command's name: letters, digits, '.', '_' and '-', starting with a letter or a digit.`);
  }

  const dir = binDirectory();
  fs.mkdirSync(dir, { recursive: true });
  sweepAside(dir);
  const target = path.join(dir, binaryName);
  const registry = readRegistry();
  const previous = registry.binaries[binaryName] ?? null;
  if ((fs.existsSync(target) || previous) && !replace) {
    fail(BinErrorCode.EXISTS, `A binary named '${binaryName}' is installed (${target}). Say to replace it (--force).`);
  }

  const compiled = await readCompileRecord(sourcePath);
  const temporary = path.join(dir, `.${binaryName}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  if (symlink) {
    fs.symlinkSync(sourcePath, temporary, process.platform === 'win32' ? 'file' : undefined);
  } else {
    fs.copyFileSync(sourcePath, temporary);
    if (process.platform !== 'win32') fs.chmodSync(temporary, 0o755);
  }
  try {
    replaceWith(temporary, target);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    fail(BinErrorCode.FAILED, `Installing ${binaryName} failed: ${error.message}`);
  }

  const now = new Date().toISOString();
  const project = compiled ? null : readProject(cwd);
  const record = {
    path: target,
    source: sourcePath,
    created: previous?.created ?? now,
    updated: now,
    platform: process.platform,
    version: compiled?.version ?? '0.0.0',
    project: compiled?.project ?? project.name,
    isSymlink: symlink,
    ...(symlink ? {} : { sha256: compiled?.sha256 ?? (await sha256(target)) }),
    ...(compiled
      ? { target: compiled.target, bun: compiled.bun, cli: compiled.cli, builtAt: compiled.builtAt, projectDir: compiled.projectDir }
      : { versionSource: 'unknown: compiled without fbin compile' })
  };
  registry.binaries[binaryName] = record;
  writeRegistry(registry);
  return { name: binaryName, path: target, record, previous };
};

/** Takes an installed binary away, and its record. */
export const uninstallBinary = ({ name }) => {
  const registry = readRegistry();
  const record = registry.binaries[name];
  if (!record) fail(BinErrorCode.NOT_FOUND, `No binary named '${name}' is installed. fbin list shows them.`);
  const dir = binDirectory();
  // Only a file in fbin's own folder is removed: a record cannot lead elsewhere.
  const inside = record.path && path.dirname(path.resolve(record.path)) === dir;
  let removed = false;
  if (inside && fs.existsSync(record.path)) {
    const aside = path.join(dir, `.${name}.${crypto.randomBytes(4).toString('hex')}.removing`);
    try {
      fs.renameSync(record.path, aside);
      fs.rmSync(aside, { force: true });
    } catch {
      // A running .exe on Windows: it is set aside and removed when it ends.
      fs.renameSync(record.path, record.path.replace(/(\.exe)?$/i, (ext) => `.old-${Date.now()}${ext}`));
    }
    removed = true;
  }
  delete registry.binaries[name];
  writeRegistry(registry);
  return { name, removed, path: record.path };
};
