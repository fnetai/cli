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
  'uniqueItems',
  'defaults',
  'propertyCount',
  'required',
  'additionalPropertiesFalse',
  'additionalPropertiesSchema',
  'properties',
  'patternProperties',
  'dependentRequired',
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
  };
  const state = {
    needsRegex: false,
    formats: new Set(),
  };

  const places = [];
  const refCache = new Map();

  const ctx = {
    helpers,
    state,
    isAlwaysValid,
    compilePlace,
  };

  function compileRef(writtenRef, allowDefaults) {
    const resolved = resolveLocalRef(rootSchema, writtenRef);
    if (!resolved.ok) {
      throw new Error(`Cannot compile $ref "${writtenRef}": ${resolved.reason}`);
    }
    const { target, canonicalRef } = resolved;
    const isRecursive = isFillingRefTarget(rootSchema, target);
    // Match Ajv: when a $ref target contains a $ref or is "#", Ajv compiles a shared function
    // that always fills defaults even when called from inside anyOf/oneOf/not/if.
    const effectiveAllowDefaults = isRecursive ? true : allowDefaults;
    const cacheKey = isRecursive
      ? `rec|${canonicalRef}`
      : `nonrec|${writtenRef}|${allowDefaults ? 1 : 0}`;
    if (refCache.has(cacheKey)) {
      return refCache.get(cacheKey);
    }
    const id = places.length;
    const place = { id, groups: [] };
    places.push(place);
    refCache.set(cacheKey, id);
    const basePath = isRecursive ? '#' : writtenRef;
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
    const types = Object.hasOwn(schema, 'type')
      ? (Array.isArray(schema.type) ? schema.type : [schema.type])
      : [];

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
    const typeErr = types.length > 0 ? typeRule(types, schema.type, schemaPath) : null;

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
      groups.push({ guardType: null, elseTypeError: null, rules: topRules });
    }

    if (hasGroup.number || singleGroupType === 'number') {
      groups.push({
        guardType: 'number',
        elseTypeError: singleGroupType === 'number' ? typeErr : null,
        rules: hasGroup.number ? buildNumberRules(schema, schemaPath, helpers, state) : [],
      });
    }
    if (hasGroup.string || singleGroupType === 'string') {
      groups.push({
        guardType: 'string',
        elseTypeError: singleGroupType === 'string' ? typeErr : null,
        rules: hasGroup.string ? buildStringRules(schema, schemaPath, helpers, state) : [],
      });
    }
    if (hasGroup.array) {
      groups.push({
        guardType: 'array',
        elseTypeError: singleGroupType === 'array' ? typeErr : null,
        rules: buildArrayRules(schema, schemaPath, allowDefaults, ctx),
      });
    }
    if (hasGroup.object) {
      groups.push({
        guardType: 'object',
        elseTypeError: singleGroupType === 'object' ? typeErr : null,
        rules: buildObjectRules(schema, schemaPath, allowDefaults, ctx),
      });
    }

    return groups;
  }

  const rootPlaceId = compilePlace(rootSchema, '#', true);

  return {
    schema: rootSchema,
    rootPlaceId,
    places,
    helpers,
    formats: [...state.formats].sort(),
    needsRegex: state.needsRegex,
  };
}
