import { isExprIR } from '../../flow-frontend/expr-ir.js';
import { toRustStringLiteral } from './api/init-features.js';
import {
  parseRustMemberPath,
  formatInvalidMemberPathError,
} from './member-path.js';

/**
 * Scan Rust source text and return sorted `[start, end)` ranges of every comment and literal
 * that Flownet marker substitution (`v::`, `for::`, `m::`) must NEVER touch:
 *   - line comments (`// ...`)
 *   - nested block comments (`/` + `* ... *` + `/`)
 *   - normal / byte / C string literals `"..."`, `b"..."`, `c"..."`
 *   - raw / byte-raw / C-raw string literals `r"..."`, `r#"..."#`, `br#"..."#`, `cr#"..."#`
 *   - char and byte-char literals `'x'`, `'"'`, `'\''`, `'\u{1F600}'`, `b'"'`
 *     (while preserving Rust lifetimes like `'a` and `'static` as non-literals)
 *
 * Generalized from `stripRustCommentsAndStrings` in `src/builder/runtimes/rust/api/init-features.js`.
 *
 * @param {string} source
 * @returns {Array<[number, number]>}
 */
export function rustLiteralRanges(source) {
  const ranges = [];
  const n = source.length;
  let i = 0;

  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];

    // Line comment: // ... \n
    if (ch === '/' && next === '/') {
      const start = i;
      i += 2;
      while (i < n && source[i] !== '\n') i++;
      ranges.push([start, i]);
      continue;
    }

    // Nested block comment: /* /* ... */ */
    if (ch === '/' && next === '*') {
      const start = i;
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (source[i] === '/' && source[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (source[i] === '*' && source[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      ranges.push([start, i]);
      continue;
    }

    const prevIsIdent = i > 0 && /[A-Za-z0-9_]/.test(source[i - 1]);

    // Raw string literals: r"...", r#"..."#, br"...", br#"..."#, cr"...", cr#"..."#
    if (!prevIsIdent) {
      let rawPrefixLen = 0;
      if (ch === 'r' && (next === '"' || next === '#')) {
        rawPrefixLen = 1;
      } else if ((ch === 'b' || ch === 'c') && next === 'r' && (source[i + 2] === '"' || source[i + 2] === '#')) {
        rawPrefixLen = 2;
      }
      if (rawPrefixLen > 0) {
        const start = i;
        let j = i + rawPrefixLen;
        let hashes = 0;
        while (j < n && source[j] === '#') {
          hashes++;
          j++;
        }
        if (j < n && source[j] === '"') {
          j++;
          const closing = '"' + '#'.repeat(hashes);
          const endIdx = source.indexOf(closing, j);
          i = endIdx === -1 ? n : endIdx + closing.length;
          ranges.push([start, i]);
          continue;
        }
      }
    }

    // Byte / C string literal: b"..." or c"..."
    if (!prevIsIdent && (ch === 'b' || ch === 'c') && next === '"') {
      const start = i;
      i += 2;
      while (i < n) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      ranges.push([start, i]);
      continue;
    }

    // Normal string literal: "..."
    if (ch === '"') {
      const start = i;
      i++;
      while (i < n) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      ranges.push([start, i]);
      continue;
    }

    // Byte-char literal b'...' or char literal '...' (without misclassifying lifetimes like 'a / 'static)
    const isByteCharStart = !prevIsIdent && ch === 'b' && next === "'";
    if (isByteCharStart || ch === "'") {
      const start = i;
      const q = isByteCharStart ? i + 1 : i;
      const afterQ = source[q + 1];
      if (afterQ === '\\') {
        // Escaped char literal: '\'', '\"', '\n', '\x7f', '\u{10FFFF}'
        let j = q + 2;
        if (j < n) j++;
        while (j < n && source[j] !== "'" && source[j] !== '\n' && j - q <= 14) j++;
        if (j < n && source[j] === "'") {
          i = j + 1;
          ranges.push([start, i]);
          continue;
        }
      } else if (afterQ !== undefined && afterQ !== "'" && afterQ !== '\n') {
        const cp = source.codePointAt(q + 1);
        const cpLen = cp > 0xffff ? 2 : 1;
        if (source[q + 1 + cpLen] === "'") {
          i = q + 1 + cpLen + 1;
          ranges.push([start, i]);
          continue;
        }
      }
    }

    i++;
  }

  return ranges;
}

function inRanges(ranges, pos) {
  for (let i = 0; i < ranges.length; i++) {
    const [start, end] = ranges[i];
    if (pos < start) return false;
    if (pos < end) return true;
  }
  return false;
}

/**
 * Split a comma-separated Rust argument list at top-level parentheses/brackets/braces,
 * ignoring commas inside Rust strings/chars/comments.
 */
function splitTopLevelArgs(argStr) {
  const trimmed = argStr.trim();
  if (!trimmed) return [];
  const ranges = rustLiteralRanges(trimmed);
  const parts = [];
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let start = 0;

  for (let i = 0; i < trimmed.length; i++) {
    if (inRanges(ranges, i)) continue;
    const ch = trimmed[i];
    if (ch === '(') depthParen++;
    else if (ch === ')') depthParen--;
    else if (ch === '[') depthBracket++;
    else if (ch === ']') depthBracket--;
    else if (ch === '{') depthBrace++;
    else if (ch === '}') depthBrace--;
    else if (ch === ',' && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
      parts.push(trimmed.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(trimmed.slice(start).trim());
  return parts.filter(Boolean);
}

/**
 * Find the matching closing `)` for an opening `(` at `openIdx` outside protected literal/comment ranges.
 */
function findMatchingParen(source, openIdx, ranges) {
  let depth = 0;
  for (let i = openIdx; i < source.length; i++) {
    if (inRanges(ranges, i)) continue;
    if (source[i] === '(') depth++;
    else if (source[i] === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function emitMemberStepsSlice(steps) {
  const items = steps.map((step) => {
    if (step.kind === 'index') {
      return step.optional
        ? `crate::core::flow_engine::MemberStep::opt_index(${step.value})`
        : `crate::core::flow_engine::MemberStep::index(${step.value})`;
    }
    const lit = toRustStringLiteral(step.value);
    return step.optional
      ? `crate::core::flow_engine::MemberStep::opt_key(${lit})`
      : `crate::core::flow_engine::MemberStep::key(${lit})`;
  });
  return `&[${items.join(', ')}]`;
}

function emitVarAccessInExpr(pathStr, kind) {
  const parsed = parseRustMemberPath(pathStr);
  if (!parsed.ok) {
    throw new Error(formatInvalidMemberPathError({ kind, rawPath: pathStr }));
  }
  const rootLit = toRustStringLiteral(parsed.root);
  if (parsed.steps.length === 0) {
    return kind === 'for' ? `flow.get_for(${rootLit})` : `flow.get_var(${rootLit})`;
  }
  const stepsSlice = emitMemberStepsSlice(parsed.steps);
  return kind === 'for'
    ? `flow.get_for_steps(${rootLit}, ${stepsSlice})`
    : `flow.get_var_steps(${rootLit}, ${stepsSlice})`;
}

function emitVarAccessOpt(pathStr, kind, opts) {
  const parsed = parseRustMemberPath(pathStr);
  if (!parsed.ok) {
    throw new Error(
      formatInvalidMemberPathError({ kind, rawPath: pathStr, location: opts?.location })
    );
  }
  const rootLit = toRustStringLiteral(parsed.root);
  if (parsed.steps.length === 0) {
    return kind === 'for' ? `flow.get_for_opt(${rootLit})` : `flow.get_var_opt(${rootLit})`;
  }
  const stepsSlice = emitMemberStepsSlice(parsed.steps);
  return kind === 'for'
    ? `flow.get_for_steps_opt(${rootLit}, ${stepsSlice})?`
    : `flow.get_var_steps_opt(${rootLit}, ${stepsSlice})?`;
}

function emitModuleCallInExpr(modName, rawArgs, opts) {
  const resolveModule = opts?.resolveModule;
  const fnIdent = typeof resolveModule === 'function' ? resolveModule(modName) : null;
  if (!fnIdent) {
    throw new Error(`Module 'm::${modName}' is not in scope (either undefined or not marked with 'export:').`);
  }
  const args = splitTopLevelArgs(rawArgs);
  if (args.length === 0) {
    return `${fnIdent}(flow, ctx, Vec::new()).await?.unwrap_or(serde_json::Value::Null)`;
  }
  const loweredItems = args.map(
    (a) => `WrapValue(Some(${wrapRustExpr(substituteRustMarkers(a, opts))})).into_flow_opt()?.unwrap_or(serde_json::Value::Null)`
  );
  return `${fnIdent}(flow, ctx, vec![${loweredItems.join(', ')}]).await?.unwrap_or(serde_json::Value::Null)`;
}

function emitModuleCallOpt(modName, rawArgs, opts) {
  const resolveModule = opts?.resolveModule;
  const fnIdent = typeof resolveModule === 'function' ? resolveModule(modName) : null;
  if (!fnIdent) {
    throw new Error(`Module 'm::${modName}' is not in scope (either undefined or not marked with 'export:').`);
  }
  const args = splitTopLevelArgs(rawArgs);
  if (args.length === 0) {
    return `${fnIdent}(flow, ctx, Vec::new()).await?`;
  }
  const loweredItems = args.map(
    (a) => `WrapValue(Some(${wrapRustExpr(substituteRustMarkers(a, opts))})).into_flow_opt()?.unwrap_or(serde_json::Value::Null)`
  );
  return `${fnIdent}(flow, ctx, vec![${loweredItems.join(', ')}]).await?`;
}

/**
 * Substitute embedded Flownet markers (`v::`, `for::`, `m::`) inside a verbatim Rust `e::`
 * expression while leaving Rust comments, strings, raw strings, char literals, lifetimes,
 * and standard Rust paths (`std::...`, `serde_json::...`) untouched.
 *
 * Supports full dotted/indexed path markers (`v::user.id`, `v::items[0].name`, `for::item.id`)
 * as well as dash-subtraction (`count-v::total`).
 *
 * Borrow model: `flow.get_var*` / `flow.get_for*` take `&FlowState` and return owned
 * `serde_json::Value` (cloning briefly under interior lock), avoiding borrow conflicts when
 * multiple markers appear in one expression or across `.await` points.
 *
 * @param {string} source
 * @param {{ resolveModule?: (name: string) => string | null }} [opts]
 * @returns {string}
 */
export function substituteRustMarkers(source, opts = {}) {
  if (typeof source !== 'string') return String(source);
  const ranges = rustLiteralRanges(source);

  // First pass: rewrite `m::<name>(...)` module calls (handling nested parens & recursive markers)
  const modPattern = /([a-z][a-z0-9_-]*)::([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  let out = '';
  let lastIdx = 0;
  let match;

  while ((match = modPattern.exec(source)) !== null) {
    const offset = match.index;
    if (inRanges(ranges, offset)) continue;

    let proc = match[1];
    const modName = match[2];
    let before = '';
    if (proc !== 'm' && proc.includes('-')) {
      const last = proc.slice(proc.lastIndexOf('-') + 1);
      if (last === 'm') {
        before = proc.slice(0, proc.length - last.length);
        proc = 'm';
      }
    }
    if (proc !== 'm') continue;

    const openParenIdx = offset + match[0].length - 1;
    const closeParenIdx = findMatchingParen(source, openParenIdx, ranges);
    if (closeParenIdx === -1) continue;

    const innerArgs = source.slice(openParenIdx + 1, closeParenIdx);
    out += source.slice(lastIdx, offset) + before + emitModuleCallInExpr(modName, innerArgs, opts);
    lastIdx = closeParenIdx + 1;
    modPattern.lastIndex = lastIdx;
  }
  const afterMods = lastIdx === 0 ? source : out + source.slice(lastIdx);

  // Second pass: rewrite `v::<path>` and `for::<path>` markers outside protected literal/comment ranges.
  const ranges2 = afterMods === source ? ranges : rustLiteralRanges(afterMods);
  const pathPattern = /([a-z][a-z0-9_-]*)::([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+\b(?!\s*(?:\(|::<))|\[[0-9]+\])*)/g;

  return afterMods.replace(pathPattern, (full, proc, pathStr, offset) => {
    if (inRanges(ranges2, offset)) return full;

    let before = '';
    if (proc !== 'v' && proc !== 'for' && proc !== 'f' && proc.includes('-')) {
      const last = proc.slice(proc.lastIndexOf('-') + 1);
      if (last === 'v' || last === 'for' || last === 'f') {
        before = proc.slice(0, proc.length - last.length);
        proc = last;
      }
    }

    if (proc === 'v' || proc === 'for') {
      return before + emitVarAccessInExpr(pathStr, proc);
    }
    if (proc === 'f') {
      throw new Error(`Form expression 'f::${pathStr}' is not supported in the Rust runtime (forms require a browser/Bun runtime).`);
    }
    return full;
  });
}

function hasOuterBraces(trimmed) {
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false;
  const ranges = rustLiteralRanges(trimmed);
  let depth = 0;
  for (let i = 0; i < trimmed.length; i++) {
    if (inRanges(ranges, i)) continue;
    if (trimmed[i] === '{') depth++;
    else if (trimmed[i] === '}') {
      depth--;
      if (depth === 0) return i === trimmed.length - 1;
    }
  }
  return false;
}

function hasTopLevelSemicolon(code) {
  const ranges = rustLiteralRanges(code);
  let depth = 0;
  for (let i = 0; i < code.length; i++) {
    if (inRanges(ranges, i)) continue;
    const ch = code[i];
    if (ch === '{' || ch === '(' || ch === '[') depth++;
    else if (ch === '}' || ch === ')' || ch === ']') {
      if (depth > 0) depth--;
    } else if (ch === ';' && depth === 0) {
      return true;
    }
  }
  return false;
}

function wrapRustExpr(code) {
  const trimmed = code.trim();
  if (hasOuterBraces(trimmed)) {
    return trimmed;
  }
  if (hasTopLevelSemicolon(trimmed)) {
    return `{ ${trimmed} }`;
  }
  return trimmed;
}

const CONST_JSON_THRESHOLD = 16;
const CONST_JSON_MAX_DEPTH = 120;

function inspectRustConstant(expr, depth = 0) {
  if (
    expr === undefined ||
    expr === null ||
    typeof expr === 'boolean' ||
    typeof expr === 'number' ||
    typeof expr === 'string'
  ) {
    return { isConst: true, nodeCount: 1, maxDepth: depth };
  }
  if (Array.isArray(expr)) {
    let nodeCount = 1;
    let maxDepth = depth;
    for (const item of expr) {
      const sub = inspectRustConstant(item, depth + 1);
      if (!sub.isConst) return { isConst: false, nodeCount: 0, maxDepth: depth };
      nodeCount += sub.nodeCount;
      if (sub.maxDepth > maxDepth) maxDepth = sub.maxDepth;
    }
    return { isConst: true, nodeCount, maxDepth };
  }
  if (isExprIR(expr)) {
    if (expr.$expr !== 'object') {
      return { isConst: false, nodeCount: 0, maxDepth: depth };
    }
    let nodeCount = 1;
    let maxDepth = depth;
    for (const [, v] of expr.entries || []) {
      if (v === undefined) continue;
      const sub = inspectRustConstant(v, depth + 1);
      if (!sub.isConst) return { isConst: false, nodeCount: 0, maxDepth: depth };
      nodeCount += sub.nodeCount;
      if (sub.maxDepth > maxDepth) maxDepth = sub.maxDepth;
    }
    return { isConst: true, nodeCount, maxDepth };
  }
  if (typeof expr === 'object') {
    let nodeCount = 1;
    let maxDepth = depth;
    for (const [, v] of Object.entries(expr)) {
      if (v === undefined) continue;
      const sub = inspectRustConstant(v, depth + 1);
      if (!sub.isConst) return { isConst: false, nodeCount: 0, maxDepth: depth };
      nodeCount += sub.nodeCount;
      if (sub.maxDepth > maxDepth) maxDepth = sub.maxDepth;
    }
    return { isConst: true, nodeCount, maxDepth };
  }
  return { isConst: false, nodeCount: 0, maxDepth: depth };
}

function serializeRustConstantJson(expr) {
  if (expr === undefined || expr === null) return 'null';
  if (typeof expr === 'boolean') return expr ? 'true' : 'false';
  if (typeof expr === 'number') {
    if (!Number.isFinite(expr)) return 'null';
    if (Object.is(expr, -0)) return '-0.0';
    if (Number.isSafeInteger(expr)) return String(expr);
    const s = String(expr);
    if (Number.isInteger(expr) && !/[.eE]/.test(s)) return `${s}.0`;
    return s;
  }
  if (typeof expr === 'string') return JSON.stringify(expr.toWellFormed());
  if (Array.isArray(expr)) {
    return `[${expr.map((item) => serializeRustConstantJson(item)).join(',')}]`;
  }
  const entries = isExprIR(expr) && expr.$expr === 'object' ? expr.entries : Object.entries(expr);
  const parts = [];
  for (const [k, v] of entries) {
    if (v === undefined) continue;
    parts.push(`${JSON.stringify(String(k).toWellFormed())}:${serializeRustConstantJson(v)}`);
  }
  return `{${parts.join(',')}}`;
}

function toRustRawStringLiteral(str) {
  let hashes = 1;
  while (str.includes(`"${'#'.repeat(hashes)}`)) {
    hashes++;
  }
  const pad = '#'.repeat(hashes);
  return `r${pad}"${str}"${pad}`;
}

function maybeEmitLazyConstant(expr) {
  const info = inspectRustConstant(expr, 0);
  if (!info.isConst || info.nodeCount < CONST_JSON_THRESHOLD || info.maxDepth > CONST_JSON_MAX_DEPTH) {
    return null;
  }
  const json = serializeRustConstantJson(expr);
  return `{ static __C: std::sync::LazyLock<serde_json::Value> = std::sync::LazyLock::new(|| serde_json::from_str(${toRustRawStringLiteral(json)}).unwrap()); Some(__C.clone()) }`;
}

function emitRustScalarValue(expr) {
  if (expr === undefined || expr === null) return 'serde_json::Value::Null';
  if (typeof expr === 'boolean') return `serde_json::Value::Bool(${expr ? 'true' : 'false'})`;
  if (typeof expr === 'number') {
    if (!Number.isFinite(expr)) return 'serde_json::Value::Null';
    if (Object.is(expr, -0)) return 'serde_json::json!(-0.0_f64)';
    if (Number.isSafeInteger(expr)) return `serde_json::json!(${expr}_i64)`;
    return `serde_json::json!(${JSON.stringify(expr)}_f64)`;
  }
  if (typeof expr === 'string') return `serde_json::Value::String(${toRustStringLiteral(expr)}.to_string())`;
  return null;
}

function emitRustArrayItem(item, opts) {
  const scalar = emitRustScalarValue(item);
  if (scalar !== null) return scalar;
  if (Array.isArray(item) && item.length === 0) return 'serde_json::Value::Array(Vec::new())';
  return `(${emitRustExpr(item, opts)}).unwrap_or(serde_json::Value::Null)`;
}

function emitRustObjectEntries(entries, opts) {
  if (entries.length === 0) {
    return 'Some(serde_json::Value::Object(serde_json::Map::new()))';
  }
  const inserts = entries
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `if let Some(__v) = ${emitRustExpr(v, opts)} { __m.insert(${toRustStringLiteral(String(k))}.to_string(), __v); }`);
  return `{ let mut __m = serde_json::Map::new(); ${inserts.join(' ')} Some(serde_json::Value::Object(__m)) }`;
}

/**
 * Lower a runtime-independent `ExprIR` node into a Rust expression that evaluates to
 * `Option<serde_json::Value>` (`None` = undefined, `Some(Value)` = JSON value).
 *
 * @param {*} expr
 * @param {{ resolveModule?: (name: string) => string | null }} [opts]
 * @returns {string}
 */
export function emitRustExpr(expr, opts = {}) {
  if (expr === undefined) {
    return 'None';
  }
  const scalar = emitRustScalarValue(expr);
  if (scalar !== null) {
    return `Some(${scalar})`;
  }
  if (Array.isArray(expr)) {
    if (expr.length === 0) return 'Some(serde_json::Value::Array(Vec::new()))';
    const lazy = maybeEmitLazyConstant(expr);
    if (lazy) return lazy;
    const items = expr.map((item) => emitRustArrayItem(item, opts));
    return `Some(serde_json::Value::Array(vec![${items.join(', ')}]))`;
  }
  if (isExprIR(expr)) {
    switch (expr.$expr) {
      case 'v':
        return emitVarAccessOpt(expr.path, 'v', opts);
      case 'for':
        return emitVarAccessOpt(expr.path, 'for', opts);
      case 'm': {
        const callMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*\(([\s\S]*)\)$/.exec(expr.path.trim());
        if (callMatch) {
          return emitModuleCallOpt(callMatch[1], callMatch[2], opts);
        }
        return emitModuleCallOpt(expr.path.trim(), '', opts);
      }
      case 'f':
        throw new Error(`Form expression 'f::${expr.path}' is not supported in the Rust runtime (forms require a browser/Bun runtime).`);
      case 'e': {
        const rustCode = substituteRustMarkers(expr.source, opts);
        return `WrapValue(Some(${wrapRustExpr(rustCode)})).into_flow_opt()?`;
      }
      case 'raw-e': {
        const rustCode = substituteRustMarkers(expr.source, opts);
        return `WrapValue(Some(${wrapRustExpr(rustCode)})).into_flow_opt()?`;
      }
      case 'object': {
        const lazy = maybeEmitLazyConstant(expr);
        if (lazy) return lazy;
        return emitRustObjectEntries(expr.entries, opts);
      }
    }
  }

  const lazy = maybeEmitLazyConstant(expr);
  if (lazy) return lazy;
  return emitRustObjectEntries(Object.entries(expr), opts);
}

/**
 * Lower an `ExprIR` key (such as an `assign` or `result` target variable name) into a Rust `String`
 * expression. Static string keys emit a direct string literal; dynamic `ExprIR` keys evaluate to
 * a string at runtime.
 */
export function emitRustKeyExpr(keyExpr, opts = {}) {
  if (typeof keyExpr === 'string') {
    return toRustStringLiteral(keyExpr);
  }
  return `crate::core::flow_engine::value_to_key_opt((${emitRustExpr(keyExpr, opts)}).as_ref())`;
}
