// secrets: in the project file (fnetai/cli#215): the secrets a project needs, by name, each with
// what it is for. A step reads one with `await engine.secret(name)` (a node with host: true and
// the program of a node: `secret` in the second argument of its function); the host gives it
// (an Atom: context.secret), or, without one, the environment and .fnet/secrets.fnet.
//
// What the build does with it:
//   - checks the declaration, and refuses one that is not a map of names to { description };
//   - writes src/default/secrets.js (from template/common/secrets.js.njk), which reads them,
//     only when the project declares secrets: a project without the key is built as before;
//   - refuses a step that reads a name it does not declare (engine.secret('literal')), and a
//     play list that gives one;
//   - and says the names (never values) where a host can read them before it runs the build:
//     Engine.secrets of the one file an Atom runs, and doc.secrets of an atom deploy.

import fs from 'node:fs';
import path from 'node:path';

import resolveTemplatePath from '../../utils/resolve-template-path.js';
import { createPartialEnv, renderPartialFile } from './render-template.js';

/** A name of a secret: it is also the name of an environment variable (upper case) and a key of .fnet/secrets.fnet. */
export const SECRET_NAME = /^[a-z][a-z0-9_]{0,63}$/;

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const shown = (value) => JSON.stringify(value) ?? String(value);
const FORM = 'Write it as a map of names to what each is for:\n  secrets:\n    payment_key:\n      description: The key the payment provider gave us';

/**
 * Checks secrets: of the project file, and says on the features what the templates read:
 * secrets_enabled (true) and secret_names (the names, in the order written). Nothing is set
 * when the project does not say the key.
 * @param {Object} options
 * @param {Object} options.atom - The project (atom.doc is the project file).
 * @param {string} [options.runtime] - The runtime of the project.
 * @returns {string[]|undefined} The names, or undefined without secrets:.
 */
export function initSecrets({ atom, runtime }) {
  const doc = atom.doc;
  if (!Object.hasOwn(doc, 'secrets')) return undefined;
  const said = doc.secrets;

  if (!isMap(said))
    throw new Error(`secrets: in the project file is ${said === null ? 'empty' : shown(said)}, and it is a map of the secrets the project needs. ${FORM}`);

  const names = Object.keys(said);
  for (const name of names) {
    if (!SECRET_NAME.test(name))
      throw new Error(`secrets: in the project file names the secret ${shown(name)}. A name is 1 to 64 of a-z 0-9 _, beginning with a letter (it is also the environment variable ${name.toUpperCase().replace(/[^A-Z0-9_]/g, '_')} and a key of .fnet/secrets.fnet): such as payment_key.`);
    const one = said[name];
    if (!isMap(one))
      throw new Error(`secrets: ${name} in the project file is ${one === null ? 'empty' : shown(one)}, and it is a map that says what the secret is for. ${FORM}`);
    const other = Object.keys(one).filter(key => key !== 'description');
    if (other.length > 0)
      throw new Error(`secrets: ${name} in the project file says ${other.join(', ')}. A secret says description: alone (what it is for), never its value: the value comes from the host, the environment or .fnet/secrets.fnet.`);
    if (typeof one.description !== 'string' || one.description.trim() === '')
      throw new Error(`secrets: ${name} in the project file has no description. Say what the secret is for, so that whoever gives it (a person, an Atom that asks for it ahead) knows which one: description: The key the payment provider gave us.`);
  }

  if (runtime !== 'bun' && runtime !== 'rust')
    throw new Error(`secrets: is only supported on bun and rust runtimes (got '${runtime || 'unknown'}').`);

  atom.doc.features = atom.doc.features || {};
  atom.doc.features.secrets_enabled = true;
  atom.doc.features.secret_names = names;
  return names;
}

/** Every text of the flows as written (keys too): where a step can read a secret. */
function textsOf(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach(one => textsOf(one, out));
  else if (isMap(value)) for (const [key, one] of Object.entries(value)) { out.push(key); textsOf(one, out); }
  return out;
}

// The code of an expression with what is inside its texts blanked ('...', "...", `...` but the
// ${...} of a template literal, which is code): a read written inside a text is not a read.
// Positions stay those of the expression.
function codeOf(text) {
  let out = '';
  let quote = null;
  const braces = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { out += '  '; i++; continue; }
      if (ch === quote) { quote = null; out += ch; continue; }
      if (quote === '`' && ch === '$' && text[i + 1] === '{') { braces.push(0); quote = null; out += '${'; i++; continue; }
      out += ch === '\n' ? '\n' : ' ';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; out += ch; continue; }
    if (braces.length > 0) {
      if (ch === '{') braces[braces.length - 1]++;
      else if (ch === '}') {
        if (braces[braces.length - 1] === 0) { braces.pop(); quote = '`'; out += ch; continue; }
        braces[braces.length - 1]--;
      }
    }
    out += ch;
  }
  return out;
}

// engine.secret( where engine is a name of its own (not myengine, not a.engine).
const READS = /(?<![\w$.])engine\s*\??\.\s*secret\s*\(/g;
// ... and with a literal name the build can check: 'name', "name" or `name` (not one with ${}).
const NAMED = /(?<![\w$.])engine\s*\??\.\s*secret\s*\(\s*(['"`])([^'"`]*)\1\s*\)/y;

// The reads of an expression (what follows e:: in a text of a flow): each with its literal name,
// or null where an expression gives it.
function readsOf(text) {
  const at = text.indexOf('e::');
  if (at < 0) return [];
  const source = text.slice(at + 3);
  const code = codeOf(source);
  const reads = [];
  for (const match of code.matchAll(READS)) {
    NAMED.lastIndex = match.index;
    const named = NAMED.exec(source);
    reads.push(named && !named[2].includes('${') ? named[2] : null);
  }
  return reads;
}

/**
 * Refuses a flow that reads a secret the project does not declare (by a literal name), and a
 * flow that reads one in a project that declares none: engine.secret is there only with
 * secrets:. A read is engine.secret( in the code of an expression (e::), not inside a text and
 * not a method of another name (myengine.secret). A name given by an expression is checked when
 * it is read.
 * @param {Object} options
 * @param {Object} options.flows - The flows as written, by name.
 * @param {string[]|undefined} options.names - The declared names, or undefined.
 */
export function checkSecretReads({ flows, names }) {
  const reads = textsOf(flows ?? {}).flatMap(readsOf);
  if (reads.length === 0) return;
  if (names === undefined)
    throw new Error(`A step reads engine.secret(...), and the project file declares no secrets:. Say which secrets the project needs, and what each is for:\n  secrets:\n    payment_key:\n      description: The key the payment provider gave us`);
  const unknown = [...new Set(reads.filter(name => name !== null && !names.includes(name)))];
  if (unknown.length > 0)
    throw new Error(`A step reads the secret ${unknown.join(', ')}, which is not declared in secrets: of the project file (declared: ${names.join(', ') || 'none'}).`);
}

/**
 * Checks secrets: of the play lists: stand-in values for the run, by a declared name.
 * @param {Object} options
 * @param {Object} options.lists - The play lists, by name.
 * @param {string[]|undefined} options.names - The declared names, or undefined.
 */
export function checkPlaySecrets({ lists, names }) {
  for (const [list, play] of Object.entries(lists || {})) {
    if (!Object.hasOwn(play, 'secrets')) continue;
    const said = play.secrets;
    if (names === undefined)
      throw new Error(`The play list ${list} gives secrets:, and the project file declares none (secrets: in fnet.yml).`);
    if (!isMap(said))
      throw new Error(`secrets: of the play list ${list} is ${shown(said)}: a map of declared names to the stand-in values the run is given, such as secrets: { payment_key: test-key }.`);
    for (const [name, value] of Object.entries(said)) {
      if (!names.includes(name))
        throw new Error(`The play list ${list} gives the secret ${name}, which is not declared in secrets: of the project file (declared: ${names.join(', ') || 'none'}).`);
      if (typeof value !== 'string')
        throw new Error(`The play list ${list} gives the secret ${name} as ${value === null ? 'null' : typeof value}: a stand-in value is text. Quote it: ${name}: "...".`);
    }
  }
}

// The description of each declared secret, as one line of plain text a host/Atom shows as it is:
// no line break, control or direction character, spaces run together, 200 characters at most
// (a longer one ends with ...).
const NOT_PLAIN_SECRET_SAID = /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

/**
 * Returns a map of declared secret names to sanitized single-line descriptions (<= 200 chars).
 */
export function secretsSaidOf(atom) {
  const said = {};
  for (const name of atom.doc.features?.secret_names || []) {
    const text = String(atom.doc.secrets?.[name]?.description ?? '').replace(NOT_PLAIN_SECRET_SAID, ' ').replace(/\s+/g, ' ').trim();
    const chars = [...text];
    said[name] = chars.length > 200 ? chars.slice(0, 197).join('').trimEnd() + '...' : text;
  }
  return said;
}

/**
 * Strip Rust line and nested block comments while keeping string/raw-string/char literals intact,
 * so string arguments inside `<ctx>.secret("literal")` remain readable.
 */
function stripRustCommentsKeepStrings(source) {
  let out = '';
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (source[i] === '/' && source[i + 1] === '*') { depth++; i += 2; }
        else if (source[i] === '*' && source[i + 1] === '/') { depth--; i += 2; }
        else i++;
      }
      out += ' ';
      continue;
    }
    if ((ch === 'r' || (ch === 'b' && next === 'r')) && (source[i + (ch === 'b' ? 2 : 1)] === '"' || source[i + (ch === 'b' ? 2 : 1)] === '#')) {
      const start = i + (ch === 'b' ? 2 : 1);
      let hashes = 0;
      let j = start;
      while (j < n && source[j] === '#') { hashes++; j++; }
      if (j < n && source[j] === '"') {
        const closing = '"' + '#'.repeat(hashes);
        const end = source.indexOf(closing, j + 1);
        const sliceEnd = end === -1 ? n : end + closing.length;
        out += source.slice(i, sliceEnd);
        i = sliceEnd;
        continue;
      }
    }
    if (ch === '"') {
      const start = i++;
      while (i < n) {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i] === '"') { i++; break; }
        i++;
      }
      out += source.slice(start, i);
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Blank characters inside Rust string literals (keeping positions and `.secret("...")` intact)
 * by extracting matching `<receiver>.secret("literal")` calls only from code outside string literals.
 */
function findRustSecretCallsForReceiver(source, receiver) {
  const noComments = stripRustCommentsKeepStrings(source);
  const reads = [];
  const callRe = new RegExp(`(?<![\\w$])${receiver.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\.\\s*secret\\s*\\(\\s*"([^"\\\\]*)"\\s*\\)`, 'g');
  // Walk noComments tracking whether we are inside a string literal so `"ctx.secret(\"fake\")"` is skipped.
  let i = 0;
  const n = noComments.length;
  while (i < n) {
    const ch = noComments[i];
    const next = noComments[i + 1];
    if ((ch === 'r' || (ch === 'b' && next === 'r')) && (noComments[i + (ch === 'b' ? 2 : 1)] === '"' || noComments[i + (ch === 'b' ? 2 : 1)] === '#')) {
      const start = i + (ch === 'b' ? 2 : 1);
      let hashes = 0;
      let j = start;
      while (j < n && noComments[j] === '#') { hashes++; j++; }
      if (j < n && noComments[j] === '"') {
        const closing = '"' + '#'.repeat(hashes);
        const end = noComments.indexOf(closing, j + 1);
        i = end === -1 ? n : end + closing.length;
        continue;
      }
    }
    if (ch === '"') {
      i++;
      while (i < n) {
        if (noComments[i] === '\\') { i += 2; continue; }
        if (noComments[i] === '"') { i++; break; }
        i++;
      }
      continue;
    }
    callRe.lastIndex = i;
    const m = callRe.exec(noComments);
    if (m && m.index === i) {
      reads.push(m[1]);
      i = m.index + m[0].length;
      continue;
    }
    i++;
  }
  return reads;
}

/**
 * Extract parameter names whose type mentions `Context` from Rust function signatures.
 * Strictly matches only parameters typed with `Context` (never unrelated receivers like `vault.secret(...)`).
 */
function findRustContextReceivers(source) {
  const noComments = stripRustCommentsKeepStrings(source);
  const receivers = new Set();
  const fnRe = /\bfn\s+[A-Za-z_][A-Za-z0-9_]*\s*(?:<[^>]*>)?\s*\(([^)]*)\)/g;
  for (const m of noComments.matchAll(fnRe)) {
    for (const part of m[1].split(',')) {
      const colon = part.indexOf(':');
      if (colon === -1) continue;
      const rawName = part.slice(0, colon).trim().replace(/^mut\s+/, '');
      const rawType = part.slice(colon + 1).trim();
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(rawName) && /\bContext\b/.test(rawType)) {
        receivers.add(rawName);
      }
    }
  }
  return receivers;
}

/**
 * Check `<ctx>.secret("literal")` reads in a Rust Core or referenced module source file.
 * Strictly scoped to receivers declared with a `Context` parameter type (never `vault.secret("x")`).
 *
 * @param {{ source: string, filePath?: string, names?: string[] }} options
 */
export function checkRustSecretReads({ source, filePath = '', names }) {
  if (!source) return;
  const receivers = findRustContextReceivers(source);
  if (receivers.size === 0) return;

  const reads = [];
  for (const receiver of receivers) {
    reads.push(...findRustSecretCallsForReceiver(source, receiver));
  }
  if (reads.length === 0) return;

  const where = filePath ? ` (${filePath})` : '';
  if (names === undefined) {
    throw new Error(
      `Rust code${where} reads ctx.secret(...), and the project file declares no secrets:. Say which secrets the project needs, and what each is for:\n  secrets:\n    payment_key:\n      description: The key the payment provider gave us`
    );
  }
  const unknown = [...new Set(reads.filter((name) => !names.includes(name)))];
  if (unknown.length > 0) {
    throw new Error(
      `Rust code${where} reads the secret ${unknown.join(', ')}, which is not declared in secrets: of the project file (declared: ${names.join(', ') || 'none'}).`
    );
  }
}

/**
 * Writes src/default/secrets.js of a project that declares secrets: the reader the engine (or
 * the wrapper of a node) uses. Nothing is written without secrets:.
 * @param {Object} options
 * @param {Object} options.atom - The project.
 * @param {string} options.projectDir - The workspace.
 */
export async function createSecrets({ atom, projectDir }) {
  if (atom.doc.features?.secrets_enabled !== true) return;
  const from = resolveTemplatePath('./template/common/secrets.js.njk');
  const env = createPartialEnv(path.dirname(from));
  const text = await renderPartialFile(from, env, { names: atom.doc.features.secret_names }, 'template/common/secrets.js.njk');
  const to = path.resolve(projectDir, 'src', 'default', 'secrets.js');
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, text, 'utf8');
}
