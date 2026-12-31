// Shared deploy-target secret lookup (fnetai/cli#298).
//
// Matches the node secret lookup chain in template/common/secrets.js.njk so deploy targets
// (`npm`, `crates`, `atom`) using `token: secret:<name>` follow the same rules:
//   1. host `context.secret(name)` (if given: only the host, no fallthrough)
//   2. environment variable `<NAME>` (upper case; empty string falls through)
//   3. `.fnet/secrets.fnet` (YAML map of string values), walking from projectDir up to root,
//      then HOME / USERPROFILE; shared sticky-bit folders are skipped on non-Windows
//   4. otherwise throws DeploySecretMissingError listing every place checked
//
// Never prints secret values, literal token strings, or YAML parse error lines.

import fs from 'node:fs';
import path from 'node:path';
import yaml from 'yaml';
import { isTargetDryRun } from './deploy-dry-run.js';

import { SECRET_NAME } from './secrets.js';

export const TOKEN_SUPPORTED_TYPES = new Set(['npm', 'crates', 'atom']);
const SHORTEST_REDACTED = 4;

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const given = (value) => value !== undefined && value !== null && value !== '';

export class DeploySecretMissingError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DeploySecretMissingError';
    this.code = 'DEPLOY_SECRET_MISSING';
  }
}

/**
 * Parse and validate `token: secret:<name>` on a deploy target.
 * Never echoes the raw token value in error messages (it could be an accidentally pasted secret).
 * @param {unknown} raw
 * @param {string} targetName
 * @param {string} targetType
 * @returns {string} The validated secret name (without the `secret:` prefix).
 */
export function parseDeployTokenRef(raw, targetName, targetType) {
  if (typeof raw !== 'string') {
    throw new Error(
      `The target '${targetName}' (${targetType}) has an invalid token: reference. ` +
      `Use token: secret:<name> (1 to 64 of a-z, 0-9, _, beginning with a letter).`
    );
  }
  if (!raw.startsWith('secret:')) {
    throw new Error(
      `The target '${targetName}' (${targetType}) token: must reference a secret as secret:<name> ` +
      `(for example secret:npm_token), never a literal token value.`
    );
  }
  const secretName = raw.slice('secret:'.length);
  if (!SECRET_NAME.test(secretName)) {
    throw new Error(
      `The target '${targetName}' (${targetType}) token: names an invalid secret. ` +
      `A secret name is 1 to 64 of a-z, 0-9, _, beginning with a letter (for example secret:npm_token).`
    );
  }
  return secretName;
}

/**
 * Compute `.fnet/secrets.fnet` search locations in exact parity with `secrets.js.njk`:
 * walk `startDir` up to filesystem root, then HOME/USERPROFILE, skipping sticky-bit
 * world-writable directories on non-Windows platforms.
 * @param {string} startDir
 * @param {{ env?: Record<string, string | undefined>, platform?: string }} [options]
 * @returns {{ places: string[], skipped: string[] }}
 */
export function placesOfSecretsFile(startDir, { env = process.env, platform = process.platform } = {}) {
  if (!startDir) return { places: [], skipped: [] };

  const shared = (folder) => {
    if (platform === 'win32') return false;
    try {
      return (fs.statSync(folder).mode & 0o1002) === 0o1002;
    } catch {
      return false;
    }
  };

  const places = [];
  const skipped = [];
  const add = (dir) => {
    const file = path.join(dir, '.fnet', 'secrets.fnet');
    if (!shared(dir)) places.push(file);
    else if (fs.existsSync(file)) skipped.push(file);
  };

  let dir = path.resolve(startDir);
  while (true) {
    add(dir);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  const home = env?.HOME || env?.USERPROFILE;
  if (home) add(home);

  return { places: [...new Set(places)], skipped: [...new Set(skipped)] };
}

/**
 * Parse a `.fnet/secrets.fnet` YAML file without ever echoing its contents or failing line text.
 * @param {string} file
 * @returns {Record<string, unknown>}
 */
export function readSecretsYamlFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    throw new Error(`${file} cannot be read as YAML of name: value lines, so the secrets in it were not looked at.`);
  }

  let data;
  try {
    data = yaml.parse(text);
  } catch (err) {
    const line = Number.isInteger(err?.linePos?.[0]?.line) && err.linePos[0].line > 0
      ? err.linePos[0].line
      : null;
    throw new Error(
      `${file}${line ? ` (line ${line})` : ''} cannot be read as YAML of name: value lines, so the secrets in it were not looked at.`
    );
  }

  if (data === null || data === undefined) return {};
  if (!isMap(data)) {
    throw new Error(`${file} is not a map of name: value lines, so the secrets in it were not looked at.`);
  }
  return data;
}

/**
 * Resolve a deploy secret by name using the node secret lookup chain.
 * @param {Object} options
 * @param {string} options.name
 * @param {string} [options.projectDir]
 * @param {(name: string) => unknown | Promise<unknown>} [options.hostSecret]
 * @param {Record<string, string | undefined>} [options.env]
 * @param {string} [options.platform]
 * @returns {Promise<{ name: string, value: string, source: 'host' | 'env' | 'file', variable?: string, file?: string }>}
 */
export async function resolveDeploySecret({
  name,
  projectDir,
  hostSecret,
  env = process.env,
  platform = process.platform,
}) {
  if (typeof name !== 'string' || !SECRET_NAME.test(name)) {
    throw new Error(
      `Invalid secret name. A secret name is 1 to 64 of a-z, 0-9, _, beginning with a letter.`
    );
  }

  // 1. Host context.secret: ask only the host, with no fallthrough.
  if (typeof hostSecret === 'function') {
    const value = await hostSecret(name);
    if (given(value)) {
      if (typeof value !== 'string') {
        throw new Error(`The secret ${name} from the host (context.secret) is not text.`);
      }
      return { name, value, source: 'host' };
    }
    throw new DeploySecretMissingError(
      `The secret ${name} was requested for deploy, and the host gave none when it was asked (context.secret).`
    );
  }

  // 2. Environment variable (upper case); empty string falls through.
  const variable = name.toUpperCase();
  const fromEnv = env?.[variable];
  if (given(fromEnv)) {
    return { name, value: String(fromEnv), source: 'env', variable };
  }

  // 3. `.fnet/secrets.fnet` walk from projectDir up to root, then HOME/USERPROFILE.
  const { places, skipped } = placesOfSecretsFile(projectDir, { env, platform });
  for (const file of places) {
    if (!fs.existsSync(file)) continue;
    const data = readSecretsYamlFile(file);
    if (!Object.hasOwn(data, name) || !given(data[name])) continue;
    const value = data[name];
    if (typeof value !== 'string') {
      const kind = typeof value === 'number'
        ? 'a number'
        : typeof value === 'boolean'
          ? 'true or false'
          : Array.isArray(value)
            ? 'a list'
            : isMap(value)
              ? 'a map'
              : 'something else';
      throw new Error(`The secret ${name} in ${file} is not text: YAML reads it as ${kind}. Quote it: ${name}: "...".`);
    }
    return { name, value, source: 'file', file };
  }

  throw new DeploySecretMissingError(
    `The secret ${name} was found nowhere. Looked at: the environment variable ${variable}` +
    `${places.length > 0 ? `, then ${places.join(', ')}` : ' (no files here)'}` +
    `${skipped.length > 0 ? `; not read, in a folder others may write into: ${skipped.join(', ')}` : ''}.`
  );
}

/**
 * Redact raw and JSON-escaped occurrences of a secret value (length >= 4) from text.
 * @param {string} text
 * @param {string} secretName
 * @param {string} secretValue
 * @returns {string}
 */
export function redactSecretText(text, secretName, secretValue) {
  if (typeof text !== 'string' || !text || typeof secretValue !== 'string' || secretValue.length < SHORTEST_REDACTED) {
    return text;
  }
  const marker = `[secret ${secretName}]`;
  const escaped = JSON.stringify(secretValue).slice(1, -1);
  const forms = escaped === secretValue ? [secretValue] : [escaped, secretValue];
  // Replace longest form first so escaped variants are not partially consumed.
  forms.sort((a, b) => b.length - a.length);
  let out = text;
  for (const form of forms) {
    if (form && form !== marker) {
      out = out.replaceAll(form, marker);
    }
  }
  return out;
}

/**
 * Validate `token:` configuration on a deploy target without reading any secret values.
 * Returns the parsed secret name when `token:` is configured, or `null` when absent.
 * @param {string} name
 * @param {Object} target
 * @returns {string | null}
 */
export function validateTargetTokenConfig(name, target) {
  if (!target || !Object.hasOwn(target, 'token') || target.token === undefined) {
    return null;
  }
  const type = target.type;
  if (!TOKEN_SUPPORTED_TYPES.has(type)) {
    throw new Error(
      `The target '${name}' (${type}) does not support token:. Supported: npm, crates, atom.`
    );
  }
  if (target.config !== undefined && target.config !== null && target.config !== '') {
    throw new Error(
      `The target '${name}' (${type}) sets both token: and config:. Use one or the other, not both.`
    );
  }
  if (type === 'crates' && String(target.params?.credentials ?? '').trim().toLowerCase() === 'cargo') {
    throw new Error(
      `The target '${name}' (crates) sets both token: and params.credentials: cargo. Use one or the other, not both.`
    );
  }
  const secretName = parseDeployTokenRef(target.token, name, type);
  if (type === 'atom') {
    if (typeof target.params?.url !== 'string' || target.params.url.trim() === '') {
      throw new Error(
        `The target '${name}' (atom) uses token: and needs params.url (the Atom registry URL; ambient ATOM_URL is not used with token:).`
      );
    }
  }
  return secretName;
}

/**
 * Validate and pre-resolve `token: secret:<name>` for all enabled targets before the first
 * target runs. On `dryRun: true`, missing secrets warn for `npm`/`crates` and throw for `atom`.
 * @param {Record<string, Object>} targets
 * @param {Object} [options]
 * @param {string} [options.projectDir]
 * @param {(name: string) => unknown | Promise<unknown>} [options.hostSecret]
 * @param {Record<string, string | undefined>} [options.env]
 * @param {string} [options.platform]
 * @param {(message: string) => void} [options.warn]
 * @returns {Promise<Map<string, { name: string, value: string, source: 'host' | 'env' | 'file', variable?: string, file?: string }>>}
 */
export async function resolveAllTargetSecrets(targets, {
  projectDir,
  hostSecret,
  env = process.env,
  platform = process.platform,
  warn = console.warn,
  dryRuns,
} = {}) {
  const entries = [];
  for (const [name, target] of Object.entries(targets || {})) {
    if (target?.enabled !== true) continue;
    const secretName = validateTargetTokenConfig(name, target);
    if (secretName) entries.push([name, target, secretName]);
  }

  const resolved = new Map();
  for (const [name, target, secretName] of entries) {
    try {
      const secret = await resolveDeploySecret({
        name: secretName,
        projectDir,
        hostSecret,
        env,
        platform,
      });
      resolved.set(name, secret);
    } catch (err) {
      const isDryRun = dryRuns ? Boolean(dryRuns.get(name)) : isTargetDryRun(target);
      if (err instanceof DeploySecretMissingError && isDryRun && (target.type === 'npm' || target.type === 'crates')) {
        warn(`Warning: ${err.message}`);
        resolved.set(name, { name: secretName, missing: true });
        continue;
      }
      throw err;
    }
  }
  return resolved;
}
