/**
 * JSON Pointer (RFC 6901) helpers and local `$ref` resolver for JSON Schema 2020-12.
 */

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const KNOWN_OR_REF_KEYS = new Set([
  '$ref', 'type', 'nullable', 'enum', 'const',
  'maximum', 'minimum', 'exclusiveMaximum', 'exclusiveMinimum', 'multipleOf',
  'maxLength', 'minLength', 'pattern', 'format',
  'maxItems', 'minItems', 'uniqueItems', 'prefixItems', 'items', 'contains', 'minContains', 'maxContains',
  'maxProperties', 'minProperties', 'required', 'additionalProperties',
  'properties', 'patternProperties', 'propertyNames', 'dependentRequired', 'dependentSchemas', 'dependencies',
  'allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else',
]);

const ANCHOR_RE = /^[A-Za-z_][A-Za-z0-9._-]*$/;
const _anchorCache = new WeakMap();

/**
 * Collect and validate all `$anchor` definitions inside schema-valued subtrees of `root`.
 * Results are cached per root object in a WeakMap (never traverses `const`/`enum`/`default`/`examples`).
 *
 * @param {object|boolean} root
 * @returns {{ ok: boolean, anchors: Map<string, { target: object|boolean, canonicalRef: string, path: string }>, faults: Array<{ path: string, keyword: string, message: string }>, reason: string|null }}
 */
export function collectAnchors(root) {
  if (!isPlainObject(root)) {
    return { ok: true, anchors: new Map(), faults: [], reason: null };
  }
  const cached = _anchorCache.get(root);
  if (cached) return cached;

  const anchors = new Map();
  const seen = new WeakSet();
  const faults = [];

  const visit = (node, path) => {
    if (!isPlainObject(node) || seen.has(node)) return;
    seen.add(node);

    if (Object.hasOwn(node, '$anchor')) {
      const val = node.$anchor;
      const anchorPath = `${path}/$anchor`;
      if (typeof val !== 'string' || !ANCHOR_RE.test(val)) {
        faults.push({ path: anchorPath, keyword: '$anchor', message: `invalid $anchor "${String(val)}"` });
      } else if (anchors.has(val)) {
        faults.push({ path: anchorPath, keyword: '$anchor', message: `duplicate $anchor "${val}"` });
      } else {
        anchors.set(val, { target: node, canonicalRef: `#${val}`, path });
      }
    }

    for (const mapKey of ['$defs', 'definitions', 'properties', 'patternProperties', 'dependentSchemas']) {
      if (Object.hasOwn(node, mapKey) && isPlainObject(node[mapKey])) {
        for (const [k, sub] of Object.entries(node[mapKey])) {
          visit(sub, `${path}/${mapKey}/${encodePointerSegment(k)}`);
        }
      }
    }
    if (Object.hasOwn(node, 'dependencies') && isPlainObject(node.dependencies)) {
      for (const [k, val] of Object.entries(node.dependencies)) {
        if (!Array.isArray(val)) visit(val, `${path}/dependencies/${encodePointerSegment(k)}`);
      }
    }
    for (const singleKey of ['additionalProperties', 'propertyNames', 'contains', 'not', 'if', 'then', 'else', 'contentSchema']) {
      if (Object.hasOwn(node, singleKey)) visit(node[singleKey], `${path}/${singleKey}`);
    }
    if (Object.hasOwn(node, 'items') && !Array.isArray(node.items)) {
      visit(node.items, `${path}/items`);
    }
    for (const arrKey of ['prefixItems', 'allOf', 'anyOf', 'oneOf']) {
      if (Object.hasOwn(node, arrKey) && Array.isArray(node[arrKey])) {
        for (let i = 0; i < node[arrKey].length; i++) {
          visit(node[arrKey][i], `${path}/${arrKey}/${i}`);
        }
      }
    }
  };

  visit(root, '');
  const res = { ok: faults.length === 0, anchors, faults, reason: faults[0]?.message ?? null };
  _anchorCache.set(root, res);
  return res;
}

export function encodePointerSegment(seg) {
  return String(seg).replace(/~/g, '~0').replace(/\//g, '~1');
}

export function encodeSchemaPathSegment(seg) {
  return encodeURIComponent(encodePointerSegment(seg));
}

export function decodePointerSegment(seg) {
  return decodeURIComponent(seg).replace(/~1/g, '/').replace(/~0/g, '~');
}

function stepPointer(root, ref) {
  if (ref === '#') return { ok: true, value: root };
  if (typeof ref === 'string' && ref.startsWith('#') && !ref.startsWith('#/')) {
    const info = collectAnchors(root);
    if (!info.ok) return { ok: false, reason: info.reason };
    const entry = info.anchors.get(ref.slice(1));
    if (!entry) return { ok: false, reason: `unresolved $ref "${ref}"` };
    return { ok: true, value: entry.target };
  }
  if (typeof ref !== 'string' || !ref.startsWith('#/')) {
    return { ok: false, reason: `external or unsupported $ref "${ref}"` };
  }
  const parts = ref.slice(2).split('/');
  let cur = root;
  for (const rawSeg of parts) {
    let seg;
    try {
      seg = decodePointerSegment(rawSeg);
    } catch {
      return { ok: false, reason: `malformed $ref pointer "${ref}"` };
    }
    if (Array.isArray(cur)) {
      if (!/^(?:0|[1-9][0-9]*)$/.test(seg)) {
        return { ok: false, reason: `unresolved $ref "${ref}"` };
      }
      const idx = Number(seg);
      if (idx >= cur.length) return { ok: false, reason: `unresolved $ref "${ref}"` };
      cur = cur[idx];
    } else if (isPlainObject(cur) && Object.hasOwn(cur, seg)) {
      cur = cur[seg];
    } else {
      return { ok: false, reason: `unresolved $ref "${ref}"` };
    }
    if (cur === undefined) {
      return { ok: false, reason: `unresolved $ref "${ref}"` };
    }
  }
  return { ok: true, value: cur };
}

/**
 * Resolve one local JSON Pointer (`#`, `#/...`) or `$anchor` hop without skipping
 * intermediate `$ref` targets that carry annotations such as `description`.
 *
 * @param {object|boolean} root
 * @param {unknown} ref
 * @returns {{ ok: true, value: object|boolean } | { ok: false, reason: string }}
 */
export function stepLocalRef(root, ref) {
  return stepPointer(root, ref);
}

function isPureRef(schema) {
  if (!isPlainObject(schema) || typeof schema.$ref !== 'string') return false;
  for (const key of Object.keys(schema)) {
    if (key !== '$ref' && KNOWN_OR_REF_KEYS.has(key)) return false;
  }
  return true;
}

/**
 * Resolve a local JSON Pointer `$ref` inside `root`, following chained pure `$ref` hops.
 *
 * @param {object|boolean} root
 * @param {unknown} ref
 * @returns {{ ok: true, target: object|boolean, canonicalRef: string } | { ok: false, reason: string }}
 */
export function resolveLocalRef(root, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#')) {
    return { ok: false, reason: `external or unsupported $ref "${String(ref)}"` };
  }
  const seen = new Set([ref]);
  let canonicalRef = ref;
  let stepped = stepPointer(root, ref);
  if (!stepped.ok) return stepped;
  let target = stepped.value;

  for (let hop = 0; isPureRef(target); hop++) {
    if (hop >= 50) {
      return { ok: false, reason: `$ref chain too deep from "${ref}"` };
    }
    const nextRef = target.$ref;
    if (seen.has(nextRef)) {
      return { ok: false, reason: `cyclic pure $ref from "${ref}"` };
    }
    seen.add(nextRef);
    canonicalRef = nextRef;
    stepped = stepPointer(root, nextRef);
    if (!stepped.ok) return stepped;
    target = stepped.value;
  }

  if (typeof target !== 'boolean' && !isPlainObject(target)) {
    return { ok: false, reason: `$ref "${ref}" target is not an object or boolean schema` };
  }
  return { ok: true, target, canonicalRef };
}

/**
 * Cycle-safe check matching Ajv's `hasRef`: whether a schema tree contains a `$ref` key.
 *
 * @param {unknown} schema
 * @param {WeakSet<object>} [seen]
 * @returns {boolean}
 */
export function hasRefInSchema(schema, seen = new WeakSet()) {
  if (!schema || typeof schema !== 'object') return false;
  if (seen.has(schema)) return false;
  seen.add(schema);
  if (Array.isArray(schema)) {
    return schema.some((item) => hasRefInSchema(item, seen));
  }
  for (const [k, v] of Object.entries(schema)) {
    if (k === '$ref') return true;
    if (hasRefInSchema(v, seen)) return true;
  }
  return false;
}

/**
 * Whether Ajv compiles a `$ref` target as a standalone function that always fills defaults,
 * even when referenced from inside `anyOf`, `oneOf`, `not`, or `if`.
 *
 * @param {object|boolean} root
 * @param {object|boolean} target
 * @returns {boolean}
 */
export function isFillingRefTarget(root, target) {
  return target === root || hasRefInSchema(target);
}
