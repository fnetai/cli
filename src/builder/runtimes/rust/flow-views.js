/**
 * Rust-only view-model builders for `template/fnet/rust/src/flows/` (#356 Step 8).
 *
 * Converts a validated `FlowProgramIR` into pure template data (pre-lowered Rust
 * expressions, string literals, and boolean/mode switches) so the `.rs.njk`
 * templates contain only Rust structure and simple control flow — never IR
 * traversal, expression lowering, or `{% set %}` logic.
 */
import { isExprIR } from '../../flow-frontend/expr-ir.js';
import { emitRustExpr, emitRustKeyExpr, substituteRustMarkers } from './lower-ir.js';
import { toRustStringLiteral } from './api/init-features.js';
import { toRustIdent, inspectRustFn, parseSrcModuleRef, parseCrateCallRef } from './flow-codegen.js';

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj || {}, key);

const SIMPLE_BLOCK_KINDS = new Set(['assign', 'return', 'output', 'modules', 'next']);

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
    const valExpr = entry.value === 'result' ? '__step_result.clone()' : helpers.expr(entry.value, opts);
    out.push({ keyExpr, valExpr });
  }
  return out;
}

function buildAfterView(node, opts, helpers, { hasResult = false, emitReturn = true } = {}) {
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
  const printExpr = hasOwn(common, 'print') ? helpers.expr(common.print, opts) : null;
  const assertExpr = hasOwn(common, 'assert') ? helpers.expr(common.assert, opts) : null;
  const returnExpr = emitReturn && hasOwn(common, 'return') ? helpers.expr(common.return, opts) : null;

  return {
    resultTargets,
    assigns,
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

function buildAtomCallView({ rustPath, sig, args, opts, stepKey, secretsEnabled, helpers }) {
  if (!sig) {
    helpers.markWrapValue();
    let fallbackArgs = [];
    if (Array.isArray(args)) {
      fallbackArgs = args.map((a) => `(${helpers.expr(a, opts)}).unwrap_or(serde_json::Value::Null)`);
    } else if (args !== undefined) {
      fallbackArgs = [`(${helpers.expr(args, opts)}).unwrap_or(serde_json::Value::Null)`];
    }
    return {
      hasSig: false,
      rustPath,
      fallbackArgs,
    };
  }

  const dataParams = sig.params.filter((p) => !p.isContext);
  const hasCtxParam = sig.params.some((p) => p.isContext);
  const callArgs = [];
  let unpackMode = 'direct';
  let rawArgsExpr = null;
  const params = [];

  if (dataParams.length === 0) {
    // Zero data parameters
  } else if (dataParams.length === 1) {
    const p0 = dataParams[0];
    const errPrefix = `Invalid argument for step ${stepKey}`;
    if (Array.isArray(args)) {
      const elemExpr =
        args.length > 0
          ? `(${helpers.expr(args[0], opts)}).unwrap_or(serde_json::Value::Null)`
          : 'serde_json::Value::Null';
      params.push({ idx: 0, expr: elemExpr, isValue: p0.isValue, errPrefix });
    } else if (args !== undefined) {
      unpackMode = 'single_scalar';
      rawArgsExpr = `(${helpers.expr(args, opts)}).unwrap_or(serde_json::Value::Null)`;
      params.push({ idx: 0, isValue: p0.isValue, errPrefix });
    } else {
      const defaultVal = p0.isOption
        ? 'serde_json::Value::Null'
        : 'serde_json::Value::Object(serde_json::Map::new())';
      params.push({ idx: 0, expr: defaultVal, isValue: p0.isValue, errPrefix });
    }
    callArgs.push(p0.isValue ? '__arg_0_val' : '__arg_0');
  } else if (Array.isArray(args)) {
    dataParams.forEach((param, idx) => {
      const rawExpr =
        idx < args.length
          ? `(${helpers.expr(args[idx], opts)}).unwrap_or(serde_json::Value::Null)`
          : 'serde_json::Value::Null';
      params.push({
        idx,
        expr: rawExpr,
        isValue: param.isValue,
        errPrefix: `Invalid argument ${idx} for step ${stepKey}`,
      });
      callArgs.push(param.isValue ? `__arg_${idx}_val` : `__arg_${idx}`);
    });
  } else {
    unpackMode = 'multi_dynamic';
    rawArgsExpr =
      args !== undefined
        ? `(${helpers.expr(args, opts)}).unwrap_or(serde_json::Value::Null)`
        : 'serde_json::Value::Null';
    dataParams.forEach((param, idx) => {
      params.push({
        idx,
        nameLit: toRustStringLiteral(param.name),
        isValue: param.isValue,
        errPrefix: `Invalid argument '${param.name}' for step ${stepKey}`,
      });
      callArgs.push(param.isValue ? `__arg_${idx}_val` : `__arg_${idx}`);
    });
  }

  if (hasCtxParam) {
    if (!secretsEnabled) {
      throw new Error(
        `Step ${stepKey} calls '${rustPath}' which requires '&crate::Context', but 'secrets:' is not declared in fnet.yml.`
      );
    }
    callArgs.push('__secrets_ctx_ref');
  }

  return {
    hasSig: true,
    rustPath,
    unpackMode,
    rawArgsExpr,
    params,
    hasCtxParam,
    callArgs,
    isAsync: Boolean(sig.isAsync),
    returnsResult: Boolean(sig.returnsResult),
    returnsUnit: Boolean(sig.returnsUnit),
  };
}

function buildStepView(ir, flowNodes, node, flowNameToMod, codegenCtx, helpers) {
  const { printSteps = false, parentOf } = codegenCtx;
  const resolveModule = buildModuleResolver(ir, flowNodes, node, parentOf);
  const opts = { resolveModule };
  const common = node.common || {};
  const ownChildren = (node.children || []).filter((ck) => !ir.nodes[ck]?.module);
  const hasCommonReturn = hasOwn(common, 'return');

  const view = {
    kind: node.kind,
    block: SIMPLE_BLOCK_KINDS.has(node.kind) ? 'simple' : node.kind,
    indexKey: node.indexKey,
    indexKeyLit: toRustStringLiteral(node.indexKey),
    printStepLit: printSteps ? toRustStringLiteral(node.indexKey) : null,
    sleepExpr: hasOwn(common, 'sleep') ? helpers.expr(common.sleep, opts) : null,
    hasCommonReturn,
    after: null,
    nextBlock: null,
  };

  const populateTail = ({ hasResult = false, emitReturn = true, emitNext = true } = {}) => {
    view.after = buildAfterView(node, opts, helpers, { hasResult, emitReturn });
    if (emitNext && !hasCommonReturn) {
      view.nextBlock = buildNextBlockView(node, opts, helpers);
    }
  };

  switch (node.kind) {
    case 'assign':
    case 'return':
    case 'output':
    case 'modules':
    case 'next': {
      populateTail();
      break;
    }

    case 'raise': {
      view.raiseValueExpr = helpers.expr(node.payload?.value, opts);
      populateTail({ emitReturn: false, emitNext: false });
      break;
    }

    case 'steps': {
      const hasEndMods = Boolean(node.hasEndModifiers);
      const hasOutput = hasOwn(common, 'output');
      view.stepsBlock = {
        hasEndMods,
        hasChildren: ownChildren.length > 0,
        firstChildLit: ownChildren.length > 0 ? toRustStringLiteral(ownChildren[0]) : null,
        childMatch: ownChildren.map((k) => toRustStringLiteral(k)).join(' | '),
        endOutputExpr: !hasCommonReturn && hasEndMods && hasOutput ? helpers.expr(common.output, opts) : null,
      };
      populateTail({ emitNext: false });
      break;
    }

    case 'switch': {
      const hasEndMods = Boolean(node.hasEndModifiers);
      const hasIrReturn = Boolean(node.hasReturn);
      const hasOutput = hasOwn(common, 'output');
      const branches = ownChildren.map((ck) => {
        const br = ir.nodes[ck];
        const hasCond = hasOwn(br, 'branchCondition');
        return {
          keyLit: toRustStringLiteral(br.indexKey),
          hasCond,
          condExpr: hasCond ? helpers.expr(br.branchCondition, opts) : null,
        };
      });
      view.switchBlock = {
        branches,
        hasEndMods,
        hasIrReturn,
        trackEnded: hasEndMods && !hasIrReturn,
        endOutputExpr: !hasCommonReturn && hasEndMods && hasOutput ? helpers.expr(common.output, opts) : null,
      };
      populateTail();
      break;
    }

    case 'for': {
      const asName = node.payload?.as || 'item';
      view.forBlock = {
        inExpr: helpers.expr(node.payload?.in, opts),
        asNameLit: toRustStringLiteral(asName),
        hasChildren: ownChildren.length > 0,
        firstChildLit: ownChildren.length > 0 ? toRustStringLiteral(ownChildren[0]) : null,
        childMatch: ownChildren.map((k) => toRustStringLiteral(k)).join(' | '),
      };
      populateTail();
      break;
    }

    case 'tryexcept': {
      const hasEndMods = Boolean(node.hasEndModifiers);
      const hasIrReturn = Boolean(node.hasReturn);
      const hasOutput = hasOwn(common, 'output');
      view.tryExceptBlock = {
        tryKeyLit: node.payload?.tryNode ? toRustStringLiteral(node.payload.tryNode) : null,
        exceptKeyLit: node.payload?.exceptNode ? toRustStringLiteral(node.payload.exceptNode) : null,
        hasEndMods,
        trackEnded: hasEndMods && !hasIrReturn,
        endOutputExpr: !hasCommonReturn && hasEndMods && hasOutput ? helpers.expr(common.output, opts) : null,
      };
      populateTail();
      break;
    }

    case 'retry': {
      const p = node.payload || {};
      const childKey = ownChildren[0];
      const maxDelayExpr =
        p.maxDelay !== undefined && p.maxDelay !== null ? helpers.expr(p.maxDelay, opts) : null;
      view.retryBlock = {
        attemptsExpr: helpers.expr(p.attempts ?? 3, opts),
        delayExpr: helpers.expr(p.delay ?? 1000, opts),
        maxDelayExpr,
        backoffLit: toRustStringLiteral(p.backoff || 'exponential'),
        childKeyLit: childKey ? toRustStringLiteral(childKey) : null,
        onRetryExpr: childKey && p.onRetry !== undefined ? helpers.expr(p.onRetry, opts) : null,
      };
      populateTail({ emitNext: !childKey });
      break;
    }

    case 'parallel': {
      const rawStrategy = String(node.payload?.strategy || 'all');
      const strategy =
        rawStrategy === 'race' || rawStrategy === 'any' || rawStrategy === 'allsettled'
          ? rawStrategy
          : 'all';
      view.parallelBlock = {
        strategy,
        branches: ownChildren.map((ck, idx) => ({
          idx,
          keyLit: toRustStringLiteral(ck),
        })),
        count: ownChildren.length,
      };
      populateTail({ hasResult: true });
      break;
    }

    case 'pipeline': {
      const p = node.payload || {};
      if (p.dynamicError) {
        view.pipelineBlock = {
          dynamicErrorLit: toRustStringLiteral(p.dynamicError),
        };
        break;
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
      populateTail({ hasResult: true });
      break;
    }

    case 'call': {
      const p = node.payload || {};
      if (p.callKind === 'bin') {
        const hasArgs = Boolean(p.hasArgs);
        view.callKind = 'bin';
        view.callBin = {
          nameLit: toRustStringLiteral(p.binName || ''),
          stepLit: toRustStringLiteral(p.stepLabel || node.name || node.indexKey),
          hasArgs,
          argsOpt: hasArgs ? helpers.expr(p.args, opts) : 'None',
          timeoutOpt: p.timeout !== undefined ? helpers.expr(p.timeout, opts) : 'None',
          maxBytesOpt: p.maxBytes !== undefined ? helpers.expr(p.maxBytes, opts) : 'None',
          envOpt: p.env !== undefined ? helpers.expr(p.env, opts) : 'None',
          cwdOpt: p.cwd !== undefined ? helpers.expr(p.cwd, opts) : 'None',
        };
      } else if (p.shorthand === 'shell') {
        view.callKind = 'shell';
        view.callShell = {
          argsExpr:
            p.args !== undefined
              ? `(${helpers.expr(p.args, opts)}).unwrap_or_else(|| serde_json::Value::Object(serde_json::Map::new()))`
              : 'serde_json::Value::Object(serde_json::Map::new())',
          stepLit: toRustStringLiteral(node.name || node.indexKey),
        };
      } else if (p.callKind === 'subworkflow') {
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
        view.callKind = 'subworkflow';
        if (argEntries !== null) {
          view.callSubworkflow = {
            targetMod,
            useExplicitUndef: true,
            entries: argEntries.map(([k, v]) => ({
              keyLit: toRustStringLiteral(String(k)),
              valExpr: helpers.expr(v, opts),
            })),
          };
        } else {
          view.callSubworkflow = {
            targetMod,
            useExplicitUndef: false,
            argsExpr:
              p.args !== undefined
                ? `(${helpers.expr(p.args, opts)}).unwrap_or_else(|| serde_json::Value::Object(serde_json::Map::new()))`
                : 'serde_json::Value::Object(serde_json::Map::new())',
          };
        }
      } else if (p.callKind === 'function') {
        view.callKind = 'function';
        if (p.call?.$expr === 'm') {
          const modName = String(p.call.path || '').trim();
          const fnIdent = resolveModule(modName);
          if (!fnIdent) {
            throw new Error(
              `Step ${node.indexKey} calls 'use:m::${modName}', which is not in scope (either undefined or not marked with 'export:').`
            );
          }
          let argExprs = [];
          if (Array.isArray(p.args)) {
            argExprs = p.args.map((a) => `(${helpers.expr(a, opts)}).unwrap_or(serde_json::Value::Null)`);
          } else if (p.args !== undefined) {
            argExprs = [`(${helpers.expr(p.args, opts)}).unwrap_or(serde_json::Value::Null)`];
          }
          view.callFunction = {
            isModule: true,
            fnIdent,
            argExprs,
          };
        } else {
          helpers.markWrapValue();
          const fnExpr =
            p.call?.$expr === 'e'
              ? helpers.subst(p.call.source, opts)
              : `(${helpers.expr(p.call, opts)}).unwrap_or(serde_json::Value::Null)`;
          let argExprs = [];
          if (Array.isArray(p.args)) {
            argExprs = p.args.map((a) => `(${helpers.expr(a, opts)}).unwrap_or(serde_json::Value::Null)`);
          } else if (p.args !== undefined) {
            argExprs = [`(${helpers.expr(p.args, opts)}).unwrap_or(serde_json::Value::Null)`];
          }
          view.callFunction = {
            isModule: false,
            fnExpr,
            argExprs,
          };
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

        view.callKind = 'atom';
        view.atom = buildAtomCallView({
          rustPath,
          sig,
          args: p.args,
          opts,
          stepKey: node.indexKey,
          secretsEnabled: Boolean(codegenCtx.secretsEnabled),
          helpers,
        });
      } else {
        throw new Error(`Unsupported callKind '${p.callKind}' at step ${node.indexKey}.`);
      }
      populateTail({ hasResult: true });
      break;
    }

    default:
      throw new Error(`Step ${node.indexKey} has unsupported kind '${node.kind}' in Rust flow runtime.`);
  }

  return view;
}

export function buildModView(flowEntries, flowNameToMod) {
  return {
    flows: flowEntries.map(({ flowNode, modIdent }) => ({
      modIdent,
      nameLit: toRustStringLiteral(flowNode.name),
    })),
    mainMod: flowNameToMod.get('main') || flowEntries[0]?.modIdent || null,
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
    hasDefault: Boolean(param.hasDefault),
    defaultExpr: param.hasDefault ? helpers.expr(param.default) : null,
  }));

  return {
    indexKey: flowNode.indexKey,
    codeKey: flowNode.codeKey,
    usesWrapValue,
    modules,
    steps,
    params,
    entryStepLit: flowNode.entryStep ? toRustStringLiteral(flowNode.entryStep) : null,
  };
}
