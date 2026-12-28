import { extractFlags } from '../schema/flags.js';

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
 * Pick the primary non-null type for CLI flag parsing from a flag table entry's type list.
 */
function primaryType(types, nullable) {
  if (types.length > 0) return types[0];
  return nullable ? 'null' : null;
}

/**
 * Format a flag type list (`types`, `nullable`) for `--help` output.
 */
function formatTypeLabel(types, nullable, isCycleRef = false) {
  const parts = nullable ? [...types, 'null'] : [...types];
  if (parts.length > 0) return parts.join('|');
  return isCycleRef ? 'object' : 'any';
}

/**
 * Project a flag table from `extractFlags(schema)` into the `(key, type, itemType)`
 * lookup list consumed by generated Rust CLI flag parsers.
 */
export function flagFieldsFromTable(flags) {
  const out = [];
  for (const entry of flags) {
    const type = primaryType(entry.types, entry.nullable);
    if (typeof type !== 'string') continue;
    const itemType = type === 'array'
      ? primaryType(entry.itemTypes, entry.itemNullable)
      : null;
    out.push({ key: entry.path, type, itemType });
  }
  return out;
}

/**
 * Flatten JSON Schema `properties` into a lookup list of `(dottedKey, type, itemType)`
 * so generated CLIs parse flag values according to the project's `input:` schema.
 */
export function extractInputSchemaFields(schema) {
  return flagFieldsFromTable(extractFlags(schema));
}

/**
 * Strip ASCII/C1 control characters from human-readable help text and collapse whitespace.
 */
export function sanitizeHelpText(str) {
  return String(str)
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Project a flag table from `extractFlags(schema)` into formatted `--help` lines.
 */
export function flagHelpLinesFromTable(flags) {
  if (flags.length === 0) return [];
  const entries = flags.map((entry) => {
    let typeLabel = formatTypeLabel(entry.types, entry.nullable, entry.isCycleRef);
    if (typeLabel === 'array') {
      const itemParts = entry.itemNullable ? [...entry.itemTypes, 'null'] : entry.itemTypes;
      if (itemParts.length > 0) typeLabel = `${itemParts.join('|')}[]`;
    }
    const reqTag = entry.required ? ' (required)' : '';
    const left = `  --${entry.path} <${typeLabel}>${reqTag}`;

    const details = [];
    if (entry.description) {
      const desc = sanitizeHelpText(entry.description);
      if (desc) details.push(desc);
    }
    if (entry.default !== undefined) {
      details.push(`[default: ${sanitizeHelpText(JSON.stringify(entry.default))}]`);
    }
    if (Array.isArray(entry.choices) && entry.choices.length > 0) {
      details.push(`[enum: ${entry.choices.map((v) => sanitizeHelpText(JSON.stringify(v))).join(', ')}]`);
    }
    return { left, right: details.join(' ') };
  });

  const padWidth = Math.min(42, Math.max(...entries.map((e) => e.left.length)) + 2);
  return entries.map(({ left, right }) => (
    right ? `${left}${' '.repeat(Math.max(2, padWidth - left.length))}${right}` : left
  ));
}

/**
 * Build formatted `--help` plain text lines from `input:` JSON Schema properties.
 */
export function extractInputSchemaHelpLines(schema) {
  return flagHelpLinesFromTable(extractFlags(schema));
}
