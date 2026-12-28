import { encodePointerSegment } from './refs.js';

/**
 * Normalize legacy JSON Schema dialects (`draft-06`, `draft-07`, `2019-09`) to `2020-12`
 * before inspection and model building. Pure JS with zero builder/runtime dependencies.
 * Never mutates the caller's schema object (so MCP `tools/list` keeps the schema verbatim).
 */

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const DRAFT_2020_12_URIS = new Set([
  'http://json-schema.org/draft/2020-12/schema',
  'https://json-schema.org/draft/2020-12/schema',
]);

const DRAFT_2019_09_URIS = new Set([
  'http://json-schema.org/draft/2019-09/schema',
  'https://json-schema.org/draft/2019-09/schema',
]);

const DRAFT_07_URIS = new Set([
  'http://json-schema.org/draft-07/schema',
  'https://json-schema.org/draft-07/schema',
]);

const DRAFT_06_URIS = new Set([
  'http://json-schema.org/draft-06/schema',
  'https://json-schema.org/draft-06/schema',
]);

const DATA_ONLY_KEYWORDS = new Set(['const', 'enum', 'default', 'examples']);

const SCHEMA_MAP_KEYWORDS = new Set([
  '$defs', 'definitions', 'properties', 'patternProperties', 'dependentSchemas',
]);

const SCHEMA_SINGLE_KEYWORDS = new Set([
  'additionalProperties', 'propertyNames', 'contains', 'not', 'if', 'then', 'else', 'contentSchema',
]);

const SCHEMA_ARRAY_KEYWORDS = new Set([
  'prefixItems', 'allOf', 'anyOf', 'oneOf',
]);

/**
 * Identify the JSON Schema dialect declared by `schema.$schema`.
 * Returns `'2020-12'` when `$schema` is omitted.
 */
export function detectSchemaDialect(schema) {
  if (!isPlainObject(schema) || !Object.hasOwn(schema, '$schema')) return '2020-12';
  const raw = schema.$schema;
  if (typeof raw !== 'string') return 'unsupported';
  const uri = raw.replace(/#$/, '');
  if (DRAFT_2020_12_URIS.has(uri)) return '2020-12';
  if (DRAFT_2019_09_URIS.has(uri)) return '2019-09';
  if (DRAFT_07_URIS.has(uri)) return 'draft-07';
  if (DRAFT_06_URIS.has(uri)) return 'draft-06';
  return 'unsupported';
}

function rewritePointer(ref, rewrites) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return ref;
  const ptr = ref.slice(1);
  for (const [oldPtr, newPtr] of rewrites) {
    if (ptr === oldPtr || ptr.startsWith(`${oldPtr}/`)) {
      return `#${newPtr}${ptr.slice(oldPtr.length)}`;
    }
  }
  return ref;
}

/**
 * Rewrite a `draft-06`, `draft-07`, or `2019-09` schema to `2020-12` equivalents.
 * - Tuple `items: [...]` -> `prefixItems: [...]`
 * - `additionalItems` alongside tuple `items` -> `items`
 * - `additionalItems` without tuple `items` -> dropped (ignored in draft-07/2019-09)
 * - `draft-06`/`draft-07` `$id: '#x'` -> `$anchor: 'x'`
 * - Local `$ref` pointers traversing `/items/N` or `/additionalItems` follow the rewrite
 * - Sibling keywords beside `$ref` are kept intact (matching Ajv 8 draft-07/2019-09 behavior)
 */
export function normalizeToDraft2020_12(schema) {
  if (typeof schema === 'boolean' || schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
    return { ok: true, schema, dialect: '2020-12' };
  }
  const dialect = detectSchemaDialect(schema);
  if (dialect === 'unsupported') {
    return {
      ok: false,
      dialect: 'unsupported',
      reason: `its $schema is ${schema.$schema}, a dialect the MCP SDK does not take (2020-12, 2019-09, draft-07 or draft-06)`,
    };
  }
  if (dialect === '2020-12') {
    return { ok: true, schema, dialect };
  }

  const isDraft67 = dialect === 'draft-06' || dialect === 'draft-07';
  const pointerRewrites = new Map();

  const cloneNode = (node, origPath, newPath, isRoot) => {
    if (typeof node === 'boolean' || !isPlainObject(node)) {
      return structuredClone(node);
    }
    const out = {};
    const hasTupleItems = Object.hasOwn(node, 'items') && Array.isArray(node.items);

    for (const [key, val] of Object.entries(node)) {
      if (isRoot && key === '$schema') {
        out.$schema = 'https://json-schema.org/draft/2020-12/schema';
        continue;
      }
      if (isDraft67 && key === '$id' && typeof val === 'string' && val.startsWith('#') && val.length > 1) {
        if (!Object.hasOwn(node, '$anchor')) {
          out.$anchor = val.slice(1);
        }
        continue;
      }
      if (key === 'items') {
        if (hasTupleItems) {
          const oldPtr = `${origPath}/items`;
          const newPtr = `${newPath}/prefixItems`;
          pointerRewrites.set(oldPtr, newPtr);
          out.prefixItems = val.map((item, i) => cloneNode(item, `${oldPtr}/${i}`, `${newPtr}/${i}`, false));
        } else {
          out.items = cloneNode(val, `${origPath}/items`, `${newPath}/items`, false);
        }
        continue;
      }
      if (key === 'additionalItems') {
        if (hasTupleItems) {
          const oldPtr = `${origPath}/additionalItems`;
          const newPtr = `${newPath}/items`;
          pointerRewrites.set(oldPtr, newPtr);
          out.items = cloneNode(val, oldPtr, newPtr, false);
        }
        // Without array-form items, additionalItems has no effect in draft-06/07/2019-09.
        continue;
      }
      if (DATA_ONLY_KEYWORDS.has(key)) {
        out[key] = structuredClone(val);
        continue;
      }
      if (SCHEMA_MAP_KEYWORDS.has(key) && isPlainObject(val)) {
        const subMap = {};
        for (const [mk, mv] of Object.entries(val)) {
          const enc = encodePointerSegment(mk);
          subMap[mk] = cloneNode(mv, `${origPath}/${key}/${enc}`, `${newPath}/${key}/${enc}`, false);
        }
        out[key] = subMap;
        continue;
      }
      if (key === 'dependencies' && isPlainObject(val)) {
        const subMap = {};
        for (const [mk, mv] of Object.entries(val)) {
          const enc = encodePointerSegment(mk);
          subMap[mk] = Array.isArray(mv)
            ? structuredClone(mv)
            : cloneNode(mv, `${origPath}/dependencies/${enc}`, `${newPath}/dependencies/${enc}`, false);
        }
        out.dependencies = subMap;
        continue;
      }
      if (SCHEMA_SINGLE_KEYWORDS.has(key)) {
        out[key] = cloneNode(val, `${origPath}/${key}`, `${newPath}/${key}`, false);
        continue;
      }
      if (SCHEMA_ARRAY_KEYWORDS.has(key) && Array.isArray(val)) {
        out[key] = val.map((item, i) => cloneNode(item, `${origPath}/${key}/${i}`, `${newPath}/${key}/${i}`, false));
        continue;
      }
      out[key] = structuredClone(val);
    }
    return out;
  };

  const normalized = cloneNode(schema, '', '', true);

  if (pointerRewrites.size > 0) {
    const sorted = [...pointerRewrites.entries()].sort(([a], [b]) => b.length - a.length);
    const fixRefs = (node) => {
      if (!isPlainObject(node)) return;
      if (Object.hasOwn(node, '$ref') && typeof node.$ref === 'string') {
        node.$ref = rewritePointer(node.$ref, sorted);
      }
      for (const mapKey of SCHEMA_MAP_KEYWORDS) {
        if (Object.hasOwn(node, mapKey) && isPlainObject(node[mapKey])) {
          for (const sub of Object.values(node[mapKey])) fixRefs(sub);
        }
      }
      if (Object.hasOwn(node, 'dependencies') && isPlainObject(node.dependencies)) {
        for (const sub of Object.values(node.dependencies)) {
          if (!Array.isArray(sub)) fixRefs(sub);
        }
      }
      for (const singleKey of [...SCHEMA_SINGLE_KEYWORDS, 'items']) {
        if (Object.hasOwn(node, singleKey)) fixRefs(node[singleKey]);
      }
      for (const arrKey of SCHEMA_ARRAY_KEYWORDS) {
        if (Object.hasOwn(node, arrKey) && Array.isArray(node[arrKey])) {
          for (const sub of node[arrKey]) fixRefs(sub);
        }
      }
    };
    fixRefs(normalized);
  }

  return { ok: true, schema: normalized, dialect };
}
