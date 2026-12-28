import { getFormatInfo } from '../formats.js';

/**
 * Numeric schema rule builders in exact Ajv error order.
 * Pure data, zero code text.
 */

const BOUNDS = [
  ['maximum', '<=', '>'],
  ['minimum', '>=', '<'],
  ['exclusiveMaximum', '<', '>='],
  ['exclusiveMinimum', '>', '<='],
];

export function hasNumberRules(schema) {
  if (
    Object.hasOwn(schema, 'maximum') ||
    Object.hasOwn(schema, 'minimum') ||
    Object.hasOwn(schema, 'exclusiveMaximum') ||
    Object.hasOwn(schema, 'exclusiveMinimum') ||
    Object.hasOwn(schema, 'multipleOf')
  ) {
    return true;
  }
  if (Object.hasOwn(schema, 'format')) {
    const info = getFormatInfo(schema.format);
    return Boolean(info && info.type === 'number' && !info.alwaysValid);
  }
  return false;
}

export function buildNumberRules(schema, schemaPath, helpers, state) {
  const rules = [];
  for (const [keyword, comparison, failOp] of BOUNDS) {
    if (Object.hasOwn(schema, keyword)) {
      const limit = schema[keyword];
      rules.push({
        kind: 'numberBound',
        keyword,
        comparison,
        failOp,
        limit,
        schemaPath: `${schemaPath}/${keyword}`,
        params: { comparison, limit },
        message: `must be ${comparison} ${limit}`,
      });
    }
  }
  if (Object.hasOwn(schema, 'multipleOf')) {
    helpers.multipleOf = true;
    const multipleOf = schema.multipleOf;
    rules.push({
      kind: 'multipleOf',
      keyword: 'multipleOf',
      multipleOf,
      schemaPath: `${schemaPath}/multipleOf`,
      params: { multipleOf },
      message: `must be multiple of ${multipleOf}`,
    });
  }
  if (Object.hasOwn(schema, 'format')) {
    const info = getFormatInfo(schema.format);
    if (info && info.type === 'number' && !info.alwaysValid) {
      helpers.formats = true;
      state.formats.add(schema.format);
      rules.push({
        kind: 'format',
        keyword: 'format',
        format: schema.format,
        valueType: 'number',
        schemaPath: `${schemaPath}/format`,
        params: { format: schema.format },
        message: `must match format "${schema.format}"`,
      });
    }
  }
  return rules;
}
