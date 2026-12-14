import fs from 'node:fs';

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
 * Detect whether the Rust Core declares `pub async fn default`.
 */
function detectAsyncCore(coreFilePath) {
  if (!coreFilePath || !fs.existsSync(coreFilePath)) return false;
  const source = fs.readFileSync(coreFilePath, 'utf8');
  const stripped = stripRustCommentsAndStrings(source);
  return /\bpub\s+async\s+fn\s+default\b/.test(stripped);
}

/**
 * Flatten JSON Schema `properties` into a lookup list of `(dottedKey, type, itemType)`
 * so the generated Rust CLI parses flag values according to the project's `input:` schema.
 */
function extractInputSchemaFields(schema, prefix = '', out = []) {
  if (!schema || typeof schema !== 'object') return out;
  const props = schema.properties;
  if (!props || typeof props !== 'object') return out;

  for (const [key, prop] of Object.entries(props)) {
    if (!prop || typeof prop !== 'object') continue;
    const fullKey = prefix ? `${prefix}.${key}` : key;
    const rawType = Array.isArray(prop.type)
      ? prop.type.find(t => t !== 'null') || prop.type[0]
      : prop.type;

    let itemType = null;
    if (rawType === 'array' && prop.items && typeof prop.items === 'object') {
      itemType = Array.isArray(prop.items.type)
        ? prop.items.type.find(t => t !== 'null') || prop.items.type[0]
        : (prop.items.type || null);
    }

    if (typeof rawType === 'string') {
      out.push({ key: fullKey, type: rawType, itemType });
    }
    if (prop.properties && typeof prop.properties === 'object') {
      extractInputSchemaFields(prop, fullKey, out);
    }
  }
  return out;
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

  const edition = String(features.runtime.edition || '2021');
  const profile = context.dev ? 'debug' : (features.runtime.profile || 'release');

  const isAsync = typeof features.runtime.async === 'boolean'
    ? features.runtime.async
    : detectAsyncCore(atom.coreFilePath);

  const version = String(atom.doc['cargo::version'] || atom.doc.version || '0.1.0');
  const description = String(atom.doc.description || atom.doc.title || `${crateName} (Flownet Rust node)`);
  // Only set license when explicitly stated by the project (never assume MIT).
  const license = atom.doc.license ? String(atom.doc.license) : null;
  const inputSchemaFields = extractInputSchemaFields(atom.doc.input);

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
    inputSchemaFields
  };
}
