import { isExprIR } from '../../flow-frontend/expr-ir.js';
import { emitRustExpr, emitRustKeyExpr, rustLiteralRanges, substituteRustMarkers } from './lower-ir.js';
import { toRustStringLiteral } from './api/init-features.js';

const RUST_KEYWORDS = new Set([
  'as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else', 'enum',
  'extern', 'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod', 'move',
  'mut', 'pub', 'ref', 'return', 'self', 'Self', 'static', 'struct', 'super', 'trait', 'true',
  'type', 'unsafe', 'use', 'where', 'while', 'abstract', 'become', 'box', 'do', 'final',
  'macro', 'override', 'priv', 'try', 'typeof', 'unsized', 'virtual', 'yield',
]);

export function toRustIdent(raw, prefix = 'f_') {
  let ident = String(raw || '')
    .replace(/[^A-Za-z0-9_]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!ident) ident = 'unnamed';
  if (/^[0-9]/.test(ident) || RUST_KEYWORDS.has(ident)) {
    ident = `${prefix}${ident}`;
  }
  return ident;
}

/**
 * Mask Rust string, char, and comment ranges with spaces so signature inspection
 * cannot be fooled by `pub fn` inside comments or literals.
 */
function stripRustLiterals(source) {
  const ranges = rustLiteralRanges(source);
  if (ranges.length === 0) return source;
  const chars = Array.from(source);
  for (const [start, end] of ranges) {
    for (let i = start; i < end && i < chars.length; i++) {
      if (chars[i] !== '\n') chars[i] = ' ';
    }
  }
  return chars.join('');
}

function splitTopLevelCommas(str) {
  const parts = [];
  let depthAngle = 0;
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let start = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '<') depthAngle++;
    else if (ch === '>') depthAngle = Math.max(0, depthAngle - 1);
    else if (ch === '(') depthParen++;
    else if (ch === ')') depthParen = Math.max(0, depthParen - 1);
    else if (ch === '[') depthBracket++;
    else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1);
    else if (ch === '{') depthBrace++;
    else if (ch === '}') depthBrace = Math.max(0, depthBrace - 1);
    else if (ch === ',' && depthAngle === 0 && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
      const piece = str.slice(start, i).trim();
      if (piece) parts.push(piece);
      start = i + 1;
    }
  }
  const tail = str.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

/**
 * Compute brace depth `{` - `}` at byte offset `idx` in literal-stripped Rust source.
 */
function braceDepthAt(clean, idx) {
  let depth = 0;
  for (let i = 0; i < idx && i < clean.length; i++) {
    const ch = clean[i];
    if (ch === '{') depth++;
    else if (ch === '}') depth = Math.max(0, depth - 1);
  }
  return depth;
}

/**
 * Inspect attributes immediately preceding an item at `idx` in literal-stripped Rust source.
 */
function hasCfgTestAttr(clean, idx) {
  let start = idx;
  while (start > 0) {
    const ch = clean[start - 1];
    if (ch === ';' || ch === '{' || ch === '}') break;
    start--;
  }
  const prefix = clean.slice(start, idx);
  return /#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]/.test(prefix);
}

/**
 * Inspect a Rust source file for top-level `pub [async] fn <fnName>(...) [-> Ret]` using our
 * literal-safe Rust lexer. Returns null if no callable top-level non-test function is found.
 */
export function inspectRustFn(source, fnName) {
  const diag = diagnoseRustFn(source, fnName);
  return diag.sig || null;
}

/**
 * Detailed Rust function signature inspection returning either `{ ok: true, sig }` or
 * `{ ok: false, reason: 'nested' | 'cfg_test' | 'missing' }` for actionable build diagnostics.
 */
export function diagnoseRustFn(source, fnName) {
  if (typeof source !== 'string' || !fnName) return { ok: false, reason: 'missing', sig: null };
  const clean = stripRustLiterals(source);
  const escaped = fnName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`\\bpub(?:\\s*\\([^)]*\\))?\\s+(async\\s+)?fn\\s+${escaped}\\b`, 'g');
  let sawNested = false;
  let sawCfgTest = false;
  let m;
  while ((m = re.exec(clean)) !== null) {
    const depth = braceDepthAt(clean, m.index);
    if (depth > 0) {
      sawNested = true;
      continue;
    }
    if (hasCfgTestAttr(clean, m.index)) {
      sawCfgTest = true;
      continue;
    }
    const isAsync = Boolean(m[1]);
    let pos = m.index + m[0].length;
    let hasGenerics = false;
    // Detect optional generic parameter list `<...>`
    while (pos < clean.length && /\s/.test(clean[pos])) pos++;
    if (clean[pos] === '<') {
      hasGenerics = true;
      let gDepth = 0;
      while (pos < clean.length) {
        if (clean[pos] === '<') gDepth++;
        else if (clean[pos] === '>') {
          gDepth--;
          if (gDepth === 0) {
            pos++;
            break;
          }
        }
        pos++;
      }
      while (pos < clean.length && /\s/.test(clean[pos])) pos++;
    }
    if (clean[pos] !== '(') continue;
    const paramStart = pos + 1;
    let pDepth = 0;
    let paramEnd = -1;
    for (let i = pos; i < clean.length; i++) {
      if (clean[i] === '(') pDepth++;
      else if (clean[i] === ')') {
        pDepth--;
        if (pDepth === 0) {
          paramEnd = i;
          break;
        }
      }
    }
    if (paramEnd === -1) continue;

    const rawParams = clean.slice(paramStart, paramEnd).trim();
    const params = rawParams
      ? splitTopLevelCommas(rawParams).map((p) => {
          const colon = p.indexOf(':');
          const rawName = (colon >= 0 ? p.slice(0, colon) : p).replace(/^mut\s+/, '').trim();
          const typeText = (colon >= 0 ? p.slice(colon + 1) : '').trim();
          const normalizedType = typeText.replace(/\s+/g, '');
          const isValue = normalizedType === 'Value' || normalizedType === 'serde_json::Value';
          const isContext = /^&(?:crate::)?Context$/.test(normalizedType);
          const isBorrowedStr = /^&(?:'[A-Za-z_][A-Za-z0-9_]*)?(?:mut)?str$/.test(normalizedType);
          const isOption = /^(?:std::option::|core::option::)?Option</.test(normalizedType);
          return { name: rawName, typeText, isValue, isContext, isBorrowedStr, isOption };
        })
      : [];

    // Inspect optional return type before `{` or `where`
    let after = clean.slice(paramEnd + 1);
    const bodyIdx = after.search(/[{;]/);
    if (bodyIdx >= 0) after = after.slice(0, bodyIdx);
    const whereIdx = after.search(/\bwhere\b/);
    if (whereIdx >= 0) after = after.slice(0, whereIdx);
    const arrowIdx = after.indexOf('->');
    const returnType = arrowIdx >= 0 ? after.slice(arrowIdx + 2).trim() : '';
    const returnsResult = /(?:^|::)Result\s*</.test(returnType);
    const normalizedRet = returnType.replace(/\s+/g, '');
    const returnsUnit =
      normalizedRet === '' ||
      normalizedRet === '()' ||
      /^(?:[A-Za-z0-9_]+::)*Result<\(\)(?:,|>)/.test(normalizedRet);

    return { ok: true, reason: null, sig: { isAsync, returnsResult, returnType, returnsUnit, params, hasGenerics } };
  }
  if (sawCfgTest) return { ok: false, reason: 'cfg_test', sig: null };
  if (sawNested) return { ok: false, reason: 'nested', sig: null };
  return { ok: false, reason: 'missing', sig: null };
}

function parseSrcModuleRef(p) {
  const rawName = p.lib?.name || p.from || p.import || p.call || '';
  const stripped = String(rawName).replace(/^src:/, '').replace(/\.rs$/, '').replace(/\/+$/, '');
  const hasExplicitMember = Boolean(p.from || p.import);
  let memberName = 'default';
  if (p.libMember) {
    memberName = p.libMember;
  } else if (hasExplicitMember && typeof p.call === 'string' && p.call && !p.call.startsWith('use:')) {
    memberName = p.call;
  }
  return { moduleName: stripped, memberName };
}

function parseCrateCallRef(p) {
  const rawLib = String(p.lib?.name || p.from || p.import || p.call || '');
  const stripped = rawLib.replace(/^crate:/, '').trim();
  const hasExplicitMember = Boolean(p.from || p.import);
  const parts = stripped.split('::').filter(Boolean);
  if (parts.length === 0) return { crateName: '', rustPath: '', memberName: '' };

  const crateIdent = parts[0].replace(/-/g, '_');
  if (hasExplicitMember) {
    const member = p.libMember || (typeof p.call === 'string' && !p.call.startsWith('use:') ? p.call : 'default');
    const baseParts = [crateIdent, ...parts.slice(1)];
    return {
      crateName: parts[0],
      crateIdent,
      rustPath: `${baseParts.join('::')}::${member}`,
      memberName: member,
    };
  }

  if (parts.length === 1) {
    return {
      crateName: parts[0],
      crateIdent,
      rustPath: `${crateIdent}::default`,
      memberName: 'default',
    };
  }

  return {
    crateName: parts[0],
    crateIdent,
    rustPath: [crateIdent, ...parts.slice(1)].join('::'),
    memberName: parts[parts.length - 1],
  };
}

/**
 * Inspect `ir` to determine which optional Rust runtime pieces the generated crate needs:
 * - `needsProcess`: `call_bin.rs` + Tokio `process`/`io-util` features (`call: bin:`, `pipeline:`, `shell:`)
 * - `srcCalls`: local `src/<name>.rs` references
 * - `crateCalls`: external `crate:<name>::<fn>` references
 */
export function detectRustFlowRequirements(ir) {
  let needsProcess = false;
  let needsCallBin = false;
  const srcCalls = [];
  const crateCalls = [];

  for (const [key, node] of Object.entries(ir.nodes || {})) {
    if (node.kind === 'pipeline') {
      needsProcess = true;
      continue;
    }
    if (node.kind === 'call') {
      const p = node.payload || {};
      if (p.callKind === 'bin') {
        needsProcess = true;
        needsCallBin = true;
        continue;
      }
      if (p.shorthand === 'shell') {
        needsProcess = true;
        continue;
      }
      if (p.callKind === 'atom') {
        const libName = String(p.lib?.name || p.from || p.import || p.call || '');
        const protocol = p.lib?.protocol || '';
        if (protocol === 'crate:' || libName.startsWith('crate:')) {
          crateCalls.push({ stepKey: key, ...parseCrateCallRef(p) });
        } else if (
          protocol === 'src:' ||
          libName.startsWith('src:') ||
          (!protocol && !/^[a-z]+:/.test(libName))
        ) {
          srcCalls.push({ stepKey: key, ...parseSrcModuleRef(p) });
        }
      }
    }
  }

  return { needsProcess, needsCallBin, srcCalls, crateCalls };
}

const UNSUPPORTED_SHELL_PROCESSORS = new Set([
  'retry', 'each', 'pipe', 'json', 'txt', 'file', 'http', 'encode', 'decode',
  'hash', 'time', 'assert', 'env', 'prompt',
]);

const ALLOWED_SHELL_TOP_KEYS = new Set([
  'commands', 'wdir', 'cwd', 'env', 'onError', 'timeout', 'captureName',
]);

const ALLOWED_SHELL_CMD_KEYS = new Set([
  'command', 'wdir', 'cwd', 'env', 'onError', 'timeout', 'captureName',
]);

function shellUnsupportedError(stepKey, form) {
  return new Error(
    `Step ${stepKey}: shell: '${form}' is not supported in Rust flows yet; ` +
    `use a Bun flow, or call a shell-flow binary via call: bin:.`
  );
}

function shellEntriesOf(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return null;
  if (isExprIR(val)) {
    return val.$expr === 'object' ? val.entries : null;
  }
  return Object.entries(val);
}

function checkShellTemplates(stepKey, val) {
  if (typeof val === 'string') {
    if (/\{\{[\s\S]*?\}\}/.test(val)) {
      throw shellUnsupportedError(stepKey, '{{...}}');
    }
    return;
  }
  if (Array.isArray(val)) {
    for (const item of val) checkShellTemplates(stepKey, item);
    return;
  }
  const entries = shellEntriesOf(val);
  if (entries) {
    for (const [, v] of entries) checkShellTemplates(stepKey, v);
  }
}

function validateShellCommandString(stepKey, raw) {
  if (/\{\{[\s\S]*?\}\}/.test(raw)) {
    throw shellUnsupportedError(stepKey, '{{...}}');
  }
  let cur = raw;
  while (true) {
    const idx = cur.indexOf('::');
    if (idx <= 0) break;
    const proc = cur.slice(0, idx);
    if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(proc)) break;
    if (proc === 'capture') {
      const rest = cur.slice(idx + 2);
      const sep = rest.indexOf('::');
      if (sep === -1 || !rest.slice(0, sep).trim()) {
        throw new Error(
          `Step ${stepKey}: shell: invalid capture expression '${raw}'. Expected 'capture::<name>::<command>'.`
        );
      }
      cur = rest.slice(sep + 2).trim();
      continue;
    }
    if (UNSUPPORTED_SHELL_PROCESSORS.has(proc)) {
      throw shellUnsupportedError(stepKey, `${proc}::`);
    }
    break;
  }
}

function validateShellCommandEntry(stepKey, entry) {
  if (isExprIR(entry) && entry.$expr !== 'object') return; // Dynamic runtime expression
  if (typeof entry === 'string') {
    validateShellCommandString(stepKey, entry);
    return;
  }
  const entries = shellEntriesOf(entry);
  if (entries) {
    const keys = entries.map(([k]) => k);
    const captureEntry = entries.find(([k]) => k.startsWith('capture::'));
    if (captureEntry) {
      if (entries.length > 1) {
        const other = entries.find(([k]) => !k.startsWith('capture::'));
        if (other) throw shellUnsupportedError(stepKey, `${other[0]}:`);
      }
      const [, capVal] = captureEntry;
      if (typeof capVal === 'string') {
        validateShellCommandString(stepKey, capVal);
      } else if (isExprIR(capVal) && capVal.$expr !== 'object') {
        // Dynamic expression
      } else {
        const nestedEntries = shellEntriesOf(capVal);
        if (nestedEntries && nestedEntries.length > 0) {
          throw shellUnsupportedError(stepKey, `${nestedEntries[0][0]}:`);
        }
        throw shellUnsupportedError(stepKey, 'capture:: non-string');
      }
      return;
    }

    // Check every key on the command object
    for (const [k] of entries) {
      if (!ALLOWED_SHELL_CMD_KEYS.has(k)) {
        const idx = k.indexOf('::');
        if (idx > 0) {
          throw shellUnsupportedError(stepKey, `${k.slice(0, idx)}::`);
        }
        throw shellUnsupportedError(stepKey, `${k}:`);
      }
    }

    const cmdEntry = entries.find(([k]) => k === 'command');
    if (!cmdEntry) {
      throw new Error(
        `Step ${stepKey}: shell: command object entry has no 'command' or 'capture::' key ` +
        `(got ${keys.length > 0 ? keys.join(', ') : 'empty object'}). Unsupported shell forms are not supported in Rust flows yet; ` +
        `use a Bun flow, or call a shell-flow binary via call: bin:.`
      );
    }
    if (typeof cmdEntry[1] === 'string') {
      validateShellCommandString(stepKey, cmdEntry[1]);
    } else if (!isExprIR(cmdEntry[1])) {
      throw shellUnsupportedError(stepKey, 'command');
    }
    for (const [k, v] of entries) {
      if (k === 'onError' && typeof v === 'string' && !['stop', 'continue', 'throw'].includes(v)) {
        throw new Error(`Step ${stepKey}: shell: invalid onError '${v}'. Expected 'stop', 'continue', or 'throw'.`);
      }
      checkShellTemplates(stepKey, v);
    }
    return;
  }
  throw shellUnsupportedError(stepKey, typeof entry);
}

function validateRustShellArgs(stepKey, args) {
  if (args === undefined || args === null) {
    throw shellUnsupportedError(stepKey, 'empty shell');
  }
  if (isExprIR(args) && args.$expr !== 'object') {
    return; // Dynamic expression validated at runtime in `run_shell`
  }
  if (typeof args === 'string') {
    validateShellCommandString(stepKey, args);
    return;
  }
  if (Array.isArray(args)) {
    if (args.length === 0) throw shellUnsupportedError(stepKey, 'empty commands');
    for (const item of args) validateShellCommandEntry(stepKey, item);
    return;
  }
  const entries = shellEntriesOf(args);
  if (!entries) {
    throw shellUnsupportedError(stepKey, typeof args);
  }
  for (const [k] of entries) {
    if (!ALLOWED_SHELL_TOP_KEYS.has(k)) {
      const idx = k.indexOf('::');
      if (idx > 0) {
        throw shellUnsupportedError(stepKey, `${k.slice(0, idx)}::`);
      }
      throw shellUnsupportedError(stepKey, `${k}:`);
    }
  }
  const cmdsEntry = entries.find(([k]) => k === 'commands');
  if (!cmdsEntry) {
    const keys = entries.map(([k]) => k);
    throw new Error(
      `Step ${stepKey}: shell: object has no 'commands' key (got ${keys.length > 0 ? keys.join(', ') : 'empty object'}). ` +
      `Unsupported shell forms are not supported in Rust flows yet; use a Bun flow, or call a shell-flow binary via call: bin:.`
    );
  }
  for (const [k, v] of entries) {
    if (k === 'onError' && typeof v === 'string' && !['stop', 'continue', 'throw'].includes(v)) {
      throw new Error(`Step ${stepKey}: shell: invalid onError '${v}'. Expected 'stop', 'continue', or 'throw'.`);
    }
    if (k !== 'commands') {
      checkShellTemplates(stepKey, v);
    }
  }
  const cmdsVal = cmdsEntry[1];
  if (isExprIR(cmdsVal) && cmdsVal.$expr !== 'object') return;
  if (Array.isArray(cmdsVal)) {
    for (const item of cmdsVal) validateShellCommandEntry(stepKey, item);
  } else {
    validateShellCommandEntry(stepKey, cmdsVal);
  }
}

function extractUnwrappedReturnType(returnType, returnsResult) {
  let inner = String(returnType || '').trim();
  if (!inner) return '';
  if (returnsResult) {
    const lt = inner.indexOf('<');
    const gt = inner.lastIndexOf('>');
    if (lt >= 0 && gt > lt) {
      const parts = splitTopLevelCommas(inner.slice(lt + 1, gt));
      if (parts.length > 0) inner = parts[0].trim();
    }
  }
  return inner;
}

function checkLocalReturnTypeSerialize(source, returnType, returnsResult) {
  const inner = extractUnwrappedReturnType(returnType, returnsResult);
  if (!inner || inner === '()') return null;
  const normalized = inner.replace(/\s+/g, '');
  if (/^(?:std::fs::File|std::io::(?:Stdin|Stdout|Stderr)|std::process::Child)$/.test(normalized)) {
    return inner;
  }
  if (!/^[A-Z][A-Za-z0-9_]*$/.test(normalized)) return null;
  if (['String', 'Value'].includes(normalized)) return null;

  const clean = stripRustLiterals(source);
  const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const defRe = new RegExp(`\\b(?:pub(?:\\s*\\([^)]*\\))?\\s+)?(?:struct|enum)\\s+${escaped}\\b`, 'g');
  const m = defRe.exec(clean);
  if (!m) return null;

  // Check preceding attributes on the struct/enum for derive(...Serialize...)
  let start = m.index;
  while (start > 0) {
    const ch = clean[start - 1];
    if (ch === ';' || ch === '{' || ch === '}') break;
    start--;
  }
  const attrs = clean.slice(start, m.index);
  if (/derive\s*\([^)]*\bSerialize\b/.test(attrs)) return null;

  // Check for manual `impl ... Serialize for <Type>`
  const implRe = new RegExp(`\\bimpl\\b[^{;]*\\bSerialize\\b[^{;]*\\bfor\\s+${escaped}\\b`);
  if (implRe.test(clean)) return null;

  return inner;
}

function validateRustFnSignature(stepKey, targetLabel, relFile, memberName, diag, source) {
  if (!diag.ok) {
    if (diag.reason === 'cfg_test') {
      throw new Error(
        `Step ${stepKey} calls '${memberName}' in '${targetLabel}', but '${memberName}' in ${relFile} is gated behind '#[cfg(test)]' and is not compiled into non-test builds.`
      );
    }
    if (diag.reason === 'nested') {
      throw new Error(
        `Step ${stepKey} calls '${memberName}' in '${targetLabel}', but 'pub fn ${memberName}' in ${relFile} is defined inside an 'impl' or nested 'mod' block rather than at module top level. Expose a top-level 'pub [async] fn ${memberName}(...)' function.`
      );
    }
    throw new Error(
      `Step ${stepKey} calls '${memberName}' in '${targetLabel}', but no public Rust function 'pub [async] fn ${memberName}(...)' was found in ${relFile}.`
    );
  }
  const sig = diag.sig;
  if (sig.hasGenerics) {
    throw new Error(
      `Step ${stepKey} calls generic Rust function '${memberName}' in '${targetLabel}' (${relFile}). Flow steps cannot infer generic parameters — expose a concrete non-generic 'pub [async] fn ${memberName}(...)' wrapper instead.`
    );
  }
  for (const param of sig.params) {
    if (param.isBorrowedStr) {
      throw new Error(
        `Step ${stepKey} calls '${memberName}' in '${targetLabel}' (${relFile}), which takes a borrowed '&str' parameter ('${param.name}: ${param.typeText}'). Flow arguments are owned deserialized values — change the parameter type to 'String' (or 'serde_json::Value').`
      );
    }
  }
  if (typeof source === 'string' && !sig.returnsUnit) {
    const nonSer = checkLocalReturnTypeSerialize(source, sig.returnType, sig.returnsResult);
    if (nonSer) {
      throw new Error(
        `Step ${stepKey} calls '${memberName}' in '${targetLabel}' (${relFile}), whose return type '${nonSer}' does not appear to implement 'serde::Serialize'. ` +
        `Add '#[derive(serde::Serialize)]' to '${nonSer}' (or return 'serde_json::Value').`
      );
    }
  }
}

/**
 * Validate that every step and library reference in `ir` is supported by the Rust flow runtime,
 * throwing clear, actionable build-time errors for JS/browser-only constructs or strict runtime
 * isolation violations (`npm:`, `node:`).
 */
export function validateRustFlowIR(ir, { srcModules = new Map(), pathCrates = new Map() } = {}) {
  const knownFlowNames = (ir.flows || [])
    .map((fk) => ir.nodes?.[fk]?.name)
    .filter(Boolean);

  // Refuse flow name collisions with `src/<name>.rs` or `src/<name>/mod.rs`.
  for (const flowName of knownFlowNames) {
    if (srcModules.has(flowName)) {
      const modInfo = srcModules.get(flowName);
      throw new Error(
        `Name collision between flow '${flowName}' and Rust source module '${modInfo.relFile}'. ` +
        `Rename either the flow or the file in src/ so 'call: ${flowName}' is unambiguous.`
      );
    }
  }

  for (const [key, node] of Object.entries(ir.nodes || {})) {
    if (node.kind === 'workflow' || node.kind === 'subworkflow') continue;

    switch (node.kind) {
      case 'form':
        throw new Error(
          `Step ${key} uses 'form:', which requires a browser UI and is not supported in the Rust runtime. ` +
          `Use the Bun runtime for interactive form flows.`
        );
      case 'new':
        throw new Error(
          `Step ${key} uses 'new:' (JavaScript class instantiation), which is not supported in the Rust runtime.`
        );
      case 'receive':
        throw new Error(
          `Step ${key} uses 'receive:' (Atom durable wait), which is not supported in the Rust flow runtime yet.`
        );
      case 'schedule':
        throw new Error(
          `Step ${key} uses 'schedule:', which is not supported in the Rust flow runtime yet.`
        );
      case 'http':
        throw new Error(
          `Step ${key} uses 'http:', which is deferred past Phase 8b/8c in the Rust flow runtime. ` +
          `Use a Rust crate in 'dependencies:' or 'call: bin:<name>' for HTTP calls.`
        );
      case 'signal':
      case 'wait':
        throw new Error(
          `Step ${key} uses '${node.kind}:', which is not supported in the Rust flow runtime yet.`
        );
      case 'pipeline':
        break;
      case 'call': {
        const p = node.payload || {};
        if (p.callKind === 'bin') break;
        if (p.shorthand === 'shell') {
          validateRustShellArgs(key, p.args);
          break;
        }
        if (p.callKind === 'atom') {
          const libName = String(p.lib?.name || p.from || p.import || p.call || '');
          const protocol = p.lib?.protocol || '';
          if (libName === 'npm:@fnet/shell-flow') {
            throw new Error(
              `Step ${key} calls 'npm:@fnet/shell-flow' directly. Use the 'shell:' shorthand or a Bun flow.`
            );
          }
          if (protocol === 'npm:' || libName.startsWith('npm:')) {
            throw new Error(
              `Step ${key} calls '${libName}'. Rust flows cannot call npm packages directly (strict runtime isolation): ` +
              `use a Cargo crate in 'dependencies:', a local 'src/<name>.rs' module, or an installed binary via 'call: bin:<name>'.`
            );
          }
          if (protocol === 'node:' || libName.startsWith('node:')) {
            throw new Error(
              `Step ${key} calls '${libName}'. Rust flows cannot call Node.js built-ins directly (strict runtime isolation): ` +
              `use Rust std / Cargo crates in 'dependencies:', or an installed binary via 'call: bin:<name>'.`
            );
          }
          if (p.from && !p.import) {
            const targetHint = typeof p.call === 'string' && p.call ? p.call : '<fn>';
            throw new Error(
              `Step ${key} uses 'from: ${p.from}' with 'call: ${targetHint}'. ` +
              `In Flownet, 'from:' without 'import:' does not select a named function — use 'import: ${p.from}' with 'call: ${targetHint}' instead.`
            );
          }
          if (protocol === 'crate:' || String(libName).startsWith('crate:')) {
            const ref = parseCrateCallRef(p);
            if (!ref.rustPath || !/^[A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)*$/.test(ref.rustPath)) {
              throw new Error(
                `Step ${key} has invalid Rust crate call target '${libName}'. Expected e.g. 'crate:my_crate::func'.`
              );
            }
            const crateInfo = pathCrates.get(ref.crateName) || pathCrates.get(ref.crateIdent);
            if (crateInfo?.source && ref.memberName && ref.rustPath.split('::').length === 2) {
              const diag = diagnoseRustFn(crateInfo.source, ref.memberName);
              validateRustFnSignature(key, `crate:${ref.crateName}`, crateInfo.absPath, ref.memberName, diag, crateInfo.source);
            }
            break;
          }
          if (protocol === 'src:' || String(libName).startsWith('src:') || (!protocol && !/^[a-z]+:/.test(String(libName)))) {
            const { moduleName, memberName } = parseSrcModuleRef(p);
            const modInfo = srcModules.get(moduleName);
            if (!modInfo) {
              if (!String(libName).startsWith('src:')) {
                const avail = knownFlowNames.length > 0 ? ` Available flows: ${knownFlowNames.join(', ')}.` : '';
                throw new Error(
                  `Step ${key} calls '${libName}', which is not a known subflow or local Rust 'src/${moduleName}.rs' module.${avail}`
                );
              }
              throw new Error(
                `Step ${key} calls 'src:${moduleName}', but neither src/${moduleName}.rs nor src/${moduleName}/mod.rs was found.`
              );
            }
            const diag = diagnoseRustFn(modInfo.source, memberName);
            validateRustFnSignature(key, `src:${moduleName}`, modInfo.relFile, memberName, diag, modInfo.source);
            break;
          }
          throw new Error(
            `Step ${key} calls unsupported target '${libName}' in the Rust flow runtime.`
          );
        }
        break;
      }
      default:
        break;
    }

    if (node.common?.wait || node.common?.signal) {
      const modKey = node.common.wait ? 'wait' : 'signal';
      throw new Error(
        `Step ${key} uses '${modKey}:' modifier, which is not supported in the Rust flow runtime yet.`
      );
    }
  }
}

function buildParentMap(ir) {
  const parentOf = new Map();
  for (const [key, node] of Object.entries(ir.nodes || {})) {
    for (const ck of node.children || []) {
      parentOf.set(ck, key);
    }
  }
  return parentOf;
}

function collectFlowNodes(ir, flowKey) {
  const all = [];
  const visit = (key) => {
    const node = ir.nodes[key];
    if (!node) return;
    all.push(node);
    for (const childKey of node.children || []) {
      visit(childKey);
    }
  };
  const flowNode = ir.nodes[flowKey];
  for (const childKey of flowNode.children || []) {
    visit(childKey);
  }
  return all;
}

/**
 * Resolve `m::<name>` following Bun's exact scoping rules (#349 H7 & Low):
 * 1. Walk `currentStepNode` -> ancestors up to flow root: each ancestor's `module: true`
 *    direct children are in scope (innermost shadows outer, matching `caller?.module` chain).
 * 2. Behind those, flow-level exported modules (`export: true` -> `node.name`,
 *    `export: "alias"` -> `"alias"`).
 * 3. Non-exported modules in sibling steps are NOT reachable.
 */
function buildModuleResolver(ir, flowNodes, currentStepNode, parentOf) {
  const flowExports = new Map();
  for (const n of flowNodes) {
    if (!n.module) continue;
    const fnIdent = `mod_${toRustIdent(n.codeKey.toLowerCase(), 'm_')}`;
    const exp = n.common?.export;
    if (exp === true) {
      flowExports.set(n.name, fnIdent);
    } else if (typeof exp === 'string' && exp) {
      flowExports.set(exp, fnIdent);
    }
  }

  // Collect caller-chain scopes from innermost (`currentStepNode`) outwards.
  const chainMaps = [];
  let cur = currentStepNode;
  while (cur) {
    const scope = new Map();
    for (const ck of cur.children || []) {
      const child = ir.nodes[ck];
      if (child?.module) {
        scope.set(child.name, `mod_${toRustIdent(child.codeKey.toLowerCase(), 'm_')}`);
      }
    }
    if (scope.size > 0) chainMaps.push(scope);
    const pKey = parentOf.get(cur.indexKey);
    cur = pKey ? ir.nodes[pKey] : null;
  }

  return (modName) => {
    for (const scope of chainMaps) {
      if (scope.has(modName)) return scope.get(modName);
    }
    if (flowExports.has(modName)) return flowExports.get(modName);
    return null;
  };
}

function emitAssignEntries(entries, opts) {
  const lines = [];
  if (!Array.isArray(entries)) return lines;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const keyExpr = emitRustKeyExpr(entry.key, opts);
    const valExpr = entry.value === 'result' ? '__step_result.clone()' : emitRustExpr(entry.value, opts);
    lines.push(`flow.set_var(&(${keyExpr}), ${valExpr});`);
  }
  return lines;
}

function emitModifiersBefore(node, opts, { printSteps = false } = {}) {
  const lines = [];
  if (printSteps) {
    lines.push(`eprintln!("{}", ${toRustStringLiteral(node.indexKey)});`);
  }
  const common = node.common || {};
  if (Object.prototype.hasOwnProperty.call(common, 'sleep')) {
    lines.push(`crate::core::flow_engine::sleep_ms_opt((${emitRustExpr(common.sleep, opts)}).as_ref()).await;`);
  }
  return lines;
}

function emitModifiersAfter(node, opts, { hasResult = false, emitReturn = true } = {}) {
  const lines = [];
  const common = node.common || {};

  if (hasResult && Array.isArray(common.result) && common.result.length > 0) {
    for (const entry of common.result) {
      const keyExpr = emitRustKeyExpr(entry.key, opts);
      lines.push(`flow.set_var(&(${keyExpr}), __step_result.clone());`);
    }
  }

  if (Array.isArray(common.assign) && common.assign.length > 0) {
    lines.push(...emitAssignEntries(common.assign, opts));
  }

  if (Object.prototype.hasOwnProperty.call(common, 'print')) {
    lines.push(`crate::core::flow_engine::print_value_opt((${emitRustExpr(common.print, opts)}).as_ref());`);
  }

  if (Object.prototype.hasOwnProperty.call(common, 'assert')) {
    lines.push(`crate::core::flow_engine::assert_value_opt((${emitRustExpr(common.assert, opts)}).as_ref())?;`);
  }

  if (emitReturn && Object.prototype.hasOwnProperty.call(common, 'return')) {
    lines.push(`return Ok(StepOutcome::Return(${emitRustExpr(common.return, opts)}));`);
  }

  return lines;
}

function emitOutputOption(node, opts) {
  const common = node.common || {};
  if (Object.prototype.hasOwnProperty.call(common, 'output')) {
    return emitRustExpr(common.output, opts);
  }
  return 'None';
}

function emitNextOutcome(node, opts) {
  if (node.next && !node.endsWithChildren) {
    const endsLit = (node.ends || []).map((k) => `${toRustStringLiteral(k)}.to_string()`).join(', ');
    const outOpt = emitOutputOption(node, opts);
    return `Ok(StepOutcome::Block { target: ${toRustStringLiteral(node.next)}.to_string(), ends: vec![${endsLit}], input: ${outOpt} })`;
  }
  return 'Ok(StepOutcome::End)';
}

function emitRustNativeCall({ rustPath, sig, args, opts, stepKey, secretsEnabled }) {
  const lines = [];
  const callArgs = [];

  if (sig) {
    const dataParams = sig.params.filter((p) => !p.isContext);
    const hasCtxParam = sig.params.some((p) => p.isContext);

    if (dataParams.length === 0) {
      // Zero data parameters
    } else if (dataParams.length === 1) {
      const p0 = dataParams[0];
      if (Array.isArray(args)) {
        // C1: Spread list args across parameters (matching Bun's `callLib.apply(_this, callArgs)`).
        const elemExpr =
          args.length > 0
            ? `(${emitRustExpr(args[0], opts)}).unwrap_or(serde_json::Value::Null)`
            : 'serde_json::Value::Null';
        lines.push(`let __arg_0_val = ${elemExpr};`);
      } else if (args !== undefined) {
        const rawExpr = `(${emitRustExpr(args, opts)}).unwrap_or(serde_json::Value::Null)`;
        lines.push(`let __raw_arg_0 = ${rawExpr};`);
        lines.push(
          `let __arg_0_val = match __raw_arg_0 { serde_json::Value::Array(mut __arr) => if __arr.is_empty() { serde_json::Value::Null } else { __arr.remove(0) }, __other => __other };`
        );
      } else {
        const defaultVal = p0.isOption
          ? 'serde_json::Value::Null'
          : 'serde_json::Value::Object(serde_json::Map::new())';
        lines.push(`let __arg_0_val = ${defaultVal};`);
      }
      if (p0.isValue) {
        callArgs.push('__arg_0_val');
      } else {
        lines.push(
          `let __arg_0 = serde_json::from_value(__arg_0_val).map_err(|e| FlowStepError::new(format!("Invalid argument for step ${stepKey}: {e}")).with_name("InputError"))?;`
        );
        callArgs.push('__arg_0');
      }
    } else if (Array.isArray(args)) {
      dataParams.forEach((param, idx) => {
        const rawExpr =
          idx < args.length
            ? `(${emitRustExpr(args[idx], opts)}).unwrap_or(serde_json::Value::Null)`
            : 'serde_json::Value::Null';
        lines.push(`let __arg_${idx}_val = ${rawExpr};`);
        if (param.isValue) {
          callArgs.push(`__arg_${idx}_val`);
        } else {
          lines.push(
            `let __arg_${idx} = serde_json::from_value(__arg_${idx}_val).map_err(|e| FlowStepError::new(format!("Invalid argument ${idx} for step ${stepKey}: {e}")).with_name("InputError"))?;`
          );
          callArgs.push(`__arg_${idx}`);
        }
      });
    } else {
      // Runtime array or object args unpacked by index or parameter name
      const rawExpr =
        args !== undefined
          ? `(${emitRustExpr(args, opts)}).unwrap_or(serde_json::Value::Null)`
          : 'serde_json::Value::Null';
      lines.push(`let __args_val = ${rawExpr};`);
      dataParams.forEach((param, idx) => {
        const pNameLit = toRustStringLiteral(param.name);
        lines.push(
          `let __arg_${idx}_val = match &__args_val { serde_json::Value::Array(arr) => arr.get(${idx}).cloned().unwrap_or(serde_json::Value::Null), serde_json::Value::Object(map) => map.get(${pNameLit}).cloned().unwrap_or(serde_json::Value::Null), other if ${idx} == 0 => other.clone(), _ => serde_json::Value::Null };`
        );
        if (param.isValue) {
          callArgs.push(`__arg_${idx}_val`);
        } else {
          lines.push(
            `let __arg_${idx} = serde_json::from_value(__arg_${idx}_val).map_err(|e| FlowStepError::new(format!("Invalid argument '${param.name}' for step ${stepKey}: {e}")).with_name("InputError"))?;`
          );
          callArgs.push(`__arg_${idx}`);
        }
      });
    }

    if (hasCtxParam) {
      if (secretsEnabled) {
        lines.push(`let __fallback_ctx = crate::Context::new();`);
        lines.push(`let __secrets_ctx_ref: &crate::Context = ctx.secrets.as_deref().unwrap_or(&__fallback_ctx);`);
        callArgs.push('__secrets_ctx_ref');
      } else {
        throw new Error(`Step ${stepKey} calls '${rustPath}' which requires '&crate::Context', but 'secrets:' is not declared in fnet.yml.`);
      }
    }

    let expr = `${rustPath}(${callArgs.join(', ')})`;
    if (sig.isAsync) expr = `${expr}.await`;
    if (sig.returnsResult) {
      expr = `${expr}.map_err(crate::core::flow_engine::IntoFlowStepError::into_flow_step_error)?`;
    }
    if (sig.returnsUnit) {
      lines.push(`let () = ${expr};`);
      lines.push(`let __step_result: Option<serde_json::Value> = None;`);
    } else {
      lines.push(`let __step_result: Option<serde_json::Value> = Some(crate::core::flow_engine::into_json_value(${expr})?);`);
    }
    return lines;
  }

  // Fallback when signature source is unavailable (e.g. external crates.io crate call)
  if (Array.isArray(args)) {
    const argExprs = args.map((a) => `(${emitRustExpr(a, opts)}).unwrap_or(serde_json::Value::Null)`);
    lines.push(`let __step_result = WrapValue(Some(${rustPath}(${argExprs.join(', ')}))).into_flow_opt()?;`);
  } else if (args !== undefined) {
    const argExpr = `(${emitRustExpr(args, opts)}).unwrap_or(serde_json::Value::Null)`;
    lines.push(`let __step_result = WrapValue(Some(${rustPath}(${argExpr}))).into_flow_opt()?;`);
  } else {
    lines.push(`let __step_result = WrapValue(Some(${rustPath}())).into_flow_opt()?;`);
  }
  return lines;
}

function emitStepBody(ir, flowNodes, node, flowNameToMod, codegenCtx = {}) {
  const { printSteps = false, parentOf } = codegenCtx;
  const resolveModule = buildModuleResolver(ir, flowNodes, node, parentOf);
  const opts = { resolveModule };
  const lines = [];

  lines.push(`let error = flow.current_error();`);
  lines.push(...emitModifiersBefore(node, opts, { printSteps }));

  const ownChildren = (node.children || []).filter((ck) => !ir.nodes[ck]?.module);

  switch (node.kind) {
    case 'assign':
    case 'return':
    case 'output':
    case 'modules': {
      lines.push(...emitModifiersAfter(node, opts));
      if (!Object.prototype.hasOwnProperty.call(node.common || {}, 'return')) {
        lines.push(emitNextOutcome(node, opts));
      }
      break;
    }

    case 'raise': {
      const valExpr = emitRustExpr(node.payload?.value, opts);
      lines.push(`let __err_val = ${valExpr};`);
      lines.push(...emitModifiersAfter(node, opts, { emitReturn: false }));
      lines.push(`return Err(crate::core::flow_engine::value_to_flow_error_opt(__err_val));`);
      break;
    }

    case 'next': {
      lines.push(...emitModifiersAfter(node, opts));
      if (!Object.prototype.hasOwnProperty.call(node.common || {}, 'return')) {
        lines.push(emitNextOutcome(node, opts));
      }
      break;
    }

    case 'steps': {
      // Exact match with `steps.js.njk` + `block.js.njk` (#349 H1/H2):
      // - `endsWithChildren: true`: when children end (`StepOutcome::End`), the group ends too.
      // - When a child jumps outside `ownChildren`:
      //   - If `hasEndModifiers` and `ends` contains this step's `indexKey` -> run this step's
      //     modifiers, override `input` if this step has `output:`, then hand the Block on.
      //   - Otherwise (explicit `next:` jumping out of the group) -> return Block immediately
      //     WITHOUT running this group's modifiers!
      const hasEndMods = Boolean(node.hasEndModifiers);
      const hasOutput = Object.prototype.hasOwnProperty.call(node.common || {}, 'output');
      if (hasEndMods) {
        lines.push(`let mut __ended: Option<StepOutcome> = None;`);
      }
      if (ownChildren.length > 0) {
        const childMatch = ownChildren.map((k) => toRustStringLiteral(k)).join(' | ');
        lines.push(`let mut __cur: Option<String> = Some(${toRustStringLiteral(ownChildren[0])}.to_string());`);
        lines.push(`let mut __cur_input = input;`);
        lines.push(`while let Some(__k) = __cur {`);
        lines.push(`    let __step_in = std::mem::replace(&mut __cur_input, serde_json::Value::Null);`);
        lines.push(`    match dispatch(&__k, flow, ctx, __step_in, args.clone()).await? {`);
        lines.push(`        StepOutcome::Return(__v) => return Ok(StepOutcome::Return(__v)),`);
        lines.push(`        StepOutcome::End => break,`);
        lines.push(`        StepOutcome::Block { target, ends, input: __next_in } => {`);
        lines.push(`            if matches!(target.as_str(), ${childMatch}) {`);
        lines.push(`                __cur = Some(target);`);
        lines.push(`                __cur_input = __next_in.unwrap_or(serde_json::Value::Null);`);
        lines.push(`            } else {`);
        if (hasEndMods) {
          lines.push(`                if ends.iter().any(|k| k == ${toRustStringLiteral(node.indexKey)}) {`);
          lines.push(`                    __ended = Some(StepOutcome::Block { target, ends, input: __next_in });`);
          lines.push(`                    break;`);
          lines.push(`                }`);
        }
        lines.push(`                return Ok(StepOutcome::Block { target, ends, input: __next_in });`);
        lines.push(`            }`);
        lines.push(`        }`);
        lines.push(`    }`);
        lines.push(`}`);
      }
      lines.push(...emitModifiersAfter(node, opts));
      if (!Object.prototype.hasOwnProperty.call(node.common || {}, 'return')) {
        if (hasEndMods) {
          lines.push(`if let Some(StepOutcome::Block { target, ends, input: __next_in }) = __ended {`);
          if (hasOutput) {
            lines.push(`    let __out_in = ${emitRustExpr(node.common.output, opts)};`);
            lines.push(`    return Ok(StepOutcome::Block { target, ends, input: __out_in });`);
          } else {
            lines.push(`    return Ok(StepOutcome::Block { target, ends, input: __next_in });`);
          }
          lines.push(`}`);
        }
        lines.push(`Ok(StepOutcome::End)`);
      }
      break;
    }

    case 'switch': {
      // Exact match with `switch.js.njk` + `block.js.njk` (#349 H1/H2)
      const branches = ownChildren.map((ck) => ir.nodes[ck]);
      const hasEndMods = Boolean(node.hasEndModifiers);
      const hasOutput = Object.prototype.hasOwnProperty.call(node.common || {}, 'output');
      lines.push(`let mut __chosen: Option<&str> = None;`);
      for (const br of branches) {
        if (Object.prototype.hasOwnProperty.call(br, 'branchCondition')) {
          const condExpr = emitRustExpr(br.branchCondition, opts);
          lines.push(`if __chosen.is_none() {`);
          lines.push(`    let __cond = ${condExpr};`);
          lines.push(`    if crate::core::flow_engine::is_truthy_opt(__cond.as_ref()) { __chosen = Some(${toRustStringLiteral(br.indexKey)}); }`);
          lines.push(`}`);
        } else {
          lines.push(`if __chosen.is_none() { __chosen = Some(${toRustStringLiteral(br.indexKey)}); }`);
        }
      }
      if (hasEndMods && !node.hasReturn) {
        // None = no branch ran; Some(None) = branch ended with End; Some(Some(blk)) = branch passed end of switch
        lines.push(`let mut __ended: Option<Option<StepOutcome>> = None;`);
      }
      lines.push(`if let Some(__br_key) = __chosen {`);
      lines.push(`    let __br_out = dispatch(__br_key, flow, ctx, input, args).await?;`);
      if (node.hasReturn) {
        lines.push(`    match __br_out {`);
        lines.push(`        StepOutcome::End => {}`);
        lines.push(`        __other => return Ok(__other),`);
        lines.push(`    }`);
      } else if (hasEndMods) {
        lines.push(`    match __br_out {`);
        lines.push(`        StepOutcome::Return(__v) => return Ok(StepOutcome::Return(__v)),`);
        lines.push(`        StepOutcome::End => { __ended = Some(None); }`);
        lines.push(`        StepOutcome::Block { target, ends, input: __next_in } => {`);
        lines.push(`            if ends.iter().any(|k| k == ${toRustStringLiteral(node.indexKey)}) {`);
        lines.push(`                __ended = Some(Some(StepOutcome::Block { target, ends, input: __next_in }));`);
        lines.push(`            } else {`);
        lines.push(`                return Ok(StepOutcome::Block { target, ends, input: __next_in });`);
        lines.push(`            }`);
        lines.push(`        }`);
        lines.push(`    }`);
      } else {
        lines.push(`    return Ok(__br_out);`);
      }
      lines.push(`}`);
      lines.push(...emitModifiersAfter(node, opts));
      if (!Object.prototype.hasOwnProperty.call(node.common || {}, 'return')) {
        if (hasEndMods) {
          lines.push(`match __ended {`);
          lines.push(`    Some(Some(StepOutcome::Block { target, ends, input: __next_in })) => {`);
          if (hasOutput) {
            lines.push(`        let __out_in = ${emitRustExpr(node.common.output, opts)};`);
            lines.push(`        return Ok(StepOutcome::Block { target, ends, input: __out_in });`);
          } else {
            lines.push(`        return Ok(StepOutcome::Block { target, ends, input: __next_in });`);
          }
          lines.push(`    }`);
          lines.push(`    Some(None) => return Ok(StepOutcome::End),`);
          lines.push(`    _ => {}`);
          lines.push(`}`);
        }
        lines.push(emitNextOutcome(node, opts));
      }
      break;
    }

    case 'for': {
      const asName = node.payload?.as || 'item';
      const inExpr = emitRustExpr(node.payload?.in, opts);
      lines.push(`let __in_val = ${inExpr};`);
      lines.push(`let __items = crate::core::flow_engine::value_to_iter_opt(__in_val)?;`);
      lines.push(`for __item in __items {`);
      lines.push(`    flow.push_for(${toRustStringLiteral(asName)}, __item);`);
      if (ownChildren.length > 0) {
        const childMatch = ownChildren.map((k) => toRustStringLiteral(k)).join(' | ');
        lines.push(`    let mut __cur: Option<String> = Some(${toRustStringLiteral(ownChildren[0])}.to_string());`);
        lines.push(`    let mut __cur_input = input.clone();`);
        lines.push(`    let mut __loop_res: Result<Option<StepOutcome>, FlowStepError> = Ok(None);`);
        lines.push(`    while let Some(__k) = __cur {`);
        lines.push(`        let __step_in = std::mem::replace(&mut __cur_input, serde_json::Value::Null);`);
        lines.push(`        match dispatch(&__k, flow, ctx, __step_in, args.clone()).await {`);
        lines.push(`            Ok(StepOutcome::Return(__v)) => { __loop_res = Ok(Some(StepOutcome::Return(__v))); break; }`);
        lines.push(`            Ok(StepOutcome::End) => { break; }`);
        lines.push(`            Ok(StepOutcome::Block { target, ends, input: __next_in }) => {`);
        lines.push(`                if matches!(target.as_str(), ${childMatch}) {`);
        lines.push(`                    __cur = Some(target);`);
        lines.push(`                    __cur_input = __next_in.unwrap_or(serde_json::Value::Null);`);
        lines.push(`                } else {`);
        lines.push(`                    __loop_res = Ok(Some(StepOutcome::Block { target, ends, input: __next_in }));`);
        lines.push(`                    break;`);
        lines.push(`                }`);
        lines.push(`            }`);
        lines.push(`            Err(__e) => { __loop_res = Err(__e); break; }`);
        lines.push(`        }`);
        lines.push(`    }`);
        lines.push(`    flow.pop_for();`);
        lines.push(`    if let Some(__out) = __loop_res? { return Ok(__out); }`);
      } else {
        lines.push(`    flow.pop_for();`);
      }
      lines.push(`}`);
      lines.push(...emitModifiersAfter(node, opts));
      if (!Object.prototype.hasOwnProperty.call(node.common || {}, 'return')) {
        lines.push(emitNextOutcome(node, opts));
      }
      break;
    }

    case 'tryexcept': {
      // Exact match with `tryexcept.js.njk` + `block.js.njk` (#349 H1/H2 & endtry):
      // `tryexcept` does NOT set `endsWithChildren`, so `StepOutcome::End` from try/except
      // breaks and falls through to `tryexcept`'s own modifiers and `tryexcept.next`!
      const tryKey = node.payload?.tryNode;
      const exceptKey = node.payload?.exceptNode;
      const hasEndMods = Boolean(node.hasEndModifiers);
      const hasOutput = Object.prototype.hasOwnProperty.call(node.common || {}, 'output');
      if (hasEndMods && !node.hasReturn) {
        lines.push(`let mut __ended: Option<StepOutcome> = None;`);
      }
      const handleTryExceptOut = (varName) => {
        const out = [];
        out.push(`match ${varName} {`);
        out.push(`    StepOutcome::Return(__v) => return Ok(StepOutcome::Return(__v)),`);
        out.push(`    StepOutcome::End => {}`);
        out.push(`    StepOutcome::Block { target, ends, input: __next_in } => {`);
        if (hasEndMods && !node.hasReturn) {
          out.push(`        if ends.iter().any(|k| k == ${toRustStringLiteral(node.indexKey)}) {`);
          out.push(`            __ended = Some(StepOutcome::Block { target, ends, input: __next_in });`);
          out.push(`        } else {`);
          out.push(`            return Ok(StepOutcome::Block { target, ends, input: __next_in });`);
          out.push(`        }`);
        } else {
          out.push(`        return Ok(StepOutcome::Block { target, ends, input: __next_in });`);
        }
        out.push(`    }`);
        out.push(`}`);
        return out;
      };
      if (tryKey) {
        lines.push(`match dispatch(${toRustStringLiteral(tryKey)}, flow, ctx, input.clone(), args.clone()).await {`);
        lines.push(`    Ok(__try_out) => {`);
        for (const l of handleTryExceptOut('__try_out')) lines.push(`        ${l}`);
        lines.push(`    }`);
        lines.push(`    Err(__caught) => {`);
        if (exceptKey) {
          lines.push(`        let mut __eflow = flow.with_error(&__caught);`);
          lines.push(`        let __exc_out = dispatch(${toRustStringLiteral(exceptKey)}, &mut __eflow, ctx, input, args).await?;`);
          for (const l of handleTryExceptOut('__exc_out')) lines.push(`        ${l}`);
        }
        lines.push(`    }`);
        lines.push(`}`);
      }
      lines.push(...emitModifiersAfter(node, opts));
      if (!Object.prototype.hasOwnProperty.call(node.common || {}, 'return')) {
        if (hasEndMods) {
          lines.push(`if let Some(StepOutcome::Block { target, ends, input: __next_in }) = __ended {`);
          if (hasOutput) {
            lines.push(`    let __out_in = ${emitRustExpr(node.common.output, opts)};`);
            lines.push(`    return Ok(StepOutcome::Block { target, ends, input: __out_in });`);
          } else {
            lines.push(`    return Ok(StepOutcome::Block { target, ends, input: __next_in });`);
          }
          lines.push(`}`);
        }
        lines.push(emitNextOutcome(node, opts));
      }
      break;
    }

    case 'retry': {
      // Exact match with `retry.js.njk`: passes child's `StepOutcome` straight through.
      const p = node.payload || {};
      const childKey = ownChildren[0];
      const attemptsExpr = emitRustExpr(p.attempts ?? 3, opts);
      const delayExpr = emitRustExpr(p.delay ?? 1000, opts);
      const maxDelayExpr = p.maxDelay !== undefined && p.maxDelay !== null ? emitRustExpr(p.maxDelay, opts) : null;
      const backoff = p.backoff || 'exponential';

      lines.push(`let __attempts = crate::core::flow_engine::value_to_u64_ms_opt((${attemptsExpr}).as_ref(), 3).max(1);`);
      lines.push(`let __base_delay = crate::core::flow_engine::value_to_u64_ms_opt((${delayExpr}).as_ref(), 1000);`);
      if (maxDelayExpr) {
        lines.push(`let __max_delay = Some(crate::core::flow_engine::value_to_u64_ms_opt((${maxDelayExpr}).as_ref(), 0));`);
      } else {
        lines.push(`let __max_delay: Option<u64> = None;`);
      }
      if (childKey) {
        lines.push(`let mut __child_out = StepOutcome::End;`);
        lines.push(`for __attempt in 1..=__attempts {`);
        lines.push(`    match dispatch(${toRustStringLiteral(childKey)}, flow, ctx, input.clone(), args.clone()).await {`);
        lines.push(`        Ok(__out) => { __child_out = __out; break; }`);
        lines.push(`        Err(__err) => {`);
        lines.push(`            if __err.is_run_stopped() { return Err(__err); }`);
        lines.push(`            if __attempt >= __attempts { return Err(crate::core::flow_engine::wrap_retry_error(__attempts, __err)); }`);
        if (p.onRetry !== undefined) {
          lines.push(`            let _ = ${emitRustExpr(p.onRetry, opts)};`);
        }
        lines.push(`            let __wait_ms = crate::core::flow_engine::compute_retry_delay_ms(__attempt, __base_delay, __max_delay, ${toRustStringLiteral(backoff)});`);
        lines.push(`            if __wait_ms > 0 { tokio::time::sleep(std::time::Duration::from_millis(__wait_ms)).await; }`);
        lines.push(`        }`);
        lines.push(`    }`);
        lines.push(`}`);
        lines.push(...emitModifiersAfter(node, opts));
        if (!Object.prototype.hasOwnProperty.call(node.common || {}, 'return')) {
          lines.push(`Ok(__child_out)`);
        }
      } else {
        lines.push(...emitModifiersAfter(node, opts));
        if (!Object.prototype.hasOwnProperty.call(node.common || {}, 'return')) {
          lines.push(emitNextOutcome(node, opts));
        }
      }
      break;
    }

    case 'parallel': {
      // Empirical Bun behaviour sheet (P1–P8) + #349 H6 (panics fail step) + M4 (exact case) + M5 (drain detached):
      const strategy = String(node.payload?.strategy || 'all');
      if (ownChildren.length === 0) {
        lines.push(`let __step_result: Option<serde_json::Value> = Some(serde_json::Value::Array(Vec::new()));`);
      } else {
        lines.push(`let (__tx, mut __rx) = tokio::sync::mpsc::unbounded_channel::<(usize, Result<Option<serde_json::Value>, FlowStepError>)>();`);
        lines.push(`let mut __monitors: Vec<tokio::task::JoinHandle<()>> = Vec::with_capacity(${ownChildren.length});`);
        ownChildren.forEach((ck, idx) => {
          lines.push(`{`);
          lines.push(`    let __tx_i = __tx.clone();`);
          lines.push(`    let mut __bflow = flow.clone();`);
          lines.push(`    let __bctx = ctx.clone();`);
          lines.push(`    let __bin = input.clone();`);
          lines.push(`    let __bargs = args.clone();`);
          lines.push(`    let __branch_handle = tokio::spawn(async move {`);
          lines.push(`        dispatch(${toRustStringLiteral(ck)}, &mut __bflow, &__bctx, __bin, __bargs).await.map(crate::core::flow_engine::branch_outcome_to_value)`);
          lines.push(`    });`);
          lines.push(`    let __monitor = tokio::spawn(async move {`);
          lines.push(`        match __branch_handle.await {`);
          lines.push(`            Ok(__res) => { let _ = __tx_i.send((${idx}, __res)); }`);
          lines.push(`            Err(__join_err) => {`);
          lines.push(`                let _ = __tx_i.send((${idx}, Err(FlowStepError::new(format!("Parallel branch panicked: {__join_err}")).with_name("Panic"))));`);
          lines.push(`            }`);
          lines.push(`        }`);
          lines.push(`    });`);
          lines.push(`    __monitors.push(__monitor);`);
          lines.push(`}`);
        });
        lines.push(`drop(__tx);`);
        const count = ownChildren.length;
        const registerDetached = `for __m in __monitors { crate::core::flow_engine::register_detached(__m); }`;
        if (strategy === 'race') {
          lines.push(`let __par_res: Result<Option<serde_json::Value>, FlowStepError> = match __rx.recv().await {`);
          lines.push(`    Some((_, Ok(__v))) => Ok(Some(serde_json::Value::Array(vec![__v.unwrap_or(serde_json::Value::Null)]))),`);
          lines.push(`    Some((_, Err(__e))) => Err(__e),`);
          lines.push(`    None => Ok(Some(serde_json::Value::Array(Vec::new()))),`);
          lines.push(`};`);
          lines.push(registerDetached);
          lines.push(`let __step_result = __par_res?;`);
        } else if (strategy === 'any') {
          lines.push(`let mut __winner: Option<Option<serde_json::Value>> = None;`);
          lines.push(`let mut __failed = 0usize;`);
          lines.push(`while let Some((_, __r)) = __rx.recv().await {`);
          lines.push(`    match __r {`);
          lines.push(`        Ok(__v) => { __winner = Some(__v); break; }`);
          lines.push(`        Err(_) => { __failed += 1; if __failed >= ${count} { break; } }`);
          lines.push(`    }`);
          lines.push(`}`);
          lines.push(registerDetached);
          lines.push(`let __step_result: Option<serde_json::Value> = match __winner {`);
          lines.push(`    Some(__v) => Some(serde_json::Value::Array(vec![__v.unwrap_or(serde_json::Value::Null)])),`);
          lines.push(`    None => return Err(FlowStepError::new("").with_name("AggregateError")),`);
          lines.push(`};`);
        } else if (strategy === 'allsettled') {
          lines.push(`let mut __slots: Vec<serde_json::Value> = vec![serde_json::Value::Null; ${count}];`);
          lines.push(`let mut __done = 0usize;`);
          lines.push(`while let Some((__idx, __r)) = __rx.recv().await {`);
          lines.push(`    __slots[__idx] = match __r { Ok(Some(__v)) => __v, _ => serde_json::Value::Null };`);
          lines.push(`    __done += 1;`);
          lines.push(`    if __done >= ${count} { break; }`);
          lines.push(`}`);
          lines.push(registerDetached);
          lines.push(`let __step_result: Option<serde_json::Value> = Some(serde_json::Value::Array(__slots));`);
        } else {
          // Default strategy: all (also fallback for camelCase `allSettled`, matching Bun #349 M4)
          lines.push(`let mut __slots: Vec<serde_json::Value> = vec![serde_json::Value::Null; ${count}];`);
          lines.push(`let mut __done = 0usize;`);
          lines.push(`let mut __first_err: Option<FlowStepError> = None;`);
          lines.push(`while let Some((__idx, __r)) = __rx.recv().await {`);
          lines.push(`    match __r {`);
          lines.push(`        Ok(__v) => { __slots[__idx] = __v.unwrap_or(serde_json::Value::Null); __done += 1; if __done >= ${count} { break; } }`);
          lines.push(`        Err(__e) => { __first_err = Some(__e); break; }`);
          lines.push(`    }`);
          lines.push(`}`);
          lines.push(registerDetached);
          lines.push(`if let Some(__e) = __first_err { return Err(__e); }`);
          lines.push(`let __step_result: Option<serde_json::Value> = Some(serde_json::Value::Array(__slots));`);
        }
      }
      lines.push(`let __null_res = serde_json::Value::Null;`);
      lines.push(`let result = __step_result.as_ref().unwrap_or(&__null_res);`);
      lines.push(...emitModifiersAfter(node, opts, { hasResult: true }));
      if (!Object.prototype.hasOwnProperty.call(node.common || {}, 'return')) {
        lines.push(emitNextOutcome(node, opts));
      }
      break;
    }

    case 'pipeline': {
      const p = node.payload || {};
      if (p.dynamicError) {
        lines.push(`return Err(FlowStepError::new(${toRustStringLiteral(p.dynamicError)}).with_name("PipelineError").with_code(serde_json::Value::String("INVALID_BINARY".to_string())));`);
        break;
      }
      const hasArgs = Boolean(p.hasArgs);
      const hasInput = Boolean(p.hasInput);
      const argsOpt = hasArgs ? emitRustExpr(p.args, opts) : 'None';
      const inputOpt = hasInput ? emitRustExpr(p.input, opts) : 'None';
      const timeoutOpt = p.timeout !== undefined ? emitRustExpr(p.timeout, opts) : 'None';
      const isolateOpt = p.isolate !== undefined ? emitRustExpr(p.isolate, opts) : 'None';
      const envOpt = p.env !== undefined ? emitRustExpr(p.env, opts) : 'None';
      const cwdOpt = p.cwd !== undefined ? emitRustExpr(p.cwd, opts) : 'None';
      lines.push(`let __step_result: Option<serde_json::Value> = Some(crate::core::call_bin::run_pipeline(crate::core::call_bin::PipelineOpts {`);
      lines.push(`    binary: ${toRustStringLiteral(p.binaryName || '')}.to_string(),`);
      lines.push(`    step: ${toRustStringLiteral(p.stepLabel || node.name || node.indexKey)}.to_string(),`);
      lines.push(`    format: ${toRustStringLiteral(p.format || 'json')}.to_string(),`);
      lines.push(`    stderr_forward: ${p.stderr === 'forward' ? 'true' : 'false'},`);
      lines.push(`    has_args: ${hasArgs ? 'true' : 'false'},`);
      lines.push(`    args: ${argsOpt},`);
      lines.push(`    has_input: ${hasInput ? 'true' : 'false'},`);
      lines.push(`    input: ${inputOpt},`);
      lines.push(`    timeout: ${timeoutOpt},`);
      lines.push(`    isolate: ${isolateOpt},`);
      lines.push(`    env: ${envOpt},`);
      lines.push(`    cwd: ${cwdOpt},`);
      lines.push(`    cancel: Some(ctx.cancel.clone()),`);
      lines.push(`}).await?);`);
      lines.push(`let __null_res = serde_json::Value::Null;`);
      lines.push(`let result = __step_result.as_ref().unwrap_or(&__null_res);`);
      lines.push(...emitModifiersAfter(node, opts, { hasResult: true }));
      if (!Object.prototype.hasOwnProperty.call(node.common || {}, 'return')) {
        lines.push(emitNextOutcome(node, opts));
      }
      break;
    }

    case 'call': {
      const p = node.payload || {};
      if (p.callKind === 'bin') {
        const hasArgs = Boolean(p.hasArgs);
        const argsOpt = hasArgs ? emitRustExpr(p.args, opts) : 'None';
        const timeoutOpt = p.timeout !== undefined ? emitRustExpr(p.timeout, opts) : 'None';
        const maxBytesOpt = p.maxBytes !== undefined ? emitRustExpr(p.maxBytes, opts) : 'None';
        const envOpt = p.env !== undefined ? emitRustExpr(p.env, opts) : 'None';
        const cwdOpt = p.cwd !== undefined ? emitRustExpr(p.cwd, opts) : 'None';
        lines.push(`let __step_result: Option<serde_json::Value> = Some(crate::core::call_bin::call_bin(crate::core::call_bin::CallBinOpts {`);
        lines.push(`    name: ${toRustStringLiteral(p.binName || '')}.to_string(),`);
        lines.push(`    step: ${toRustStringLiteral(p.stepLabel || node.name || node.indexKey)}.to_string(),`);
        lines.push(`    has_args: ${hasArgs ? 'true' : 'false'},`);
        lines.push(`    args: ${argsOpt},`);
        lines.push(`    timeout: ${timeoutOpt},`);
        lines.push(`    max_bytes: ${maxBytesOpt},`);
        lines.push(`    env: ${envOpt},`);
        lines.push(`    cwd: ${cwdOpt},`);
        lines.push(`    cancel: Some(ctx.cancel.clone()),`);
        lines.push(`}).await?);`);
        lines.push(`let __null_res = serde_json::Value::Null;`);
        lines.push(`let result = __step_result.as_ref().unwrap_or(&__null_res);`);
        lines.push(...emitModifiersAfter(node, opts, { hasResult: true }));
        if (!Object.prototype.hasOwnProperty.call(node.common || {}, 'return')) {
          lines.push(emitNextOutcome(node, opts));
        }
      } else if (p.shorthand === 'shell') {
        const argsExpr =
          p.args !== undefined
            ? `(${emitRustExpr(p.args, opts)}).unwrap_or_else(|| serde_json::Value::Object(serde_json::Map::new()))`
            : 'serde_json::Value::Object(serde_json::Map::new())';
        lines.push(`let __shell_args = ${argsExpr};`);
        lines.push(`let __step_result: Option<serde_json::Value> = Some(crate::core::call_bin::run_shell(__shell_args, ${toRustStringLiteral(node.name || node.indexKey)}, Some(ctx.cancel.clone())).await?);`);
        lines.push(`let __null_res = serde_json::Value::Null;`);
        lines.push(`let result = __step_result.as_ref().unwrap_or(&__null_res);`);
        lines.push(...emitModifiersAfter(node, opts, { hasResult: true }));
        if (!Object.prototype.hasOwnProperty.call(node.common || {}, 'return')) {
          lines.push(emitNextOutcome(node, opts));
        }
      } else if (p.callKind === 'subworkflow') {
        const targetFlowName = p.lib?.name || p.call;
        const targetMod = flowNameToMod.get(targetFlowName);
        if (!targetMod) {
          throw new Error(`Step ${node.indexKey} calls unknown subworkflow '${targetFlowName}'.`);
        }
        // Preserve explicitly-passed undefined keys (`args: { a: v::missing }`) so the callee's
        // default param does NOT apply (matching Bun's `Reflect.has(params, key)` without any sentinel).
        const argEntries =
          p.args && isExprIR(p.args) && p.args.$expr === 'object'
            ? p.args.entries
            : p.args && typeof p.args === 'object' && !Array.isArray(p.args) && !isExprIR(p.args)
              ? Object.entries(p.args)
              : null;
        if (argEntries) {
          lines.push(`let (__call_args, __explicit_undef) = {`);
          lines.push(`    let mut __m = serde_json::Map::new();`);
          lines.push(`    let mut __u: Vec<String> = Vec::new();`);
          for (const [k, v] of argEntries) {
            const kLit = toRustStringLiteral(String(k));
            lines.push(`    match ${emitRustExpr(v, opts)} {`);
            lines.push(`        Some(__v) => { __m.insert(${kLit}.to_string(), __v); }`);
            lines.push(`        None => { __u.push(${kLit}.to_string()); }`);
            lines.push(`    }`);
          }
          lines.push(`    (serde_json::Value::Object(__m), __u)`);
          lines.push(`};`);
          lines.push(`let __step_result = super::${targetMod}::run_subflow_with_undef(__call_args, __explicit_undef, ctx).await?;`);
        } else {
          const argsExpr = p.args !== undefined
            ? `(${emitRustExpr(p.args, opts)}).unwrap_or_else(|| serde_json::Value::Object(serde_json::Map::new()))`
            : 'serde_json::Value::Object(serde_json::Map::new())';
          lines.push(`let __call_args = ${argsExpr};`);
          lines.push(`let __step_result = super::${targetMod}::run_subflow(__call_args, ctx).await?;`);
        }
        lines.push(`let __null_res = serde_json::Value::Null;`);
        lines.push(`let result = __step_result.as_ref().unwrap_or(&__null_res);`);
        lines.push(...emitModifiersAfter(node, opts, { hasResult: true }));
        if (!Object.prototype.hasOwnProperty.call(node.common || {}, 'return')) {
          lines.push(emitNextOutcome(node, opts));
        }
      } else if (p.callKind === 'function') {
        if (p.call?.$expr === 'm') {
          // `call: use:m::<mod>` (#349 H7)
          const modName = String(p.call.path || '').trim();
          const fnIdent = resolveModule(modName);
          if (!fnIdent) {
            throw new Error(`Step ${node.indexKey} calls 'use:m::${modName}', which is not in scope (either undefined or not marked with 'export:').`);
          }
          if (Array.isArray(p.args)) {
            if (p.args.length === 0) {
              lines.push(`let __step_result = ${fnIdent}(flow, ctx, Vec::new()).await?;`);
            } else {
              const argExprs = p.args.map((a) => `(${emitRustExpr(a, opts)}).unwrap_or(serde_json::Value::Null)`);
              lines.push(`let __step_result = ${fnIdent}(flow, ctx, vec![${argExprs.join(', ')}]).await?;`);
            }
          } else if (p.args !== undefined) {
            const argExpr = emitRustExpr(p.args, opts);
            lines.push(`let __step_result = ${fnIdent}(flow, ctx, vec![(${argExpr}).unwrap_or(serde_json::Value::Null)]).await?;`);
          } else {
            lines.push(`let __step_result = ${fnIdent}(flow, ctx, Vec::new()).await?;`);
          }
        } else {
          // `call: use:e::<rust_fn>` (#349 M7 & N1: WrapValue unwraps Result::Err and Option::None)
          const fnExpr = p.call?.$expr === 'e'
            ? substituteRustMarkers(p.call.source, opts)
            : `(${emitRustExpr(p.call, opts)}).unwrap_or(serde_json::Value::Null)`;
          if (Array.isArray(p.args)) {
            const argExprs = p.args.map((a) => `(${emitRustExpr(a, opts)}).unwrap_or(serde_json::Value::Null)`);
            lines.push(`let __step_result = WrapValue(Some((${fnExpr})(${argExprs.join(', ')}))).into_flow_opt()?;`);
          } else if (p.args !== undefined) {
            const argExpr = `(${emitRustExpr(p.args, opts)}).unwrap_or(serde_json::Value::Null)`;
            lines.push(`let __step_result = WrapValue(Some((${fnExpr})(${argExpr}))).into_flow_opt()?;`);
          } else {
            lines.push(`let __step_result = WrapValue(Some((${fnExpr})())).into_flow_opt()?;`);
          }
        }
        lines.push(`let __null_res = serde_json::Value::Null;`);
        lines.push(`let result = __step_result.as_ref().unwrap_or(&__null_res);`);
        lines.push(...emitModifiersAfter(node, opts, { hasResult: true }));
        if (!Object.prototype.hasOwnProperty.call(node.common || {}, 'return')) {
          lines.push(emitNextOutcome(node, opts));
        }
      } else if (p.callKind === 'atom') {
        const libName = String(p.lib?.name || p.from || p.import || p.call || '');
        const protocol = p.lib?.protocol || '';
        const isCrate = protocol === 'crate:' || libName.startsWith('crate:');

        let rustPath;
        let sig = null;
        if (isCrate) {
          const ref = parseCrateCallRef(p);
          rustPath = ref.rustPath;
          const crateInfo = codegenCtx.pathCrates?.get(ref.crateName) || codegenCtx.pathCrates?.get(ref.crateIdent);
          if (crateInfo?.source && ref.memberName) {
            sig = inspectRustFn(crateInfo.source, ref.memberName);
          }
        } else {
          const { moduleName, memberName } = parseSrcModuleRef(p);
          const modInfo = codegenCtx.srcModules?.get(moduleName);
          if (!modInfo) {
            throw new Error(`Step ${node.indexKey} references missing Rust src module '${moduleName}'.`);
          }
          rustPath = `${modInfo.rustModPath}::${memberName}`;
          sig = inspectRustFn(modInfo.source, memberName);
        }

        lines.push(...emitRustNativeCall({ rustPath, sig, args: p.args, opts, stepKey: node.indexKey, secretsEnabled: Boolean(codegenCtx.secretsEnabled) }));
        lines.push(`let __null_res = serde_json::Value::Null;`);
        lines.push(`let result = __step_result.as_ref().unwrap_or(&__null_res);`);
        lines.push(...emitModifiersAfter(node, opts, { hasResult: true }));
        if (!Object.prototype.hasOwnProperty.call(node.common || {}, 'return')) {
          lines.push(emitNextOutcome(node, opts));
        }
      } else {
        throw new Error(`Unsupported callKind '${p.callKind}' at step ${node.indexKey}.`);
      }
      break;
    }

    default:
      throw new Error(`Step ${node.indexKey} has unsupported kind '${node.kind}' in Rust flow runtime.`);
  }

  return lines;
}

function generateFlowModule(ir, flowKey, flowNameToMod, codegenCtx = {}) {
  const flowNode = ir.nodes[flowKey];
  const flowNodes = collectFlowNodes(ir, flowKey);
  const stepNodes = flowNodes.filter((n) => !n.module);
  const modNodes = flowNodes.filter((n) => n.module);

  const bodyBuf = [];

  // Module helper functions (`m::name`)
  for (const m of modNodes) {
    const fnIdent = `mod_${toRustIdent(m.codeKey.toLowerCase(), 'm_')}`;
    const bodyFn = `${fnIdent}_body`;
    const bodyLines = emitStepBody(ir, flowNodes, m, flowNameToMod, codegenCtx);
    bodyBuf.push(`// MODULE: ${m.indexKey}`);
    bodyBuf.push(`async fn ${bodyFn}(flow: &mut FlowState, ctx: &FlowContext, input: Value, args: Value) -> Result<StepOutcome, FlowStepError> {`);
    for (const l of bodyLines) {
      bodyBuf.push(`    ${l}`);
    }
    bodyBuf.push('}');
    bodyBuf.push(`fn ${fnIdent}<'a>(flow: &'a FlowState, ctx: &'a FlowContext, raw_args: Vec<Value>) -> Pin<Box<dyn Future<Output = Result<Option<Value>, FlowStepError>> + Send + 'a>> {`);
    bodyBuf.push('    Box::pin(async move {');
    bodyBuf.push('        let sub_ctx = ctx.enter_subflow()?;');
    bodyBuf.push('        let mut mflow = flow.clone();');
    bodyBuf.push('        let (args, input) = match raw_args.len() {');
    bodyBuf.push('            0 => (Value::Array(Vec::new()), Value::Null),');
    bodyBuf.push('            1 => { let a0 = raw_args.into_iter().next().unwrap(); (a0.clone(), a0) }');
    bodyBuf.push('            _ => { let first = raw_args.first().cloned().unwrap_or(Value::Null); (Value::Array(raw_args), first) }');
    bodyBuf.push('        };');
    bodyBuf.push('        if sub_ctx.depth > 0 && sub_ctx.depth % 64 == 0 {');
    bodyBuf.push('            let spawned = tokio::spawn(async move {');
    bodyBuf.push(`                let __res = match crate::core::flow_engine::CatchUnwindFuture(${bodyFn}(&mut mflow, &sub_ctx, input, args)).await {`);
    bodyBuf.push('                    Ok(__r) => __r?,');
    bodyBuf.push('                    Err(__payload) => return Err(crate::core::flow_engine::panic_payload_to_error(__payload)),');
    bodyBuf.push('                };');
    bodyBuf.push('                match __res {');
    bodyBuf.push('                    StepOutcome::Return(v) => Ok(v),');
    bodyBuf.push('                    _ => Ok(None),');
    bodyBuf.push('                }');
    bodyBuf.push('            });');
    bodyBuf.push('            return match spawned.await {');
    bodyBuf.push('                Ok(res) => res,');
    bodyBuf.push('                Err(e) => Err(FlowStepError::new(format!("Module panicked: {e}")).with_name("Panic")),');
    bodyBuf.push('            };');
    bodyBuf.push('        }');
    bodyBuf.push(`        let __res = match crate::core::flow_engine::CatchUnwindFuture(${bodyFn}(&mut mflow, &sub_ctx, input, args)).await {`);
    bodyBuf.push('            Ok(__r) => __r?,');
    bodyBuf.push('            Err(__payload) => return Err(crate::core::flow_engine::panic_payload_to_error(__payload)),');
    bodyBuf.push('        };');
    bodyBuf.push('        match __res {');
    bodyBuf.push('            StepOutcome::Return(v) => Ok(v),');
    bodyBuf.push('            _ => Ok(None),');
    bodyBuf.push('        }');
    bodyBuf.push('    })');
    bodyBuf.push('}');
    bodyBuf.push('');
  }

  // Step functions (each annotated with its YAML step path)
  for (const s of stepNodes) {
    const fnIdent = `step_${toRustIdent(s.codeKey.toLowerCase(), 's_')}`;
    const bodyLines = emitStepBody(ir, flowNodes, s, flowNameToMod, codegenCtx);
    bodyBuf.push(`// STEP: ${s.indexKey}`);
    bodyBuf.push(`async fn ${fnIdent}(flow: &mut FlowState, ctx: &FlowContext, input: Value, args: Value) -> Result<StepOutcome, FlowStepError> {`);
    for (const l of bodyLines) {
      bodyBuf.push(`    ${l}`);
    }
    bodyBuf.push('}');
    bodyBuf.push('');
  }

  // Boxed trampoline dispatch wrapped in CatchUnwindFuture (#349 N3): each match arm boxes
  // only the single matched step future so `dispatch` keeps a tiny O(1) stack frame even with
  // 100+ nested try/steps containers and `serde_json/preserve_order` in debug builds.
  if (stepNodes.length > 0) {
    bodyBuf.push("fn wrap_step<'a, F>(fut: F) -> Pin<Box<dyn Future<Output = Result<StepOutcome, FlowStepError>> + Send + 'a>>");
    bodyBuf.push('where');
    bodyBuf.push("    F: Future<Output = Result<StepOutcome, FlowStepError>> + Send + 'a,");
    bodyBuf.push('{');
    bodyBuf.push('    Box::pin(async move {');
    bodyBuf.push('        match crate::core::flow_engine::CatchUnwindFuture(fut).await {');
    bodyBuf.push('            Ok(__res) => __res,');
    bodyBuf.push('            Err(__payload) => Err(crate::core::flow_engine::panic_payload_to_error(__payload)),');
    bodyBuf.push('        }');
    bodyBuf.push('    })');
    bodyBuf.push('}');
    bodyBuf.push('');
    bodyBuf.push("fn dispatch<'a>(key: &'a str, flow: &'a mut FlowState, ctx: &'a FlowContext, input: Value, args: Value) -> Pin<Box<dyn Future<Output = Result<StepOutcome, FlowStepError>> + Send + 'a>> {");
    bodyBuf.push('    match key {');
    for (const s of stepNodes) {
      const fnIdent = `step_${toRustIdent(s.codeKey.toLowerCase(), 's_')}`;
      bodyBuf.push(`        ${toRustStringLiteral(s.indexKey)} => wrap_step(${fnIdent}(flow, ctx, input, args)),`);
    }
    bodyBuf.push('        other => {');
    bodyBuf.push('            let __msg = format!("Unknown step \'{other}\'");');
    bodyBuf.push('            Box::pin(async move { Err(FlowStepError::new(__msg)) })');
    bodyBuf.push('        }');
    bodyBuf.push('    }');
    bodyBuf.push('}');
  } else {
    bodyBuf.push("fn dispatch<'a>(key: &'a str, _flow: &'a mut FlowState, _ctx: &'a FlowContext, _input: Value, _args: Value) -> Pin<Box<dyn Future<Output = Result<StepOutcome, FlowStepError>> + Send + 'a>> {");
    bodyBuf.push('    let __msg = format!("Unknown step \'{key}\'");');
    bodyBuf.push('    Box::pin(async move { Err(FlowStepError::new(__msg)) })');
    bodyBuf.push('}');
  }
  bodyBuf.push('');

  // Subflow entry point: returns `Some({ "type": "return", "value"?: val })` on `return:` or `None` when no return (#349 H3 & N1).
  // Every 64 recursion frames, hop onto a fresh Tokio task so `Future::poll` stack depth stays O(1) even in debug builds with CatchUnwindFuture (#349 M6 & N3).
  bodyBuf.push("pub fn run_subflow<'a>(input: Value, ctx: &'a FlowContext) -> Pin<Box<dyn Future<Output = Result<Option<Value>, FlowStepError>> + Send + 'a>> {");
  bodyBuf.push('    run_subflow_with_undef(input, Vec::new(), ctx)');
  bodyBuf.push('}');
  bodyBuf.push('');
  bodyBuf.push("pub fn run_subflow_with_undef<'a>(input: Value, explicit_undef: Vec<String>, ctx: &'a FlowContext) -> Pin<Box<dyn Future<Output = Result<Option<Value>, FlowStepError>> + Send + 'a>> {");
  bodyBuf.push('    Box::pin(async move {');
  bodyBuf.push('        let sub_ctx = ctx.enter_subflow()?;');
  bodyBuf.push('        if sub_ctx.depth > 0 && sub_ctx.depth % 64 == 0 {');
  bodyBuf.push('            let spawned = tokio::spawn(async move { run_subflow_inner(input, explicit_undef, sub_ctx).await });');
  bodyBuf.push('            return match spawned.await {');
  bodyBuf.push('                Ok(res) => res,');
  bodyBuf.push('                Err(e) => Err(FlowStepError::new(format!("Subflow panicked: {e}")).with_name("Panic")),');
  bodyBuf.push('            };');
  bodyBuf.push('        }');
  bodyBuf.push('        run_subflow_inner(input, explicit_undef, sub_ctx).await');
  bodyBuf.push('    })');
  bodyBuf.push('}');
  bodyBuf.push('');
  bodyBuf.push('async fn run_subflow_inner(input: Value, explicit_undef: Vec<String>, sub_ctx: FlowContext) -> Result<Option<Value>, FlowStepError> {');
  bodyBuf.push('    let mut flow = FlowState::new();');
  bodyBuf.push('    let params_map = input.as_object();');

  for (const param of flowNode.params || []) {
    const kLit = toRustStringLiteral(param.key);
    if (param.hasDefault) {
      const defExpr = emitRustExpr(param.default);
      bodyBuf.push(`    let __param_val = if explicit_undef.iter().any(|k| k == ${kLit}) {`);
      bodyBuf.push('        None');
      bodyBuf.push(`    } else if let Some(__v) = params_map.and_then(|m| m.get(${kLit})).cloned() {`);
      bodyBuf.push('        Some(__v)');
      bodyBuf.push('    } else {');
      bodyBuf.push(`        ${defExpr}`);
      bodyBuf.push('    };');
      bodyBuf.push(`    flow.set_var(${kLit}, __param_val);`);
    } else {
      bodyBuf.push(`    flow.set_var(${kLit}, params_map.and_then(|m| m.get(${kLit})).cloned());`);
    }
  }
  if ((flowNode.params || []).length > 0) {
    bodyBuf.push('    flow.set_var("$params", Some(input.clone()));');
  }

  if (flowNode.entryStep) {
    bodyBuf.push(`    let mut cursor: Option<String> = Some(${toRustStringLiteral(flowNode.entryStep)}.to_string());`);
  } else {
    bodyBuf.push('    let mut cursor: Option<String> = None;');
  }
  bodyBuf.push('    let mut cur_input = serde_json::Value::Null;');
  bodyBuf.push('    while let Some(key) = cursor {');
  bodyBuf.push('        let step_in = std::mem::replace(&mut cur_input, serde_json::Value::Null);');
  bodyBuf.push('        match dispatch(&key, &mut flow, &sub_ctx, step_in, Value::Null).await? {');
  bodyBuf.push('            StepOutcome::Block { target, input: next_in, .. } => {');
  bodyBuf.push('                cursor = Some(target);');
  bodyBuf.push('                cur_input = next_in.unwrap_or(serde_json::Value::Null);');
  bodyBuf.push('            }');
  bodyBuf.push('            StepOutcome::Return(val_opt) => {');
  bodyBuf.push('                let mut envelope = serde_json::Map::new();');
  bodyBuf.push('                envelope.insert("type".to_string(), Value::String("return".to_string()));');
  bodyBuf.push('                if let Some(val) = val_opt {');
  bodyBuf.push('                    envelope.insert("value".to_string(), val);');
  bodyBuf.push('                }');
  bodyBuf.push('                return Ok(Some(Value::Object(envelope)));');
  bodyBuf.push('            }');
  bodyBuf.push('            StepOutcome::End => cursor = None,');
  bodyBuf.push('        }');
  bodyBuf.push('    }');
  bodyBuf.push('    Ok(None)');
  bodyBuf.push('}');
  bodyBuf.push('');

  // Top-level entry point: unwraps `Some({ "type": "return", "value"?: v })` -> `v` (or `None` if no return)
  bodyBuf.push('pub async fn run(input: Value, ctx: &FlowContext) -> Result<Option<Value>, FlowStepError> {');
  bodyBuf.push('    let raw = run_subflow(input, ctx).await?;');
  bodyBuf.push('    if let Some(Value::Object(mut m)) = raw {');
  bodyBuf.push('        if m.get("type").and_then(|v| v.as_str()) == Some("return") {');
  bodyBuf.push('            return Ok(m.remove("value"));');
  bodyBuf.push('        }');
  bodyBuf.push('    }');
  bodyBuf.push('    Ok(None)');
  bodyBuf.push('}');
  bodyBuf.push('');

  const usesWrapValue = bodyBuf.some((l) => l.includes('WrapValue('));
  const out = [];
  out.push('#![allow(unused_variables, dead_code)]');
  out.push(`// Generated from flow ${flowNode.indexKey} (${flowNode.codeKey}). Do not edit inside .workspace/.`);
  out.push('');
  out.push('use std::future::Future;');
  out.push('use std::pin::Pin;');
  out.push('use serde_json::Value;');
  if (usesWrapValue) {
    out.push('use crate::core::flow_engine::{FlowContext, FlowState, FlowStepError, StepOutcome, WrapValue, WrapValueFallback};');
  } else {
    out.push('use crate::core::flow_engine::{FlowContext, FlowState, FlowStepError, StepOutcome};');
  }
  out.push('');
  out.push(...bodyBuf);

  return out.join('\n');
}

/**
 * Generate all Rust flow module files (`flows/mod.rs` and `flows/<mod>.rs`) from a
 * validated `FlowProgramIR` (version 1).
 *
 * @param {object} ir - FlowProgramIR
 * @param {{ printSteps?: boolean }} [options]
 * @returns {{ modRs: string, flowFiles: Array<{ fileName: string, content: string }> }}
 */
export function generateRustFlowsFromIR(ir, codegenCtx = {}) {
  validateRustFlowIR(ir, codegenCtx);

  const parentOf = buildParentMap(ir);
  const fullCtx = { ...codegenCtx, parentOf };
  const flowNameToMod = new Map();
  const usedIdents = new Set();
  const flowEntries = [];

  for (const flowKey of ir.flows || []) {
    const flowNode = ir.nodes[flowKey];
    let modIdent = toRustIdent(flowNode.codeKey.toLowerCase(), 'flow_');
    while (usedIdents.has(modIdent)) modIdent += '_';
    usedIdents.add(modIdent);
    flowNameToMod.set(flowNode.name, modIdent);
    flowEntries.push({ flowKey, flowNode, modIdent });
  }

  const flowFiles = flowEntries.map(({ flowKey, modIdent }) => ({
    fileName: `${modIdent}.rs`,
    content: generateFlowModule(ir, flowKey, flowNameToMod, fullCtx),
  }));

  const modLines = [];
  modLines.push('#![allow(dead_code)]');
  modLines.push('// Generated by Flownet CLI (Rust flow runtime). Do not edit inside .workspace/.');
  modLines.push('');
  for (const { modIdent } of flowEntries) {
    modLines.push(`pub mod ${modIdent};`);
  }
  modLines.push('');
  modLines.push('use serde_json::Value;');
  modLines.push('use crate::core::flow_engine::{FlowContext, FlowStepError};');
  modLines.push('');

  const mainMod = flowNameToMod.get('main') || flowEntries[0]?.modIdent;
  modLines.push('pub async fn run_main(input: Value, ctx: &FlowContext) -> Result<Option<Value>, FlowStepError> {');
  if (mainMod) {
    modLines.push(`    ${mainMod}::run(input, ctx).await`);
  } else {
    modLines.push('    Ok(None)');
  }
  modLines.push('}');
  modLines.push('');

  modLines.push('pub async fn run_flow(name: &str, input: Value, ctx: &FlowContext) -> Result<Option<Value>, FlowStepError> {');
  modLines.push('    match name {');
  for (const { flowNode, modIdent } of flowEntries) {
    modLines.push(`        ${toRustStringLiteral(flowNode.name)} => ${modIdent}::run(input, ctx).await,`);
  }
  modLines.push('        other => Err(FlowStepError::new(format!("Unknown flow \'{other}\'"))),');
  modLines.push('    }');
  modLines.push('}');
  modLines.push('');

  return {
    modRs: modLines.join('\n'),
    flowFiles,
  };
}
