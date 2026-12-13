/**
 * The record of installed binaries: ~/.fnet/metadata/binaries.json, as fbin 0.x wrote it
 * ({ binaries: { <name>: { path, source, created, platform, version, project, isSymlink } },
 * lastUpdated }). Fields are only added (sha256, target, bun, cli, updated, ...), so an older
 * fbin and fservice still read it. It is written to a new file and renamed into place.
 *
 * What a record says is checked against the file when it is listed: missing (the file is not
 * there), changed (its SHA-256 is not the one installed), or ok.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256 } from './compile.js';

export const binDirectory = () => path.join(os.homedir(), '.fnet', 'bin');
export const registryFile = () => path.join(os.homedir(), '.fnet', 'metadata', 'binaries.json');

/**
 * The registry, read. One that cannot be read is kept as binaries.json.corrupt-<time> and a new
 * one begins, as 0.x began a new one (it kept nothing).
 */
export const readRegistry = () => {
  const file = registryFile();
  if (!fs.existsSync(file)) return { binaries: {}, lastUpdated: new Date().toISOString() };
  try {
    const registry = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!registry || typeof registry !== 'object') throw new Error('not an object');
    registry.binaries ??= {};
    return registry;
  } catch (error) {
    const kept = `${file}.corrupt-${Date.now()}`;
    fs.copyFileSync(file, kept);
    console.warn(`The record of installed binaries could not be read (${error.message}); it is kept as ${kept}, and a new one begins.`);
    return { binaries: {}, lastUpdated: new Date().toISOString() };
  }
};

const renameRetrying = (from, to) => {
  // On Windows a reader that holds the file makes a rename fail for a moment.
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      if (attempt >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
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
 * Changes the registry with nobody else changing it at the same time: two installs at once each
 * keep their record. A lock file made with O_EXCL; one older than a minute is a crashed run's.
 * @template T
 * @param {(registry: object) => T | Promise<T>} change
 * @returns {Promise<T>}
 */
export const changeRegistry = async (change) => {
  const lock = `${registryFile()}.lock`;
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const until = Date.now() + 30_000;
  while (true) {
    try {
      fs.closeSync(fs.openSync(lock, 'wx'));
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 60_000) fs.rmSync(lock, { force: true });
      } catch {
        // gone already
      }
      if (Date.now() > until) throw new Error(`The record of installed binaries is locked by another fbin (${lock}).`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  try {
    const registry = readRegistry();
    const result = await change(registry);
    writeRegistry(registry);
    return result;
  } finally {
    fs.rmSync(lock, { force: true });
  }
};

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
