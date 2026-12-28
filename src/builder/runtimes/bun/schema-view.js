import { jsDoubleString } from '../../common/js-escape.js';
import { markStrictArray } from '../../common/render-template.js';
import { buildSchemaModel } from '../../schema/model.js';
import { normalizeToDraft2020_12 } from '../../schema/normalize.js';
import { inspectSchema } from '../../schema/read.js';

const TYPE_PREDICATE = Object.freeze({
  string: (v) => `typeof ${v} === "string"`,
  number: (v) => `typeof ${v} === "number"`,
  integer: (v) => `(typeof ${v} === "number" && !(${v} % 1) && !Number.isNaN(${v}))`,
  boolean: (v) => `typeof ${v} === "boolean"`,
  null: (v) => `${v} === null`,
  array: (v) => `Array.isArray(${v})`,
  object: (v) => `__isObj(${v})`,
});

function jsonSafe(value) {
  return JSON.stringify(value).replace(/[\u2028\u2029]/g, (ch) =>
    ch === '\u2028' ? '\\u2028' : '\\u2029'
  );
}

/**
 * Emit a JS expression that reconstructs `value` faithfully even when it contains `"__proto__"`.
 */
function jsonExpr(value) {
  const json = jsonSafe(value);
  return json.includes('"__proto__"') ? `JSON.parse(${jsDoubleString(json)})` : json;
}

function makeErrFields(schemaPath, keyword, params, message) {
  return {
    schemaPathLit: jsDoubleString(schemaPath),
    keywordLit: jsDoubleString(keyword),
    paramsExpr: jsonExpr(params),
    messageLit: jsDoubleString(message),
    forbiddenExpr: null,
  };
}

function lowerTypeExpr(types, varName = 'd') {
  return types.map((t) => {
    const fn = TYPE_PREDICATE[t];
    if (!fn) throw new Error(`Unknown JSON Schema type "${t}"`);
    return fn(varName);
  }).join(' || ');
}

function fnNameFor(placeId) {
  return `fn_${placeId}`;
}

/**
 * Lower a language-neutral schema model into the sealed Bun `schemaView.own` payload.
 * Every closed array is marked with `markStrictArray` and every rule kind has fixed keys.
 *
 * @param {object} model
 */
export function lowerBunSchemaModel(model, { includeNotForbidden = true } = {}) {
  const regexes = [];
  const regexIdxByKey = new Map();
  const addRegex = (pattern, flags = 'u') => {
    const key = `${flags}\0${pattern}`;
    if (regexIdxByKey.has(key)) return regexIdxByKey.get(key);
    const idx = regexes.length;
    regexIdxByKey.set(key, idx);
    regexes.push({
      patternLit: jsDoubleString(pattern),
      flagsLit: jsDoubleString(flags),
    });
    return idx;
  };

  const consts = [];
  const constIdxByExpr = new Map();
  const addConst = (value) => {
    const expr = jsonExpr(value);
    if (constIdxByExpr.has(expr)) return constIdxByExpr.get(expr);
    const idx = consts.length;
    constIdxByExpr.set(expr, idx);
    consts.push({ jsonExpr: expr });
    return idx;
  };

  const valueEqExpr = (v) => {
    if (v !== null && typeof v === 'object') {
      return `__eq(d, __c[${addConst(v)}])`;
    }
    return `d === ${jsonSafe(v)}`;
  };

  const lowerExtraMatchers = (knownKeys, patternKeys) => {
    const knownExpr = knownKeys.length > 0 ? `new Set(${jsonSafe(knownKeys)})` : 'null';
    const resExpr = patternKeys.length > 0
      ? `[${patternKeys.map((pat) => `__re[${addRegex(pat, 'u')}]`).join(', ')}]`
      : 'null';
    return { knownExpr, resExpr };
  };

  const lowerRule = (rule) => {
    switch (rule.kind) {
      case 'falseSchema':
        return {
          kind: 'falseSchema',
          ...makeErrFields(rule.schemaPath, rule.keyword, rule.params, rule.message),
        };
      case 'type':
        return {
          kind: 'type',
          testExpr: lowerTypeExpr(rule.testTypes ?? rule.types),
          ...makeErrFields(rule.schemaPath, rule.keyword, rule.params, rule.message),
        };
      case 'ref':
        return {
          kind: 'ref',
          fnName: fnNameFor(rule.placeId),
        };
      case 'const':
        return {
          kind: 'const',
          matchExpr: valueEqExpr(rule.value),
          ...makeErrFields(rule.schemaPath, rule.keyword, rule.params, rule.message),
        };
      case 'enum':
        return {
          kind: 'enum',
          matchExpr: rule.values.length > 0 ? rule.values.map(valueEqExpr).join(' || ') : 'false',
          ...makeErrFields(rule.schemaPath, rule.keyword, rule.params, rule.message),
        };
      case 'not':
        return {
          kind: 'not',
          fnName: rule.placeId !== null ? fnNameFor(rule.placeId) : null,
          ...makeErrFields(rule.schemaPath, rule.keyword, rule.params, rule.message),
          forbiddenExpr: includeNotForbidden && rule.forbidden !== undefined ? jsonExpr(rule.forbidden) : null,
        };
      case 'anyOf':
        return {
          kind: 'anyOf',
          fns: rule.branchPlaceIds.map(fnNameFor),
          schemaPathLit: jsDoubleString(rule.schemaPath),
        };
      case 'oneOf':
        return {
          kind: 'oneOf',
          fns: rule.branchPlaceIds.map(fnNameFor),
          schemaPathLit: jsDoubleString(rule.schemaPath),
        };
      case 'allOf':
        return {
          kind: 'allOf',
          fns: rule.branchPlaceIds.map(fnNameFor),
        };
      case 'ifThenElse':
        return {
          kind: 'ifThenElse',
          ifFnName: fnNameFor(rule.ifPlaceId),
          thenFnName: rule.thenPlaceId !== null ? fnNameFor(rule.thenPlaceId) : null,
          elseFnName: rule.elsePlaceId !== null ? fnNameFor(rule.elsePlaceId) : null,
          thenErr: rule.thenPlaceId !== null
            ? makeErrFields(rule.schemaPath, rule.keyword, rule.thenParams, rule.thenMessage)
            : null,
          elseErr: rule.elsePlaceId !== null
            ? makeErrFields(rule.schemaPath, rule.keyword, rule.elseParams, rule.elseMessage)
            : null,
        };
      case 'numberBound':
        return {
          kind: 'numberBound',
          failOp: rule.failOp,
          limitExpr: jsonSafe(rule.limit),
          ...makeErrFields(rule.schemaPath, rule.keyword, rule.params, rule.message),
        };
      case 'multipleOf':
        return {
          kind: 'multipleOf',
          divisorExpr: jsonSafe(rule.multipleOf),
          ...makeErrFields(rule.schemaPath, rule.keyword, rule.params, rule.message),
        };
      case 'stringLength':
        return {
          kind: 'stringLength',
          failOp: rule.failOp,
          limitExpr: jsonSafe(rule.limit),
          ...makeErrFields(rule.schemaPath, rule.keyword, rule.params, rule.message),
        };
      case 'pattern':
        return {
          kind: 'pattern',
          regexIdx: addRegex(rule.pattern, 'u'),
          ...makeErrFields(rule.schemaPath, rule.keyword, rule.params, rule.message),
        };
      case 'format':
        return {
          kind: 'format',
          formatLit: jsDoubleString(rule.format),
          ...makeErrFields(rule.schemaPath, rule.keyword, rule.params, rule.message),
        };
      case 'arrayLength':
        return {
          kind: 'arrayLength',
          failOp: rule.failOp,
          limitExpr: jsonSafe(rule.limit),
          ...makeErrFields(rule.schemaPath, rule.keyword, rule.params, rule.message),
        };
      case 'prefixItems':
        return {
          kind: 'prefixItems',
          items: markStrictArray(rule.items.map((item) => ({
            index: item.index,
            fnName: fnNameFor(item.placeId),
          }))),
        };
      case 'itemsMax':
        return {
          kind: 'itemsMax',
          limitExpr: jsonSafe(rule.limit),
          ...makeErrFields(rule.schemaPath, rule.keyword, rule.params, rule.message),
        };
      case 'items':
        return {
          kind: 'items',
          startIndex: rule.startIndex,
          fnName: fnNameFor(rule.placeId),
        };
      case 'contains':
        return {
          kind: 'contains',
          fnName: rule.placeId !== null ? fnNameFor(rule.placeId) : null,
          impossible: Boolean(rule.impossible),
          minContains: rule.minContains,
          maxContains: rule.maxContains,
          ...makeErrFields(rule.schemaPath, rule.keyword, rule.params, rule.message),
        };
      case 'uniqueItems':
        return {
          kind: 'uniqueItems',
          scalarFnExpr: rule.uniqueMode === 'scalar'
            ? `(x) => ${lowerTypeExpr(rule.scalarTypes, 'x')}`
            : 'null',
          schemaPathLit: jsDoubleString(rule.schemaPath),
          keywordLit: jsDoubleString(rule.keyword),
        };
      case 'defaults':
        return {
          kind: 'defaults',
          items: markStrictArray(rule.items.map((item) => {
            const keyLit = jsDoubleString(item.key);
            const valueExpr = item.isComplex
              ? `structuredClone(__c[${addConst(item.value)}])`
              : jsonExpr(item.value);
            const assignStmt = item.key === '__proto__'
              ? `Object.defineProperty(d, ${keyLit}, { value: ${valueExpr}, writable: true, enumerable: true, configurable: true });`
              : `d[${keyLit}] = ${valueExpr};`;
            return { keyLit, assignStmt };
          })),
        };
      case 'propertyCount':
        return {
          kind: 'propertyCount',
          failOp: rule.failOp,
          limitExpr: jsonSafe(rule.limit),
          ...makeErrFields(rule.schemaPath, rule.keyword, rule.params, rule.message),
        };
      case 'required':
        return {
          kind: 'required',
          items: markStrictArray(rule.items.map((item) => ({
            keyLit: jsDoubleString(item.key),
            ...makeErrFields(item.schemaPath, rule.keyword, item.params, item.message),
          }))),
        };
      case 'propertyNames':
        return {
          kind: 'propertyNames',
          fnName: fnNameFor(rule.placeId),
          schemaPathLit: jsDoubleString(rule.schemaPath),
          keywordLit: jsDoubleString(rule.keyword),
          messageLit: jsDoubleString(rule.message),
        };
      case 'additionalPropertiesFalse': {
        const { knownExpr, resExpr } = lowerExtraMatchers(rule.knownKeys, rule.patternKeys);
        return {
          kind: 'additionalPropertiesFalse',
          knownExpr,
          resExpr,
          schemaPathLit: jsDoubleString(rule.schemaPath),
          keywordLit: jsDoubleString(rule.keyword),
          messageLit: jsDoubleString(rule.message),
        };
      }
      case 'additionalPropertiesSchema': {
        const { knownExpr, resExpr } = lowerExtraMatchers(rule.knownKeys, rule.patternKeys);
        return {
          kind: 'additionalPropertiesSchema',
          knownExpr,
          resExpr,
          fnName: fnNameFor(rule.placeId),
        };
      }
      case 'properties':
        return {
          kind: 'properties',
          items: markStrictArray(rule.items.map((item) => ({
            keyLit: jsDoubleString(item.key),
            pointerSuffixLit: jsDoubleString('/' + item.pointerSegment),
            fnName: fnNameFor(item.placeId),
          }))),
        };
      case 'patternProperties':
        return {
          kind: 'patternProperties',
          items: markStrictArray(rule.items.map((item) => ({
            regexIdx: addRegex(item.pattern, 'u'),
            fnName: fnNameFor(item.placeId),
          }))),
        };
      case 'dependentRequired':
        return {
          kind: 'dependentRequired',
          items: markStrictArray(rule.items.map((item) => ({
            keyLit: jsDoubleString(item.key),
            deps: markStrictArray(item.deps.map((dep) => ({
              missingKeyLit: jsDoubleString(dep.missingProperty),
              ...makeErrFields(dep.schemaPath, rule.keyword, dep.params, dep.message),
            }))),
          }))),
        };
      case 'dependentSchemas':
        return {
          kind: 'dependentSchemas',
          items: markStrictArray(rule.items.map((item) => ({
            keyLit: jsDoubleString(item.key),
            fnName: fnNameFor(item.placeId),
          }))),
        };
      default:
        // Forward unknown rule kinds directly so the template's fail-closed `{% else %}` arm
        // catches and throws on `rule.unhandledKind` (Section 8 Guard 1).
        return { kind: rule.kind };
    }
  };

  const places = model.places.map((place) => ({
    fnName: fnNameFor(place.id),
    memo: Boolean(place.memo),
    memoId: place.id,
    groups: markStrictArray(place.groups.map((group) => ({
      guardExpr: group.guardType ? TYPE_PREDICATE[group.guardType]('d') : null,
      elseErr: group.elseTypeError
        ? makeErrFields(
            group.elseTypeError.schemaPath,
            group.elseTypeError.keyword,
            group.elseTypeError.params,
            group.elseTypeError.message
          )
        : null,
      rules: markStrictArray(group.rules.map(lowerRule)),
    }))),
  }));

  return {
    schemaExpr: jsonExpr(model.schema),
    rootFn: fnNameFor(model.rootPlaceId),
    helpers: {
      isObject: Boolean(model.helpers.isObject),
      textLength: Boolean(model.helpers.textLength),
      equal: Boolean(model.helpers.equal),
      duplicate: Boolean(model.helpers.duplicate),
      anyOf: Boolean(model.helpers.anyOf && !model.helpers.memo),
      oneOf: Boolean(model.helpers.oneOf && !model.helpers.memo),
      escapePointer: Boolean(model.helpers.escapePointer),
      multipleOf: Boolean(model.helpers.multipleOf),
      extraKeys: Boolean(model.helpers.extraKeys),
      formatsBasic: Boolean(model.helpers.formats),
      formats: Boolean(model.helpers.formats),
      memo: Boolean(model.helpers.memo),
    },
    regexes: markStrictArray(regexes),
    consts: markStrictArray(consts),
    places: markStrictArray(places),
  };
}

/**
 * Build the sealed `schemaView` for Bun `src/default/validate_input.js.njk`.
 *
 * Fixed keys (`mode`, `own`, `schemaExpr`), zero `undefined`, never mutates `schema`.
 *
 * @param {{ schema: object|boolean, decision: { mode: string, reasons?: string[] }, model?: object }} params
 */
export function buildBunSchemaView({ schema, decision, model }) {
  if (decision.mode === 'own') {
    const m = model ?? buildSchemaModel(schema);
    return {
      mode: 'own',
      own: lowerBunSchemaModel(m),
      schemaExpr: null,
    };
  }
  if (decision.mode === 'none') {
    return {
      mode: 'none',
      own: null,
      schemaExpr: jsonExpr(schema),
    };
  }
  return {
    mode: decision.mode,
    own: null,
    schemaExpr: null,
  };
}

/**
 * Compile all MCP SDK v2 tool input/output schemas and prompt argument schemas for Bun
 * into a sealed `mcpSchemaView` payload with unioned helpers.
 *
 * Legacy dialects (`draft-06`, `draft-07`, `2019-09`) are normalized for validation only;
 * raw original schemas are preserved verbatim for `tools/list` and `prompts/list`.
 * Defaults are never filled during MCP validation (`useDefaults: false`).
 *
 * @param {{ atom?: object, mcpView?: object, kind?: string }} [params]
 */
export function buildBunMcpSchemaView({ atom = {}, mcpView = {}, kind = 'node' } = {}) {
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
    formatsBasic: true,
    formats: false,
    memo: false,
  };
  const validators = [];

  const compileOne = (key, rawSchema, label) => {
    const norm = normalizeToDraft2020_12(rawSchema);
    if (!norm.ok) {
      throw new Error(`${label} cannot be compiled: ${norm.reason}`);
    }
    const check = inspectSchema(norm.schema, { runtime: 'bun' });
    if (!check.ok) {
      const detail = check.faults.map((f) => `${f.path || '/'} (${f.keyword}): ${f.message}`).join('; ');
      const hasUncovered = check.faults.some((f) => !f.invalid);
      const hint = hasUncovered
        ? (key === 'project_in'
            ? ' An MCP server always checks its arguments, so features.runtime.validate_input: false does not help while features.cli.mcp.enabled is true. Write the schema without this keyword.'
            : ' Write the schema without this keyword.')
        : '';
      throw new Error(`${label} cannot be compiled: ${detail}${hint}`);
    }
    const own = lowerBunSchemaModel(buildSchemaModel(norm.schema, { useDefaults: false }), { includeNotForbidden: false });
    for (const h of Object.keys(helpers)) {
      if (own.helpers[h]) helpers[h] = true;
    }
    validators.push({
      keyLit: JSON.stringify(key),
      rawSchemaExpr: jsonExpr(rawSchema),
      own,
    });
  };

  if (mcpView.hasFlowTools) {
    for (let i = 0; i < mcpView.tools.length; i++) {
      const def = mcpView.tools[i]?.definition || {};
      const name = def.name || i;
      if (def.inputSchema !== undefined) {
        compileOne(`tool_${i}_in`, def.inputSchema, `input schema of the tool ${name}`);
      }
      if (def.outputSchema) {
        compileOne(`tool_${i}_out`, def.outputSchema, `output schema of the tool ${name}`);
      }
    }
  } else {
    const rawInput = atom?.doc?.input ?? { type: 'object', properties: {}, required: [] };
    compileOne('project_in', rawInput, kind === 'flow' ? 'input schema of the project (input:)' : "input schema of the project's tool");
    if (mcpView.projectTool?.hasOutput && mcpView.projectTool?.output) {
      compileOne('project_out', mcpView.projectTool.output, kind === 'flow' ? "output schema of the project's tool (cli.mcp.tool.output)" : "output schema of the project's tool");
    }
  }

  if (mcpView.hasPrompts) {
    for (let i = 0; i < mcpView.prompts.length; i++) {
      const prompt = mcpView.prompts[i];
      if (prompt?.arguments) {
        compileOne(`prompt_${i}_args`, prompt.arguments, `arguments of the prompt ${prompt.name || i}`);
      }
    }
  }

  return {
    helpers,
    validators: markStrictArray(validators),
  };
}
