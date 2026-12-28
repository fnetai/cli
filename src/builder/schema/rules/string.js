import { getFormatInfo } from '../formats.js';

/**
 * String schema rule builders in exact Ajv error order.
 * Pure data, zero code text.
 */

export function hasStringRules(schema) {
  if (
    Object.hasOwn(schema, 'maxLength') ||
    Object.hasOwn(schema, 'minLength') ||
    Object.hasOwn(schema, 'pattern')
  ) {
    return true;
  }
  if (Object.hasOwn(schema, 'format')) {
    const info = getFormatInfo(schema.format);
    return Boolean(info && info.type === 'string' && !info.alwaysValid);
  }
  return false;
}

export function buildStringRules(schema, schemaPath, helpers, state) {
  const rules = [];
  if (Object.hasOwn(schema, 'maxLength')) {
    helpers.textLength = true;
    const limit = schema.maxLength;
    rules.push({
      kind: 'stringLength',
      keyword: 'maxLength',
      failOp: '>',
      limit,
      schemaPath: `${schemaPath}/maxLength`,
      params: { limit },
      message: `must NOT have more than ${limit} characters`,
    });
  }
  if (Object.hasOwn(schema, 'minLength')) {
    helpers.textLength = true;
    const limit = schema.minLength;
    rules.push({
      kind: 'stringLength',
      keyword: 'minLength',
      failOp: '<',
      limit,
      schemaPath: `${schemaPath}/minLength`,
      params: { limit },
      message: `must NOT have fewer than ${limit} characters`,
    });
  }
  if (Object.hasOwn(schema, 'pattern')) {
    state.needsRegex = true;
    const pattern = schema.pattern;
    rules.push({
      kind: 'pattern',
      keyword: 'pattern',
      pattern,
      schemaPath: `${schemaPath}/pattern`,
      params: { pattern },
      message: `must match pattern "${pattern}"`,
    });
  }
  if (Object.hasOwn(schema, 'format')) {
    const info = getFormatInfo(schema.format);
    if (info && info.type === 'string' && !info.alwaysValid) {
      helpers.formats = true;
      if (info.needsRegex) state.needsRegex = true;
      state.formats.add(schema.format);
      rules.push({
        kind: 'format',
        keyword: 'format',
        format: schema.format,
        valueType: 'string',
        schemaPath: `${schemaPath}/format`,
        params: { format: schema.format },
        message: `must match format "${schema.format}"`,
      });
    }
  }
  return rules;
}
