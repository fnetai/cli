/**
 * Scalar/universal schema rule builders (plain data, zero code text).
 */

export function isComplexValue(value) {
  return value !== null && typeof value === 'object';
}

export function falseSchemaRule(schemaPath) {
  return {
    kind: 'falseSchema',
    schemaPath: `${schemaPath}/false schema`,
    keyword: 'false schema',
    params: {},
    message: 'boolean schema is false',
  };
}

export function typeRule(types, typeParam, schemaPath, allowNull = false) {
  const normalized = Array.isArray(typeParam) ? [...typeParam] : typeParam;
  const testTypes = allowNull && !types.includes('null') ? [...types, 'null'] : [...types];
  return {
    kind: 'type',
    types: [...types],
    testTypes,
    typeParam: normalized,
    schemaPath: `${schemaPath}/type`,
    keyword: 'type',
    params: { type: normalized },
    message: `must be ${types.join(',')}`,
  };
}

export function constRule(value, schemaPath) {
  return {
    kind: 'const',
    value,
    isComplex: isComplexValue(value),
    schemaPath: `${schemaPath}/const`,
    keyword: 'const',
    params: { allowedValue: value },
    message: 'must be equal to constant',
  };
}

export function enumRule(values, schemaPath) {
  const list = [...values];
  return {
    kind: 'enum',
    values: list,
    hasComplex: list.some(isComplexValue),
    schemaPath: `${schemaPath}/enum`,
    keyword: 'enum',
    params: { allowedValues: list },
    message: 'must be equal to one of the allowed values',
  };
}
