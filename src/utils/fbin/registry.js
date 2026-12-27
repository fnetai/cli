/**
 * The record of installed binaries: ~/.fnet/metadata/binaries.json, as fbin 0.x wrote it
 * ({ binaries: { <name>: { path, source, created, platform, version, project, isSymlink } },
 * lastUpdated }). Fields are only added (sha256, target, bun, cli, updated, ...), so an older
 * fbin and fservice still read it. It is written to a new file and renamed into place.
 *
 * What a record says is checked against the file when it is listed: missing (the file is not
 * there), changed (its SHA-256 is not the one installed), or ok.
 */

import { Database } from 'bun:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256 } from './compile.js';

// Resolve home from env before os.homedir(): Bun caches startup HOME in os.homedir(),
// so env-first lookup ensures HOME/USERPROFILE overrides take effect consistently.
export const homeDir = () => (process.platform === 'win32'
  ? (process.env.USERPROFILE || os.homedir())
  : (process.env.HOME || os.homedir()));

export const binDirectory = () => path.join(homeDir(), '.fnet', 'bin');
export const registryFile = () => path.join(homeDir(), '.fnet', 'metadata', 'binaries.json');

/**
 * The registry, read. A file whose text is not JSON is kept as binaries.json.corrupt-<time> and
 * a new one begins, as 0.x began a new one (it kept nothing). A file that cannot be read (a
 * passing error) is an error: nothing is written over it.
 */
export const readRegistry = () => {
  const file = registryFile();
  if (!fs.existsSync(file)) return { binaries: {}, lastUpdated: new Date().toISOString() };
  const text = fs.readFileSync(file, 'utf8');
  try {
    const registry = JSON.parse(text);
    if (!registry || typeof registry !== 'object' || Array.isArray(registry)) throw new Error('not an object');
    registry.binaries ??= {};
    return registry;
  } catch (error) {
    // Read again: an older fbin writing it in place may have been caught half way.
    if (fs.readFileSync(file, 'utf8') !== text) return readRegistry();
    const kept = `${file}.corrupt-${Date.now()}`;
    fs.writeFileSync(kept, text);
    console.warn(`The record of installed binaries is not JSON (${error.message}); it is kept as ${kept}, and a new one begins.`);
    return { binaries: {}, lastUpdated: new Date().toISOString() };
  }
};

const BUSY_CODES = ['EPERM', 'EBUSY', 'EACCES'];
const defaultWait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export const renameRetrying = (from, to, { fs: fsOps = fs, wait = defaultWait } = {}) => {
  // On Windows a reader that holds the file makes a rename fail for a moment.
  for (let attempt = 0; ; attempt += 1) {
    try {
      fsOps.renameSync(from, to);
      return;
    } catch (error) {
      if (attempt >= 20 || !BUSY_CODES.includes(error.code)) throw error;
      wait(50);
    }
  }
};

export const writeRegistry = (registry) => {
  const file = registryFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  registry.lastUpdated = new Date().toISOString();
  const temporary = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(registry, null, 2)}\n`);
  renameRetrying(temporary, file);
};

/**
 * Runs `work` with the bin folder and the registry to itself: from before a binary is put in
 * place or taken away until its record is written. Serialized across processes with a SQLite
 * exclusive transaction on `binaries.json.lockdb` (OS file locking): if a process dies or is
 * killed, the OS releases the lock at once.
 * @template T
 * @param {(registry: object) => T | Promise<T>} work - changes the registry it is given
 * @param {object} [options]
 * @param {number} [options.timeoutMs=30000]
 * @returns {Promise<T>}
 */
export const withRegistry = async (work, { timeoutMs = 30_000 } = {}) => {
  const lock = `${registryFile()}.lockdb`;
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const db = new Database(lock, { create: true });
  const until = Date.now() + timeoutMs;
  try {
    for (;;) {
      try {
        db.exec('BEGIN EXCLUSIVE');
        break;
      } catch (error) {
        if (!String(error?.code).startsWith('SQLITE_BUSY')) throw error;
        if (Date.now() > until) {
          throw new Error(`The record of installed binaries is in use by another fbin (${lock}); nothing was changed.`);
        }
        await new Promise((resolve) => setTimeout(resolve, 20 + Math.random() * 40));
      }
    }
    const registry = readRegistry();
    const result = await work(registry);
    writeRegistry(registry);
    return result;
  } finally {
    db.close();
  }
};

/** @deprecated the name of withRegistry before the lock covered the files too */
export const changeRegistry = withRegistry;

/** Every record, with what the file says now: ok, missing or changed. */
export const listInstalled = async () => {
  const registry = readRegistry();
  const list = [];
  for (const [name, record] of Object.entries(registry.binaries)) {
    let state = 'ok';
    if (!record.path || !fs.existsSync(record.path)) state = 'missing';
    else if (record.sha256 && !record.isSymlink && (await sha256(record.path)) !== record.sha256) state = 'changed';
    list.push({ name, ...record, state });
  }
  return list;
};
