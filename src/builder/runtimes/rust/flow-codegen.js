import path from 'node:path';
import { isExprIR } from '../../flow-frontend/expr-ir.js';
import { rustLiteralRanges } from './lower-ir.js';
import resolveTemplatePath from '../../../utils/resolve-template-path.js';
import { createPartialEnv, renderPartialFile } from '../../common/render-template.js';
import { evaluateIrNodeCapabilities } from '../../common/capabilities.js';
import { warn as reportWarn } from '../../common/report.js';
import { validateScheduleStep } from '../../common/schedule-validate.js';
import { buildParentMap, buildModView, buildFlowView } from './flow-views.js';
import { escapeRustComment } from './api/init-features.js';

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

export function parseSrcModuleRef(p) {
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

export function parseCrateCallRef(p) {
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

export function isShellFlowCall(p) {
  if (!p || typeof p !== 'object') return false;
  if (p.shorthand === 'shell') return true;
  if (p.callKind !== 'atom') return false;
  if (p.from || p.import || (p.libMember && p.libMember !== 'default')) return false;
  const libName = String(p.lib?.name || p.call || '');
  return libName === 'npm:@fnet/shell-flow' || (p.lib?.protocol === 'npm:' && p.lib?.name === '@fnet/shell-flow');
}

export const SUPPORTED_PROMPT_TYPES = new Set([
  'input', 'text', 'password', 'invisible', 'number', 'numeral',
  'confirm', 'toggle', 'select', 'multiselect', 'list',
]);

export function findUnsupportedMcpPromptStep(ir, { mcpPrompts = [], mcpResources = [] } = {}) {
  const entries = [];
  if (Array.isArray(mcpPrompts)) {
    for (const p of mcpPrompts) {
      if (p?.flow) {
        entries.push({ triggerKey: 'prompt-template', method: 'prompts/get', entryName: p.name, flow: p.flow });
      }
    }
  }
  if (Array.isArray(mcpResources)) {
    for (const r of mcpResources) {
      if (r?.flow) {
        entries.push({ triggerKey: 'resource', method: 'resources/read', entryName: r.uri || r.name, flow: r.flow });
      }
    }
  }
  if (!ir || entries.length === 0) return null;
  const nodes = ir.nodes || {};
  const flowByName = new Map();
  for (const fk of ir.flows || []) {
    const flowNode = nodes[fk];
    if (flowNode?.name) flowByName.set(flowNode.name, fk);
  }
  for (const entry of entries) {
    const startKey = flowByName.get(entry.flow);
    if (!startKey) continue;
    const queue = [startKey];
    const visitedFlows = new Set();
    while (queue.length > 0) {
      const fk = queue.shift();
      if (!fk || visitedFlows.has(fk)) continue;
      visitedFlows.add(fk);
      const flowNode = nodes[fk];
      if (!flowNode) continue;
      const stack = [...(flowNode.children || [])];
      const visitedNodes = new Set();
      while (stack.length > 0) {
        const nk = stack.pop();
        if (!nk || visitedNodes.has(nk)) continue;
        visitedNodes.add(nk);
        const node = nodes[nk];
        if (!node) continue;
        if (node.kind === 'receive') {
          return {
            triggerKey: entry.triggerKey,
            method: entry.method,
            entryName: entry.entryName,
            flowName: entry.flow,
            stepKey: node.indexKey || nk,
            kind: 'receive',
          };
        }
        if (node.kind === 'call') {
          const p = node.payload || {};
          if (isPromptStepCall(p)) {
            return {
              triggerKey: entry.triggerKey,
              method: entry.method,
              entryName: entry.entryName,
              flowName: entry.flow,
              stepKey: node.indexKey || nk,
              kind: 'prompt',
            };
          }
          if (p.callKind === 'subworkflow') {
            const targetKey = flowByName.get(p.lib?.name || p.target || p.call);
            if (targetKey) queue.push(targetKey);
          }
        }
        if (Array.isArray(node.children)) {
          for (const ck of node.children) stack.push(ck);
        }
      }
    }
  }
  return null;
}

export function isPromptStepCall(p) {
  if (!p || typeof p !== 'object') return false;
  if (p.shorthand === 'prompt') return true;
  if (p.callKind !== 'atom') return false;
  if (p.new || p.from || p.import || (p.libMember && p.libMember !== 'default')) return false;
  const libName = String(p.lib?.name || p.call || '');
  if (/^npm:@fnet\/prompt(@[^/]+)?$/.test(libName)) return true;
  return p.lib?.protocol === 'npm:' && /^@fnet\/prompt(@[^/]+)?$/.test(String(p.lib?.name || ''));
}

function getExprObjectEntries(expr) {
  if (expr && typeof expr === 'object' && !Array.isArray(expr)) {
    if (expr.$expr === 'object' && Array.isArray(expr.entries)) {
      return expr.entries;
    }
    if (!Object.prototype.hasOwnProperty.call(expr, '$expr')) {
      return Object.entries(expr).map(([key, value]) => ({ key, value }));
    }
  }
  return null;
}

function getPromptArrayItems(expr) {
  if (Array.isArray(expr)) return expr;
  if (expr && typeof expr === 'object' && expr.$expr === 'array' && Array.isArray(expr.items)) {
    return expr.items;
  }
  return null;
}

function unwrapPromptArgList(stepKey, args, { validate = false } = {}) {
  if (args === undefined || args === null) {
    return { kind: 'dynamic', expr: args };
  }
  if (getExprObjectEntries(args) !== null) {
    return { kind: 'single', item: args };
  }
  const topItems = getPromptArrayItems(args);
  if (topItems !== null) {
    if (topItems.length === 0) {
      return { kind: 'array', items: [] };
    }
    if (topItems.length >= 2) {
      if (validate) {
        throw new Error(
          `Step ${stepKey}: prompt: received ${topItems.length} top-level list items ([q1, q2, ...]). ` +
          `A list under 'prompt:' is the call argument list — to ask more than one question, write the list inside a list ('prompt: [[q1, q2, ...]]').`
        );
      }
      return { kind: 'array', items: topItems };
    }
    const first = topItems[0];
    const innerItems = getPromptArrayItems(first);
    if (innerItems !== null) {
      return { kind: 'array', items: innerItems };
    }
    if (getExprObjectEntries(first) !== null) {
      return { kind: 'single', item: first };
    }
    return { kind: 'dynamic', expr: first };
  }
  return { kind: 'dynamic', expr: args };
}

function promptQuestionObjNeedsSecret(objExpr) {
  const entries = getExprObjectEntries(objExpr);
  if (!entries) return true;
  for (const entry of entries) {
    if (!entry || entry.key !== 'type') continue;
    if (typeof entry.value === 'string') {
      if (entry.value === 'password' || entry.value === 'invisible') return true;
      continue;
    }
    return true;
  }
  return false;
}

function promptArgsNeedSecret(args) {
  const unwrapped = unwrapPromptArgList('', args, { validate: false });
  if (unwrapped.kind === 'single') {
    return promptQuestionObjNeedsSecret(unwrapped.item);
  }
  if (unwrapped.kind === 'array') {
    return unwrapped.items.some((item) => promptQuestionObjNeedsSecret(item));
  }
  return true;
}

function validatePromptQuestionObj(stepKey, objExpr) {
  const entries = getExprObjectEntries(objExpr);
  if (!entries) return;
  for (const entry of entries) {
    if (!entry) continue;
    const { key, value } = entry;
    if (key === 'type' && typeof value === 'string' && !SUPPORTED_PROMPT_TYPES.has(value)) {
      throw new Error(
        `Step ${stepKey}: prompt: type '${value}' is not supported in Rust flows yet. ` +
        `Supported types: ${[...SUPPORTED_PROMPT_TYPES].join(', ')}.`
      );
    }
    if (key === 'format' || key === 'result') {
      throw new Error(
        `Step ${stepKey}: prompt: hook '${key}' is not supported in Rust flows yet.`
      );
    }
    if (key === 'validate') {
      const isRustExpr = value && typeof value === 'object' && value.$expr === 'e' && typeof value.source === 'string';
      if (!isRustExpr) {
        throw new Error(
          `Step ${stepKey}: prompt: 'validate' must be a Rust closure expression ('e::|v| ...').`
        );
      }
    }
  }
}

function validateRustPromptArgs(stepKey, args) {
  const unwrapped = unwrapPromptArgList(stepKey, args, { validate: true });
  if (unwrapped.kind === 'single') {
    validatePromptQuestionObj(stepKey, unwrapped.item);
    return;
  }
  if (unwrapped.kind === 'array') {
    for (const item of unwrapped.items) validatePromptQuestionObj(stepKey, item);
  }
}

/**
 * Inspect `ir` to determine which optional Rust runtime pieces the generated crate needs:
 * - `needsProcess`: `call_bin.rs` + Tokio `process`/`io-util` features (`call: bin:`, `pipeline:`, `shell:`)
 * - `needsShell`: `call_bin/shell/` runner + `get_shell_exit_code()` (`shell:`, `call: npm:@fnet/shell-flow`)
 * - `srcCalls`: local `src/<name>.rs` references
 * - `crateCalls`: external `crate:<name>::<fn>` references
 */
export function detectRustFlowRequirements(ir) {
  let needsProcess = false;
  let needsCallBin = false;
  let needsShell = false;
  let needsShellJson = false;
  let needsShellTxt = false;
  let needsShellEncode = false;
  let needsShellSha256 = false;
  let needsShellMd5 = false;
  let needsShellTime = false;
  let needsShellAssert = false;
  let needsShellEnv = false;
  let needsShellFile = false;
  let needsShellHttp = false;
  let needsShellRegress = false;
  let needsShellPrompt = false;
  let needsShellPause = false;
  let needsPromptStep = false;
  let needsPromptSecret = false;
  let needsReceiveAsk = false;
  let needsHttp = false;
  let needsSignals = false;
  let needsParallel = false;
  let needsSchedule = false;
  const srcCalls = [];
  const crateCalls = [];

  for (const [key, node] of Object.entries(ir.nodes || {})) {
    if (node.kind === 'wait' || node.kind === 'signal' || node.common?.wait || node.common?.signal) {
      needsSignals = true;
    }
    if (node.kind === 'parallel' && (node.children || []).length > 0) {
      needsParallel = true;
    }
    if (node.kind === 'schedule') {
      needsSchedule = true;
    }
    if (node.kind === 'receive') {
      if (node.payload?.ask !== undefined) {
        needsReceiveAsk = true;
      }
      continue;
    }
    if (node.kind === 'pipeline') {
      needsProcess = true;
      continue;
    }
    if (node.kind === 'http') {
      needsHttp = true;
      continue;
    }
    if (node.kind === 'call') {
      const p = node.payload || {};
      if (p.callKind === 'bin') {
        needsProcess = true;
        needsCallBin = true;
        continue;
      }
      if (isPromptStepCall(p)) {
        needsPromptStep = true;
        if (promptArgsNeedSecret(p.args)) needsPromptSecret = true;
        continue;
      }
      if (isShellFlowCall(p)) {
        needsProcess = true;
        needsShell = true;
        const found = collectShellOps(p.args);
        if (found.all) {
          needsShellJson = true;
          needsShellTxt = true;
          needsShellEncode = true;
          needsShellSha256 = true;
          needsShellMd5 = true;
          needsShellTime = true;
          needsShellAssert = true;
          needsShellEnv = true;
          needsShellFile = true;
          needsShellHttp = true;
          needsHttp = true;
          needsShellRegress = true;
          needsShellPrompt = true;
          needsShellPause = true;
        } else {
          if (found.hasPause) needsShellPause = true;
          for (const op of found.ops) {
            if (op.startsWith('json::')) needsShellJson = true;
            if (op.startsWith('txt::')) needsShellTxt = true;
            if (op.startsWith('encode::') || op.startsWith('decode::')) needsShellEncode = true;
            if (op === 'hash::sha256' || op === 'hash::*') needsShellSha256 = true;
            if (op === 'hash::md5' || op === 'hash::*') needsShellMd5 = true;
            if (op.startsWith('time::')) needsShellTime = true;
            if (op.startsWith('assert::')) needsShellAssert = true;
            if (op.startsWith('env::')) needsShellEnv = true;
            if (op.startsWith('file::')) needsShellFile = true;
            if (op.startsWith('http::')) {
              needsShellHttp = true;
              needsHttp = true;
            }
            if (op === 'txt::replace' || op === 'txt::*' || op === 'env::list' || op === 'env::*') {
              needsShellRegress = true;
            }
            if (op.startsWith('prompt::')) needsShellPrompt = true;
          }
        }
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

  return {
    needsProcess,
    needsCallBin,
    needsShell,
    needsShellJson,
    needsShellTxt,
    needsShellEncode,
    needsShellSha256,
    needsShellMd5,
    needsShellTime,
    needsShellAssert,
    needsShellEnv,
    needsShellFile,
    needsShellHttp,
    needsShellRegress,
    needsShellPrompt,
    needsShellPause,
    needsPromptStep,
    needsPromptSecret,
    needsReceiveAsk,
    needsHttp,
    needsSignals,
    needsParallel,
    needsSchedule,
    srcCalls,
    crateCalls,
  };
}

function collectShellOpsFromString(s, state) {
  if (typeof s !== 'string') return;
  const colonIdx = s.indexOf('::');
  if (colonIdx !== -1 && s.slice(0, colonIdx).includes('{{')) {
    state.all = true;
    return;
  }
  const m = /^([a-z][a-z0-9_-]*)::([^\s][\s\S]*)$/.exec(s);
  if (!m) return;
  const proc = m[1];
  const rest = m[2];
  if (proc === 'capture' || proc === 'retry') {
    const sep = rest.indexOf('::');
    if (sep !== -1) {
      collectShellOpsFromString(rest.slice(sep + 2).trim(), state);
    }
    return;
  }
  if (rest.startsWith('{{')) {
    state.ops.add(`${proc}::*`);
    return;
  }
  if (proc === 'prompt' && !rest.includes('::')) {
    state.ops.add('prompt::confirm');
    return;
  }
  const op = rest.split('::')[0].trim();
  if (op.includes('{{')) {
    state.ops.add(`${proc}::*`);
  } else {
    state.ops.add(`${proc}::${op}`);
  }
}

function collectShellOpsFromEntry(entry, state, inPipe = false) {
  if (state.all || entry === undefined || entry === null) return;
  if (isExprIR(entry) && entry.$expr !== 'object') {
    state.all = true;
    return;
  }
  if (typeof entry === 'string') {
    if (inPipe && entry.includes('{{') && !entry.includes('::')) {
      state.all = true;
      return;
    }
    collectShellOpsFromString(entry, state);
    return;
  }
  if (Array.isArray(entry)) {
    for (const item of entry) collectShellOpsFromEntry(item, state, inPipe);
    return;
  }
  const entries = shellEntriesOf(entry);
  if (!entries) return;
  for (const [k, v] of entries) {
    if (k.includes('::')) {
      collectShellOpsFromString(k, state);
      const m = /^([a-z][a-z0-9_-]*)::([^\s][\s\S]*)$/.exec(k);
      if (m) {
        const proc = m[1];
        if (proc === 'capture' || proc === 'retry' || proc === 'each' || proc === 'pipe') {
          collectShellOpsFromEntry(v, state, proc === 'pipe');
        }
      }
      continue;
    }
    if (k === 'command') {
      if (isExprIR(v) && v.$expr !== 'object') {
        state.all = true;
      } else if (typeof v === 'string') {
        collectShellOpsFromString(v, state);
      }
    } else if (k === 'pause') {
      state.hasPause = true;
    } else if (k === 'steps' || k === 'parallel' || k === 'fork') {
      collectShellOpsFromEntry(v, state);
    }
  }
}

function collectShellOps(args) {
  const state = { all: false, ops: new Set(), hasPause: false };
  if (args === undefined || args === null) return state;
  if (isExprIR(args) && args.$expr !== 'object') {
    state.all = true;
    return state;
  }
  if (typeof args === 'string') {
    collectShellOpsFromString(args, state);
    return state;
  }
  if (Array.isArray(args)) {
    for (const item of args) collectShellOpsFromEntry(item, state);
    return state;
  }
  const entries = shellEntriesOf(args);
  if (!entries) return state;
  for (const [k, v] of entries) {
    if (k === 'commands' || k === 'parallel' || k === 'fork') {
      collectShellOpsFromEntry(v, state);
    }
  }
  return state;
}

const IMPLEMENTED_SHELL_PROCESSORS = new Set([
  'json', 'txt', 'encode', 'decode', 'hash', 'time', 'assert', 'env', 'file', 'http', 'prompt',
]);

const STEP5B_SHELL_PROCESSORS = new Set([]);

const STEP5B_SHELL_KEYS = new Set([
  'filemap',
]);

const ALLOWED_SHELL_TOP_KEYS = new Set([
  'commands', 'parallel', 'fork', 'context', 'retry', 'env', 'wdir', 'cwd',
  'onError', 'timeout', 'captureName', 'gracefulTimeout',
]);

const ALLOWED_SHELL_CMD_KEYS = new Set([
  'command', 'steps', 'parallel', 'fork', 'useScript', 'sleep', 'echo', 'exit', 'pause',
  'when', 'retry', 'env', 'wdir', 'cwd', 'onError', 'timeout', 'captureName', 'context',
]);

const SHELL_ACTION_KEYS = new Set([
  'command', 'steps', 'parallel', 'fork', 'sleep', 'echo', 'exit', 'pause',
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

function containsTemplateBraces(s) {
  return typeof s === 'string' && /\{\{[\s\S]*?\}\}/.test(s);
}

function validateShellCommandString(stepKey, raw) {
  let cur = raw;
  while (true) {
    const m = /^([a-z][a-z0-9_-]*)::([^\s][\s\S]*)$/.exec(cur);
    if (!m) break;
    const proc = m[1];
    const rest = m[2];
    if (proc === 'capture') {
      const sep = rest.indexOf('::');
      if (sep === -1 || !rest.slice(0, sep).trim()) {
        throw new Error(
          `Step ${stepKey}: shell: invalid capture expression '${raw}'. Expected 'capture::<name>::<command>'.`
        );
      }
      cur = rest.slice(sep + 2).trim();
      continue;
    }
    if (proc === 'retry') {
      const sep = rest.indexOf('::');
      if (sep === -1 || !rest.slice(0, sep).trim()) {
        throw new Error(
          `Step ${stepKey}: shell: invalid retry expression '${raw}'. Expected 'retry::<attempts>::<command>'.`
        );
      }
      const attemptsRaw = rest.slice(0, sep).trim();
      if (!containsTemplateBraces(attemptsRaw)) {
        const attempts = Number(attemptsRaw);
        if (!Number.isInteger(attempts) || attempts <= 0) {
          throw new Error(
            `Step ${stepKey}: shell: invalid retry attempts '${attemptsRaw}'. Must be a positive integer.`
          );
        }
      }
      cur = rest.slice(sep + 2).trim();
      continue;
    }
    if (STEP5B_SHELL_PROCESSORS.has(proc)) {
      throw shellUnsupportedError(stepKey, `${proc}::`);
    }
    break;
  }
}

function validateShellEntryList(stepKey, val, warn = true) {
  if (val === undefined || val === null) return;
  if (isExprIR(val) && val.$expr !== 'object') return;
  if (Array.isArray(val)) {
    for (const item of val) validateShellCommandEntry(stepKey, item, warn);
  } else {
    validateShellCommandEntry(stepKey, val, warn);
  }
}

const KNOWN_SHELL_OPS = new Map([
  ['json', new Set(['parse', 'stringify', 'get'])],
  ['txt', new Set(['upper', 'uppercase', 'lower', 'lowercase', 'trim', 'replace', 'split', 'join'])],
  ['encode', new Set(['base64', 'url'])],
  ['decode', new Set(['base64', 'url'])],
  ['hash', new Set(['sha256', 'md5'])],
  ['time', new Set(['now', 'format', 'parse', 'add', 'diff'])],
  ['assert', new Set(['equal', 'not_equal', 'contains', 'exists', 'truthy', 'gt', 'gte', 'lt', 'lte'])],
  ['env', new Set(['get', 'set', 'exists', 'list', 'delete'])],
  ['file', new Set(['read', 'write', 'exists', 'delete', 'copy', 'list'])],
  ['http', new Set(['get', 'post', 'put', 'delete'])],
  ['prompt', new Set(['confirm', 'text'])],
]);

function checkKnownShellOp(stepKey, proc, op) {
  const allowed = KNOWN_SHELL_OPS.get(proc);
  if (allowed && !allowed.has(op)) {
    throw new Error(
      `Step ${stepKey}: shell: unknown ${proc} operation '${op}'. Supported: ${[...allowed].join(', ')}.`
    );
  }
}

function validateShellPipeSteps(stepKey, val) {
  if (val === undefined || val === null) return;
  if (isExprIR(val) && val.$expr !== 'object') return;
  const steps = Array.isArray(val) ? val : [val];
  for (const s of steps) {
    if (typeof s === 'string') {
      const m = /^([a-z][a-z0-9_-]*)::([^\s][\s\S]*)$/.exec(s);
      if (m) {
        if (STEP5B_SHELL_PROCESSORS.has(m[1])) {
          throw shellUnsupportedError(stepKey, `${m[1]}::`);
        }
        if (IMPLEMENTED_SHELL_PROCESSORS.has(m[1]) && !containsTemplateBraces(m[2])) {
          const sep = m[2].indexOf('::');
          if (sep !== -1) {
            checkKnownShellOp(stepKey, m[1], m[2].slice(0, sep).trim());
          }
        }
      }
    }
  }
}

function isValidRustDurationString(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  let numStr;
  if (trimmed.endsWith('ms')) numStr = trimmed.slice(0, -2).trim();
  else if (trimmed.endsWith('s') || trimmed.endsWith('m') || trimmed.endsWith('h')) numStr = trimmed.slice(0, -1).trim();
  else return false;
  if (!numStr || numStr.startsWith('-') || numStr.startsWith('+')) return false;
  const n = Number(numStr);
  return Number.isFinite(n) && n > 0;
}

function shellTimeoutInfo(v) {
  const classify = (val) => {
    if (typeof val === 'number' && Number.isFinite(val)) {
      return { kind: val <= 0 ? 'nonpositive' : 'bare_number', value: val };
    }
    if (typeof val === 'string' && !containsTemplateBraces(val)) {
      if (!isValidRustDurationString(val)) {
        return { kind: 'invalid_string', value: val };
      }
    }
    return null;
  };
  if (isExprIR(v)) {
    return v.$expr === 'literal' ? classify(v.value) : null;
  }
  return classify(v);
}

function warnShellTimeout(stepKey, where, info) {
  if (info.kind === 'nonpositive') {
    console.warn(
      `Warning: Step ${stepKey}: shell: timeout ${info.value} on ${where} has no effect (must be positive). Use an explicit duration string such as "500ms" or "5s".`
    );
    return;
  }
  if (info.kind === 'invalid_string') {
    console.warn(
      `Warning: Step ${stepKey}: shell: timeout ${JSON.stringify(info.value)} on ${where} is not a valid positive duration and has no effect. Use an explicit duration string such as "500ms" or "5s".`
    );
    return;
  }
  console.warn(
    `Warning: Step ${stepKey}: shell: bare-number timeout ${info.value} on ${where} means ${info.value} seconds (changed from milliseconds in #512; use an explicit duration string such as "${info.value}ms" or "${info.value}s" to avoid ambiguity).`
  );
}

const KNOWN_SHELL_WHEN_KEYS = ['equal', 'not', 'contains', 'gt', 'gte', 'lt', 'lte', 'exists'];
const KNOWN_SHELL_WHEN_SET = new Set(KNOWN_SHELL_WHEN_KEYS);
const KNOWN_SHELL_WHEN_LIST = KNOWN_SHELL_WHEN_KEYS.join(', ');
const SHELL_WHEN_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;

function formatSafeWhenKey(key) {
  return SHELL_WHEN_IDENT_RE.test(key) ? `"${key}"` : '<non-identifier key>';
}

function warnRustShellWhen(stepKey, whenVal) {
  if (whenVal === null || whenVal === undefined) return;
  if (Array.isArray(whenVal)) {
    const outcome = whenVal.length === 0 ? 'skips' : 'runs';
    console.warn(`Warning: Step ${stepKey}: when: does not take a list, so the step ${outcome}. Known: ${KNOWN_SHELL_WHEN_LIST}.`);
    return;
  }
  if (isExprIR(whenVal) && whenVal.$expr !== 'object' && whenVal.$expr !== 'array') return;
  if (isExprIR(whenVal) && whenVal.$expr === 'array') {
    const outcome = (whenVal.items?.length || 0) === 0 ? 'skips' : 'runs';
    console.warn(`Warning: Step ${stepKey}: when: does not take a list, so the step ${outcome}. Known: ${KNOWN_SHELL_WHEN_LIST}.`);
    return;
  }
  const entries = shellEntriesOf(whenVal);
  if (!entries) return;
  const wkeys = entries.map(([k]) => k);
  for (const k of wkeys) {
    if (!KNOWN_SHELL_WHEN_SET.has(k)) {
      const outcome = wkeys.some((x) => KNOWN_SHELL_WHEN_SET.has(x)) ? 'is ignored' : 'runs';
      console.warn(`Warning: Step ${stepKey}: when: does not know ${formatSafeWhenKey(k)}, so the step ${outcome}. Known: ${KNOWN_SHELL_WHEN_LIST}.`);
    }
  }
  if (wkeys.length > 1) {
    console.warn(`Warning: Step ${stepKey}: when: has multiple keys (${wkeys.map(formatSafeWhenKey).join(', ')}); only the first known key is checked. Known: ${KNOWN_SHELL_WHEN_LIST}.`);
  }
  const notEntry = entries.find(([k]) => k === 'not');
  if (notEntry) {
    const nv = notEntry[1];
    const isObjOrList = Array.isArray(nv)
      || (isExprIR(nv) && (nv.$expr === 'object' || nv.$expr === 'array'))
      || (nv !== null && typeof nv === 'object' && !isExprIR(nv));
    if (isObjOrList) {
      console.warn(`Warning: Step ${stepKey}: when: "not" does not take an object or list, so the step never runs. Known: ${KNOWN_SHELL_WHEN_LIST}.`);
    }
  }
}

function validateShellCommandEntry(stepKey, entry, warn = true) {
  if (isExprIR(entry) && entry.$expr !== 'object') return; // Dynamic runtime expression
  if (typeof entry === 'string') {
    validateShellCommandString(stepKey, entry);
    return;
  }
  const entries = shellEntriesOf(entry);
  if (entries) {
    const keys = entries.map(([k]) => k);
    const exprEntry = entries.find(([k]) => k.includes('::'));
    if (exprEntry) {
      const [exprKey, exprVal] = exprEntry;
      const m = /^([a-z][a-z0-9_-]*)::([^\s][\s\S]*)$/.exec(exprKey);
      if (!m) {
        const idx = exprKey.indexOf('::');
        throw shellUnsupportedError(stepKey, `${exprKey.slice(0, idx)}::`);
      }
      const proc = m[1];
      const stmt = m[2];
      if (IMPLEMENTED_SHELL_PROCESSORS.has(proc)) {
        if (!containsTemplateBraces(stmt)) {
          if (proc === 'prompt' && !stmt.includes('::')) {
            if (!stmt.trim()) {
              throw new Error(
                `Step ${stepKey}: shell: invalid prompt expression '${exprKey}'. Expected 'prompt::<contextName>' or 'prompt::<operation>::<contextName>'.`
              );
            }
            return;
          }
          const sep = stmt.indexOf('::');
          if (sep === -1 || !stmt.slice(0, sep).trim() || !stmt.slice(sep + 2).trim()) {
            throw new Error(
              `Step ${stepKey}: shell: invalid ${proc} expression '${exprKey}'. Expected '${proc}::<operation>::<contextName>'.`
            );
          }
          checkKnownShellOp(stepKey, proc, stmt.slice(0, sep).trim());
          if (proc === 'time' && stmt.slice(0, sep).trim() === 'format') {
            const valEntries = shellEntriesOf(exprVal);
            const fmtEntry = valEntries?.find(([k]) => k === 'format');
            if (fmtEntry && fmtEntry[1] === 'locale') {
              throw new Error(
                `Step ${stepKey}: shell: time::format format: 'locale' is not supported in Rust flows; use 'iso', 'date', 'time', or an explicit pattern like 'YYYY-MM-DD HH:mm:ss'.`
              );
            }
          }
        }
        return;
      }
      if (STEP5B_SHELL_PROCESSORS.has(proc)) {
        throw shellUnsupportedError(stepKey, `${proc}::`);
      }
      if (entries.length > 1) {
        const other = entries.find(([k]) => k !== exprKey);
        if (other) throw shellUnsupportedError(stepKey, `${other[0]}:`);
      }
      if (proc === 'capture') {
        if (!stmt.trim()) {
          throw new Error(`Step ${stepKey}: shell: invalid capture key '${exprKey}'. Expected 'capture::<name>'.`);
        }
        validateShellCommandEntry(stepKey, exprVal, warn);
        return;
      }
      if (proc === 'retry') {
        const attemptsRaw = stmt.trim();
        if (!containsTemplateBraces(attemptsRaw)) {
          const attempts = Number(attemptsRaw);
          if (!Number.isInteger(attempts) || attempts <= 0) {
            throw new Error(
              `Step ${stepKey}: shell: invalid retry attempts '${attemptsRaw}'. Must be a positive integer.`
            );
          }
        }
        validateShellCommandEntry(stepKey, exprVal, warn);
        return;
      }
      if (proc === 'each') {
        const sep = stmt.indexOf('::');
        if (sep === -1 || !stmt.slice(0, sep).trim() || !stmt.slice(sep + 2).trim()) {
          throw new Error(
            `Step ${stepKey}: shell: invalid each expression '${exprKey}'. Expected 'each::<itemName>::<arrayPath>'.`
          );
        }
        validateShellEntryList(stepKey, exprVal, warn);
        return;
      }
      if (proc === 'pipe') {
        if (!stmt.trim()) {
          throw new Error(`Step ${stepKey}: shell: invalid pipe key '${exprKey}'. Expected 'pipe::<name>'.`);
        }
        validateShellPipeSteps(stepKey, exprVal);
        return;
      }
      throw shellUnsupportedError(stepKey, `${proc}::`);
    }

    // Check every key on the keyword command object
    for (const [k] of entries) {
      if (STEP5B_SHELL_KEYS.has(k)) {
        throw shellUnsupportedError(stepKey, `${k}:`);
      }
      if (!ALLOWED_SHELL_CMD_KEYS.has(k)) {
        throw shellUnsupportedError(stepKey, `${k}:`);
      }
    }

    const hasAction = keys.some((k) => SHELL_ACTION_KEYS.has(k));
    if (!hasAction) {
      throw new Error(
        `Step ${stepKey}: shell: command object entry has no action key ('command', 'steps', 'parallel', 'fork', 'sleep', 'echo', 'exit', or 'capture::'/'retry::'/'each::'/'pipe::') ` +
        `(got ${keys.length > 0 ? keys.join(', ') : 'empty object'}). Unsupported shell forms are not supported in Rust flows yet; ` +
        `use a Bun flow, or call a shell-flow binary via call: bin:.`
      );
    }

    for (const [k, v] of entries) {
      if (k === 'onError' && typeof v === 'string' && !containsTemplateBraces(v) && !['stop', 'continue', 'throw'].includes(v)) {
        throw new Error(`Step ${stepKey}: shell: invalid onError '${v}'. Expected 'stop', 'continue', or 'throw'.`);
      }
      if (warn && k === 'when') {
        warnRustShellWhen(stepKey, v);
      }
      if (warn && k === 'timeout' && keys.includes('command')) {
        const info = shellTimeoutInfo(v);
        if (info !== null) warnShellTimeout(stepKey, 'command:', info);
      }
      if (k === 'command') {
        if (typeof v === 'string') {
          validateShellCommandString(stepKey, v);
        } else if (!isExprIR(v)) {
          throw shellUnsupportedError(stepKey, 'command');
        }
      } else if (k === 'steps' || k === 'parallel' || k === 'fork') {
        validateShellEntryList(stepKey, v, warn);
      }
    }
    return;
  }
  throw shellUnsupportedError(stepKey, typeof entry);
}

function validateRustShellArgs(stepKey, args, warn = true) {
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
    for (const item of args) validateShellCommandEntry(stepKey, item, warn);
    return;
  }
  const entries = shellEntriesOf(args);
  if (!entries) {
    throw shellUnsupportedError(stepKey, typeof args);
  }
  for (const [k] of entries) {
    if (k === 'steps') {
      throw new Error(
        `Step ${stepKey}: shell: does not accept 'steps:' at the top level — write 'commands:' instead.`
      );
    }
    if (!ALLOWED_SHELL_TOP_KEYS.has(k)) {
      const idx = k.indexOf('::');
      if (idx > 0) {
        throw shellUnsupportedError(stepKey, `${k.slice(0, idx)}::`);
      }
      throw shellUnsupportedError(stepKey, `${k}:`);
    }
  }
  const hasRootAction = entries.some(([k]) => k === 'commands' || k === 'parallel' || k === 'fork');
  if (!hasRootAction) {
    const keys = entries.map(([k]) => k);
    throw new Error(
      `Step ${stepKey}: shell: object has no 'commands', 'parallel', or 'fork' key (got ${keys.length > 0 ? keys.join(', ') : 'empty object'}). ` +
      `Unsupported shell forms are not supported in Rust flows yet; use a Bun flow, or call a shell-flow binary via call: bin:.`
    );
  }
  for (const [k, v] of entries) {
    if (k === 'onError' && typeof v === 'string' && !containsTemplateBraces(v) && !['stop', 'continue', 'throw'].includes(v)) {
      throw new Error(`Step ${stepKey}: shell: invalid onError '${v}'. Expected 'stop', 'continue', or 'throw'.`);
    }
    if (warn && k === 'timeout') {
      const info = shellTimeoutInfo(v);
      if (info !== null) warnShellTimeout(stepKey, 'top-level shell:', info);
    }
    if (k === 'commands' || k === 'parallel' || k === 'fork') {
      validateShellEntryList(stepKey, v, warn);
    }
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
export function validateRustFlowIR(ir, { srcModules = new Map(), pathCrates = new Map(), warn = true } = {}) {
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
    if (node.kind === 'workflow' || node.kind === 'subworkflow') {
      evaluateIrNodeCapabilities({ runtime: 'rust', kind: 'flow', key, node, warn });
      continue;
    }

    evaluateIrNodeCapabilities({ runtime: 'rust', kind: 'flow', key, node, warn });

    switch (node.kind) {
      case 'http':
      case 'signal':
      case 'wait':
        break;
      case 'schedule': {
        const warnFn = typeof warn === 'function' ? warn : (warn ? reportWarn : () => {});
        validateScheduleStep({
          runtime: 'rust',
          stepLabel: key,
          cron: node.payload?.cron,
          timezone: node.payload?.timezone,
          enabled: node.payload?.enabled,
          warnFn,
        });
        break;
      }
      case 'receive': {
        const p = node.payload || {};
        if (p.ask === undefined) {
          const flowName = String(key).split('/')[1] || 'main';
          throw new Error(
            `Step ${key} of flow ${flowName} uses 'receive:' without 'ask:'. Waiting for a keyed message or a time alone needs a host that keeps runs (such as an Atom), which the Rust flow runtime does not have yet; use a Bun project to run it there.`
          );
        }
        break;
      }
      case 'pipeline':
        break;
      case 'call': {
        const p = node.payload || {};
        if (p.callKind === 'bin') break;
        if (isPromptStepCall(p)) {
          validateRustPromptArgs(key, p.args);
          break;
        }
        if (isShellFlowCall(p)) {
          validateRustShellArgs(key, p.args, warn);
          break;
        }
        if (p.callKind === 'atom') {
          const libName = String(p.lib?.name || p.from || p.import || p.call || '');
          const protocol = p.lib?.protocol || '';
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
  }
}

const FLOWS_TEMPLATE_DIR = resolveTemplatePath('./template/fnet/rust/src/flows');
const MOD_TEMPLATE_PATH = path.join(FLOWS_TEMPLATE_DIR, 'mod.rs.njk');
const FLOW_TEMPLATE_PATH = path.join(FLOWS_TEMPLATE_DIR, 'flow.rs.njk');
let flowsNjEnv;

function getFlowsNjEnv() {
  if (!flowsNjEnv) {
    flowsNjEnv = createPartialEnv(FLOWS_TEMPLATE_DIR, { autoescape: false, throwOnUndefined: true });
    flowsNjEnv.addFilter('rustComment', (v) => {
      if (v === undefined) throw new Error('rustComment filter received undefined value');
      return escapeRustComment(v);
    });
  }
  return flowsNjEnv;
}

/**
 * Generate all Rust flow module files (`flows/mod.rs` and `flows/<mod>.rs`) from a
 * validated `FlowProgramIR` (version 1) by rendering `template/fnet/rust/src/flows/`.
 *
 * @param {object} ir - FlowProgramIR
 * @param {{ printSteps?: boolean, srcModules?: Map, pathCrates?: Map, secretsEnabled?: boolean }} [codegenCtx]
 * @returns {Promise<{ modRs: string, flowFiles: Array<{ fileName: string, content: string }> }>}
 */
export async function generateRustFlowsFromIR(ir, codegenCtx = {}) {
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

  const njEnv = getFlowsNjEnv();
  const flowFiles = [];
  for (const { flowKey, modIdent } of flowEntries) {
    const flowView = buildFlowView(ir, flowKey, flowNameToMod, fullCtx);
    const content = await renderPartialFile(
      FLOW_TEMPLATE_PATH,
      njEnv,
      { flow: flowView },
      `src/flows/flow.rs.njk (${modIdent}.rs)`
    );
    flowFiles.push({ fileName: `${modIdent}.rs`, content });
  }

  const modView = buildModView(flowEntries, flowNameToMod, {
    flowNeedsParallel: Boolean(codegenCtx.flowNeedsParallel),
  });
  const modRs = await renderPartialFile(
    MOD_TEMPLATE_PATH,
    njEnv,
    modView,
    'src/flows/mod.rs.njk'
  );

  return { modRs, flowFiles };
}
