import { markStrictArray } from '../../common/render-template.js';
import { describeFault, formatSchemaLiteral } from '../../../../template/common/lines.js';
import { buildSchemaModel } from '../../schema/model.js';
import { normalizeToDraft2020_12 } from '../../schema/normalize.js';
import { inspectSchema, parseRustMultipleOfDivisor } from '../../schema/read.js';
import { translateJsRegexToRust } from './regex-translate.js';

const TYPE_PREDICATE = Object.freeze({
  string: (v) => `${v}.is_string()`,
  number: (v) => `${v}.is_number()`,
  integer: (v) => `matches!(${v}, Value::Number(n) if n.is_i64() || n.is_u64() || n.as_f64().is_some_and(|f| f.is_finite() && f.fract() == 0.0))`,
  boolean: (v) => `${v}.is_boolean()`,
  null: (v) => `${v}.is_null()`,
  array: (v) => `${v}.is_array()`,
  object: (v) => `${v}.is_object()`,
});

const GUARD_EXPRS = Object.freeze({
  number: 'd.is_number()',
  string: 'd.is_string()',
  array: 'let Some(arr) = d.as_array_mut()',
  object: 'd.is_object()',
});

const RUST_STRING_FORMATS = new Set([
  'date', 'time', 'date-time', 'iso-time', 'iso-date-time', 'duration',
  'uri', 'uri-reference', 'uri-template', 'url', 'email', 'hostname',
  'ipv4', 'ipv6', 'regex', 'uuid', 'json-pointer', 'json-pointer-uri-fragment',
  'relative-json-pointer', 'byte',
]);

const RUST_FORMAT_FN = Object.freeze({
  date: '__fmt_date',
  time: '|s| __fmt_time(s, true)',
  'iso-time': '|s| __fmt_time(s, false)',
  'date-time': '|s| __fmt_date_time(s, true)',
  'iso-date-time': '|s| __fmt_date_time(s, false)',
  duration: '__fmt_duration',
  uri: '__fmt_uri',
  'uri-reference': '__fmt_uri_reference',
  'uri-template': '__fmt_uri_template',
  url: '__fmt_url',
  email: '__fmt_email',
  hostname: '__fmt_hostname',
  ipv4: '__fmt_ipv4',
  ipv6: '__fmt_ipv6',
  regex: '__fmt_regex',
  uuid: '__fmt_uuid',
  'json-pointer': '__fmt_json_pointer',
  'json-pointer-uri-fragment': '__fmt_json_pointer_uri_fragment',
  'relative-json-pointer': '__fmt_relative_json_pointer',
  byte: '__fmt_byte',
  int32: '__fmt_int32',
  int64: '__fmt_int64',
});

const REGEX_FORMAT_NAMES = new Set([
  'date', 'time', 'date-time', 'iso-time', 'iso-date-time', 'duration',
  'uri', 'uri-reference', 'uri-template', 'url', 'email', 'hostname',
  'ipv4', 'uuid', 'json-pointer', 'json-pointer-uri-fragment',
  'relative-json-pointer', 'byte',
]);

const REGRESS_FORMAT_NAMES = new Set(['regex']);

const CORE_FORMAT_NAMES = new Set(['int32', 'int64', 'ipv6']);

/**
 * Encode a JS string as a valid Rust string literal (`"..."`).
 * Handles control characters, `\b`/`\f`/`\0`, `\u{XXXX}`, `\u2028`/`\u2029`,
 * and replaces lone UTF-16 surrogates with `\u{fffd}` (valid Rust `&str`).
 *
 * @param {unknown} value
 * @returns {string}
 */
export function rustStringLit(value) {
  const s = String(value);
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        const cp = s.codePointAt(i);
        out += `\\u{${cp.toString(16)}}`;
        i++;
        continue;
      }
      out += '\\u{fffd}';
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\\u{fffd}';
      continue;
    }
    if (code === 0x22) out += '\\"';
    else if (code === 0x5c) out += '\\\\';
    else if (code === 0x0a) out += '\\n';
    else if (code === 0x0d) out += '\\r';
    else if (code === 0x09) out += '\\t';
    else if (code === 0x00) out += '\\0';
    else if (
      code < 0x20 ||
      code === 0x7f ||
      code === 0x2028 ||
      code === 0x2029 ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      out += `\\u{${code.toString(16)}}`;
    } else {
      out += s[i];
    }
  }
  return out + '"';
}

function rustFloatLit(n) {
  if (!Number.isFinite(n)) {
    if (Number.isNaN(n)) return 'f64::NAN';
    return n > 0 ? 'f64::INFINITY' : 'f64::NEG_INFINITY';
  }
  if (Object.is(n, -0)) return '-0.0_f64';
  const s = String(n);
  if (s.includes('.') || s.includes('e') || s.includes('E')) {
    return `${s}_f64`;
  }
  return `${s}.0_f64`;
}

function rustUsizeLit(n) {
  if (!Number.isFinite(n) || n < 0) return '0usize';
  return `${Math.trunc(n)}usize`;
}

/**
 * Emit a Rust expression that parses `value` into `serde_json::Value`.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function rustJsonExpr(value) {
  return `serde_json::from_str::<Value>(${rustStringLit(JSON.stringify(value))}).unwrap()`;
}

function makeErrFields(schemaPath, keyword, params, message, emitInputFn = true, forbidden = undefined) {
  if (!emitInputFn) {
    return {
      schemaPathLit: rustStringLit(schemaPath),
      kindExpr: 'ErrKind::Other',
      phraseLit: '""',
      extraPropExpr: 'None',
      messageLit: rustStringLit(message),
    };
  }
  const p = params && typeof params === 'object' ? params : {};
  let kindExpr = 'ErrKind::Other';
  let phraseLit = '""';
  let extraPropExpr = 'None';
  if (keyword === 'if') {
    kindExpr = 'ErrKind::If';
  } else if (keyword === 'contains') {
    kindExpr = 'ErrKind::Contains';
    phraseLit = rustStringLit(describeFault({ keyword, params: p, message, instancePath: '' }, 'pipeline'));
  } else if (keyword === 'propertyNames') {
    kindExpr = 'ErrKind::PropertyNames';
    phraseLit = '"has an invalid property name"';
  } else if (keyword === 'type') {
    const rawTypes = Array.isArray(p.type) ? p.type : [p.type];
    kindExpr = `ErrKind::Type { allows_array: ${rawTypes.includes('array') ? 'true' : 'false'} }`;
    phraseLit = rustStringLit(describeFault({ keyword, params: p, message, instancePath: '' }, 'pipeline'));
  } else if (keyword === 'const') {
    kindExpr = `ErrKind::Const(${rustStringLit(formatSchemaLiteral(p.allowedValue))})`;
  } else if (keyword === 'enum') {
    const vals = Array.isArray(p.allowedValues) ? p.allowedValues : [];
    kindExpr = `ErrKind::Enum(Cow::Borrowed(&[${vals.map((v) => rustStringLit(formatSchemaLiteral(v))).join(', ')}]))`;
  } else if (keyword === 'dependentRequired' || keyword === 'dependencies') {
    kindExpr = `ErrKind::DependentRequired { trigger: ${rustStringLit(p.property ?? '')} }`;
    extraPropExpr = `Some(Cow::Borrowed(${rustStringLit(p.missingProperty ?? '')}))`;
  } else if (keyword === 'required') {
    phraseLit = '"is required"';
    extraPropExpr = `Some(Cow::Borrowed(${rustStringLit(p.missingProperty ?? '')}))`;
  } else if (keyword === 'not') {
    const fault = forbidden !== undefined
      ? { keyword, params: p, message, instancePath: '', forbidden }
      : { keyword, params: p, message, instancePath: '' };
    phraseLit = rustStringLit(describeFault(fault, 'pipeline'));
  } else {
    phraseLit = rustStringLit(describeFault({ keyword, params: p, message, instancePath: '' }, 'pipeline'));
  }
  return {
    schemaPathLit: rustStringLit(schemaPath),
    kindExpr,
    phraseLit,
    extraPropExpr,
    messageLit: rustStringLit(message),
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

function lowerFormatExpr(fmt) {
  if (!Object.hasOwn(RUST_FORMAT_FN, fmt)) {
    throw new Error(`Unsupported Rust own format "${fmt}"`);
  }
  const fnExpr = RUST_FORMAT_FN[fmt];
  if (RUST_STRING_FORMATS.has(fmt)) {
    return `d.as_str().is_some_and(${fnExpr})`;
  }
  return `matches!(d, Value::Number(n) if ${fnExpr}(n))`;
}

/**
 * Lower a language-neutral schema model into the sealed Rust `schemaView.own` payload.
 * Covers all 31 `RULE_KINDS`; unknown rule kinds forward as `{ kind }` so `place.rs.njk`
 * fails closed via `rule.unhandledKind`.
 *
 * @param {object} model
 */
export function lowerRustSchemaModel(model, { emitInputFn = true } = {}) {
  const regexes = [];
  const regexIdxByKey = new Map();
  const regressRegexes = [];
  const regressIdxByKey = new Map();
  const addPattern = (jsPattern) => {
    const tr = translateJsRegexToRust(jsPattern);
    if (tr.ok) {
      if (regexIdxByKey.has(jsPattern)) return { useRegress: false, idx: regexIdxByKey.get(jsPattern) };
      const idx = regexes.length;
      regexIdxByKey.set(jsPattern, idx);
      regexes.push(rustStringLit(tr.pattern));
      return { useRegress: false, idx };
    }
    if (regressIdxByKey.has(jsPattern)) return { useRegress: true, idx: regressIdxByKey.get(jsPattern) };
    const idx = regressRegexes.length;
    regressIdxByKey.set(jsPattern, idx);
    regressRegexes.push(rustStringLit(jsPattern));
    return { useRegress: true, idx };
  };

  const consts = [];
  const constIdxByJson = new Map();
  const addConst = (value) => {
    const json = JSON.stringify(value);
    if (constIdxByJson.has(json)) return constIdxByJson.get(json);
    const idx = consts.length;
    constIdxByJson.set(json, idx);
    consts.push(rustStringLit(json));
    return idx;
  };

  const valueEqExpr = (v) => {
    if (v === null) return 'd.is_null()';
    if (typeof v === 'boolean') return `d.as_bool() == Some(${v ? 'true' : 'false'})`;
    if (typeof v === 'number') {
      return `d.as_f64() == Some(${rustFloatLit(v)})`;
    }
    if (typeof v === 'string') return `d.as_str() == Some(${rustStringLit(v)})`;
    return `__eq(d, __const_val(${addConst(v)}))`;
  };

  const lowerExtraMatchers = (knownKeys, patternKeys) => {
    const knownExpr = knownKeys.length > 0
      ? `&[${knownKeys.map(rustStringLit).join(', ')}]`
      : '&[]';
    const patMatchExpr = patternKeys.length > 0
      ? `|__k| ${patternKeys.map((pat) => {
          const p = addPattern(pat);
          return p.useRegress
            ? `__regress_at(${p.idx}).find(__k).is_some()`
            : `__regex_at(${p.idx}).is_match(__k)`;
        }).join(' || ')}`
      : '|_| false';
    return { knownExpr, patMatchExpr };
  };

  const lowerRule = (rule) => {
    switch (rule.kind) {
      case 'falseSchema':
        return {
          kind: 'falseSchema',
          ...makeErrFields(rule.schemaPath, rule.keyword, rule.params, rule.message, emitInputFn),
        };
      case 'type':
        return {
          kind: 'type',
          testExpr: lowerTypeExpr(rule.testTypes ?? rule.types),
          ...makeErrFields(rule.schemaPath, rule.keyword, rule.params, rule.message, emitInputFn),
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
          ...makeErrFields(rule.schemaPath, rule.keyword, rule.params, rule.message, emitInputFn),
        };
      case 'enum':
        return {
          kind: 'enum',
          matchExpr: rule.values.length > 0 ? rule.values.map(valueEqExpr).join(' || ') : 'false',
          ...makeErrFields(rule.schemaPath, rule.keyword, rule.params, rule.message, emitInputFn),
        };
      case 'not':
        return {
          kind: 'not',
          fnName: rule.placeId !== null ? fnNameFor(rule.placeId) : null,
          ...makeErrFields(rule.schemaPath, rule.keyword, rule.params, rule.message, emitInputFn, rule.forbidden),
        };
      case 'anyOf':
        return {
          kind: 'anyOf',
          fns: rule.branchPlaceIds.map(fnNameFor),
          schemaPathLit: rustStringLit(rule.schemaPath),
        };
      case 'oneOf':
        return {
          kind: 'oneOf',
          fns: rule.branchPlaceIds.map(fnNameFor),
          schemaPathLit: rustStringLit(rule.schemaPath),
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
            ? makeErrFields(rule.schemaPath, rule.keyword, rule.thenParams, rule.thenMessage, emitInputFn)
            : null,
          elseErr: rule.elsePlaceId !== null
            ? makeErrFields(rule.schemaPath, rule.keyword, rule.elseParams, rule.elseMessage, emitInputFn)
            : null,
        };
      case 'numberBound':
        return {
          kind: 'numberBound',
          failOp: rule.failOp,
          limitExpr: rustFloatLit(rule.limit),
          ...makeErrFields(rule.schemaPath, rule.keyword, rule.params, rule.message, emitInputFn),
        };
      case 'multipleOf': {
        const parsed = parseRustMultipleOfDivisor(rule.multipleOf);
        if (!parsed) {
          throw new Error(`Cannot lower multipleOf divisor ${rule.multipleOf} for Rust own validator`);
        }
        return {
          kind: 'multipleOf',
          mFloatLit: rustFloatLit(rule.multipleOf),
          mDigitsLit: `${parsed.digits}u64`,
          mExpLit: `${parsed.exp}i32`,
          ...makeErrFields(rule.schemaPath, rule.keyword, rule.params, rule.message, emitInputFn),
        };
      }
      case 'stringLength':
        return {
          kind: 'stringLength',
          failOp: rule.failOp,
          limitExpr: rustUsizeLit(rule.limit),
          ...makeErrFields(rule.schemaPath, rule.keyword, rule.params, rule.message, emitInputFn),
        };
      case 'pattern': {
        const p = addPattern(rule.pattern);
        return {
          kind: 'pattern',
          regexIdx: p.idx,
          useRegress: p.useRegress,
          ...makeErrFields(rule.schemaPath, rule.keyword, rule.params, rule.message, emitInputFn),
        };
      }
      case 'format':
        return {
          kind: 'format',
          testExpr: lowerFormatExpr(rule.format),
          ...makeErrFields(rule.schemaPath, rule.keyword, rule.params, rule.message, emitInputFn),
        };
      case 'arrayLength':
        return {
          kind: 'arrayLength',
          failOp: rule.failOp,
          limitExpr: rustUsizeLit(rule.limit),
          ...makeErrFields(rule.schemaPath, rule.keyword, rule.params, rule.message, emitInputFn),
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
          limitExpr: rustUsizeLit(rule.limit),
          ...makeErrFields(rule.schemaPath, rule.keyword, rule.params, rule.message, emitInputFn),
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
          ...makeErrFields(rule.schemaPath, rule.keyword, rule.params, rule.message, emitInputFn),
        };
      case 'uniqueItems':
        return {
          kind: 'uniqueItems',
          scalarPredExpr: rule.uniqueMode === 'scalar'
            ? `Some(|x| ${lowerTypeExpr(rule.scalarTypes, 'x')})`
            : 'None',
          schemaPathLit: rustStringLit(rule.schemaPath),
        };
      case 'defaults':
        return {
          kind: 'defaults',
          items: markStrictArray(rule.items.map((item) => ({
            keyLit: rustStringLit(item.key),
            valueExpr: item.isComplex
              ? `__const_val(${addConst(item.value)}).clone()`
              : (item.value === null
                  ? 'Value::Null'
                  : typeof item.value === 'boolean'
                    ? `Value::Bool(${item.value ? 'true' : 'false'})`
                    : typeof item.value === 'string'
                      ? `Value::String(${rustStringLit(item.value)}.to_string())`
                      : (Number.isSafeInteger(item.value) && !Object.is(item.value, -0))
                        ? `Value::from(${item.value}_i64)`
                        : `Value::from(${rustFloatLit(item.value)})`),
          }))),
        };
      case 'propertyCount':
        return {
          kind: 'propertyCount',
          failOp: rule.failOp,
          limitExpr: rustUsizeLit(rule.limit),
          ...makeErrFields(rule.schemaPath, rule.keyword, rule.params, rule.message, emitInputFn),
        };
      case 'required':
        return {
          kind: 'required',
          items: markStrictArray(rule.items.map((item) => ({
            keyLit: rustStringLit(item.key),
            ...makeErrFields(item.schemaPath, rule.keyword, item.params, item.message, emitInputFn),
          }))),
        };
      case 'propertyNames':
        return {
          kind: 'propertyNames',
          fnName: fnNameFor(rule.placeId),
          schemaPathLit: rustStringLit(rule.schemaPath),
          messageLit: rustStringLit(rule.message),
        };
      case 'additionalPropertiesFalse': {
        const { knownExpr, patMatchExpr } = lowerExtraMatchers(rule.knownKeys, rule.patternKeys);
        return {
          kind: 'additionalPropertiesFalse',
          knownExpr,
          patMatchExpr,
          schemaPathLit: rustStringLit(rule.schemaPath),
          messageLit: rustStringLit(rule.message),
        };
      }
      case 'additionalPropertiesSchema': {
        const { knownExpr, patMatchExpr } = lowerExtraMatchers(rule.knownKeys, rule.patternKeys);
        return {
          kind: 'additionalPropertiesSchema',
          knownExpr,
          patMatchExpr,
          fnName: fnNameFor(rule.placeId),
        };
      }
      case 'properties':
        return {
          kind: 'properties',
          items: markStrictArray(rule.items.map((item) => ({
            keyLit: rustStringLit(item.key),
            pointerSuffixLit: rustStringLit('/' + item.pointerSegment),
            fnName: fnNameFor(item.placeId),
          }))),
        };
      case 'patternProperties':
        return {
          kind: 'patternProperties',
          items: markStrictArray(rule.items.map((item) => {
            const p = addPattern(item.pattern);
            return {
              regexIdx: p.idx,
              useRegress: p.useRegress,
              fnName: fnNameFor(item.placeId),
            };
          })),
        };
      case 'dependentRequired':
        return {
          kind: 'dependentRequired',
          items: markStrictArray(rule.items.map((item) => ({
            keyLit: rustStringLit(item.key),
            deps: markStrictArray(item.deps.map((dep) => ({
              missingKeyLit: rustStringLit(dep.missingProperty),
              ...makeErrFields(dep.schemaPath, rule.keyword, dep.params, dep.message, emitInputFn),
            }))),
          }))),
        };
      case 'dependentSchemas':
        return {
          kind: 'dependentSchemas',
          items: markStrictArray(rule.items.map((item) => ({
            keyLit: rustStringLit(item.key),
            fnName: fnNameFor(item.placeId),
          }))),
        };
      default:
        // Forward unhandled kinds so place.rs.njk fails closed via {{ rule.unhandledKind }}.
        return { kind: rule.kind };
    }
  };

  const places = markStrictArray(
    model.places.map((place) => ({
      fnName: fnNameFor(place.id),
      memo: Boolean(place.memo),
      memoId: place.id,
      groups: markStrictArray(
        place.groups.map((group) => ({
          guardExpr: group.guardType ? GUARD_EXPRS[group.guardType] : null,
          elseErr: group.elseTypeError
            ? makeErrFields(
                group.elseTypeError.schemaPath,
                group.elseTypeError.keyword,
                group.elseTypeError.params,
                group.elseTypeError.message,
                emitInputFn
              )
            : null,
          rules: markStrictArray(group.rules.map(lowerRule)),
        }))
      ),
    }))
  );

  const formats = Array.isArray(model.formats) ? model.formats : [];
  const formatsCore = formats.some((f) => CORE_FORMAT_NAMES.has(f));
  const formatsRegex = formats.some((f) => REGEX_FORMAT_NAMES.has(f));
  const formatsRegress = formats.some((f) => REGRESS_FORMAT_NAMES.has(f));
  const needsRegex = Boolean(regexes.length > 0 || formatsRegex);
  const needsRegress = Boolean(regressRegexes.length > 0 || formatsRegress);

  return {
    rootFn: fnNameFor(model.rootPlaceId),
    helpers: {
      equal: Boolean(model.helpers.equal),
      duplicate: Boolean(model.helpers.duplicate),
      anyOf: Boolean(model.helpers.anyOf),
      oneOf: Boolean(model.helpers.oneOf),
      escapePointer: Boolean(model.helpers.escapePointer),
      multipleOf: Boolean(model.helpers.multipleOf),
      extraKeys: Boolean(model.helpers.extraKeys),
      formatsCore,
      formatsRegex,
      formatsRegress,
      memo: Boolean(model.helpers.memo),
    },
    needsRegex,
    needsRegress,
    regexes: markStrictArray(regexes),
    regressRegexes: markStrictArray(regressRegexes),
    consts: markStrictArray(consts),
    places,
  };
}

/**
 * Build the sealed `schemaView` for Rust `src/bin/cli/core/validate/index.rs.njk`.
 *
 * Fixed keys (`mode`, `own`), zero `undefined`, pure data only.
 *
 * @param {{ schema?: object|boolean|null, model?: object|null, decision?: { mode: string, reasons: string[] } }} [params]
 */
export function buildRustSchemaView({
  schema = null,
  model = null,
  decision = { mode: 'none', reasons: [] },
} = {}) {
  const mode = decision.mode;
  const own = mode === 'own'
    ? lowerRustSchemaModel(model ?? buildSchemaModel(schema))
    : null;
  return {
    mode,
    own,
  };
}

/**
 * Compile all MCP tool input/output schemas for Rust into sealed own-validator modules.
 * Legacy dialects (`draft-06`, `draft-07`, `2019-09`) are normalized for validation only;
 * the raw JSON strings served by `tools/list` stay verbatim.
 */
export function buildRustMcpSchemaViews(base = {}) {
  const validators = [];
  let needsRegex = false;
  let needsRegress = false;
  if (!base.mcpEnabled) {
    return { validators: markStrictArray(validators), needsRegex, needsRegress };
  }
  const compileOne = (modName, jsonStr, label) => {
    let raw;
    try {
      raw = JSON.parse(jsonStr);
    } catch (err) {
      throw new Error(`Invalid JSON for ${label}: ${err.message}`);
    }
    const norm = normalizeToDraft2020_12(raw);
    if (!norm.ok) {
      throw new Error(`${label} cannot be compiled, so its MCP server could not start: ${norm.reason}`);
    }
    const check = inspectSchema(norm.schema, { runtime: 'rust' });
    if (!check.ok) {
      const detail = check.faults.map((f) => `${f.path || '/'} (${f.keyword}): ${f.message}`).join('; ');
      const hasUncovered = check.faults.some((f) => !f.invalid);
      const hint = hasUncovered
        ? (modName === '__fnet_mcp_tool_input'
            ? ' An MCP server always checks its arguments, so features.runtime.validate_input: false does not help while features.cli.mcp.enabled is true. Write the schema without this keyword.'
            : ' Write the schema without this keyword.')
        : '';
      throw new Error(`${label} cannot be compiled, so its MCP server could not start: ${detail}${hint}`);
    }
    const own = lowerRustSchemaModel(buildSchemaModel(norm.schema, { useDefaults: false }), { emitInputFn: false });
    if (own.needsRegex) needsRegex = true;
    if (own.needsRegress) needsRegress = true;
    validators.push({ modName, own });
  };
  if (Array.isArray(base.mcpFlowTools) && base.mcpFlowTools.length > 0) {
    for (let i = 0; i < base.mcpFlowTools.length; i++) {
      const t = base.mcpFlowTools[i];
      if (t.inputSchemaJson) {
        compileOne(`__fnet_mcp_flow_tool_${i}_in`, t.inputSchemaJson, `MCP tool ${t.nameLiteral || i} input schema`);
      }
      if (t.outputSchemaJson) {
        compileOne(`__fnet_mcp_flow_tool_${i}_out`, t.outputSchemaJson, `MCP tool ${t.nameLiteral || i} output schema`);
      }
    }
  } else {
    if (base.mcpToolHasInputSchema && base.mcpToolInputSchemaJson) {
      compileOne('__fnet_mcp_tool_input', base.mcpToolInputSchemaJson, 'MCP tool input schema');
    }
    if (base.mcpToolOutputSchemaJson) {
      compileOne('__fnet_mcp_tool_output', base.mcpToolOutputSchemaJson, 'MCP tool output schema');
    }
  }
  return { validators: markStrictArray(validators), needsRegex, needsRegress };
}
