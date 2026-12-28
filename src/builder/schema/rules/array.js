/**
 * Array schema rule builders in exact Ajv error order.
 * Pure data, zero code text.
 */

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function hasArrayRules(schema) {
  return (
    Object.hasOwn(schema, 'maxItems') ||
    Object.hasOwn(schema, 'minItems') ||
    Object.hasOwn(schema, 'uniqueItems') ||
    Object.hasOwn(schema, 'prefixItems') ||
    Object.hasOwn(schema, 'items') ||
    Object.hasOwn(schema, 'contains')
  );
}

export function buildArrayRules(schema, schemaPath, allowDefaults, ctx) {
  const rules = [];
  if (Object.hasOwn(schema, 'maxItems')) {
    const limit = schema.maxItems;
    rules.push({
      kind: 'arrayLength',
      keyword: 'maxItems',
      failOp: '>',
      limit,
      schemaPath: `${schemaPath}/maxItems`,
      params: { limit },
      message: `must NOT have more than ${limit} items`,
    });
  }
  if (Object.hasOwn(schema, 'minItems')) {
    const limit = schema.minItems;
    rules.push({
      kind: 'arrayLength',
      keyword: 'minItems',
      failOp: '<',
      limit,
      schemaPath: `${schemaPath}/minItems`,
      params: { limit },
      message: `must NOT have fewer than ${limit} items`,
    });
  }

  const hasPrefix = Object.hasOwn(schema, 'prefixItems') && Array.isArray(schema.prefixItems);
  const preLen = hasPrefix ? schema.prefixItems.length : 0;
  if (hasPrefix) {
    const items = [];
    for (let i = 0; i < schema.prefixItems.length; i++) {
      const sub = schema.prefixItems[i];
      if (ctx.isAlwaysValid(sub)) continue;
      const placeId = ctx.compilePlace(sub, `${schemaPath}/prefixItems/${i}`, allowDefaults);
      items.push({ index: i, placeId });
    }
    if (items.length > 0) {
      rules.push({ kind: 'prefixItems', items });
    }
  }

  if (Object.hasOwn(schema, 'items') && !ctx.isAlwaysValid(schema.items)) {
    if (schema.items === false && hasPrefix) {
      rules.push({
        kind: 'itemsMax',
        keyword: 'items',
        limit: preLen,
        schemaPath: `${schemaPath}/items`,
        params: { limit: preLen },
        message: `must NOT have more than ${preLen} items`,
      });
    } else {
      const placeId = ctx.compilePlace(schema.items, `${schemaPath}/items`, allowDefaults);
      rules.push({ kind: 'items', startIndex: preLen, placeId });
    }
  }

  if (Object.hasOwn(schema, 'contains')) {
    const minContains = Object.hasOwn(schema, 'minContains') ? schema.minContains : 1;
    const maxContains = Object.hasOwn(schema, 'maxContains') ? schema.maxContains : null;
    if (minContains > 0 || maxContains !== null) {
      const impossible = maxContains !== null && minContains > maxContains;
      const placeId = impossible ? null : ctx.compileQueryPlace(schema.contains, `${schemaPath}/contains`);
      rules.push({
        kind: 'contains',
        keyword: 'contains',
        placeId,
        impossible,
        minContains,
        maxContains,
        schemaPath: `${schemaPath}/contains`,
        params: maxContains !== null ? { minContains, maxContains } : { minContains },
        message: maxContains !== null
          ? `must contain at least ${minContains} and no more than ${maxContains} valid item(s)`
          : `must contain at least ${minContains} valid item(s)`,
      });
    }
  }

  if (schema.uniqueItems === true) {
    const itemTypes =
      isPlainObject(schema.items) && Object.hasOwn(schema.items, 'type')
        ? (Array.isArray(schema.items.type) ? schema.items.type : [schema.items.type])
        : [];
    const isScalar = itemTypes.length > 0 && !itemTypes.some((t) => t === 'object' || t === 'array');
    ctx.helpers.duplicate = true;
    ctx.helpers.equal = true;
    rules.push({
      kind: 'uniqueItems',
      keyword: 'uniqueItems',
      uniqueMode: isScalar ? 'scalar' : 'deep',
      scalarTypes: isScalar ? [...itemTypes] : [],
      schemaPath: `${schemaPath}/uniqueItems`,
      params: { i: null, j: null },
      message: 'must NOT have duplicate items',
    });
  }

  return rules;
}
