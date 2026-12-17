import fs from 'node:fs';
import { initSecrets } from '../../../common/secrets.js';

/**
 * Convert an arbitrary project/package name (e.g. `@fnet/my-node`) into a valid Cargo crate name.
 * Cargo names must start with an ASCII letter or underscore and contain only `[a-z0-9_-]`.
 */
export function toCrateName(raw) {
  let name = String(raw || 'fnode')
    .trim()
    .toLowerCase()
    .replace(/^@/, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '');

  if (!name) name = 'fnode';
  if (/^[0-9]/.test(name)) name = `fnode-${name}`;
  return name;
}

/**
 * Strip Rust line comments, nested block comments, and string literals
 * so signature checks never match commented-out or quoted code.
 */
export function stripRustCommentsAndStrings(source) {
  let out = '';
  let i = 0;
  const n = source.length;

  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];

    // Line comment
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && source[i] !== '\n') i++;
      continue;
    }

    // Block comment (Rust allows nested /* /* ... */ */)
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (source[i] === '/' && source[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (source[i] === '*' && source[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      out += ' ';
      continue;
    }

    // Byte char literal b'...' or char literal '...' (preserving lifetimes like 'a or 'static)
    if ((ch === 'b' && next === "'") || ch === "'") {
      const q = ch === 'b' ? i + 1 : i;
      const afterQ = source[q + 1];
      if (afterQ === '\\') {
        let j = q + 2;
        if (j < n) j++;
        while (j < n && source[j] !== "'" && source[j] !== '\n') j++;
        if (j < n && source[j] === "'") {
          i = j + 1;
          out += "' '";
          continue;
        }
      } else if (afterQ !== undefined && afterQ !== "'" && afterQ !== '\n' && source[q + 2] === "'") {
        i = q + 3;
        out += "' '";
        continue;
      }
    }

    // Raw string literal r"...", r#"..."#, br#"..."#
    if ((ch === 'r' || (ch === 'b' && next === 'r')) && (source[i + (ch === 'b' ? 2 : 1)] === '"' || source[i + (ch === 'b' ? 2 : 1)] === '#')) {
      const start = i + (ch === 'b' ? 2 : 1);
      let hashes = 0;
      let j = start;
      while (j < n && source[j] === '#') {
        hashes++;
        j++;
      }
      if (j < n && source[j] === '"') {
        j++;
        const closing = '"' + '#'.repeat(hashes);
        const end = source.indexOf(closing, j);
        i = end === -1 ? n : end + closing.length;
        out += '""';
        continue;
      }
    }

    // Normal string literal
    if (ch === '"') {
      i++;
      while (i < n) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      out += '""';
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

/**
 * Return only top-level Rust items (brace depth 0) with comments, strings, char literals,
 * and nested block bodies (`impl`, `mod`, function bodies) collapsed to `{}`.
 */
export function stripRustToTopLevel(source) {
  const stripped = stripRustCommentsAndStrings(source);
  let out = '';
  let depth = 0;
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (ch === '{') {
      if (depth === 0) out += '{';
      depth++;
    } else if (ch === '}') {
      if (depth > 0) depth--;
      if (depth === 0) out += '}';
    } else if (depth === 0) {
      out += ch;
    }
  }
  return out;
}

/**
 * Detect whether the Rust Core declares a top-level `pub async fn default`.
 */
function detectAsyncCore(coreFilePath) {
  if (!coreFilePath || !fs.existsSync(coreFilePath)) return false;
  const source = fs.readFileSync(coreFilePath, 'utf8');
  const topLevel = stripRustToTopLevel(source);
  return /\bpub\s+async\s+fn\s+default\b/.test(topLevel);
}

const MAX_SCHEMA_DEPTH = 16;

/**
 * Resolve a local JSON Pointer `#/...` within `rootSchema` (with cycle guard).
 */
export function resolveLocalRef(rootSchema, schema, seen = new Set()) {
  if (!schema || typeof schema !== 'object' || typeof schema.$ref !== 'string') return schema;
  const ref = schema.$ref;
  if (!ref.startsWith('#/') || seen.has(ref)) return schema;
  const nextSeen = new Set(seen);
  nextSeen.add(ref);
  let cur = rootSchema;
  for (const rawSeg of ref.slice(2).split('/')) {
    const seg = rawSeg.replace(/~1/g, '/').replace(/~0/g, '~');
    if (cur && typeof cur === 'object' && Object.hasOwn(cur, seg)) {
      cur = cur[seg];
    } else {
      return schema;
    }
  }
  return resolveLocalRef(rootSchema, cur, nextSeen);
}

/**
 * Flatten JSON Schema `properties` into a lookup list of `(dottedKey, type, itemType)`
 * so the generated Rust CLI parses flag values according to the project's `input:` schema.
 * `$ref` resolution is gated on `resolveRefs` (only enabled when `validate_input: true`) so
 * flag-off existing projects stay byte-identical; cyclic `$ref`s are stopped via `visitedRefs` + depth limit.
 */
function extractInputSchemaFields(
  schema,
  { prefix = '', out = [], rootSchema = schema, resolveRefs = false, visitedRefs = new Set(), depth = 0 } = {}
) {
  if (!schema || typeof schema !== 'object' || (resolveRefs && depth > MAX_SCHEMA_DEPTH)) return out;
  let activeVisited = visitedRefs;
  let resolved = schema;
  if (resolveRefs && typeof schema.$ref === 'string' && schema.$ref.startsWith('#/')) {
    if (visitedRefs.has(schema.$ref)) return out;
    activeVisited = new Set(visitedRefs);
    activeVisited.add(schema.$ref);
    resolved = resolveLocalRef(rootSchema, schema, visitedRefs);
  }
  if (!resolved || typeof resolved !== 'object') return out;
  const props = resolved.properties;
  if (!props || typeof props !== 'object') return out;

  for (const [key, rawProp] of Object.entries(props)) {
    if (!rawProp || typeof rawProp !== 'object') continue;
    let propVisited = activeVisited;
    let prop = rawProp;
    if (resolveRefs && typeof rawProp.$ref === 'string' && rawProp.$ref.startsWith('#/')) {
      if (activeVisited.has(rawProp.$ref)) continue;
      propVisited = new Set(activeVisited);
      propVisited.add(rawProp.$ref);
      prop = resolveLocalRef(rootSchema, rawProp, activeVisited);
    }
    if (!prop || typeof prop !== 'object') continue;
    const fullKey = prefix ? `${prefix}.${key}` : key;
    const rawType = Array.isArray(prop.type)
      ? prop.type.find(t => t !== 'null') || prop.type[0]
      : prop.type;

    let itemType = null;
    if (rawType === 'array' && prop.items && typeof prop.items === 'object') {
      const resolvedItems = resolveRefs ? resolveLocalRef(rootSchema, prop.items, propVisited) : prop.items;
      itemType = Array.isArray(resolvedItems?.type)
        ? resolvedItems.type.find(t => t !== 'null') || resolvedItems.type[0]
        : (resolvedItems?.type || null);
    }

    if (typeof rawType === 'string') {
      out.push({ key: fullKey, type: rawType, itemType });
    }
    if (prop.properties && typeof prop.properties === 'object') {
      extractInputSchemaFields(prop, {
        prefix: fullKey,
        out,
        rootSchema,
        resolveRefs,
        visitedRefs: propVisited,
        depth: depth + 1,
      });
    }
  }
  return out;
}

/**
 * Format a JavaScript string as a valid Rust string literal (`"..."`), escaping `\` / `"`
 * and converting C0/C1 control characters to Rust `\u{hex}` syntax (JSON `\u0007` is invalid Rust).
 */
function toRustStringLiteral(str) {
  let out = '"';
  for (const ch of String(str)) {
    const code = ch.codePointAt(0);
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      out += `\\u{${code.toString(16)}}`;
    } else {
      out += ch;
    }
  }
  out += '"';
  return out;
}

/**
 * Strip ASCII/C1 control characters from human-readable help text and collapse whitespace.
 */
function sanitizeHelpText(str) {
  return String(str)
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Build formatted `--help` Rust string literals from `input:` JSON Schema properties
 * (flag name, type, required, description, default, enum).
 * Resolves local `#/...` `$ref` pointers with a visited-set + depth cycle guard so
 * recursive `$ref` schemas never overflow the stack.
 */
function extractInputSchemaHelpLines(
  schema,
  { prefix = '', entries = [], rootSchema = schema, visitedRefs = new Set(), depth = 0 } = {}
) {
  if (!schema || typeof schema !== 'object' || depth > MAX_SCHEMA_DEPTH) return [];
  let activeVisited = visitedRefs;
  let resolved = schema;
  if (typeof schema.$ref === 'string' && schema.$ref.startsWith('#/')) {
    if (visitedRefs.has(schema.$ref)) return [];
    activeVisited = new Set(visitedRefs);
    activeVisited.add(schema.$ref);
    resolved = resolveLocalRef(rootSchema, schema, visitedRefs);
  }
  if (!resolved || typeof resolved !== 'object') return [];
  const props = resolved.properties;
  if (!props || typeof props !== 'object') return [];

  const requiredSet = new Set(Array.isArray(resolved.required) ? resolved.required : []);

  for (const [key, rawProp] of Object.entries(props)) {
    if (!rawProp || typeof rawProp !== 'object') continue;
    let propVisited = activeVisited;
    let prop = rawProp;
    let isCycleRef = false;
    if (typeof rawProp.$ref === 'string' && rawProp.$ref.startsWith('#/')) {
      if (activeVisited.has(rawProp.$ref)) {
        isCycleRef = true;
      } else {
        propVisited = new Set(activeVisited);
        propVisited.add(rawProp.$ref);
        prop = resolveLocalRef(rootSchema, rawProp, activeVisited);
      }
    }
    if (!prop || typeof prop !== 'object') continue;
    const fullKey = prefix ? `${prefix}.${key}` : key;
    const rawType = Array.isArray(prop.type)
      ? prop.type.join('|')
      : (prop.type || (isCycleRef ? 'object' : 'any'));

    let typeLabel = rawType;
    if (rawType === 'array' && prop.items && typeof prop.items === 'object') {
      const resolvedItems = resolveLocalRef(rootSchema, prop.items, propVisited);
      const it = Array.isArray(resolvedItems?.type)
        ? resolvedItems.type.join('|')
        : resolvedItems?.type;
      if (it) typeLabel = `${it}[]`;
    }

    const reqTag = requiredSet.has(key) ? ' (required)' : '';
    const left = `  --${fullKey} <${typeLabel}>${reqTag}`;

    const details = [];
    const descRaw = (typeof rawProp.description === 'string' && rawProp.description)
      || (typeof prop.description === 'string' && prop.description)
      || '';
    const desc = sanitizeHelpText(descRaw);
    if (desc) details.push(desc);
    const defVal = rawProp.default !== undefined ? rawProp.default : prop.default;
    if (defVal !== undefined) details.push(`[default: ${sanitizeHelpText(JSON.stringify(defVal))}]`);
    const enumVals = Array.isArray(rawProp.enum) ? rawProp.enum : (Array.isArray(prop.enum) ? prop.enum : null);
    if (enumVals && enumVals.length > 0) {
      details.push(`[enum: ${enumVals.map(v => sanitizeHelpText(JSON.stringify(v))).join(', ')}]`);
    }

    entries.push({ left, right: details.join(' ') });

    if (!isCycleRef && prop.properties && typeof prop.properties === 'object') {
      extractInputSchemaHelpLines(prop, {
        prefix: fullKey,
        entries,
        rootSchema,
        visitedRefs: propVisited,
        depth: depth + 1,
      });
    }
  }

  if (prefix !== '') return [];
  if (entries.length === 0) return [];
  const padWidth = Math.min(42, Math.max(...entries.map(e => e.left.length)) + 2);
  return entries.map(({ left, right }) => {
    const line = right ? `${left}${' '.repeat(Math.max(2, padWidth - left.length))}${right}` : left;
    return toRustStringLiteral(line);
  });
}

/**
 * Normalize Rust runtime features on `atom.doc.features`.
 */
export default async function initFeaturesRust(apiContext) {
  const { atom, context, setProgress } = apiContext;
  setProgress('Initializing Rust features...');

  atom.doc.features = atom.doc.features || {};
  const features = atom.doc.features;
  features.runtime = features.runtime || {};

  // secrets: is not read by a rust node yet: refused, not dropped (fnetai/cli#215).
  initSecrets({ atom, runtime: 'rust' });

  // CLI feature normalization (enabled by default unless explicitly false)
  if (features.cli === false) {
    features.cli = { enabled: false };
  } else if (features.cli === true) {
    features.cli = { enabled: true };
  } else {
    features.cli = { enabled: true, ...(features.cli || {}) };
  }

  const crateName = toCrateName(atom.doc['cargo::name'] || atom.doc.name || atom.id);
  const libIdent = crateName.replace(/-/g, '_');
  const binName = features.cli.bin || crateName;
  features.cli.bin = binName;

  // Normalize cli.port / cli.host / cli.serves identically to Bun (src/builder/api/init-features/index.js).
  if (features.cli.port === null) delete features.cli.port;
  if (features.cli.host === null) delete features.cli.host;
  if (features.cli.port !== undefined) {
    const written = features.cli.port;
    const port = typeof written === 'number' || (typeof written === 'string' && /^\s*\d+\s*$/.test(written)) ? Number(written) : NaN;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`cli.port must be a port number (1-65535), not ${JSON.stringify(written)}.`);
    }
    features.cli.port = port;
  }
  if (features.cli.host !== undefined) {
    if (typeof features.cli.host !== 'string' || !features.cli.host.trim()) {
      throw new Error(`cli.host must be an address to listen on, such as 127.0.0.1, not ${JSON.stringify(features.cli.host)}.`);
    }
    features.cli.host = features.cli.host.trim();
  }
  if (features.cli.port !== undefined || features.cli.host !== undefined) {
    let base = String(binName).replace(/^@[^/]+\//, '').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'PROGRAM';
    if (/^[0-9]/.test(base)) base = `_${base}`;
    features.cli.serves = { port_env: `${base}_PORT`, host_env: `${base}_HOST` };
  }

  const httpEnabled = features.cli?.http?.enabled === true;
  const rawHttpPath = String(features.cli?.http?.path || atom.doc.name || crateName).replace(/^\/+/, '');
  const httpPath = `/${rawHttpPath}`;

  const edition = String(features.runtime.edition || '2021');
  const profile = context.dev ? 'debug' : (features.runtime.profile || 'release');

  const isAsync = typeof features.runtime.async === 'boolean'
    ? features.runtime.async
    : detectAsyncCore(atom.coreFilePath);

  const version = String(atom.doc['cargo::version'] || atom.doc.version || '0.1.0');
  const description = String(atom.doc.description || atom.doc.title || `${crateName} (Flownet Rust node)`);
  // Only set license when explicitly stated by the project (never assume MIT).
  const license = atom.doc.license ? String(atom.doc.license) : null;
  const hasInputSchema = Boolean(atom.doc.input && typeof atom.doc.input === 'object' && !Array.isArray(atom.doc.input));
  const validateInput = features.runtime.validate_input === true && hasInputSchema;
  const inputSchemaFields = extractInputSchemaFields(atom.doc.input, { resolveRefs: validateInput });
  const inputSchemaHelpLiterals = extractInputSchemaHelpLines(atom.doc.input);

  features.rust = {
    crateName,
    libIdent,
    binName,
    version,
    description,
    license,
    edition,
    profile,
    isAsync,
    inputSchemaFields,
    ...(inputSchemaHelpLiterals.length > 0 ? { inputSchemaHelpLiterals } : {}),
    ...(validateInput ? { validateInput: true, inputSchemaJson: JSON.stringify(atom.doc.input) } : {}),
    ...(httpEnabled ? { httpEnabled: true, httpPath } : {}),
    ...(features.cli.serves ? { cliServes: features.cli.serves } : {}),
    ...(features.cli.port !== undefined ? { cliPort: features.cli.port } : {}),
    ...(features.cli.host !== undefined ? { cliHost: features.cli.host } : {}),
  };
}
