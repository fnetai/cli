import { extractFlags } from '../schema/flags.js';

const HELP_MAX_LINES = 500;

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
 * Pick the primary non-null type for CLI flag parsing from a node's type list.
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
 * Whether the root node of an `extractFlags(schema)` table declares property `name`.
 */
export function schemaDeclaresRootProp(table, name) {
  if (!table || !Array.isArray(table.nodes) || table.nodes.length === 0) return false;
  const rootNode = table.nodes[table.root];
  return Boolean(rootNode && rootNode.props.some((p) => p.name === name));
}

/**
 * Project an `extractFlags(schema)` node graph into the compact static array
 * emitted into generated Rust CLI parsers (`SCHEMA_NODES`).
 */
export function flagNodesForRust(table) {
  if (!table || !Array.isArray(table.nodes) || table.nodes.length === 0) return [];
  return table.nodes.map((node) => {
    const type = primaryType(node.types, node.nullable);
    const itemNode = type === 'array' && node.items !== null ? table.nodes[node.items] : null;
    const itemType = itemNode ? primaryType(itemNode.types, itemNode.nullable) : null;
    return {
      primaryType: type,
      itemType,
      props: node.props.map((p) => ({ name: p.name, node: p.node })),
    };
  });
}

/**
 * Flatten an `extractFlags(schema)` node graph into `(key, type, itemType)` pairs
 * (cycle-safe, capped at `HELP_MAX_LINES` so shared DAGs never blow up).
 */
export function flagFieldsFromTable(table) {
  if (!table || !Array.isArray(table.nodes) || table.nodes.length === 0) return [];
  const out = [];

  function walk(nodeIdx, prefix, openNodes) {
    if (out.length >= HELP_MAX_LINES) return;
    const node = table.nodes[nodeIdx];
    if (!node) return;
    const nextOpen = new Set(openNodes);
    nextOpen.add(nodeIdx);

    for (const prop of node.props) {
      if (out.length >= HELP_MAX_LINES) return;
      if (nextOpen.has(prop.node)) continue;
      const target = table.nodes[prop.node];
      if (!target) continue;
      const fullKey = prefix ? `${prefix}.${prop.name}` : prop.name;
      const type = primaryType(target.types, target.nullable);
      if (typeof type === 'string') {
        const itemNode = type === 'array' && target.items !== null ? table.nodes[target.items] : null;
        const itemType = itemNode ? primaryType(itemNode.types, itemNode.nullable) : null;
        out.push({ key: fullKey, type, itemType });
      }
      if (target.props.length > 0) {
        walk(prop.node, fullKey, nextOpen);
      }
    }
  }

  walk(table.root, '', new Set());
  return out;
}

/**
 * Flatten JSON Schema `properties` into a lookup list of `(dottedKey, type, itemType)`.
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
 * Project an `extractFlags(schema)` node graph into formatted `--help` lines.
 * Stops recursing when a node is already open on the current path (prints `<object>`),
 * and stops after 500 lines with one truncation line naming `--json`.
 */
export function flagHelpLinesFromTable(table) {
  if (!table || !Array.isArray(table.nodes) || table.nodes.length === 0) return [];
  const entries = [];
  let truncated = false;

  function walk(nodeIdx, prefix, openNodes) {
    const node = table.nodes[nodeIdx];
    if (!node) return;
    const nextOpen = new Set(openNodes);
    nextOpen.add(nodeIdx);

    for (const prop of node.props) {
      if (entries.length >= HELP_MAX_LINES) {
        truncated = true;
        return;
      }
      const target = table.nodes[prop.node];
      if (!target) continue;
      const isCycle = nextOpen.has(prop.node);
      const fullKey = prefix ? `${prefix}.${prop.name}` : prop.name;

      let typeLabel = isCycle
        ? 'object'
        : formatTypeLabel(target.types, target.nullable, false);
      if (!isCycle && typeLabel === 'array' && target.items !== null) {
        const itemNode = table.nodes[target.items];
        if (itemNode) {
          const itemParts = itemNode.nullable ? [...itemNode.types, 'null'] : itemNode.types;
          if (itemParts.length > 0) typeLabel = `${itemParts.join('|')}[]`;
        }
      }

      const reqTag = prop.required ? ' (required)' : '';
      const left = `  --${fullKey} <${typeLabel}>${reqTag}`;

      const details = [];
      if (prop.description) {
        const desc = sanitizeHelpText(prop.description);
        if (desc) details.push(desc);
      }
      if (prop.default !== undefined) {
        details.push(`[default: ${sanitizeHelpText(JSON.stringify(prop.default))}]`);
      }
      if (!isCycle && Array.isArray(target.choices) && target.choices.length > 0) {
        details.push(`[enum: ${target.choices.map((v) => sanitizeHelpText(JSON.stringify(v))).join(', ')}]`);
      }
      entries.push({ left, right: details.join(' ') });

      if (!isCycle && target.props.length > 0) {
        walk(prop.node, fullKey, nextOpen);
        if (truncated) return;
      }
    }
  }

  walk(table.root, '', new Set());
  if (entries.length === 0) return [];
  const padWidth = Math.min(42, Math.max(...entries.map((e) => e.left.length)) + 2);
  const lines = entries.map(({ left, right }) => (
    right ? `${left}${' '.repeat(Math.max(2, padWidth - left.length))}${right}` : left
  ));
  if (truncated) {
    lines.push(`  ... (more flags omitted after ${HELP_MAX_LINES} lines; pass full input with --json)`);
  }
  return lines;
}

/**
 * Build formatted `--help` plain text lines from `input:` JSON Schema properties.
 */
export function extractInputSchemaHelpLines(schema) {
  return flagHelpLinesFromTable(extractFlags(schema));
}
