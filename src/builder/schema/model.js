import { resolveLocalRef, isFillingRefTarget } from './refs.js';
import { KNOWN_KEYWORDS, isAlwaysValid } from './read.js';
import { falseSchemaRule, typeRule, constRule, enumRule } from './rules/scalar.js';
import { hasNumberRules, buildNumberRules } from './rules/number.js';
import { hasStringRules, buildStringRules } from './rules/string.js';
import { hasArrayRules, buildArrayRules } from './rules/array.js';
import { hasObjectRules, buildObjectRules } from './rules/object.js';
import { buildCombinatorRules } from './rules/combinators.js';

/**
 * Authoritative list of rule kinds emitted by the schema model.
 */
export const RULE_KINDS = Object.freeze([
  'falseSchema',
  'type',
  'ref',
  'const',
  'enum',
  'not',
  'anyOf',
  'oneOf',
  'allOf',
  'ifThenElse',
  'numberBound',
  'multipleOf',
  'stringLength',
  'pattern',
  'format',
  'arrayLength',
  'prefixItems',
  'itemsMax',
  'items',
  'contains',
  'uniqueItems',
  'defaults',
  'propertyCount',
  'required',
  'propertyNames',
  'additionalPropertiesFalse',
  'additionalPropertiesSchema',
  'properties',
  'patternProperties',
  'dependentRequired',
  'dependentSchemas',
]);

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Build a flat, language-neutral validation model from a JSON Schema 2020-12 schema.
 *
 * Every nested subschema and `$ref` target becomes an entry in `places`.
 * Zero code text is produced here; runtime schema-views lower values, literals, and names.
 *
 * @param {object|boolean} rootSchema
 */
export function buildSchemaModel(rootSchema) {
  const helpers = {
    isObject: false,
    textLength: false,
    equal: false,
    duplicate: false,
    anyOf: false,
    oneOf: false,
    escapePointer: false,
    multipleOf: false,
    extraKeys: false,
    formats: false,
    memo: false,
  };
  const state = {
    needsRegex: false,
    formats: new Set(),
  };

  const places = [];
  const refCache = new Map();
  let queryDepth = 0;

  const ctx = {
    helpers,
    state,
    isAlwaysValid,
    compilePlace,
    compileQueryPlace,
  };

  function compileRef(writtenRef, allowDefaults) {
    const resolved = resolveLocalRef(rootSchema, writtenRef);
    if (!resolved.ok) {
      throw new Error(`Cannot compile $ref "${writtenRef}": ${resolved.reason}`);
    }
    const { target, canonicalRef } = resolved;
    const isRecursive = isFillingRefTarget(rootSchema, target);
    // Inside `if` or `not`, never fill defaults even for recursive/filling `$ref` targets:
    // these keywords only ask a question and must not mutate input (intentional departure vs Ajv).
    // Outside `if`/`not`, keep Ajv's rule where a `$ref` target containing `$ref` or `#` fills defaults.
    const noDefaults = queryDepth > 0;
    const effectiveAllowDefaults = noDefaults ? false : (isRecursive ? true : allowDefaults);
    const cacheKey = isRecursive
      ? `rec|${canonicalRef}|${noDefaults ? 'q' : 'f'}`
      : `nonrec|${writtenRef}|${effectiveAllowDefaults ? 1 : 0}`;
    if (refCache.has(cacheKey)) {
      return refCache.get(cacheKey);
    }
    const id = places.length;
    const place = { id, groups: [] };
    places.push(place);
    refCache.set(cacheKey, id);
    const basePath = isRecursive ? '#' : canonicalRef;
    place.groups = compileGroups(target, basePath, effectiveAllowDefaults);
    return id;
  }

  function compilePlace(subSchema, schemaPath, allowDefaults) {
    const id = places.length;
    const place = { id, groups: [] };
    places.push(place);
    place.groups = compileGroups(subSchema, schemaPath, allowDefaults);
    return id;
  }

  function compileQueryPlace(subSchema, schemaPath) {
    queryDepth++;
    try {
      return compilePlace(subSchema, schemaPath, false);
    } finally {
      queryDepth--;
    }
  }

  function compileGroups(node, schemaPath, allowDefaults) {
    if (node === true) return [];
    if (node === false) {
      return [{ guardType: null, elseTypeError: null, rules: [falseSchemaRule(schemaPath)] }];
    }

    const schema = node;
    const hasRef = Object.hasOwn(schema, '$ref');
    if (hasRef && !Object.keys(schema).some((k) => k !== '$ref' && KNOWN_KEYWORDS.has(k))) {
      const placeId = compileRef(schema.$ref, allowDefaults);
      return [{ guardType: null, elseTypeError: null, rules: [{ kind: 'ref', placeId }] }];
    }

    const groups = [];
    const isNullable = schema.nullable === true;
    const rawTypes = Object.hasOwn(schema, 'type')
      ? (Array.isArray(schema.type) ? schema.type : [schema.type])
      : [];
    const types = isNullable && Array.isArray(schema.type) && !rawTypes.includes('null')
      ? [...rawTypes, 'null']
      : rawTypes;
    const typeParam = isNullable && Array.isArray(schema.type) ? types : schema.type;

    const hasGroup = {
      number: hasNumberRules(schema),
      string: hasStringRules(schema),
      array: hasArrayRules(schema),
      object: hasObjectRules(schema),
    };

    // Match Ajv: a single type in {number, string, array, object} with rules for that exact type
    // (or ANY `format` keyword when the type is `number` or `string`) places its type error as
    // the `else` branch of that type's guard (NOT before const/enum/refs).
    // `integer` stays at top level before the `number` group.
    const hasFormat = Object.hasOwn(schema, 'format');
    const inGroup = (g) => hasGroup[g] || ((g === 'string' || g === 'number') && hasFormat);
    const singleGroupType = types.length === 1 && Object.hasOwn(hasGroup, types[0]) && inGroup(types[0])
      ? types[0]
      : null;
    const typeErr = types.length > 0 ? typeRule(types, typeParam, schemaPath, isNullable) : null;
    const elseSkipNull = Boolean(singleGroupType && isNullable);

    if (types.includes('object') || hasGroup.object) {
      helpers.isObject = true;
    }

    const topRules = [];
    if (types.length > 0 && !singleGroupType) {
      topRules.push(typeErr);
    }
    if (hasRef) {
      const placeId = compileRef(schema.$ref, allowDefaults);
      topRules.push({ kind: 'ref', placeId });
    }
    if (Object.hasOwn(schema, 'const')) {
      const rule = constRule(schema.const, schemaPath);
      if (rule.isComplex) helpers.equal = true;
      topRules.push(rule);
    }
    if (Object.hasOwn(schema, 'enum')) {
      const rule = enumRule(schema.enum, schemaPath);
      if (rule.hasComplex) helpers.equal = true;
      topRules.push(rule);
    }
    const combinators = buildCombinatorRules(schema, schemaPath, allowDefaults, ctx);
    for (const r of combinators) topRules.push(r);

    if (topRules.length > 0) {
      groups.push({ guardType: null, elseTypeError: null, elseSkipNull: false, rules: topRules });
    }

    if (hasGroup.number || singleGroupType === 'number') {
      groups.push({
        guardType: 'number',
        elseTypeError: singleGroupType === 'number' ? typeErr : null,
        elseSkipNull: singleGroupType === 'number' ? elseSkipNull : false,
        rules: hasGroup.number ? buildNumberRules(schema, schemaPath, helpers, state) : [],
      });
    }
    if (hasGroup.string || singleGroupType === 'string') {
      groups.push({
        guardType: 'string',
        elseTypeError: singleGroupType === 'string' ? typeErr : null,
        elseSkipNull: singleGroupType === 'string' ? elseSkipNull : false,
        rules: hasGroup.string ? buildStringRules(schema, schemaPath, helpers, state) : [],
      });
    }
    if (hasGroup.array) {
      groups.push({
        guardType: 'array',
        elseTypeError: singleGroupType === 'array' ? typeErr : null,
        elseSkipNull: singleGroupType === 'array' ? elseSkipNull : false,
        rules: buildArrayRules(schema, schemaPath, allowDefaults, ctx),
      });
    }
    if (hasGroup.object) {
      groups.push({
        guardType: 'object',
        elseTypeError: singleGroupType === 'object' ? typeErr : null,
        elseSkipNull: singleGroupType === 'object' ? elseSkipNull : false,
        rules: buildObjectRules(schema, schemaPath, allowDefaults, ctx),
      });
    }

    return groups;
  }

  const rootPlaceId = compilePlace(rootSchema, '#', true);
  helpers.memo = markMemoPlaces(places);

  return {
    schema: rootSchema,
    rootPlaceId,
    places,
    helpers,
    formats: [...state.formats].sort(),
    needsRegex: state.needsRegex,
  };
}

function placeEdges(place) {
  const same = [];
  const child = [];
  for (const group of place.groups) {
    for (const rule of group.rules) {
      switch (rule.kind) {
        case 'ref':
          same.push(rule.placeId);
          break;
        case 'not':
          if (rule.placeId !== null) same.push(rule.placeId);
          break;
        case 'allOf':
        case 'anyOf':
        case 'oneOf':
          for (const id of rule.branchPlaceIds) same.push(id);
          break;
        case 'ifThenElse':
          same.push(rule.ifPlaceId);
          if (rule.thenPlaceId !== null) same.push(rule.thenPlaceId);
          if (rule.elsePlaceId !== null) same.push(rule.elsePlaceId);
          break;
        case 'dependentSchemas':
          for (const it of rule.items) same.push(it.placeId);
          break;
        case 'properties':
          for (const it of rule.items) child.push({ label: `prop:${it.key}`, placeId: it.placeId });
          break;
        case 'patternProperties':
          for (const it of rule.items) child.push({ label: 'anyProp', placeId: it.placeId });
          break;
        case 'propertyNames':
          child.push({ label: 'propName', placeId: rule.placeId });
          break;
        case 'additionalPropertiesSchema':
          child.push({ label: 'anyProp', placeId: rule.placeId });
          break;
        case 'prefixItems':
          for (const it of rule.items) child.push({ label: `idx:${it.index}`, placeId: it.placeId });
          break;
        case 'items':
        case 'contains':
          child.push({ label: 'anyItem', placeId: rule.placeId });
          break;
        default:
          break;
      }
    }
  }
  return { same, child };
}

function stepsOverlap(a, b) {
  if (a === b) return true;
  if (a === 'anyProp' && b.startsWith('prop:')) return true;
  if (b === 'anyProp' && a.startsWith('prop:')) return true;
  if (a === 'anyItem' && b.startsWith('idx:')) return true;
  if (b === 'anyItem' && a.startsWith('idx:')) return true;
  return false;
}

/**
 * Mark `$ref` target places that lie on a cycle and can be reached from more than one branch
 * of the same value so runtimes memoize `(place, value) -> errors` guarded by a defaults counter.
 */
function markMemoPlaces(places) {
  const refTargets = new Set();
  const edges = places.map((place) => {
    for (const group of place.groups) {
      for (const rule of group.rules) {
        if (rule.kind === 'ref') refTargets.add(rule.placeId);
      }
    }
    return placeEdges(place);
  });

  if (refTargets.size === 0) {
    for (const place of places) place.memo = false;
    return false;
  }

  const cycleTargets = new Set();
  for (const start of refTargets) {
    const stack = [...edges[start].same, ...edges[start].child.map((c) => c.placeId)];
    const seen = new Set();
    let cyclic = false;
    while (stack.length > 0) {
      const cur = stack.pop();
      if (cur === start) {
        cyclic = true;
        break;
      }
      if (seen.has(cur)) continue;
      seen.add(cur);
      const e = edges[cur];
      for (const next of e.same) stack.push(next);
      for (const next of e.child) stack.push(next.placeId);
    }
    if (cyclic) cycleTargets.add(start);
  }

  if (cycleTargets.size === 0) {
    for (const place of places) place.memo = false;
    return false;
  }

  const collectUnderLabel = (startId, label, out) => {
    const stack = [startId];
    const seen = new Set();
    while (stack.length > 0) {
      const cur = stack.pop();
      if (seen.has(cur)) continue;
      seen.add(cur);
      if (cycleTargets.has(cur)) {
        let s = out.get(cur);
        if (!s) { s = new Set(); out.set(cur, s); }
        s.add(label);
      }
      const e = edges[cur];
      for (const next of e.same) stack.push(next);
      for (const next of e.child) stack.push(next.placeId);
    }
  };

  const collectBranchReach = (branchStart) => {
    const out = new Map();
    const stack = [branchStart];
    const seen = new Set();
    while (stack.length > 0) {
      const cur = stack.pop();
      if (seen.has(cur)) continue;
      seen.add(cur);
      if (cycleTargets.has(cur)) {
        let s = out.get(cur);
        if (!s) { s = new Set(); out.set(cur, s); }
        s.add('same');
      }
      const e = edges[cur];
      for (const next of e.same) stack.push(next);
      for (const next of e.child) collectUnderLabel(next.placeId, next.label, out);
    }
    return out;
  };

  const memoSet = new Set();
  const isDisjointPair = (tagA, tagB) =>
    (tagA === 'addlProp' && tagB === 'propOrPat') ||
    (tagB === 'addlProp' && tagA === 'propOrPat') ||
    (tagA === 'items' && tagB === 'prefixItem') ||
    (tagB === 'items' && tagA === 'prefixItem');

  for (const place of places) {
    // Collect every way out of this place into one list over all groups and rules.
    const ways = [];
    for (const group of place.groups) {
      for (const rule of group.rules) {
        switch (rule.kind) {
          case 'ref':
            ways.push({ tag: 'same', reach: collectBranchReach(rule.placeId) });
            break;
          case 'not':
            if (rule.placeId !== null) ways.push({ tag: 'same', reach: collectBranchReach(rule.placeId) });
            break;
          case 'allOf':
          case 'anyOf':
          case 'oneOf':
            for (const id of rule.branchPlaceIds) {
              ways.push({ tag: 'same', reach: collectBranchReach(id) });
            }
            break;
          case 'ifThenElse':
            ways.push({ tag: 'same', reach: collectBranchReach(rule.ifPlaceId) });
            if (rule.thenPlaceId !== null) ways.push({ tag: 'same', reach: collectBranchReach(rule.thenPlaceId) });
            if (rule.elsePlaceId !== null) ways.push({ tag: 'same', reach: collectBranchReach(rule.elsePlaceId) });
            break;
          case 'dependentSchemas':
            for (const it of rule.items) {
              ways.push({ tag: 'same', reach: collectBranchReach(it.placeId) });
            }
            break;
          case 'properties':
            for (const it of rule.items) {
              const reach = new Map();
              collectUnderLabel(it.placeId, `prop:${it.key}`, reach);
              if (reach.size > 0) ways.push({ tag: 'propOrPat', reach });
            }
            break;
          case 'patternProperties':
            for (const it of rule.items) {
              const reach = new Map();
              collectUnderLabel(it.placeId, 'anyProp', reach);
              if (reach.size > 0) ways.push({ tag: 'propOrPat', reach });
            }
            break;
          case 'propertyNames': {
            const reach = new Map();
            collectUnderLabel(rule.placeId, 'propName', reach);
            if (reach.size > 0) ways.push({ tag: 'propName', reach });
            break;
          }
          case 'additionalPropertiesSchema': {
            const reach = new Map();
            collectUnderLabel(rule.placeId, 'anyProp', reach);
            if (reach.size > 0) ways.push({ tag: 'addlProp', reach });
            break;
          }
          case 'prefixItems':
            for (const it of rule.items) {
              const reach = new Map();
              collectUnderLabel(it.placeId, `idx:${it.index}`, reach);
              if (reach.size > 0) ways.push({ tag: 'prefixItem', reach });
            }
            break;
          case 'items': {
            const reach = new Map();
            collectUnderLabel(rule.placeId, 'anyItem', reach);
            if (reach.size > 0) ways.push({ tag: 'items', reach });
            break;
          }
          case 'contains': {
            const reach = new Map();
            collectUnderLabel(rule.placeId, 'anyItem', reach);
            if (reach.size > 0) ways.push({ tag: 'contains', reach });
            break;
          }
          default:
            break;
        }
      }
    }
    for (let i = 0; i < ways.length; i++) {
      for (let j = i + 1; j < ways.length; j++) {
        if (isDisjointPair(ways[i].tag, ways[j].tag)) continue;
        for (const [target, labelsA] of ways[i].reach) {
          if (memoSet.has(target)) continue;
          const labelsB = ways[j].reach.get(target);
          if (!labelsB) continue;
          outer: for (const la of labelsA) {
            for (const lb of labelsB) {
              if (stepsOverlap(la, lb)) {
                memoSet.add(target);
                break outer;
              }
            }
          }
        }
      }
    }
  }

  for (const place of places) {
    place.memo = memoSet.has(place.id);
  }
  return memoSet.size > 0;
}
