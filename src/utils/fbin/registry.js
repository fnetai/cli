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

export const readRegistry = () => {
  const file = registryFile();
  if (!fs.existsSync(file)) return { binaries: {}, lastUpdated: new Date().toISOString() };
  const registry = JSON.parse(fs.readFileSync(file, 'utf8'));
  registry.binaries ??= {};
  return registry;
};

export const writeRegistry = (registry) => {
  const file = registryFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  registry.lastUpdated = new Date().toISOString();
  const temporary = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(registry, null, 2)}\n`);
  fs.renameSync(temporary, file);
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
