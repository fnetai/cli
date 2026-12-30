/**
 * Rust-only view-model builders for `template/fnet/rust/src/flows/` (#356 Step 8).
 *
 * Converts a validated `FlowProgramIR` into pure template data (pre-lowered Rust
 * expressions from `lower-ir.js`, string literals, identifiers, and boolean/mode
 * switches) so the `.rs.njk` templates own all Rust syntax, wrappers, and local
 * variable bindings — never IR traversal or `{% set %}` logic.
 */
import { isExprIR } from '../../flow-frontend/expr-ir.js';
import { emitRustExpr, emitRustKeyExpr, substituteRustMarkers } from './lower-ir.js';
import { toRustStringLiteral } from './api/init-features.js';
import { toRustIdent, inspectRustFn, parseSrcModuleRef, parseCrateCallRef, isShellFlowCall, isPromptStepCall } from './flow-codegen.js';

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj || {}, key);

const SIMPLE_BLOCK_KINDS = new Set(['assign', 'return', 'output', 'modules', 'next', 'wait', 'signal']);

export function buildParentMap(ir) {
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

function buildAssignEntries(entries, opts, helpers) {
  const out = [];
  if (!Array.isArray(entries)) return out;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const keyExpr = helpers.keyExpr(entry.key, opts);
    const isResult = entry.value === 'result';
    const valExpr = isResult ? null : helpers.expr(entry.value, opts);
    out.push({ keyExpr, isResult, valExpr });
  }
  return out;
}

function buildStepWaitView(node, hasCommonReturn) {
  const waitName = node.common?.wait;
  if (typeof waitName !== 'string' || !waitName) return null;
  if (node.kind === 'raise') return null;
  if (node.hasEndModifiers) {
    const waitsAtEnd = Boolean(
      hasCommonReturn || node.endIsPassed || (Boolean(node.next) && !node.endsWithChildren)
    );
    return waitsAtEnd ? { nameLit: toRustStringLiteral(waitName), atEnd: true } : null;
  }
  return (node.next || hasCommonReturn)
    ? { nameLit: toRustStringLiteral(waitName), atEnd: false }
    : null;
}

function buildAfterView(node, opts, helpers, { hasResult = false, emitReturn = true, emitSignal = true } = {}) {
  const common = node.common || {};
  const resultTargets = [];
  if (hasResult && Array.isArray(common.result) && common.result.length > 0) {
    for (const entry of common.result) {
      resultTargets.push(helpers.keyExpr(entry.key, opts));
    }
  }
  const assigns =
    Array.isArray(common.assign) && common.assign.length > 0
      ? buildAssignEntries(common.assign, opts, helpers)
      : [];
  const signalNameLit =
    emitSignal && typeof common.signal === 'string' && common.signal
      ? toRustStringLiteral(common.signal)
      : null;
  const printExpr = hasOwn(common, 'print') ? helpers.expr(common.print, opts) : null;
  const assertExpr = hasOwn(common, 'assert') ? helpers.expr(common.assert, opts) : null;
  const returnExpr = emitReturn && hasOwn(common, 'return') ? helpers.expr(common.return, opts) : null;

  return {
    resultTargets,
    assigns,
    signalNameLit,
    printExpr,
    assertExpr,
    returnExpr,
  };
}

function buildNextBlockView(node, opts, helpers) {
  if (!node.next || node.endsWithChildren) return null;
  const common = node.common || {};
  return {
    targetLit: toRustStringLiteral(node.next),
    endsLits: (node.ends || []).map((k) => toRustStringLiteral(k)),
    outputExpr: hasOwn(common, 'output') ? helpers.expr(common.output, opts) : 'None',
  };
}

// ---------------------------------------------------------------------------
// Per-block view builders (mirroring `template/fnet/rust/src/flows/blocks/`)
// ---------------------------------------------------------------------------

function buildSimpleView(ctx) {
  ctx.populateTail();
}

function buildRaiseView(ctx) {
  ctx.view.raiseValueExpr = ctx.helpers.expr(ctx.node.payload?.value, ctx.opts);
  ctx.populateTail({ emitReturn: false, emitNext: false, emitSignal: false });
}

function buildStepsView(ctx) {
  const { node, common, ownChildren, hasCommonReturn, opts, helpers, view } = ctx;
  const hasEndMods = Boolean(node.hasEndModifiers);
  const hasOutput = hasOwn(common, 'output');
  // Base lowering order: modifiers_after first, then end-block output expression.
  ctx.populateTail({ emitNext: false });
  view.stepsBlock = {
    hasEndMods,
    hasChildren: ownChildren.length > 0,
    firstChildLit: ownChildren.length > 0 ? toRustStringLiteral(ownChildren[0]) : null,
    childLits: ownChildren.map((k) => toRustStringLiteral(k)),
    endOutputExpr: !hasCommonReturn && hasEndMods && hasOutput ? helpers.expr(common.output, opts) : null,
  };
}

function buildSwitchView(ctx) {
  const { ir, node, common, ownChildren, hasCommonReturn, opts, helpers, view } = ctx;
  const hasEndMods = Boolean(node.hasEndModifiers);
  const hasIrReturn = Boolean(node.hasReturn);
  const hasOutput = hasOwn(common, 'output');
  // Base lowering order: branch conditions -> modifiers_after -> end-block output -> next_outcome.
  const branches = ownChildren.map((ck) => {
    const br = ir.nodes[ck];
    const hasCond = hasOwn(br, 'branchCondition');
    return {
      keyLit: toRustStringLiteral(br.indexKey),
      hasCond,
      condExpr: hasCond ? helpers.expr(br.branchCondition, opts) : null,
    };
  });
  view.after = buildAfterView(node, opts, helpers);
  const endOutputExpr = !hasCommonReturn && hasEndMods && hasOutput ? helpers.expr(common.output, opts) : null;
  if (!hasCommonReturn) {
    view.nextBlock = buildNextBlockView(node, opts, helpers);
  }
  view.switchBlock = {
    branches,
    hasEndMods,
    hasIrReturn,
    trackEnded: hasEndMods && !hasIrReturn,
    endOutputExpr,
  };
}

function buildForView(ctx) {
  const { node, ownChildren, opts, helpers, view } = ctx;
  const asName = node.payload?.as || 'item';
  view.forBlock = {
    inExpr: helpers.expr(node.payload?.in, opts),
    asNameLit: toRustStringLiteral(asName),
    hasChildren: ownChildren.length > 0,
    firstChildLit: ownChildren.length > 0 ? toRustStringLiteral(ownChildren[0]) : null,
    childLits: ownChildren.map((k) => toRustStringLiteral(k)),
  };
  ctx.populateTail();
}

function buildTryExceptView(ctx) {
  const { node, common, hasCommonReturn, opts, helpers, view } = ctx;
  const hasEndMods = Boolean(node.hasEndModifiers);
  const hasIrReturn = Boolean(node.hasReturn);
  const hasOutput = hasOwn(common, 'output');
  // Base lowering order: modifiers_after -> end-block output -> next_outcome.
  view.after = buildAfterView(node, opts, helpers);
  const endOutputExpr = !hasCommonReturn && hasEndMods && hasOutput ? helpers.expr(common.output, opts) : null;
  if (!hasCommonReturn) {
    view.nextBlock = buildNextBlockView(node, opts, helpers);
  }
  view.tryExceptBlock = {
    tryKeyLit: node.payload?.tryNode ? toRustStringLiteral(node.payload.tryNode) : null,
    exceptKeyLit: node.payload?.exceptNode ? toRustStringLiteral(node.payload.exceptNode) : null,
    hasEndMods,
    trackEnded: hasEndMods && !hasIrReturn,
    endOutputExpr,
  };
}

function buildRetryView(ctx) {
  const { node, ownChildren, opts, helpers, view } = ctx;
  const p = node.payload || {};
  const childKey = ownChildren[0];
  // Base lowering order: attempts -> delay -> maxDelay -> onRetry -> modifiers_after -> next_outcome.
  const attemptsExpr = helpers.expr(p.attempts ?? 3, opts);
  const delayExpr = helpers.expr(p.delay ?? 1000, opts);
  const maxDelayExpr = p.maxDelay !== undefined && p.maxDelay !== null ? helpers.expr(p.maxDelay, opts) : null;
  const onRetryExpr = childKey && p.onRetry !== undefined ? helpers.expr(p.onRetry, opts) : null;
  view.retryBlock = {
    attemptsExpr,
    delayExpr,
    maxDelayExpr,
    backoffLit: toRustStringLiteral(p.backoff || 'exponential'),
    childKeyLit: childKey ? toRustStringLiteral(childKey) : null,
    onRetryExpr,
  };
  ctx.populateTail({ emitNext: !childKey });
}

function buildParallelView(ctx) {
  const { node, ownChildren, view } = ctx;
  const rawStrategy = String(node.payload?.strategy || 'all');
  const strategy =
    rawStrategy === 'race' || rawStrategy === 'any' || rawStrategy === 'allsettled'
      ? rawStrategy
      : 'all';
  const strategyVariant =
    strategy === 'race'
      ? 'Race'
      : strategy === 'any'
        ? 'Any'
        : strategy === 'allsettled'
          ? 'AllSettled'
          : 'All';
  view.parallelBlock = {
    strategy,
    strategyVariant,
    unordered: Boolean(node.payload?.unordered),
    cancel: Boolean(node.payload?.cancel),
    branches: ownChildren.map((ck, idx) => ({
      idx,
      keyLit: toRustStringLiteral(ck),
    })),
    count: ownChildren.length,
  };
  ctx.populateTail({ hasResult: true });
}

function buildPipelineView(ctx) {
  const { node, opts, helpers, view } = ctx;
  const p = node.payload || {};
  if (p.dynamicError) {
    view.wait = null;
    view.pipelineBlock = {
      dynamicErrorLit: toRustStringLiteral(p.dynamicError),
    };
    return;
  }
  const hasArgs = Boolean(p.hasArgs);
  const hasInput = Boolean(p.hasInput);
  view.pipelineBlock = {
    dynamicErrorLit: null,
    binaryLit: toRustStringLiteral(p.binaryName || ''),
    stepLit: toRustStringLiteral(p.stepLabel || node.name || node.indexKey),
    formatLit: toRustStringLiteral(p.format || 'json'),
    stderrForward: p.stderr === 'forward',
    hasArgs,
    argsOpt: hasArgs ? helpers.expr(p.args, opts) : 'None',
    hasInput,
    inputOpt: hasInput ? helpers.expr(p.input, opts) : 'None',
    timeoutOpt: p.timeout !== undefined ? helpers.expr(p.timeout, opts) : 'None',
    isolateOpt: p.isolate !== undefined ? helpers.expr(p.isolate, opts) : 'None',
    envOpt: p.env !== undefined ? helpers.expr(p.env, opts) : 'None',
    cwdOpt: p.cwd !== undefined ? helpers.expr(p.cwd, opts) : 'None',
  };
  ctx.populateTail({ hasResult: true });
}

// ---------------------------------------------------------------------------
// `call:` sub-kind view builders (mirroring `blocks/call/*.rs.njk`)
// ---------------------------------------------------------------------------

function buildCallBinView(p, ctx) {
  const { node, opts, helpers } = ctx;
  const hasArgs = Boolean(p.hasArgs);
  return {
    nameLit: toRustStringLiteral(p.binName || ''),
    stepLit: toRustStringLiteral(p.stepLabel || node.name || node.indexKey),
    hasArgs,
    argsOpt: hasArgs ? helpers.expr(p.args, opts) : 'None',
    timeoutOpt: p.timeout !== undefined ? helpers.expr(p.timeout, opts) : 'None',
    maxBytesOpt: p.maxBytes !== undefined ? helpers.expr(p.maxBytes, opts) : 'None',
    envOpt: p.env !== undefined ? helpers.expr(p.env, opts) : 'None',
    cwdOpt: p.cwd !== undefined ? helpers.expr(p.cwd, opts) : 'None',
  };
}

function buildCallShellView(p, ctx) {
  const { node, opts, helpers } = ctx;
  return {
    argsExpr: p.args !== undefined ? helpers.expr(p.args, opts) : null,
    stepLit: toRustStringLiteral(node.name || node.indexKey),
  };
}

function buildCallSubworkflowView(p, ctx) {
  const { node, flowNameToMod, opts, helpers } = ctx;
  const targetFlowName = p.lib?.name || p.call;
  const targetMod = flowNameToMod.get(targetFlowName);
  if (!targetMod) {
    throw new Error(`Step ${node.indexKey} calls unknown subworkflow '${targetFlowName}'.`);
  }
  const argEntries =
    p.args && isExprIR(p.args) && p.args.$expr === 'object'
      ? p.args.entries
      : p.args && typeof p.args === 'object' && !Array.isArray(p.args) && !isExprIR(p.args)
        ? Object.entries(p.args)
        : null;
  if (argEntries !== null) {
    return {
      targetMod,
      useExplicitUndef: true,
      entries: argEntries.map(([k, v]) => ({
        keyLit: toRustStringLiteral(String(k)),
        valExpr: helpers.expr(v, opts),
      })),
      argsExpr: null,
    };
  }
  return {
    targetMod,
    useExplicitUndef: false,
    entries: [],
    argsExpr: p.args !== undefined ? helpers.expr(p.args, opts) : null,
  };
}

function buildCallFunctionView(p, ctx) {
  const { node, resolveModule, opts, helpers } = ctx;
  const collectArgExprs = () => {
    if (Array.isArray(p.args)) return p.args.map((a) => helpers.expr(a, opts));
    if (p.args !== undefined) return [helpers.expr(p.args, opts)];
    return [];
  };

  if (p.call?.$expr === 'm') {
    const modName = String(p.call.path || '').trim();
    const fnIdent = resolveModule(modName);
    if (!fnIdent) {
      throw new Error(
        `Step ${node.indexKey} calls 'use:m::${modName}', which is not in scope (either undefined or not marked with 'export:').`
      );
    }
    return {
      isModule: true,
      fnIdent,
      fnIsRaw: false,
      fnExpr: null,
      argExprs: collectArgExprs(),
    };
  }

  helpers.markWrapValue();
  const fnIsRaw = p.call?.$expr === 'e';
  const fnExpr = fnIsRaw ? helpers.subst(p.call.source, opts) : helpers.expr(p.call, opts);
  return {
    isModule: false,
    fnIdent: null,
    fnIsRaw,
    fnExpr,
    argExprs: collectArgExprs(),
  };
}

function buildAtomCallView(p, ctx) {
  const { node, codegenCtx, opts, helpers } = ctx;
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

  const args = p.args;
  const stepKey = node.indexKey;
  const secretsEnabled = Boolean(codegenCtx.secretsEnabled);

  if (!sig) {
    helpers.markWrapValue();
    let fallbackArgs = [];
    if (Array.isArray(args)) {
      fallbackArgs = args.map((a) => helpers.expr(a, opts));
    } else if (args !== undefined) {
      fallbackArgs = [helpers.expr(args, opts)];
    }
    return {
      hasSig: false,
      rustPath,
      fallbackArgs,
    };
  }

  const dataParams = sig.params.filter((param) => !param.isContext);
  const hasCtxParam = sig.params.some((param) => param.isContext);
  let unpackMode = 'direct';
  let rawArgsExpr = null;
  const params = [];

  if (dataParams.length === 0) {
    // Zero data parameters
  } else if (dataParams.length === 1) {
    const p0 = dataParams[0];
    const errPrefixLit = toRustStringLiteral(`Invalid argument for step ${stepKey}`);
    if (Array.isArray(args)) {
      params.push({
        idx: 0,
        expr: args.length > 0 ? helpers.expr(args[0], opts) : null,
        defaultKind: 'null',
        nameLit: null,
        isValue: p0.isValue,
        errPrefixLit,
      });
    } else if (args !== undefined) {
      unpackMode = 'single_scalar';
      rawArgsExpr = helpers.expr(args, opts);
      params.push({
        idx: 0,
        expr: null,
        defaultKind: 'null',
        nameLit: null,
        isValue: p0.isValue,
        errPrefixLit,
      });
    } else {
      params.push({
        idx: 0,
        expr: null,
        defaultKind: p0.isOption ? 'null' : 'object',
        nameLit: null,
        isValue: p0.isValue,
        errPrefixLit,
      });
    }
  } else if (Array.isArray(args)) {
    dataParams.forEach((param, idx) => {
      params.push({
        idx,
        expr: idx < args.length ? helpers.expr(args[idx], opts) : null,
        defaultKind: 'null',
        nameLit: null,
        isValue: param.isValue,
        errPrefixLit: toRustStringLiteral(`Invalid argument ${idx} for step ${stepKey}`),
      });
    });
  } else {
    unpackMode = 'multi_dynamic';
    rawArgsExpr = args !== undefined ? helpers.expr(args, opts) : null;
    dataParams.forEach((param, idx) => {
      params.push({
        idx,
        expr: null,
        defaultKind: 'null',
        nameLit: toRustStringLiteral(param.name),
        isValue: param.isValue,
        errPrefixLit: toRustStringLiteral(`Invalid argument '${param.name}' for step ${stepKey}`),
      });
    });
  }

  if (hasCtxParam && !secretsEnabled) {
    throw new Error(
      `Step ${stepKey} calls '${rustPath}' which requires '&crate::Context', but 'secrets:' is not declared in fnet.yml.`
    );
  }

  return {
    hasSig: true,
    rustPath,
    unpackMode,
    rawArgsExpr,
    params,
    hasCtxParam,
    isAsync: Boolean(sig.isAsync),
    returnsResult: Boolean(sig.returnsResult),
    returnsUnit: Boolean(sig.returnsUnit),
  };
}

function countRustClosureArity(source) {
  const trimmed = String(source || '').trim();
  const body = trimmed.startsWith('move ') ? trimmed.slice(5).trim() : trimmed;
  if (!body.startsWith('|')) return null;
  let depth = 0;
  let end = -1;
  for (let i = 1; i < body.length; i++) {
    const ch = body[i];
    if (ch === '(' || ch === '[' || ch === '{' || ch === '<') depth++;
    else if (ch === ')' || ch === ']' || ch === '}' || ch === '>') depth = Math.max(0, depth - 1);
    else if (ch === '|' && depth === 0) {
      end = i;
      break;
    }
  }
  if (end === -1) return null;
  const params = body.slice(1, end).trim();
  if (!params) return 0;
  let count = 1;
  let pDepth = 0;
  for (let i = 0; i < params.length; i++) {
    const ch = params[i];
    if (ch === '(' || ch === '[' || ch === '{' || ch === '<') pDepth++;
    else if (ch === ')' || ch === ']' || ch === '}' || ch === '>') pDepth = Math.max(0, pDepth - 1);
    else if (ch === ',' && pDepth === 0) count++;
  }
  return count;
}

function isPlainPromptObj(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val) && !isExprIR(val));
}

function isStaticPromptObj(val) {
  return (isExprIR(val) && val.$expr === 'object' && Array.isArray(val.entries)) || isPlainPromptObj(val);
}

function buildSinglePromptQuestionView(objExpr, { opts, helpers }) {
  const isIrObj = isExprIR(objExpr) && objExpr.$expr === 'object';
  const rawEntries = isIrObj
    ? (objExpr.entries || [])
    : Object.entries(objExpr).map(([key, value]) => ({ key, value }));
  const strippedEntries = [];
  const strippedObj = {};
  let validateExpr = null;
  let skipExpr = null;
  let skipArity = 0;
  for (const entry of rawEntries) {
    if (!entry) continue;
    if (entry.key === 'validate' && isExprIR(entry.value) && entry.value.$expr === 'e') {
      validateExpr = substituteRustMarkers(entry.value.source, opts);
      continue;
    }
    if (entry.key === 'skip' && isExprIR(entry.value) && entry.value.$expr === 'e') {
      const arity = countRustClosureArity(entry.value.source);
      if (arity !== null) {
        skipArity = arity;
        skipExpr = substituteRustMarkers(entry.value.source, opts);
        continue;
      }
    }
    strippedEntries.push(entry);
    strippedObj[entry.key] = entry.value;
  }
  return {
    specExpr: isIrObj
      ? helpers.expr({ $expr: 'object', entries: strippedEntries }, opts)
      : helpers.expr(strippedObj, opts),
    hasValidate: validateExpr !== null,
    validateExpr,
    hasSkipFn: skipExpr !== null,
    skipArity,
    skipExpr,
  };
}

function getPromptArrayItems(val) {
  if (Array.isArray(val)) return val;
  if (isExprIR(val) && val.$expr === 'array' && Array.isArray(val.items)) return val.items;
  return null;
}

function buildCallPromptView(p, ctx) {
  const { opts, helpers } = ctx;
  const args = p.args;
  if (isStaticPromptObj(args)) {
    return {
      isDynamic: false,
      isArray: false,
      isArgList: false,
      questions: [buildSinglePromptQuestionView(args, ctx)],
      argsExpr: null,
    };
  }
  const topItems = getPromptArrayItems(args);
  if (topItems !== null) {
    if (topItems.length === 0) {
      return { isDynamic: false, isArray: true, isArgList: false, questions: [], argsExpr: null };
    }
    const first = topItems[0];
    const innerItems = getPromptArrayItems(first);
    if (innerItems !== null) {
      if (innerItems.every(isStaticPromptObj)) {
        return {
          isDynamic: false,
          isArray: true,
          isArgList: false,
          questions: innerItems.map((it) => buildSinglePromptQuestionView(it, ctx)),
          argsExpr: null,
        };
      }
      return {
        isDynamic: true,
        isArray: false,
        isArgList: false,
        questions: [],
        argsExpr: helpers.expr(first, opts),
      };
    }
    if (isStaticPromptObj(first)) {
      return {
        isDynamic: false,
        isArray: false,
        isArgList: false,
        questions: [buildSinglePromptQuestionView(first, ctx)],
        argsExpr: null,
      };
    }
    return {
      isDynamic: true,
      isArray: false,
      isArgList: false,
      questions: [],
      argsExpr: helpers.expr(first, opts),
    };
  }
  return {
    isDynamic: true,
    isArray: false,
    isArgList: true,
    questions: [],
    argsExpr: args !== undefined ? helpers.expr(args, opts) : 'serde_json::Value::Null',
  };
}

function buildCallView(ctx) {
  const { node, view } = ctx;
  const p = node.payload || {};
  if (p.callKind === 'bin') {
    view.callKind = 'bin';
    view.callBin = buildCallBinView(p, ctx);
  } else if (isPromptStepCall(p)) {
    view.callKind = 'prompt';
    view.callPrompt = buildCallPromptView(p, ctx);
  } else if (isShellFlowCall(p)) {
    view.callKind = 'shell';
    view.callShell = buildCallShellView(p, ctx);
  } else if (p.callKind === 'subworkflow') {
    view.callKind = 'subworkflow';
    view.callSubworkflow = buildCallSubworkflowView(p, ctx);
  } else if (p.callKind === 'function') {
    view.callKind = 'function';
    view.callFunction = buildCallFunctionView(p, ctx);
  } else if (p.callKind === 'atom') {
    view.callKind = 'atom';
    view.atom = buildAtomCallView(p, ctx);
  } else {
    throw new Error(`Unsupported callKind '${p.callKind}' at step ${node.indexKey}.`);
  }
  ctx.populateTail({ hasResult: true });
}

function buildHttpField(val, fallback, { node, opts, helpers, resolveModule }) {
  const effective = val === undefined ? fallback : val;
  if (isExprIR(effective) && effective.$expr === 'm') {
    const raw = String(effective.path || '').trim();
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(raw)) {
      const fnIdent = resolveModule(raw);
      if (!fnIdent) {
        throw new Error(
          `Step ${node.indexKey} references 'm::${raw}', which is not in scope (either undefined or not marked with 'export:').`
        );
      }
      return { isModuleHook: true, fnIdent, expr: 'None' };
    }
  }
  return {
    isModuleHook: false,
    fnIdent: null,
    expr: effective === undefined ? 'None' : helpers.expr(effective, opts),
  };
}

function buildHttpView(ctx) {
  const { node, view } = ctx;
  const p = node.payload || {};
  const url = buildHttpField(p.url, undefined, ctx);
  const method = buildHttpField(p.method, 'GET', ctx);
  const headers = buildHttpField(p.headers, { $expr: 'object', entries: [] }, ctx);
  const timeout = buildHttpField(p.timeout, 30000, ctx);
  const params = buildHttpField(p.params, undefined, ctx);
  const body = buildHttpField(p.body, undefined, ctx);
  const fields = [
    { name: 'url', ...url },
    { name: 'method', ...method },
    { name: 'headers', ...headers },
    { name: 'timeout', ...timeout },
    { name: 'params', ...params },
    { name: 'body', ...body },
  ];
  const hooks = fields
    .filter((f) => f.isModuleHook)
    .map((f) => ({ field: f.name, fnIdent: f.fnIdent }));
  view.httpBlock = {
    stepLit: toRustStringLiteral(node.name || node.indexKey),
    hasHooks: hooks.length > 0,
    fields,
    hooks,
  };
  ctx.populateTail({ hasResult: true });
}

function buildScheduleView(ctx) {
  const { node, common, ownChildren, hasCommonReturn, opts, helpers, view } = ctx;
  const p = node.payload || {};
  if (!ownChildren[0]) {
    throw new Error(`Step ${node.indexKey} (schedule) has no child`);
  }
  const hasTimezone = p.timezone !== null && p.timezone !== undefined;
  view.scheduleBlock = {
    cronExpr: helpers.expr(p.cron, opts),
    hasTimezone,
    timezoneExpr: hasTimezone ? helpers.expr(p.timezone, opts) : null,
    enabledExpr: helpers.expr(p.enabled === undefined ? true : p.enabled, opts),
    childKeyLit: toRustStringLiteral(ownChildren[0]),
  };
  // Outer schedule step completes immediately when registered: assign/signal/result/print/assert
  // belong to the scheduled child (matching Bun's STEP_CAPABILITIES.schedule). Only return:/next:
  // belong to the outer step.
  view.after = {
    resultTargets: [],
    assigns: [],
    signalNameLit: null,
    printExpr: null,
    assertExpr: null,
    returnExpr: hasCommonReturn ? helpers.expr(common.return, opts) : null,
  };
  if (!hasCommonReturn) {
    view.nextBlock = buildNextBlockView(node, opts, helpers);
  }
}

function buildReceiveView(ctx) {
  const { node, opts, helpers, view } = ctx;
  const p = node.payload || {};
  const flowName = String(node.indexKey || '').split('/')[1] || 'main';
  const hasFor = p.for !== undefined;
  const hasUntil = p.until !== undefined;
  const hasTell = p.tell !== undefined;
  const hasAsk = p.ask !== undefined;
  const hasAs = typeof p.as === 'string' && p.as.length > 0;
  view.receiveBlock = {
    stepNameLit: toRustStringLiteral(node.name || node.indexKey),
    stepKeyLit: toRustStringLiteral(node.indexKey),
    workflowNameLit: toRustStringLiteral(flowName),
    hasFor,
    forExpr: hasFor ? helpers.expr(p.for, opts) : null,
    hasUntil,
    untilExpr: hasUntil ? helpers.expr(p.until, opts) : null,
    hasTell,
    tellExpr: hasTell ? helpers.expr(p.tell, opts) : null,
    hasAsk,
    askExpr: hasAsk ? helpers.expr(p.ask, opts) : null,
    hasAs,
    asNameLit: hasAs ? toRustStringLiteral(p.as) : null,
  };
  view.after = {
    resultTargets: [],
    assigns: [],
    signalNameLit: null,
    printExpr: null,
    assertExpr: null,
    returnExpr: null,
  };
  view.nextBlock = buildNextBlockView(node, opts, helpers);
}

const BLOCK_BUILDERS = {
  simple: buildSimpleView,
  raise: buildRaiseView,
  steps: buildStepsView,
  switch: buildSwitchView,
  for: buildForView,
  tryexcept: buildTryExceptView,
  retry: buildRetryView,
  parallel: buildParallelView,
  pipeline: buildPipelineView,
  http: buildHttpView,
  call: buildCallView,
  schedule: buildScheduleView,
  receive: buildReceiveView,
};

function buildStepView(ir, flowNodes, node, flowNameToMod, codegenCtx, helpers) {
  const { printSteps = false, printStepsTimestamp = false, parentOf } = codegenCtx;
  const resolveModule = buildModuleResolver(ir, flowNodes, node, parentOf);
  const opts = { resolveModule, location: `Step ${node.indexKey}` };
  const common = node.common || {};
  const ownChildren = (node.children || []).filter((ck) => !ir.nodes[ck]?.module);
  const hasCommonReturn = hasOwn(common, 'return');
  const block = SIMPLE_BLOCK_KINDS.has(node.kind) ? 'simple' : node.kind;

  const view = {
    kind: node.kind,
    block,
    flowNeedsParallel: Boolean(codegenCtx.flowNeedsParallel),
    flowNeedsParallelCancel: Boolean(codegenCtx.flowNeedsParallelCancel),
    flowNeedsCancel: Boolean(codegenCtx.flowNeedsCancel || codegenCtx.flowNeedsParallelCancel),
    isContainer:
      ['steps', 'for', 'switch', 'tryexcept', 'retry'].includes(block) ||
      (block === 'call' && node.payload?.callKind === 'subworkflow'),
    hasOwnEndWork: false,
    indexKey: node.indexKey,
    indexKeyLit: toRustStringLiteral(node.indexKey),
    printStepLit: printSteps ? toRustStringLiteral(node.indexKey) : null,
    printStepFn: printStepsTimestamp ? 'print_step_timestamp' : 'print_step',
    sleepExpr: hasOwn(common, 'sleep') ? helpers.expr(common.sleep, opts) : null,
    wait: buildStepWaitView(node, hasCommonReturn),
    hasCommonReturn,
    after: null,
    nextBlock: null,
  };

  const populateTail = ({ hasResult = false, emitReturn = true, emitNext = true, emitSignal = true } = {}) => {
    view.after = buildAfterView(node, opts, helpers, { hasResult, emitReturn, emitSignal });
    if (emitNext && !hasCommonReturn) {
      view.nextBlock = buildNextBlockView(node, opts, helpers);
    }
  };

  const builder = Object.hasOwn(BLOCK_BUILDERS, block) ? BLOCK_BUILDERS[block] : null;
  if (!builder) {
    throw new Error(`Step ${node.indexKey} has unsupported kind '${node.kind}' in Rust flow runtime.`);
  }

  builder({
    ir,
    node,
    common,
    ownChildren,
    hasCommonReturn,
    flowNameToMod,
    codegenCtx,
    resolveModule,
    opts,
    helpers,
    view,
    populateTail,
  });

  view.hasOwnEndWork = Boolean(
    hasCommonReturn ||
    (view.after?.resultTargets?.length > 0) ||
    hasOwn(common, 'output') ||
    (view.after?.assigns?.length > 0) ||
    view.after?.signalNameLit ||
    view.after?.printExpr ||
    view.after?.assertExpr ||
    view.wait
  );

  return view;
}

export function buildModView(flowEntries, flowNameToMod, opts = {}) {
  return {
    rust: {
      flowNeedsParallel: Boolean(opts.flowNeedsParallel),
    },
    flows: flowEntries.map(({ flowNode, modIdent }) => ({
      modIdent,
      nameLit: toRustStringLiteral(flowNode.name),
    })),
    mainMod: flowNameToMod.get('main') || flowEntries[0]?.modIdent || null,
    cliMod: flowNameToMod.get('cli') || null,
  };
}

export function buildFlowView(ir, flowKey, flowNameToMod, codegenCtx = {}) {
  const flowNode = ir.nodes[flowKey];
  const flowNodes = collectFlowNodes(ir, flowKey);
  const stepNodes = flowNodes.filter((n) => !n.module);
  const modNodes = flowNodes.filter((n) => n.module);

  let usesWrapValue = false;
  const trackExpr = (code) => {
    if (code.includes('WrapValue(')) usesWrapValue = true;
    return code;
  };
  const helpers = {
    expr: (val, opts) => trackExpr(emitRustExpr(val, opts)),
    keyExpr: (val, opts) => trackExpr(emitRustKeyExpr(val, opts)),
    subst: (src, opts) => trackExpr(substituteRustMarkers(src, opts)),
    markWrapValue: () => {
      usesWrapValue = true;
    },
  };

  const modules = modNodes.map((m) => {
    const fnIdent = `mod_${toRustIdent(m.codeKey.toLowerCase(), 'm_')}`;
    return {
      ...buildStepView(ir, flowNodes, m, flowNameToMod, codegenCtx, helpers),
      fnIdent,
      bodyFnIdent: `${fnIdent}_body`,
    };
  });

  const steps = stepNodes.map((s) => ({
    ...buildStepView(ir, flowNodes, s, flowNameToMod, codegenCtx, helpers),
    fnIdent: `step_${toRustIdent(s.codeKey.toLowerCase(), 's_')}`,
  }));

  const params = (flowNode.params || []).map((param) => ({
    keyLit: toRustStringLiteral(param.key),
    isPathKey: /[.\[\\]/.test(String(param.key)),
    hasDefault: Boolean(param.hasDefault),
    defaultExpr: param.hasDefault
      ? helpers.expr(param.default, { location: `Flow ${flowNode.name} param '${param.key}'` })
      : null,
  }));

  return {
    indexKey: flowNode.indexKey,
    codeKey: flowNode.codeKey,
    usesWrapValue,
    flowNeedsSignals: Boolean(codegenCtx.flowNeedsSignals),
    flowNeedsParallel: Boolean(codegenCtx.flowNeedsParallel),
    flowNeedsParallelCancel: Boolean(codegenCtx.flowNeedsParallelCancel),
    flowNeedsCancel: Boolean(codegenCtx.flowNeedsCancel || codegenCtx.flowNeedsParallelCancel),
    flowNeedsStepCancel: Boolean(codegenCtx.flowNeedsCancel || codegenCtx.flowNeedsParallelCancel),
    flowNeedsProcess: Boolean(codegenCtx.flowNeedsProcess),
    a2aEnabled: Boolean(codegenCtx.a2aEnabled),
    promptReplay: Boolean(codegenCtx.promptReplay),
    secretsEnabled: Boolean(codegenCtx.secretsEnabled),
    needsRedaction: Boolean(codegenCtx.needsRedaction || codegenCtx.secretsEnabled),
    modules,
    steps,
    params,
    entryStepLit: flowNode.entryStep ? toRustStringLiteral(flowNode.entryStep) : null,
  };
}
