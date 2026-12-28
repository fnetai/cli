import { encodePointerSegment, collectAnchors, resolveLocalRef } from './refs.js';

const U64_MAX = 18446744073709551615n;

/**
 * Parse a finite positive JS number into stripped decimal `(digits, exp)` for Rust's `u64`
 * digit-by-digit `multipleOf` helper. Returns `null` if the mantissa exceeds `u64::MAX`.
 *
 * @param {unknown} m
 * @returns {{ digits: string, exp: number } | null}
 */
export function parseRustMultipleOfDivisor(m) {
  if (typeof m !== 'number' || !Number.isFinite(m) || m <= 0) return null;
  const match = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(String(m));
  if (!match) return null;
  const frac = match[2] || '';
  let dg = (match[1] + frac).replace(/^0+/, '') || '0';
  let ex = (match[3] ? Number(match[3]) : 0) - frac.length;
  while (dg.length > 1 && dg.endsWith('0')) {
    dg = dg.slice(0, -1);
    ex++;
  }
  let val;
  try {
    val = BigInt(dg);
  } catch {
    return null;
  }
  if (val <= 0n || val > U64_MAX) return null;
  return { digits: dg, exp: ex };
}

/**
 * Detect whether a schema can re-enter a `$ref` on the SAME value without descending into
 * `properties`/`patternProperties`/`additionalProperties`/`items`/`prefixItems`, which would
 * abort a Rust binary via stack overflow.
 *
 * @param {object|boolean} root
 * @returns {boolean}
 */
export function hasUnguardedSameValueCycle(root) {
  if (!isPlainObject(root)) return false;
  const active = new WeakSet();
  const safeDone = new WeakSet();
  const reachableVisited = new WeakSet();

  const dfsSameValue = (node, crossedRef) => {
    if (!isPlainObject(node)) return false;
    if (active.has(node)) return crossedRef;
    if (safeDone.has(node)) return false;
    active.add(node);

    if (Object.hasOwn(node, '$ref')) {
      const res = resolveLocalRef(root, node.$ref);
      if (res.ok && isPlainObject(res.target)) {
        if (active.has(res.target)) {
          active.delete(node);
          return true;
        }
        if (dfsSameValue(res.target, true)) {
          active.delete(node);
          return true;
        }
      }
    }
    for (const arrKey of ['allOf', 'anyOf', 'oneOf']) {
      if (Object.hasOwn(node, arrKey) && Array.isArray(node[arrKey])) {
        for (const sub of node[arrKey]) {
          if (dfsSameValue(sub, crossedRef)) {
            active.delete(node);
            return true;
          }
        }
      }
    }
    for (const singleKey of ['not', 'if', 'then', 'else']) {
      if (Object.hasOwn(node, singleKey) && dfsSameValue(node[singleKey], crossedRef)) {
        active.delete(node);
        return true;
      }
    }
    if (Object.hasOwn(node, 'dependentSchemas') && isPlainObject(node.dependentSchemas)) {
      for (const sub of Object.values(node.dependentSchemas)) {
        if (dfsSameValue(sub, crossedRef)) {
          active.delete(node);
          return true;
        }
      }
    }
    if (Object.hasOwn(node, 'dependencies') && isPlainObject(node.dependencies)) {
      for (const sub of Object.values(node.dependencies)) {
        if (!Array.isArray(sub) && dfsSameValue(sub, crossedRef)) {
          active.delete(node);
          return true;
        }
      }
    }

    active.delete(node);
    safeDone.add(node);
    return false;
  };

  const scan = (node) => {
    if (!isPlainObject(node) || reachableVisited.has(node)) return false;
    reachableVisited.add(node);
    if (dfsSameValue(node, false)) return true;

    if (Object.hasOwn(node, '$ref')) {
      const res = resolveLocalRef(root, node.$ref);
      if (res.ok && scan(res.target)) return true;
    }
    for (const mapKey of ['properties', 'patternProperties']) {
      if (Object.hasOwn(node, mapKey) && isPlainObject(node[mapKey])) {
        for (const sub of Object.values(node[mapKey])) {
          if (scan(sub)) return true;
        }
      }
    }
    for (const singleKey of ['additionalProperties', 'propertyNames', 'not', 'if', 'then', 'else']) {
      if (Object.hasOwn(node, singleKey) && scan(node[singleKey])) return true;
    }
    if (Object.hasOwn(node, 'dependentSchemas') && isPlainObject(node.dependentSchemas)) {
      for (const sub of Object.values(node.dependentSchemas)) {
        if (scan(sub)) return true;
      }
    }
    if (Object.hasOwn(node, 'dependencies') && isPlainObject(node.dependencies)) {
      for (const sub of Object.values(node.dependencies)) {
        if (!Array.isArray(sub) && scan(sub)) return true;
      }
    }
    if (Object.hasOwn(node, 'items') && !Array.isArray(node.items) && scan(node.items)) return true;
    if (Object.hasOwn(node, 'contains') && scan(node.contains)) return true;
    for (const arrKey of ['prefixItems', 'allOf', 'anyOf', 'oneOf']) {
      if (Object.hasOwn(node, arrKey) && Array.isArray(node[arrKey])) {
        for (const sub of node[arrKey]) {
          if (scan(sub)) return true;
        }
      }
    }
    return false;
  };

  return scan(root);
}

export const VALID_TYPES = new Set([
  'string', 'number', 'integer', 'boolean', 'null', 'array', 'object',
]);

export const KNOWN_KEYWORDS = new Set([
  'type', 'nullable', 'enum', 'const',
  'maximum', 'minimum', 'exclusiveMaximum', 'exclusiveMinimum', 'multipleOf',
  'maxLength', 'minLength', 'pattern', 'format',
  'maxItems', 'minItems', 'uniqueItems', 'prefixItems', 'items', 'contains', 'minContains', 'maxContains',
  'maxProperties', 'minProperties', 'required', 'additionalProperties',
  'properties', 'patternProperties', 'propertyNames', 'dependentRequired', 'dependentSchemas', 'dependencies',
  'allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else', '$ref',
]);

export const STRUCTURAL_KEYWORDS = new Set([
  '$schema', '$id', '$anchor', '$defs', 'definitions', 'default',
]);

export const ANNOTATION_KEYWORDS = new Set([
  '$comment', '$vocabulary',
  'title', 'description', 'examples',
  'deprecated', 'readOnly', 'writeOnly',
  'contentEncoding', 'contentMediaType', 'contentSchema',
]);

export const UNCOVERED_KEYWORDS = new Set([
  '$dynamicRef', '$dynamicAnchor', '$recursiveRef', '$recursiveAnchor',
  '$async',
  'unevaluatedItems', 'unevaluatedProperties',
  'discriminator',
  'formatMinimum', 'formatMaximum', 'formatExclusiveMinimum', 'formatExclusiveMaximum',
  'id',
]);

const ID_FRAGMENT_RE = /^[^#]*#?$/;
const STRING_META_KEYWORDS = ['title', 'description', '$comment', 'contentEncoding', 'contentMediaType'];
const BOOLEAN_META_KEYWORDS = ['deprecated', 'readOnly', 'writeOnly'];

const DRAFT_2020_12_URIS = new Set([
  'http://json-schema.org/draft/2020-12/schema',
  'http://json-schema.org/draft/2020-12/schema#',
  'https://json-schema.org/draft/2020-12/schema',
  'https://json-schema.org/draft/2020-12/schema#',
]);

const MCP_SCHEMA_URIS = new Set([
  ...DRAFT_2020_12_URIS,
  'http://json-schema.org/draft/2019-09/schema',
  'http://json-schema.org/draft/2019-09/schema#',
  'https://json-schema.org/draft/2019-09/schema',
  'https://json-schema.org/draft/2019-09/schema#',
  'http://json-schema.org/draft-07/schema',
  'http://json-schema.org/draft-07/schema#',
  'https://json-schema.org/draft-07/schema',
  'https://json-schema.org/draft-07/schema#',
  'http://json-schema.org/draft-06/schema',
  'http://json-schema.org/draft-06/schema#',
  'https://json-schema.org/draft-06/schema',
  'https://json-schema.org/draft-06/schema#',
]);

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function isAlwaysValid(schema) {
  if (typeof schema === 'boolean') return schema;
  if (!isPlainObject(schema)) return true;
  for (const key of Object.keys(schema)) {
    if (KNOWN_KEYWORDS.has(key) || UNCOVERED_KEYWORDS.has(key)) return false;
  }
  return true;
}

/**
 * Detect regex features unsupported by Rust's `regex` crate (lookaround and backreferences),
 * skipping escaped literals and `[...]` character classes.
 *
 * @param {string} pattern
 * @returns {boolean}
 */
export function hasUnsupportedRustRegex(pattern) {
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') {
      const next = pattern[i + 1];
      if (!inClass && next !== undefined) {
        if ((next >= '1' && next <= '9') || (next === 'k' && pattern[i + 2] === '<')) {
          return true;
        }
      }
      i++;
      continue;
    }
    if (inClass) {
      if (ch === ']') inClass = false;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      continue;
    }
    if (ch === '(' && pattern[i + 1] === '?') {
      const n2 = pattern[i + 2];
      const n3 = pattern[i + 3];
      if (n2 === '=' || n2 === '!' || (n2 === '<' && (n3 === '=' || n3 === '!'))) {
        return true;
      }
    }
  }
  return false;
}

function validatePatternShape(pat, keyLabel, faultPath, keyword, addFault) {
  if (typeof pat !== 'string') {
    addFault(faultPath, keyword, `${keyLabel} must be a string`, { invalid: true });
  }
}

function validatePatternReachable(pat, keyLabel, faultPath, keyword, addFault) {
  if (typeof pat !== 'string') return;
  try {
    new RegExp(pat, 'u');
  } catch (err) {
    addFault(faultPath, keyword, `invalid ${keyLabel} regex "${pat}": ${err.message}`, { invalid: true });
  }
}

function isValidTypeValue(t) {
  if (typeof t === 'string') return VALID_TYPES.has(t);
  if (Array.isArray(t) && t.length > 0) {
    const seen = new Set();
    for (const x of t) {
      if (typeof x !== 'string' || !VALID_TYPES.has(x) || seen.has(x)) return false;
      seen.add(x);
    }
    return true;
  }
  return false;
}

function isUniqueStringArray(arr) {
  if (!Array.isArray(arr)) return false;
  const seen = new Set();
  for (const item of arr) {
    if (typeof item !== 'string' || seen.has(item)) return false;
    seen.add(item);
  }
  return true;
}

function resolveRefTargetPath(canonicalRef, anchorInfo) {
  if (canonicalRef === '#') return '';
  if (canonicalRef.startsWith('#/')) return canonicalRef.slice(1);
  if (canonicalRef.startsWith('#')) {
    return anchorInfo.anchors.get(canonicalRef.slice(1))?.path ?? '';
  }
  return '';
}

/**
 * Walk the entire schema tree upfront (including every `$ref` target!) and collect all
 * meta-schema faults and uncovered-keyword reasons in one pass without stopping at the first fault.
 *
 * @param {object|boolean|null|undefined} root
 * @param {{ runtime?: 'bun'|'rust', dialects?: '2020-12'|'mcp' }} [opts]
 * @returns {{ ok: boolean, reasons: string[], uncoveredLabels: string[], invalid: boolean, faults: Array<{ path: string, keyword: string, message: string, invalid: boolean, label: string|null }> }}
 */
export function inspectSchema(root, { runtime = 'bun', dialects = '2020-12' } = {}) {
  const allowedSchemaUris = dialects === 'mcp' ? MCP_SCHEMA_URIS : DRAFT_2020_12_URIS;
  const reasons = [];
  const seenReasons = new Set();
  const uncoveredLabels = [];
  const seenLabels = new Set();
  const faults = [];
  let invalid = false;

  const addFault = (faultPath, keyword, msg, { invalid: isInvalid = false, label = null } = {}) => {
    if (isInvalid) invalid = true;
    faults.push({ path: faultPath, keyword, message: msg, invalid: isInvalid, label });
    if (!seenReasons.has(msg)) {
      seenReasons.add(msg);
      reasons.push(msg);
    }
    if (!isInvalid && label && !seenLabels.has(label)) {
      seenLabels.add(label);
      uncoveredLabels.push(label);
    }
  };

  if (typeof root === 'boolean') {
    return { ok: true, reasons: [], uncoveredLabels: [], invalid: false, faults: [] };
  }
  if (!isPlainObject(root)) {
    addFault('', 'schema', 'schema root must be an object or boolean', { invalid: true });
    return { ok: false, reasons, uncoveredLabels, invalid, faults };
  }

  const anchorInfo = collectAnchors(root);
  if (!anchorInfo.ok) {
    for (const f of anchorInfo.faults) {
      addFault(f.path, f.keyword, f.message, { invalid: true });
    }
  }

  const visitedShape = new WeakSet();
  const visitedReachable = new WeakSet();

  const walk = (node, isRoot, path, reachable) => {
    if (typeof node === 'boolean') return;
    if (!isPlainObject(node)) {
      addFault(path, 'schema', 'subschema must be an object or boolean', { invalid: true });
      return;
    }
    const doShape = !visitedShape.has(node);
    const doReachable = reachable && !visitedReachable.has(node);
    if (!doShape && !doReachable) return;
    if (doShape) visitedShape.add(node);
    if (doReachable) visitedReachable.add(node);

    if (doShape) {
      if (Object.hasOwn(node, '$schema')) {
        if (typeof node.$schema !== 'string' || !allowedSchemaUris.has(node.$schema)) {
          const msg = dialects === 'mcp'
            ? `its $schema is ${node.$schema}, a dialect the MCP SDK does not take (2020-12, 2019-09, draft-07 or draft-06)`
            : `$schema "${String(node.$schema)}" is not draft 2020-12`;
          addFault(`${path}/$schema`, '$schema', msg, { invalid: true });
        }
      }
      if (Object.hasOwn(node, '$id')) {
        if (typeof node.$id !== 'string' || !ID_FRAGMENT_RE.test(node.$id)) {
          addFault(`${path}/$id`, '$id', `$id must be a string without a non-empty fragment`, { invalid: true });
        }
      }
      if (Object.hasOwn(node, '$vocabulary')) {
        const vocab = node.$vocabulary;
        if (!isPlainObject(vocab)) {
          addFault(`${path}/$vocabulary`, '$vocabulary', '$vocabulary must be an object', { invalid: true });
        } else {
          for (const [vk, vv] of Object.entries(vocab)) {
            if (typeof vv !== 'boolean') {
              addFault(`${path}/$vocabulary/${encodePointerSegment(vk)}`, '$vocabulary', `$vocabulary["${vk}"] must be a boolean`, { invalid: true });
            }
          }
        }
      }
      for (const metaKey of STRING_META_KEYWORDS) {
        if (Object.hasOwn(node, metaKey) && typeof node[metaKey] !== 'string') {
          addFault(`${path}/${metaKey}`, metaKey, `${metaKey} must be a string`, { invalid: true });
        }
      }
      for (const boolKey of BOOLEAN_META_KEYWORDS) {
        if (Object.hasOwn(node, boolKey) && typeof node[boolKey] !== 'boolean') {
          addFault(`${path}/${boolKey}`, boolKey, `${boolKey} must be a boolean`, { invalid: true });
        }
      }
      if (Object.hasOwn(node, 'examples') && !Array.isArray(node.examples)) {
        addFault(`${path}/examples`, 'examples', 'examples must be an array', { invalid: true });
      }
      if (Object.hasOwn(node, 'type') && !isValidTypeValue(node.type)) {
        addFault(`${path}/type`, 'type', `invalid type ${JSON.stringify(node.type)}`, { invalid: true });
      }
      if (Object.hasOwn(node, 'nullable')) {
        if (typeof node.nullable !== 'boolean') {
          addFault(`${path}/nullable`, 'nullable', 'nullable must be a boolean', { invalid: true });
        } else if (!Object.hasOwn(node, 'type')) {
          addFault(`${path}/nullable`, 'nullable', '"nullable" cannot be used without "type"', { invalid: true });
        } else if (node.nullable === false) {
          const ts = Array.isArray(node.type) ? node.type : [node.type];
          if (ts.includes('null')) {
            addFault(`${path}/nullable`, 'nullable', 'type: null contradicts nullable: false', { invalid: true });
          }
        }
      }
      if (Object.hasOwn(node, 'enum') && (!Array.isArray(node.enum) || node.enum.length === 0)) {
        addFault(`${path}/enum`, 'enum', 'enum must be a non-empty array', { invalid: true });
      }
      for (const numKey of ['maximum', 'minimum', 'exclusiveMaximum', 'exclusiveMinimum']) {
        if (Object.hasOwn(node, numKey) && (typeof node[numKey] !== 'number' || !Number.isFinite(node[numKey]))) {
          addFault(`${path}/${numKey}`, numKey, `${numKey} must be a finite number`, { invalid: true });
        }
      }
      if (Object.hasOwn(node, 'multipleOf')) {
        if (typeof node.multipleOf !== 'number' || !Number.isFinite(node.multipleOf) || node.multipleOf <= 0) {
          addFault(`${path}/multipleOf`, 'multipleOf', 'multipleOf must be a finite positive number', { invalid: true });
        }
      }
      if (Object.hasOwn(node, 'format') && typeof node.format !== 'string') {
        addFault(`${path}/format`, 'format', 'format must be a string', { invalid: true });
      }
      for (const intKey of ['minLength', 'maxLength', 'minItems', 'maxItems', 'minProperties', 'maxProperties', 'minContains', 'maxContains']) {
        if (Object.hasOwn(node, intKey)) {
          const v = node[intKey];
          if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
            addFault(`${path}/${intKey}`, intKey, `${intKey} must be a non-negative integer`, { invalid: true });
          }
        }
      }
      if (Object.hasOwn(node, 'uniqueItems') && typeof node.uniqueItems !== 'boolean') {
        addFault(`${path}/uniqueItems`, 'uniqueItems', 'uniqueItems must be a boolean', { invalid: true });
      }
      if (Object.hasOwn(node, 'pattern')) {
        validatePatternShape(node.pattern, 'pattern', `${path}/pattern`, 'pattern', addFault);
      }
      if (Object.hasOwn(node, 'required') && !isUniqueStringArray(node.required)) {
        addFault(`${path}/required`, 'required', 'required must be an array of unique strings', { invalid: true });
      }
      if (Object.hasOwn(node, 'dependentRequired')) {
        if (!isPlainObject(node.dependentRequired)) {
          addFault(`${path}/dependentRequired`, 'dependentRequired', 'dependentRequired must be an object', { invalid: true });
        } else {
          for (const [k, deps] of Object.entries(node.dependentRequired)) {
            if (!isUniqueStringArray(deps)) {
              addFault(`${path}/dependentRequired/${encodePointerSegment(k)}`, 'dependentRequired', `dependentRequired["${k}"] must be an array of unique strings`, { invalid: true });
            }
          }
        }
      }
    }

    if (doReachable) {
      if (!isRoot && Object.hasOwn(node, '$id') && typeof node.$id === 'string' && ID_FRAGMENT_RE.test(node.$id)) {
        addFault(`${path}/$id`, '$id', 'subschema $id is not supported', { label: 'subschema $id' });
      }
      for (const key of Object.keys(node)) {
        if (UNCOVERED_KEYWORDS.has(key)) {
          if (key === 'id') {
            addFault(`${path}/id`, 'id', `uncovered keyword "id"`, { invalid: true });
          } else {
            addFault(`${path}/${encodePointerSegment(key)}`, key, `uncovered keyword "${key}"`, { label: `"${key}"` });
          }
        }
      }
      if (
        runtime === 'rust' &&
        Object.hasOwn(node, 'multipleOf') &&
        typeof node.multipleOf === 'number' &&
        Number.isFinite(node.multipleOf) &&
        node.multipleOf > 0 &&
        !parseRustMultipleOfDivisor(node.multipleOf)
      ) {
        addFault(`${path}/multipleOf`, 'multipleOf', `multipleOf ${node.multipleOf} divisor exceeds Rust u64 limit`, {
          label: 'multipleOf divisor on Rust',
        });
      }
      if (Object.hasOwn(node, 'pattern')) {
        validatePatternReachable(node.pattern, 'pattern', `${path}/pattern`, 'pattern', addFault);
      }
      if (Object.hasOwn(node, '$ref')) {
        const res = resolveLocalRef(root, node.$ref);
        if (!res.ok) {
          const isExternal = res.reason.startsWith('external or unsupported');
          addFault(`${path}/$ref`, '$ref', res.reason, isExternal ? { label: `external $ref "${node.$ref}"` } : { invalid: true });
        } else {
          // Always inspect the resolved target as reachable (even outside $defs/properties).
          walk(res.target, false, resolveRefTargetPath(res.canonicalRef, anchorInfo), true);
        }
      }
    }

    if (Object.hasOwn(node, 'contentSchema')) {
      walk(node.contentSchema, false, `${path}/contentSchema`, false);
    }
    if (Object.hasOwn(node, 'contains')) {
      walk(node.contains, false, `${path}/contains`, reachable);
    }

    for (const mapKey of ['$defs', 'definitions', 'properties', 'patternProperties']) {
      if (Object.hasOwn(node, mapKey)) {
        const map = node[mapKey];
        const isDefMap = mapKey === '$defs' || mapKey === 'definitions';
        if (!isPlainObject(map)) {
          if (doShape) {
            addFault(`${path}/${mapKey}`, mapKey, `${mapKey} must be an object`, { invalid: true });
          }
          continue;
        }
        for (const [k, sub] of Object.entries(map)) {
          const entryPath = `${path}/${mapKey}/${encodePointerSegment(k)}`;
          if (mapKey === 'patternProperties' && doReachable) {
            validatePatternReachable(k, `patternProperties["${k}"]`, entryPath, 'patternProperties', addFault);
          }
          walk(sub, false, entryPath, isDefMap ? false : reachable);
        }
      }
    }

    if (Object.hasOwn(node, 'dependentSchemas')) {
      if (!isPlainObject(node.dependentSchemas)) {
        if (doShape) {
          addFault(`${path}/dependentSchemas`, 'dependentSchemas', 'dependentSchemas must be an object', { invalid: true });
        }
      } else {
        for (const [k, sub] of Object.entries(node.dependentSchemas)) {
          walk(sub, false, `${path}/dependentSchemas/${encodePointerSegment(k)}`, reachable);
        }
      }
    }

    if (Object.hasOwn(node, 'dependencies')) {
      if (!isPlainObject(node.dependencies)) {
        if (doShape) {
          addFault(`${path}/dependencies`, 'dependencies', 'dependencies must be an object', { invalid: true });
        }
      } else {
        for (const [k, val] of Object.entries(node.dependencies)) {
          const depPath = `${path}/dependencies/${encodePointerSegment(k)}`;
          if (Array.isArray(val)) {
            if (doShape && !isUniqueStringArray(val)) {
              addFault(depPath, 'dependencies', `dependencies["${k}"] must be an array of unique strings`, { invalid: true });
            }
          } else {
            walk(val, false, depPath, reachable);
          }
        }
      }
    }

    if (Object.hasOwn(node, 'items')) {
      if (Array.isArray(node.items)) {
        if (doShape) {
          addFault(`${path}/items`, 'items', 'array-form items (draft-07 tuple syntax) is not supported', { invalid: true });
        }
      } else {
        walk(node.items, false, `${path}/items`, reachable);
      }
    }

    for (const arrKey of ['prefixItems', 'allOf', 'anyOf', 'oneOf']) {
      if (Object.hasOwn(node, arrKey)) {
        if (!Array.isArray(node[arrKey]) || node[arrKey].length === 0) {
          if (doShape) {
            addFault(`${path}/${arrKey}`, arrKey, `${arrKey} must be a non-empty array`, { invalid: true });
          }
        } else {
          for (let i = 0; i < node[arrKey].length; i++) {
            walk(node[arrKey][i], false, `${path}/${arrKey}/${i}`, reachable);
          }
        }
      }
    }

    for (const singleKey of ['additionalProperties', 'propertyNames', 'not', 'if', 'then', 'else']) {
      if (Object.hasOwn(node, singleKey)) {
        walk(node[singleKey], false, `${path}/${singleKey}`, reachable);
      }
    }
  };

  walk(root, true, '', true);
  if (runtime === 'rust' && hasUnguardedSameValueCycle(root)) {
    addFault('', '$ref', 'unguarded recursive $ref cycle on Rust', {
      label: 'unguarded recursive "$ref" on Rust',
    });
  }
  return { ok: reasons.length === 0, reasons, uncoveredLabels, invalid, faults };
}
