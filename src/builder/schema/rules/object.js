import { encodePointerSegment, encodeSchemaPathSegment } from '../refs.js';
import { isComplexValue } from './scalar.js';

/**
 * Object schema rule builders in exact Ajv error order.
 * Pure data, zero code text.
 */

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function hasObjectRules(schema) {
  return (
    Object.hasOwn(schema, 'maxProperties') ||
    Object.hasOwn(schema, 'minProperties') ||
    Object.hasOwn(schema, 'required') ||
    Object.hasOwn(schema, 'additionalProperties') ||
    Object.hasOwn(schema, 'properties') ||
    Object.hasOwn(schema, 'patternProperties') ||
    Object.hasOwn(schema, 'propertyNames') ||
    Object.hasOwn(schema, 'dependentRequired') ||
    Object.hasOwn(schema, 'dependentSchemas') ||
    Object.hasOwn(schema, 'dependencies')
  );
}

export function buildObjectRules(schema, schemaPath, allowDefaults, ctx) {
  const rules = [];
  const hasProps = Object.hasOwn(schema, 'properties') && isPlainObject(schema.properties);
  const propKeys = hasProps ? Object.keys(schema.properties) : [];
  const hasPatProps = Object.hasOwn(schema, 'patternProperties') && isPlainObject(schema.patternProperties);
  const patKeys = hasPatProps ? Object.keys(schema.patternProperties) : [];

  if (allowDefaults && hasProps) {
    const items = [];
    for (const key of propKeys) {
      const prop = schema.properties[key];
      if (isPlainObject(prop) && Object.hasOwn(prop, 'default') && prop.default !== undefined) {
        items.push({
          key,
          value: prop.default,
          isComplex: isComplexValue(prop.default),
        });
      }
    }
    if (items.length > 0) {
      rules.push({ kind: 'defaults', items });
    }
  }

  if (Object.hasOwn(schema, 'maxProperties')) {
    const limit = schema.maxProperties;
    rules.push({
      kind: 'propertyCount',
      keyword: 'maxProperties',
      failOp: '>',
      limit,
      schemaPath: `${schemaPath}/maxProperties`,
      params: { limit },
      message: `must NOT have more than ${limit} properties`,
    });
  }
  if (Object.hasOwn(schema, 'minProperties')) {
    const limit = schema.minProperties;
    rules.push({
      kind: 'propertyCount',
      keyword: 'minProperties',
      failOp: '<',
      limit,
      schemaPath: `${schemaPath}/minProperties`,
      params: { limit },
      message: `must NOT have fewer than ${limit} properties`,
    });
  }

  if (Object.hasOwn(schema, 'required') && Array.isArray(schema.required) && schema.required.length > 0) {
    rules.push({
      kind: 'required',
      keyword: 'required',
      items: schema.required.map((key) => ({
        key,
        schemaPath: `${schemaPath}/required`,
        params: { missingProperty: key },
        message: `must have required property '${key}'`,
      })),
    });
  }

  if (Object.hasOwn(schema, 'propertyNames') && !ctx.isAlwaysValid(schema.propertyNames)) {
    const placeId = ctx.compileQueryPlace(schema.propertyNames, `${schemaPath}/propertyNames`);
    rules.push({
      kind: 'propertyNames',
      keyword: 'propertyNames',
      placeId,
      schemaPath: `${schemaPath}/propertyNames`,
      params: { propertyName: null },
      message: 'property name must be valid',
    });
  }

  if (Object.hasOwn(schema, 'additionalProperties') && !ctx.isAlwaysValid(schema.additionalProperties)) {
    ctx.helpers.extraKeys = true;
    if (patKeys.length > 0) ctx.state.needsRegex = true;
    if (schema.additionalProperties === false) {
      rules.push({
        kind: 'additionalPropertiesFalse',
        keyword: 'additionalProperties',
        knownKeys: [...propKeys],
        patternKeys: [...patKeys],
        schemaPath: `${schemaPath}/additionalProperties`,
        params: { additionalProperty: null },
        message: 'must NOT have additional properties',
      });
    } else {
      ctx.helpers.escapePointer = true;
      const placeId = ctx.compilePlace(
        schema.additionalProperties,
        `${schemaPath}/additionalProperties`,
        allowDefaults
      );
      rules.push({
        kind: 'additionalPropertiesSchema',
        knownKeys: [...propKeys],
        patternKeys: [...patKeys],
        placeId,
      });
    }
  }

  if (Object.hasOwn(schema, 'dependencies') && isPlainObject(schema.dependencies)) {
    const depReqItems = [];
    const depSchemaItems = [];
    for (const [key, val] of Object.entries(schema.dependencies)) {
      if (Array.isArray(val)) {
        if (val.length === 0) continue;
        const depsText = val.join(', ');
        depReqItems.push({
          key,
          deps: val.map((missingProperty) => ({
            missingProperty,
            schemaPath: `${schemaPath}/dependencies`,
            params: {
              property: key,
              missingProperty,
              depsCount: val.length,
              deps: depsText,
            },
            message: `must have ${val.length === 1 ? 'property' : 'properties'} ${depsText} when property ${key} is present`,
          })),
        });
      } else if (!ctx.isAlwaysValid(val)) {
        const placeId = ctx.compilePlace(
          val,
          `${schemaPath}/dependencies/${encodeSchemaPathSegment(key)}`,
          allowDefaults
        );
        depSchemaItems.push({ key, placeId });
      }
    }
    if (depReqItems.length > 0) {
      rules.push({
        kind: 'dependentRequired',
        keyword: 'dependencies',
        items: depReqItems,
      });
    }
    if (depSchemaItems.length > 0) {
      rules.push({
        kind: 'dependentSchemas',
        items: depSchemaItems,
      });
    }
  }

  if (hasProps) {
    const items = [];
    for (const key of propKeys) {
      const sub = schema.properties[key];
      if (ctx.isAlwaysValid(sub)) continue;
      const placeId = ctx.compilePlace(
        sub,
        `${schemaPath}/properties/${encodeSchemaPathSegment(key)}`,
        allowDefaults
      );
      items.push({
        key,
        pointerSegment: encodePointerSegment(key),
        placeId,
      });
    }
    if (items.length > 0) {
      rules.push({ kind: 'properties', items });
    }
  }

  if (hasPatProps) {
    const items = [];
    for (const pat of patKeys) {
      const sub = schema.patternProperties[pat];
      if (ctx.isAlwaysValid(sub)) continue;
      ctx.helpers.escapePointer = true;
      ctx.state.needsRegex = true;
      const placeId = ctx.compilePlace(
        sub,
        `${schemaPath}/patternProperties/${encodeSchemaPathSegment(pat)}`,
        allowDefaults
      );
      items.push({
        pattern: pat,
        placeId,
      });
    }
    if (items.length > 0) {
      rules.push({ kind: 'patternProperties', items });
    }
  }

  if (Object.hasOwn(schema, 'dependentRequired') && isPlainObject(schema.dependentRequired)) {
    const items = [];
    for (const [key, deps] of Object.entries(schema.dependentRequired)) {
      if (!Array.isArray(deps) || deps.length === 0) continue;
      const depsText = deps.join(', ');
      items.push({
        key,
        deps: deps.map((missingProperty) => ({
          missingProperty,
          schemaPath: `${schemaPath}/dependentRequired`,
          params: {
            property: key,
            missingProperty,
            depsCount: deps.length,
            deps: depsText,
          },
          message: `must have ${deps.length === 1 ? 'property' : 'properties'} ${depsText} when property ${key} is present`,
        })),
      });
    }
    if (items.length > 0) {
      rules.push({
        kind: 'dependentRequired',
        keyword: 'dependentRequired',
        items,
      });
    }
  }

  if (Object.hasOwn(schema, 'dependentSchemas') && isPlainObject(schema.dependentSchemas)) {
    const items = [];
    for (const [key, sub] of Object.entries(schema.dependentSchemas)) {
      if (ctx.isAlwaysValid(sub)) continue;
      const placeId = ctx.compilePlace(
        sub,
        `${schemaPath}/dependentSchemas/${encodeSchemaPathSegment(key)}`,
        allowDefaults
      );
      items.push({ key, placeId });
    }
    if (items.length > 0) {
      rules.push({
        kind: 'dependentSchemas',
        items,
      });
    }
  }

  return rules;
}
