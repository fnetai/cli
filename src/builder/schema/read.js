import { resolveLocalRef, isFillingRefTarget } from './refs.js';

export const VALID_TYPES = new Set([
  'string', 'number', 'integer', 'boolean', 'null', 'array', 'object',
]);

export const KNOWN_KEYWORDS = new Set([
  'type', 'enum', 'const',
  'maximum', 'minimum', 'exclusiveMaximum', 'exclusiveMinimum', 'multipleOf',
  'maxLength', 'minLength', 'pattern', 'format',
  'maxItems', 'minItems', 'uniqueItems', 'prefixItems', 'items',
  'maxProperties', 'minProperties', 'required', 'additionalProperties',
  'properties', 'patternProperties', 'dependentRequired',
  'allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else', '$ref',
]);

export const UNCOVERED_KEYWORDS = new Set([
  '$dynamicRef', '$dynamicAnchor', '$anchor', '$recursiveRef', '$recursiveAnchor',
  '$async',
  'contains', 'minContains', 'maxContains',
  'propertyNames', 'dependentSchemas', 'dependencies',
  'unevaluatedItems', 'unevaluatedProperties',
  'nullable', 'discriminator',
  'formatMinimum', 'formatMaximum', 'formatExclusiveMinimum', 'formatExclusiveMaximum',
  'id',
]);

const DRAFT_2020_12_URIS = new Set([
  'http://json-schema.org/draft/2020-12/schema',
  'http://json-schema.org/draft/2020-12/schema#',
  'https://json-schema.org/draft/2020-12/schema',
  'https://json-schema.org/draft/2020-12/schema#',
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

function hasActiveIf(node) {
  return (
    (Object.hasOwn(node, 'then') && !isAlwaysValid(node.then)) ||
    (Object.hasOwn(node, 'else') && !isAlwaysValid(node.else))
  );
}

function hasDefaultInReach(root, startNode) {
  const visitedFill = new WeakSet();
  const visitedNoFill = new WeakSet();

  const search = (node, canFill) => {
    if (!isPlainObject(node)) return false;
    const seen = canFill ? visitedFill : visitedNoFill;
    if (seen.has(node)) return false;
    seen.add(node);

    if (canFill && Object.hasOwn(node, 'properties') && isPlainObject(node.properties)) {
      for (const sub of Object.values(node.properties)) {
        if (isPlainObject(sub) && Object.hasOwn(sub, 'default') && sub.default !== undefined) {
          return true;
        }
      }
    }

    if (Object.hasOwn(node, '$ref')) {
      const res = resolveLocalRef(root, node.$ref);
      if (res.ok) {
        const nextCanFill = isFillingRefTarget(root, res.target) ? true : canFill;
        if (search(res.target, nextCanFill)) return true;
      }
    }

    for (const mapKey of ['properties', 'patternProperties']) {
      if (Object.hasOwn(node, mapKey) && isPlainObject(node[mapKey])) {
        for (const sub of Object.values(node[mapKey])) {
          if (search(sub, canFill)) return true;
        }
      }
    }

    if (Object.hasOwn(node, 'additionalProperties') && search(node.additionalProperties, canFill)) {
      return true;
    }
    if (Object.hasOwn(node, 'items') && !Array.isArray(node.items) && search(node.items, canFill)) {
      return true;
    }
    if (Object.hasOwn(node, 'prefixItems') && Array.isArray(node.prefixItems)) {
      for (const sub of node.prefixItems) {
        if (search(sub, canFill)) return true;
      }
    }
    if (Object.hasOwn(node, 'allOf') && Array.isArray(node.allOf)) {
      for (const sub of node.allOf) {
        if (search(sub, canFill)) return true;
      }
    }
    for (const clauseKey of ['then', 'else']) {
      if (Object.hasOwn(node, clauseKey) && search(node[clauseKey], canFill)) {
        return true;
      }
    }
    for (const noFillArrKey of ['anyOf', 'oneOf']) {
      if (Object.hasOwn(node, noFillArrKey) && Array.isArray(node[noFillArrKey])) {
        for (const sub of node[noFillArrKey]) {
          if (search(sub, false)) return true;
        }
      }
    }
    if (Object.hasOwn(node, 'not') && search(node.not, false)) {
      return true;
    }
    if (Object.hasOwn(node, 'if') && hasActiveIf(node) && search(node.if, false)) {
      return true;
    }

    return false;
  };

  return search(startNode, true);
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

function validatePattern(pat, keyLabel, runtime, addReason) {
  if (typeof pat !== 'string') {
    addReason(`${keyLabel} must be a string`, { invalid: true });
    return;
  }
  try {
    new RegExp(pat, 'u');
  } catch (err) {
    addReason(`invalid ${keyLabel} regex "${pat}": ${err.message}`, { invalid: true });
    return;
  }
  if (runtime === 'rust' && hasUnsupportedRustRegex(pat)) {
    addReason(`${keyLabel} "${pat}" uses lookaround or backreference unsupported on Rust`, {
      label: `pattern "${pat}" on Rust`,
    });
  }
}

function isValidTypeValue(t) {
  if (typeof t === 'string') return VALID_TYPES.has(t);
  if (Array.isArray(t) && t.length > 0) {
    return t.every((x) => typeof x === 'string' && VALID_TYPES.has(x));
  }
  return false;
}

/**
 * Walk the entire schema tree upfront (including every `$ref` target!) and collect all reasons
 * a schema cannot use the own validator.
 *
 * @param {object|boolean|null|undefined} root
 * @param {{ runtime?: 'bun'|'rust' }} [opts]
 * @returns {{ ok: boolean, reasons: string[], uncoveredLabels: string[], invalid: boolean }}
 */
export function inspectSchema(root, { runtime = 'bun' } = {}) {
  const reasons = [];
  const seenReasons = new Set();
  const uncoveredLabels = [];
  const seenLabels = new Set();
  let invalid = false;

  const addReason = (msg, { invalid: isInvalid = false, label = null } = {}) => {
    if (isInvalid) invalid = true;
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
    return { ok: true, reasons: [], uncoveredLabels: [], invalid: false };
  }
  if (!isPlainObject(root)) {
    addReason('schema root must be an object or boolean', { invalid: true });
    return { ok: false, reasons, uncoveredLabels, invalid };
  }

  const visitedNormal = new WeakSet();
  const visitedIfNot = new WeakSet();

  const walk = (node, isRoot, inIfOrNot = false) => {
    if (typeof node === 'boolean') return;
    if (!isPlainObject(node)) {
      addReason('subschema must be an object or boolean', { invalid: true });
      return;
    }
    const visited = inIfOrNot ? visitedIfNot : visitedNormal;
    if (visited.has(node)) return;
    visited.add(node);

    if (Object.hasOwn(node, '$schema')) {
      if (typeof node.$schema !== 'string' || !DRAFT_2020_12_URIS.has(node.$schema)) {
        addReason(`$schema "${String(node.$schema)}" is not draft 2020-12`, { invalid: true });
      }
    }
    if (!isRoot && Object.hasOwn(node, '$id')) {
      addReason('subschema $id is not supported', { label: 'subschema $id' });
    }

    for (const key of Object.keys(node)) {
      if (UNCOVERED_KEYWORDS.has(key)) {
        if (key === 'id') {
          addReason(`uncovered keyword "id"`, { invalid: true });
        } else {
          addReason(`uncovered keyword "${key}"`, { label: `"${key}"` });
        }
      }
    }

    if (Object.hasOwn(node, 'type') && !isValidTypeValue(node.type)) {
      addReason(`invalid type ${JSON.stringify(node.type)}`, { invalid: true });
    }
    if (Object.hasOwn(node, 'enum') && (!Array.isArray(node.enum) || node.enum.length === 0)) {
      addReason('enum must be a non-empty array', { invalid: true });
    }

    for (const numKey of ['maximum', 'minimum', 'exclusiveMaximum', 'exclusiveMinimum']) {
      if (Object.hasOwn(node, numKey) && (typeof node[numKey] !== 'number' || !Number.isFinite(node[numKey]))) {
        addReason(`${numKey} must be a finite number`, { invalid: true });
      }
    }
    if (Object.hasOwn(node, 'multipleOf')) {
      if (typeof node.multipleOf !== 'number' || !Number.isFinite(node.multipleOf) || node.multipleOf <= 0) {
        addReason('multipleOf must be a finite positive number', { invalid: true });
      }
    }
    for (const nonNegKey of ['minLength', 'maxLength', 'minItems', 'maxItems', 'minProperties', 'maxProperties']) {
      if (Object.hasOwn(node, nonNegKey)) {
        const v = node[nonNegKey];
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
          addReason(`${nonNegKey} must be a finite non-negative number`, { invalid: true });
        }
      }
    }
    if (Object.hasOwn(node, 'uniqueItems') && typeof node.uniqueItems !== 'boolean') {
      addReason('uniqueItems must be a boolean', { invalid: true });
    }
    if (Object.hasOwn(node, 'pattern')) {
      validatePattern(node.pattern, 'pattern', runtime, addReason);
    }
    if (Object.hasOwn(node, '$ref')) {
      const res = resolveLocalRef(root, node.$ref);
      if (!res.ok) {
        const isExternal = res.reason.startsWith('external or unsupported');
        addReason(res.reason, isExternal ? { label: `external $ref "${node.$ref}"` } : { invalid: true });
      } else {
        if (inIfOrNot && isFillingRefTarget(root, res.target) && hasDefaultInReach(root, res.target)) {
          addReason('filling $ref with defaults inside if or not', {
            label: 'a "$ref" with defaults inside "if" or "not"',
          });
        }
        // Always inspect the resolved target (even outside $defs/properties, e.g. #/components/X).
        walk(res.target, false, inIfOrNot);
      }
    }

    for (const mapKey of ['$defs', 'definitions', 'properties', 'patternProperties']) {
      if (Object.hasOwn(node, mapKey)) {
        const map = node[mapKey];
        if (!isPlainObject(map)) {
          if (mapKey === 'properties' || mapKey === 'patternProperties') {
            addReason(`${mapKey} must be an object`, { invalid: true });
          }
          continue;
        }
        const childInIfOrNot = mapKey === '$defs' || mapKey === 'definitions' ? false : inIfOrNot;
        for (const [k, sub] of Object.entries(map)) {
          if (mapKey === 'patternProperties') {
            validatePattern(k, `patternProperties["${k}"]`, runtime, addReason);
          }
          walk(sub, false, childInIfOrNot);
        }
      }
    }

    if (Object.hasOwn(node, 'dependentRequired')) {
      if (!isPlainObject(node.dependentRequired)) {
        addReason('dependentRequired must be an object', { invalid: true });
      } else {
        for (const [k, deps] of Object.entries(node.dependentRequired)) {
          if (!Array.isArray(deps) || !deps.every((d) => typeof d === 'string')) {
            addReason(`dependentRequired["${k}"] must be an array of strings`, { invalid: true });
          }
        }
      }
    }

    if (Object.hasOwn(node, 'required')) {
      if (!Array.isArray(node.required) || !node.required.every((r) => typeof r === 'string')) {
        addReason('required must be an array of strings', { invalid: true });
      }
    }

    if (Object.hasOwn(node, 'items')) {
      if (Array.isArray(node.items)) {
        addReason('array-form items (draft-07 tuple syntax) is not supported', { invalid: true });
      } else {
        walk(node.items, false, inIfOrNot);
      }
    }

    for (const arrKey of ['prefixItems', 'allOf', 'anyOf', 'oneOf']) {
      if (Object.hasOwn(node, arrKey)) {
        if (!Array.isArray(node[arrKey])) {
          addReason(`${arrKey} must be an array`, { invalid: true });
        } else {
          for (const sub of node[arrKey]) walk(sub, false, inIfOrNot);
        }
      }
    }

    if (Object.hasOwn(node, 'additionalProperties')) {
      walk(node.additionalProperties, false, inIfOrNot);
    }
    if (Object.hasOwn(node, 'not')) {
      walk(node.not, false, true);
    }
    if (Object.hasOwn(node, 'if')) {
      walk(node.if, false, inIfOrNot || hasActiveIf(node));
    }
    for (const clauseKey of ['then', 'else']) {
      if (Object.hasOwn(node, clauseKey)) {
        walk(node[clauseKey], false, inIfOrNot);
      }
    }
  };

  walk(root, true, false);
  return { ok: reasons.length === 0, reasons, uncoveredLabels, invalid };
}
