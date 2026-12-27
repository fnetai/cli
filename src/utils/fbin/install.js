/**
 * Installing a binary into ~/.fnet/bin, and taking it away.
 *
 * A binary is installed by writing a new file beside the old one and renaming it over it, never
 * by writing into the old one. An installed binary may be running (a service fservice keeps):
 * Linux refuses to write a running executable (ETXTBSY), and on macOS a file written in place
 * while it ran is killed the next time it starts (tried on macOS 27: exit 137, SIGKILL; the
 * kernel keeps the old file's signature for it). So the service that was restarted to run the
 * new version would be killed at every start. Renamed into place, the running program keeps its
 * old file until it ends, and the next start runs the new one.
 *
 * Windows cannot rename over a running .exe, but can rename the running one: it is moved aside
 * to .fbin-aside.<name>.<time> and removed by a later install once it no longer runs. If putting
 * the new one in place then fails, the old one is moved back.
 *
 * Nothing is run to learn a binary's version: it comes from the record fbin compile wrote
 * beside the binary (<binary>.fbin.json), when that record's hash is the copied file's, and is
 * 0.0.0, as before, for a binary compiled elsewhere.
 *
 * queries: how does fbin install a binary · replace a binary a service runs · fbin version 0.0.0
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BinErrorCode, fail } from './errors.js';
import { readCompileRecord, sha256 } from './compile.js';
import { readProject } from './project.js';
import { binDirectory, renameRetrying, withRegistry } from './registry.js';

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const WINDOWS_RESERVED = /[<>:"|?*]/;
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/**
 * Why a binary's name is refused, or null. A name is a file in ~/.fnet/bin: no folder in it, no
 * '..', no control character, and not starting with '.' (fbin's own working files start with a
 * dot). 0.x took any name; these are the ones that could leave the folder or hide in it.
 */
export const nameProblem = (name) => {
  if (typeof name !== 'string' || !name.trim()) return 'A binary needs a name.';
  if (name.includes('/') || name.includes('\\') || name !== path.basename(name)) return `'${name}' cannot be a binary's name: it names a folder.`;
  if (name === '.' || name === '..' || name.startsWith('.')) return `'${name}' cannot be a binary's name: it starts with a dot.`;
  if (name.startsWith('-')) return `'${name}' cannot be a binary's name: it starts with '-', which reads as an option.`;
  if (CONTROL.test(name)) return `'${name}' cannot be a binary's name: it holds a control character.`;
  if (process.platform === 'win32' && (WINDOWS_RESERVED.test(name) || WINDOWS_DEVICE.test(name) || /[. ]$/.test(name))) {
    return `'${name}' cannot be a file name on Windows.`;
  }
  return null;
};

export const checkName = (name) => {
  const problem = nameProblem(name);
  if (problem) fail(BinErrorCode.INVALID, problem);
};

const ASIDE = /^\.fbin-aside\./;
const LEFTOVER = /^\..+\.[0-9a-f]{8}\.(tmp|removing)$/;

/**
 * Removes what earlier runs set aside, once nothing holds it, and the half-copied files of runs
 * that ended without finishing (older than ten minutes: a run going on now is never touched).
 * Called with the registry's lock held.
 */
const sweep = (dir) => {
  for (const entry of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const file = path.join(dir, entry);
    try {
      if (ASIDE.test(entry) || (LEFTOVER.test(entry) && Date.now() - fs.statSync(file).mtimeMs > 10 * 60_000)) {
        fs.rmSync(file, { force: true });
      }
    } catch {
      // Still running; removed next time.
    }
  }
};

const asideName = (dir, name) => path.join(dir, `.fbin-aside.${name}.${Date.now()}`);

/** Puts a file at a path by renaming, also where a running binary is. */
export const replaceWith = (temporary, target, name, { fs: fsOps = fs, platform = process.platform, wait } = {}) => {
  try {
    fsOps.renameSync(temporary, target);
    return;
  } catch (error) {
    if (platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
  }
  // On a first install (no target yet), the freshly copied .exe may be held briefly by a
  // scanner: retry renaming into place without trying to move a missing target aside.
  if (!fsOps.existsSync(target)) {
    renameRetrying(temporary, target, { fs: fsOps, wait });
    return;
  }
  const aside = asideName(path.dirname(target), name);
  fsOps.renameSync(target, aside);
  try {
    fsOps.renameSync(temporary, target);
  } catch (error) {
    // The installed binary goes back where it was; if even that fails, it is kept under a name
    // the next install does not sweep.
    try {
      fsOps.renameSync(aside, target);
    } catch (back) {
      const kept = `${target}.recovered-${Date.now()}`;
      try {
        fsOps.renameSync(aside, kept);
      } catch {
        // left as it is
      }
      error.message = `${error.message}; and the installed binary could not be put back (${back.message}): it is ${fsOps.existsSync(kept) ? kept : aside}`;
    }
    throw error;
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
  if (process.platform === 'win32') {
    const lower = binaryName.toLowerCase();
    const srcIsCmd = sourcePath.toLowerCase().endsWith('.cmd');
    if (srcIsCmd) {
      if (!lower.endsWith('.cmd')) binaryName += '.cmd';
    } else if (!lower.endsWith('.exe') && !lower.endsWith('.cmd')) {
      binaryName += '.exe';
    }
  }
  checkName(binaryName);

  const dir = binDirectory();
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, binaryName);

  // The bin folder and the registry are this run's from here until the record is written: a
  // binary is never in place without its record, nor its record without it.
  return withRegistry(async (registry) => {
    sweep(dir);
    const previous = registry.binaries[binaryName] ?? null;
    if ((fs.existsSync(target) || previous) && !replace) {
      fail(BinErrorCode.EXISTS, `A binary named '${binaryName}' is installed (${target}). Say to replace it (--force).`);
    }

    const temporary = path.join(dir, `.${binaryName}.${crypto.randomBytes(4).toString('hex')}.tmp`);
    let compiled = null;
    let installedHash = null;
    try {
      if (symlink) {
        fs.symlinkSync(sourcePath, temporary, process.platform === 'win32' ? 'file' : undefined);
        compiled = await readCompileRecord(sourcePath);
      } else {
        fs.copyFileSync(sourcePath, temporary);
        if (process.platform !== 'win32') fs.chmodSync(temporary, 0o755);
        // The record is taken only if it describes the very file that was copied.
        installedHash = await sha256(temporary);
        const record = await readCompileRecord(sourcePath);
        compiled = record && record.sha256 === installedHash ? record : null;
      }
      replaceWith(temporary, target, binaryName);
    } catch (error) {
      fs.rmSync(temporary, { force: true });
      if (error.code && String(error.code).startsWith('BIN_')) throw error;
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
      ...(installedHash ? { sha256: installedHash } : {}),
      ...(compiled
        ? {
          target: compiled.target,
          ...(compiled.bun ? { bun: compiled.bun } : {}),
          ...(compiled.rustc ? { rustc: compiled.rustc } : {}),
          ...(compiled.runtime ? { runtime: compiled.runtime } : {}),
          ...(Array.isArray(compiled.protocols) && compiled.protocols.length > 0 ? { protocols: compiled.protocols } : {}),
          ...(typeof compiled.relocatable === 'boolean' ? { relocatable: compiled.relocatable } : {}),
          cli: compiled.cli,
          builtAt: compiled.builtAt,
          projectDir: compiled.projectDir
        }
        : { versionSource: 'unknown: compiled without fbin compile' })
    };
    registry.binaries[binaryName] = record;
    return { name: binaryName, path: target, record, previous };
  });
};

/** Takes an installed binary away, and its record, with the registry's lock held throughout. */
export const uninstallBinary = async ({ name }) =>
  withRegistry((registry) => {
    const record = registry.binaries[name];
    if (!record) fail(BinErrorCode.NOT_FOUND, `No binary named '${name}' is installed. fbin list shows them.`);
    const dir = binDirectory();
    // Only a file in fbin's own folder is removed: a record cannot lead elsewhere.
    const inside = record.path && path.dirname(path.resolve(record.path)) === dir;
    let removed = false;
    if (inside && fs.existsSync(record.path)) {
      // Set aside first (Windows allows renaming a running .exe), then removed; a running one
      // stays aside until a later install sweeps it.
      const aside = asideName(dir, name);
      fs.renameSync(record.path, aside);
      try {
        fs.rmSync(aside, { force: true });
      } catch {
        // Still running; swept later.
      }
      removed = true;
    }
    delete registry.binaries[name];
    return { name, removed, path: record.path };
  });
