/**
 * Combinator schema rule builders (`not`, `anyOf`, `oneOf`, `allOf`, `if`/`then`/`else`)
 * in exact Ajv error order. Pure data, zero code text.
 */

import { KNOWN_KEYWORDS, UNCOVERED_KEYWORDS } from '../read.js';

function extractSimpleNotForbidden(sub) {
  if (!sub || typeof sub !== 'object' || Array.isArray(sub)) return undefined;
  const keys = Object.keys(sub).filter((k) => KNOWN_KEYWORDS.has(k) || UNCOVERED_KEYWORDS.has(k));
  if (keys.length === 1 && keys[0] === 'enum' && Array.isArray(sub.enum) && sub.enum.length > 0) {
    return sub.enum;
  }
  if (keys.length === 1 && keys[0] === 'const' && sub.const !== undefined) {
    return [sub.const];
  }
  return undefined;
}

export function buildCombinatorRules(schema, schemaPath, allowDefaults, ctx) {
  const rules = [];

  if (Object.hasOwn(schema, 'not')) {
    if (ctx.isAlwaysValid(schema.not)) {
      rules.push({
        kind: 'not',
        keyword: 'not',
        placeId: null,
        schemaPath: `${schemaPath}/not`,
        params: {},
        message: 'must NOT be valid',
      });
    } else {
      const placeId = ctx.compileQueryPlace(schema.not, `${schemaPath}/not`);
      const forbidden = extractSimpleNotForbidden(schema.not);
      rules.push({
        kind: 'not',
        keyword: 'not',
        placeId,
        schemaPath: `${schemaPath}/not`,
        params: {},
        message: 'must NOT be valid',
        ...(forbidden !== undefined ? { forbidden } : {}),
      });
    }
  }

  if (Object.hasOwn(schema, 'anyOf') && Array.isArray(schema.anyOf)) {
    ctx.helpers.anyOf = true;
    const branchPlaceIds = schema.anyOf.map((sub, i) =>
      ctx.compilePlace(sub, `${schemaPath}/anyOf/${i}`, false)
    );
    rules.push({
      kind: 'anyOf',
      keyword: 'anyOf',
      branchPlaceIds,
      schemaPath: `${schemaPath}/anyOf`,
      params: {},
      message: 'must match a schema in anyOf',
    });
  }

  if (Object.hasOwn(schema, 'oneOf') && Array.isArray(schema.oneOf)) {
    ctx.helpers.oneOf = true;
    const branchPlaceIds = schema.oneOf.map((sub, i) =>
      ctx.compilePlace(sub, `${schemaPath}/oneOf/${i}`, false)
    );
    rules.push({
      kind: 'oneOf',
      keyword: 'oneOf',
      branchPlaceIds,
      schemaPath: `${schemaPath}/oneOf`,
      params: { passingSchemas: null },
      message: 'must match exactly one schema in oneOf',
    });
  }

  if (Object.hasOwn(schema, 'allOf') && Array.isArray(schema.allOf)) {
    const branchPlaceIds = schema.allOf
      .map((sub, i) =>
        ctx.isAlwaysValid(sub)
          ? null
          : ctx.compilePlace(sub, `${schemaPath}/allOf/${i}`, allowDefaults)
      )
      .filter((id) => id !== null);
    if (branchPlaceIds.length > 0) {
      rules.push({ kind: 'allOf', branchPlaceIds });
    }
  }

  if (
    Object.hasOwn(schema, 'if') &&
    (Object.hasOwn(schema, 'then') || Object.hasOwn(schema, 'else'))
  ) {
    const hasThen = Object.hasOwn(schema, 'then') && !ctx.isAlwaysValid(schema.then);
    const hasElse = Object.hasOwn(schema, 'else') && !ctx.isAlwaysValid(schema.else);
    if (hasThen || hasElse) {
      const ifPlaceId = ctx.compileQueryPlace(schema.if, `${schemaPath}/if`);
      const thenPlaceId = hasThen
        ? ctx.compilePlace(schema.then, `${schemaPath}/then`, allowDefaults)
        : null;
      const elsePlaceId = hasElse
        ? ctx.compilePlace(schema.else, `${schemaPath}/else`, allowDefaults)
        : null;
      rules.push({
        kind: 'ifThenElse',
        keyword: 'if',
        ifPlaceId,
        thenPlaceId,
        elsePlaceId,
        schemaPath: `${schemaPath}/if`,
        thenParams: { failingKeyword: 'then' },
        thenMessage: 'must match "then" schema',
        elseParams: { failingKeyword: 'else' },
        elseMessage: 'must match "else" schema',
      });
    }
  }

  return rules;
}
