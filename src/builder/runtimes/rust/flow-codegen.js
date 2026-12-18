import { emitRustExpr, emitRustKeyExpr, substituteRustMarkers } from './lower-ir.js';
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
 * Validate that every step and library reference in `ir` is supported by the Rust flow runtime,
 * throwing clear, actionable build-time errors for JS/browser-only constructs or strict runtime
 * isolation violations (`npm:`, `node:`).
 */
export function validateRustFlowIR(ir) {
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
        throw new Error(
          `Step ${key} uses 'pipeline:', which arrives in Phase 8b.2 of the Rust flow runtime.`
        );
      case 'call': {
        const p = node.payload || {};
        if (p.callKind === 'bin') {
          throw new Error(
            `Step ${key} uses 'call: bin:${p.binName}', which arrives in Phase 8b.2 of the Rust flow runtime.`
          );
        }
        if (p.callKind === 'atom') {
          const libName = p.lib?.name || p.from || p.import || p.call || '';
          const protocol = p.lib?.protocol || '';
          if (protocol === 'npm:' || String(libName).startsWith('npm:')) {
            throw new Error(
              `Step ${key} calls '${libName}'. Rust flows cannot call npm packages directly (strict runtime isolation): ` +
              `use a Cargo crate in 'dependencies:', a local 'src/<name>.rs' module, or an installed binary via 'call: bin:<name>'.`
            );
          }
          if (protocol === 'node:' || String(libName).startsWith('node:')) {
            throw new Error(
              `Step ${key} calls '${libName}'. Rust flows cannot call Node.js built-ins directly (strict runtime isolation): ` +
              `use Rust std / Cargo crates in 'dependencies:', or an installed binary via 'call: bin:<name>'.`
            );
          }
          throw new Error(
            `Step ${key} calls external module '${libName}' (src:/crate: calls arrive in Phase 8b.2 of the Rust flow runtime).`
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

function buildModuleResolver(ir, flowNodes, currentStepNode) {
  // Flow-level exported modules + direct children of `modules` steps in this flow
  const flowExports = new Map();
  for (const n of flowNodes) {
    if (n.module) {
      const fnIdent = `mod_${toRustIdent(n.codeKey.toLowerCase(), 'm_')}`;
      if (typeof n.common?.export === 'string' && n.common.export) {
        flowExports.set(n.common.export, fnIdent);
      }
    }
    if (n.kind === 'modules') {
      for (const ck of n.children || []) {
        const child = ir.nodes[ck];
        if (child?.module) {
          flowExports.set(child.name, `mod_${toRustIdent(child.codeKey.toLowerCase(), 'm_')}`);
        }
      }
    }
  }

  // Step-local modules attached directly to `currentStepNode` (shadow flow exports)
  const localModules = new Map();
  for (const ck of currentStepNode?.children || []) {
    const child = ir.nodes[ck];
    if (child?.module) {
      localModules.set(child.name, `mod_${toRustIdent(child.codeKey.toLowerCase(), 'm_')}`);
    }
  }

  return (name) => localModules.get(name) || flowExports.get(name) || null;
}

function emitModifiersBefore(node, opts) {
  const lines = [];
  const common = node.common || {};
  // In Bun (block-run-header.js.njk), `sleep:` executes BEFORE the step's work & assign.
  if (Object.prototype.hasOwnProperty.call(common, 'sleep')) {
    lines.push(`let __sleep_val = ${emitRustExpr(common.sleep, opts)};`);
    lines.push(`crate::core::flow_engine::sleep_ms(&__sleep_val).await;`);
  }
  return lines;
}

function emitModifiersAfter(node, opts, { hasResult = false, emitReturn = true } = {}) {
  const lines = [];
  const common = node.common || {};

  if (hasResult && Array.isArray(common.result)) {
    for (const item of common.result) {
      const keyExpr = emitRustKeyExpr(item.key, opts);
      const valExpr = emitRustExpr(item.value, opts);
      lines.push(`{ let __k = ${keyExpr}; let __v = ${valExpr}; flow.set_var(&__k, __v); }`);
    }
  }

  if (Array.isArray(common.assign)) {
    for (const item of common.assign) {
      const keyExpr = emitRustKeyExpr(item.key, opts);
      const valExpr = emitRustExpr(item.value, opts);
      lines.push(`{ let __k = ${keyExpr}; let __v = ${valExpr}; flow.set_var(&__k, __v); }`);
    }
  }

  if (Object.prototype.hasOwnProperty.call(common, 'output')) {
    lines.push(`let _ = ${emitRustExpr(common.output, opts)};`);
  }

  if (Object.prototype.hasOwnProperty.call(common, 'print')) {
    lines.push(`{ let __p = ${emitRustExpr(common.print, opts)}; crate::core::flow_engine::print_value(&__p); }`);
  }

  if (Object.prototype.hasOwnProperty.call(common, 'assert')) {
    lines.push(
      `{ let __a = ${emitRustExpr(common.assert, opts)}; crate::core::flow_engine::assert_value(&__a, ${toRustStringLiteral(node.indexKey)})?; }`
    );
  }

  if (emitReturn && Object.prototype.hasOwnProperty.call(common, 'return')) {
    lines.push(`return Ok(StepOutcome::Return(${emitRustExpr(common.return, opts)}));`);
  }

  return lines;
}

function emitNextOutcome(node) {
  if (node.next) {
    return `Ok(StepOutcome::Jump(${toRustStringLiteral(node.next)}.to_string()))`;
  }
  return 'Ok(StepOutcome::End)';
}

function emitRunSubtreeLoop(startKeyExpr, ownChildKeys, containerNext) {
  const childMatch = ownChildKeys.length > 0
    ? ownChildKeys.map((k) => toRustStringLiteral(k)).join(' | ')
    : '';
  const lines = [];
  lines.push(`let mut __cur: Option<String> = Some(${startKeyExpr});`);
  lines.push(`let mut __ended_jump: Option<String> = None;`);
  lines.push(`while let Some(__k) = __cur {`);
  lines.push(`    match dispatch(&__k, flow, ctx).await? {`);
  lines.push(`        StepOutcome::Return(__v) => return Ok(StepOutcome::Return(__v)),`);
  if (childMatch) {
    lines.push(`        StepOutcome::Jump(__nk) if matches!(__nk.as_str(), ${childMatch}) => { __cur = Some(__nk); }`);
  }
  lines.push(`        StepOutcome::Jump(__nk) => { __ended_jump = Some(__nk); break; }`);
  lines.push(`        StepOutcome::End | StepOutcome::Continue => { break; }`);
  lines.push(`    }`);
  lines.push(`}`);
  return lines;
}

function emitStepBody(ir, flowNodes, node, flowNameToMod) {
  const resolveModule = buildModuleResolver(ir, flowNodes, node);
  const opts = { resolveModule };
  const lines = [];

  lines.push(`let error = flow.current_error();`);
  lines.push(...emitModifiersBefore(node, opts));

  const ownChildren = (node.children || []).filter((ck) => !ir.nodes[ck]?.module);

  switch (node.kind) {
    case 'assign':
    case 'return':
    case 'output':
    case 'modules': {
      lines.push(...emitModifiersAfter(node, opts));
      lines.push(emitNextOutcome(node));
      break;
    }

    case 'raise': {
      const valExpr = emitRustExpr(node.payload?.value, opts);
      const writtenAsMap = node.payload?.writtenAsMap ? 'true' : 'false';
      lines.push(`let __err_val = ${valExpr};`);
      lines.push(...emitModifiersAfter(node, opts, { emitReturn: false }));
      lines.push(`return Err(crate::core::flow_engine::value_to_flow_error(__err_val, ${writtenAsMap}));`);
      break;
    }

    case 'next': {
      lines.push(...emitModifiersAfter(node, opts));
      if (node.next) {
        lines.push(`return Ok(StepOutcome::Jump(${toRustStringLiteral(node.next)}.to_string()));`);
      } else {
        const target = node.payload?.target;
        if (typeof target === 'string' && ['end', 'stop', 'none'].includes(target)) {
          lines.push(`return Ok(StepOutcome::End);`);
        } else if (target !== undefined) {
          lines.push(`let __target_val = ${emitRustExpr(target, opts)};`);
          lines.push(`let __target_str = crate::core::flow_engine::value_to_key(&__target_val);`);
          lines.push(`if matches!(__target_str.as_str(), "end" | "stop" | "none" | "") { return Ok(StepOutcome::End); }`);
          lines.push(`if let Some(__resolved) = resolve_dynamic_target(&__target_str, ${toRustStringLiteral(node.indexKey)}) {`);
          lines.push(`    return Ok(StepOutcome::Jump(__resolved.to_string()));`);
          lines.push(`}`);
          lines.push(`return Err(crate::FlowError::new(format!("Step {} jumped to unknown step '{}'", ${toRustStringLiteral(node.indexKey)}, __target_str)));`);
        } else {
          lines.push(`return Ok(StepOutcome::End);`);
        }
      }
      break;
    }

    case 'steps': {
      if (ownChildren.length > 0) {
        lines.push(...emitRunSubtreeLoop(`${toRustStringLiteral(ownChildren[0])}.to_string()`, ownChildren, node.next));
        lines.push(...emitModifiersAfter(node, opts));
        lines.push(`if let Some(__nk) = __ended_jump { return Ok(StepOutcome::Jump(__nk)); }`);
      } else {
        lines.push(...emitModifiersAfter(node, opts));
      }
      lines.push(emitNextOutcome(node));
      break;
    }

    case 'switch': {
      const branches = ownChildren.map((ck) => ir.nodes[ck]);
      lines.push(`let mut __chosen: Option<&str> = None;`);
      for (const br of branches) {
        if (Object.prototype.hasOwnProperty.call(br, 'branchCondition')) {
          const condExpr = emitRustExpr(br.branchCondition, opts);
          lines.push(`if __chosen.is_none() {`);
          lines.push(`    let __cond = ${condExpr};`);
          lines.push(`    if crate::core::flow_engine::is_truthy(&__cond) { __chosen = Some(${toRustStringLiteral(br.indexKey)}); }`);
          lines.push(`}`);
        } else {
          lines.push(`if __chosen.is_none() { __chosen = Some(${toRustStringLiteral(br.indexKey)}); }`);
        }
      }
      lines.push(`let mut __ended_jump: Option<String> = None;`);
      lines.push(`if let Some(__br_key) = __chosen {`);
      lines.push(`    match dispatch(__br_key, flow, ctx).await? {`);
      lines.push(`        StepOutcome::Return(__v) => return Ok(StepOutcome::Return(__v)),`);
      lines.push(`        StepOutcome::Jump(__nk) => { __ended_jump = Some(__nk); }`);
      lines.push(`        StepOutcome::End | StepOutcome::Continue => {}`);
      lines.push(`    }`);
      lines.push(`}`);
      lines.push(...emitModifiersAfter(node, opts));
      lines.push(`if let Some(__nk) = __ended_jump { return Ok(StepOutcome::Jump(__nk)); }`);
      lines.push(emitNextOutcome(node));
      break;
    }

    case 'for': {
      const asName = node.payload?.as || 'item';
      const inExpr = emitRustExpr(node.payload?.in, opts);
      lines.push(`let __in_val = ${inExpr};`);
      lines.push(`let __items = crate::core::flow_engine::value_to_iter(__in_val);`);
      lines.push(`for __item in __items {`);
      lines.push(`    flow.push_for(${toRustStringLiteral(asName)}, __item);`);
      if (ownChildren.length > 0) {
        const childMatch = ownChildren.map((k) => toRustStringLiteral(k)).join(' | ');
        lines.push(`    let mut __cur: Option<String> = Some(${toRustStringLiteral(ownChildren[0])}.to_string());`);
        lines.push(`    let mut __loop_res: Result<Option<StepOutcome>, crate::FlowError> = Ok(None);`);
        lines.push(`    while let Some(__k) = __cur {`);
        lines.push(`        match dispatch(&__k, flow, ctx).await {`);
        lines.push(`            Ok(StepOutcome::Return(__v)) => { __loop_res = Ok(Some(StepOutcome::Return(__v))); break; }`);
        lines.push(`            Ok(StepOutcome::Jump(__nk)) if matches!(__nk.as_str(), ${childMatch}) => { __cur = Some(__nk); }`);
        lines.push(`            Ok(StepOutcome::Jump(__nk)) if __nk == ${toRustStringLiteral(node.indexKey)} => { break; }`);
        lines.push(`            Ok(StepOutcome::Jump(__nk)) => { __loop_res = Ok(Some(StepOutcome::Jump(__nk))); break; }`);
        lines.push(`            Ok(StepOutcome::End | StepOutcome::Continue) => { break; }`);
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
      lines.push(emitNextOutcome(node));
      break;
    }

    case 'tryexcept': {
      const tryKey = node.payload?.tryNode;
      const exceptKey = node.payload?.exceptNode;
      lines.push(`let mut __ended_jump: Option<String> = None;`);
      if (tryKey) {
        lines.push(`match dispatch(${toRustStringLiteral(tryKey)}, flow, ctx).await {`);
        lines.push(`    Ok(StepOutcome::Return(__v)) => return Ok(StepOutcome::Return(__v)),`);
        lines.push(`    Ok(StepOutcome::Jump(__nk)) => { __ended_jump = Some(__nk); }`);
        lines.push(`    Ok(StepOutcome::End | StepOutcome::Continue) => {}`);
        lines.push(`    Err(__caught) => {`);
        if (exceptKey) {
          lines.push(`        let mut __eflow = flow.with_error(&__caught);`);
          lines.push(`        match dispatch(${toRustStringLiteral(exceptKey)}, &mut __eflow, ctx).await? {`);
          lines.push(`            StepOutcome::Return(__v) => return Ok(StepOutcome::Return(__v)),`);
          lines.push(`            StepOutcome::Jump(__nk) => { __ended_jump = Some(__nk); }`);
          lines.push(`            StepOutcome::End | StepOutcome::Continue => {}`);
          lines.push(`        }`);
        }
        lines.push(`    }`);
        lines.push(`}`);
      }
      lines.push(...emitModifiersAfter(node, opts));
      lines.push(`if let Some(__nk) = __ended_jump { return Ok(StepOutcome::Jump(__nk)); }`);
      lines.push(emitNextOutcome(node));
      break;
    }

    case 'retry': {
      const p = node.payload || {};
      const childKey = ownChildren[0];
      const attemptsExpr = emitRustExpr(p.attempts ?? 3, opts);
      const delayExpr = emitRustExpr(p.delay ?? 1000, opts);
      const maxDelayExpr = p.maxDelay !== undefined && p.maxDelay !== null ? emitRustExpr(p.maxDelay, opts) : null;
      const backoff = p.backoff || 'exponential';

      lines.push(`let __attempts = crate::core::flow_engine::value_to_u64_ms(&(${attemptsExpr}), 3).max(1);`);
      lines.push(`let __base_delay = crate::core::flow_engine::value_to_u64_ms(&(${delayExpr}), 1000);`);
      if (maxDelayExpr) {
        lines.push(`let __max_delay = Some(crate::core::flow_engine::value_to_u64_ms(&(${maxDelayExpr}), 0));`);
      } else {
        lines.push(`let __max_delay: Option<u64> = None;`);
      }
      lines.push(`let mut __ended_jump: Option<String> = None;`);
      if (childKey) {
        lines.push(`for __attempt in 1..=__attempts {`);
        lines.push(`    match dispatch(${toRustStringLiteral(childKey)}, flow, ctx).await {`);
        lines.push(`        Ok(StepOutcome::Return(__v)) => return Ok(StepOutcome::Return(__v)),`);
        lines.push(`        Ok(StepOutcome::Jump(__nk)) => { __ended_jump = Some(__nk); break; }`);
        lines.push(`        Ok(StepOutcome::End | StepOutcome::Continue) => { break; }`);
        lines.push(`        Err(__err) => {`);
        lines.push(`            if __err.code.as_deref() == Some("RUN_STOPPED") { return Err(__err); }`);
        lines.push(`            if __attempt >= __attempts { return Err(crate::core::flow_engine::wrap_retry_error(__attempts, __err)); }`);
        if (p.onRetry !== undefined) {
          lines.push(`            let _ = ${emitRustExpr(p.onRetry, opts)};`);
        }
        lines.push(`            let __wait_ms = crate::core::flow_engine::compute_retry_delay_ms(__attempt, __base_delay, __max_delay, ${toRustStringLiteral(backoff)});`);
        lines.push(`            if __wait_ms > 0 { tokio::time::sleep(std::time::Duration::from_millis(__wait_ms)).await; }`);
        lines.push(`        }`);
        lines.push(`    }`);
        lines.push(`}`);
      }
      lines.push(...emitModifiersAfter(node, opts));
      lines.push(`if let Some(__nk) = __ended_jump { return Ok(StepOutcome::Jump(__nk)); }`);
      lines.push(emitNextOutcome(node));
      break;
    }

    case 'parallel': {
      // Empirical Bun behaviour sheet (P1–P8, fnetai/cli#253 / #347):
      // - Shared live FlowState (`Arc<Mutex<Map>>`) across tokio::spawn tasks.
      // - Branch `return:` / `next:` fill that branch's slot in `result`, never returning/jumping enclosing flow.
      // - On first error (`all`/`race`) or race/any win, settle immediately and detach remaining sibling tasks.
      const strategy = String(node.payload?.strategy || 'all').toLowerCase();
      if (ownChildren.length === 0) {
        lines.push(`let __step_result = serde_json::Value::Array(Vec::new());`);
      } else {
        lines.push(`let (__tx, mut __rx) = tokio::sync::mpsc::unbounded_channel::<(usize, Result<serde_json::Value, crate::FlowError>)>();`);
        ownChildren.forEach((ck, idx) => {
          lines.push(`{`);
          lines.push(`    let __tx_i = __tx.clone();`);
          lines.push(`    let mut __bflow = flow.clone();`);
          lines.push(`    let __bctx = ctx.clone();`);
          lines.push(`    tokio::spawn(async move {`);
          lines.push(`        let __res = dispatch(${toRustStringLiteral(ck)}, &mut __bflow, &__bctx).await.map(crate::core::flow_engine::branch_outcome_to_value);`);
          lines.push(`        let _ = __tx_i.send((${idx}, __res));`);
          lines.push(`    });`);
          lines.push(`}`);
        });
        lines.push(`drop(__tx);`);
        const count = ownChildren.length;
        if (strategy === 'race') {
          lines.push(`let __step_result = match __rx.recv().await {`);
          lines.push(`    Some((_, Ok(__v))) => serde_json::Value::Array(vec![__v]),`);
          lines.push(`    Some((_, Err(__e))) => return Err(__e),`);
          lines.push(`    None => serde_json::Value::Array(Vec::new()),`);
          lines.push(`};`);
        } else if (strategy === 'any') {
          lines.push(`let mut __winner: Option<serde_json::Value> = None;`);
          lines.push(`let mut __failed = 0usize;`);
          lines.push(`while let Some((_, __r)) = __rx.recv().await {`);
          lines.push(`    match __r {`);
          lines.push(`        Ok(__v) => { __winner = Some(__v); break; }`);
          lines.push(`        Err(_) => { __failed += 1; if __failed >= ${count} { break; } }`);
          lines.push(`    }`);
          lines.push(`}`);
          lines.push(`let __step_result = match __winner {`);
          lines.push(`    Some(__v) => serde_json::Value::Array(vec![__v]),`);
          lines.push(`    None => return Err(crate::FlowError::new("").with_name("AggregateError")),`);
          lines.push(`};`);
        } else if (strategy === 'allsettled') {
          lines.push(`let mut __slots = vec![serde_json::Value::Null; ${count}];`);
          lines.push(`let mut __done = 0usize;`);
          lines.push(`while let Some((__idx, __r)) = __rx.recv().await {`);
          lines.push(`    __slots[__idx] = match __r { Ok(__v) => __v, Err(_) => serde_json::Value::Null };`);
          lines.push(`    __done += 1;`);
          lines.push(`    if __done >= ${count} { break; }`);
          lines.push(`}`);
          lines.push(`let __step_result = serde_json::Value::Array(__slots);`);
        } else {
          // Default strategy: all
          lines.push(`let mut __slots = vec![serde_json::Value::Null; ${count}];`);
          lines.push(`let mut __done = 0usize;`);
          lines.push(`while let Some((__idx, __r)) = __rx.recv().await {`);
          lines.push(`    match __r {`);
          lines.push(`        Ok(__v) => { __slots[__idx] = __v; __done += 1; if __done >= ${count} { break; } }`);
          lines.push(`        Err(__e) => return Err(__e),`);
          lines.push(`    }`);
          lines.push(`}`);
          lines.push(`let __step_result = serde_json::Value::Array(__slots);`);
        }
      }
      lines.push(`let result = &__step_result;`);
      lines.push(...emitModifiersAfter(node, opts, { hasResult: true }));
      lines.push(emitNextOutcome(node));
      break;
    }

    case 'call': {
      const p = node.payload || {};
      if (p.callKind === 'subworkflow') {
        const targetFlowName = p.lib?.name || p.call;
        const targetMod = flowNameToMod.get(targetFlowName);
        if (!targetMod) {
          throw new Error(`Step ${node.indexKey} calls unknown subworkflow '${targetFlowName}'.`);
        }
        const argsExpr = p.args !== undefined ? emitRustExpr(p.args, opts) : 'serde_json::Value::Object(serde_json::Map::new())';
        lines.push(`let __call_args = ${argsExpr};`);
        lines.push(`let __step_result = super::${targetMod}::run(__call_args, ctx).await?;`);
        lines.push(`let result = &__step_result;`);
        lines.push(...emitModifiersAfter(node, opts, { hasResult: true }));
        lines.push(emitNextOutcome(node));
      } else if (p.callKind === 'function') {
        // `call: use:e::<rust_fn>` — invoke Rust function/closure expression directly
        const fnExpr = p.call?.$expr === 'e'
          ? substituteRustMarkers(p.call.source, opts)
          : emitRustExpr(p.call, opts);
        if (Array.isArray(p.args)) {
          const argExprs = p.args.map((a) => emitRustExpr(a, opts));
          lines.push(`let __step_result = crate::core::flow_engine::into_json_value((${fnExpr})(${argExprs.join(', ')}))?;`);
        } else if (p.args !== undefined) {
          const argExpr = emitRustExpr(p.args, opts);
          lines.push(`let __step_result = crate::core::flow_engine::into_json_value((${fnExpr})(${argExpr}))?;`);
        } else {
          lines.push(`let __step_result = crate::core::flow_engine::into_json_value((${fnExpr})())?;`);
        }
        lines.push(`let result = &__step_result;`);
        lines.push(...emitModifiersAfter(node, opts, { hasResult: true }));
        lines.push(emitNextOutcome(node));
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

function generateFlowModule(ir, flowKey, flowNameToMod) {
  const flowNode = ir.nodes[flowKey];
  const flowNodes = collectFlowNodes(ir, flowKey);
  const stepNodes = flowNodes.filter((n) => !n.module);
  const modNodes = flowNodes.filter((n) => n.module);

  const out = [];
  out.push('#![allow(unused_variables, unused_mut, dead_code, unused_imports, unreachable_code)]');
  out.push(`// Generated from flow ${flowNode.indexKey} (${flowNode.codeKey}). Do not edit inside .workspace/.`);
  out.push('');
  out.push('use std::future::Future;');
  out.push('use std::pin::Pin;');
  out.push('use serde_json::Value;');
  out.push('use crate::core::flow_engine::{FlowContext, FlowState, StepOutcome};');
  out.push('');

  // Dynamic next: target lookup table (resolves step name relative to parent or top-level flow)
  out.push('fn resolve_dynamic_target(target: &str, from_key: &str) -> Option<&\'static str> {');
  out.push('    if let Some(parent_end) = from_key.rfind(\'/\') {');
  out.push('        let parent = &from_key[..parent_end];');
  out.push('        let candidate = format!("{parent}/{target}");');
  out.push('        match candidate.as_str() {');
  for (const s of stepNodes) {
    out.push(`            ${toRustStringLiteral(s.indexKey)} => return Some(${toRustStringLiteral(s.indexKey)}),`);
  }
  out.push('            _ => {}');
  out.push('        }');
  out.push('    }');
  out.push('    match target {');
  for (const ck of flowNode.children || []) {
    const child = ir.nodes[ck];
    if (child && !child.module) {
      out.push(`        ${toRustStringLiteral(child.name)} => Some(${toRustStringLiteral(child.indexKey)}),`);
    }
  }
  out.push('        _ => None,');
  out.push('    }');
  out.push('}');
  out.push('');

  // Module helper functions (m::name)
  for (const m of modNodes) {
    const fnIdent = `mod_${toRustIdent(m.codeKey.toLowerCase(), 'm_')}`;
    const bodyFn = `${fnIdent}_body`;
    const bodyLines = emitStepBody(ir, flowNodes, m, flowNameToMod);
    out.push(`async fn ${bodyFn}(flow: &mut FlowState, ctx: &FlowContext, args: Value) -> Result<StepOutcome, crate::FlowError> {`);
    for (const l of bodyLines) {
      out.push(`    ${l}`);
    }
    out.push('}');
    out.push(`fn ${fnIdent}<'a>(flow: &'a FlowState, ctx: &'a FlowContext, args: Value) -> Pin<Box<dyn Future<Output = Result<Value, crate::FlowError>> + Send + 'a>> {`);
    out.push('    Box::pin(async move {');
    out.push('        let mut mflow = flow.clone();');
    out.push(`        match ${bodyFn}(&mut mflow, ctx, args).await? {`);
    out.push('            StepOutcome::Return(v) => Ok(v),');
    out.push('            _ => Ok(Value::Null),');
    out.push('        }');
    out.push('    })');
    out.push('}');
    out.push('');
  }

  // Step functions
  for (const s of stepNodes) {
    const fnIdent = `step_${toRustIdent(s.codeKey.toLowerCase(), 's_')}`;
    const bodyLines = emitStepBody(ir, flowNodes, s, flowNameToMod);
    out.push(`async fn ${fnIdent}(flow: &mut FlowState, ctx: &FlowContext) -> Result<StepOutcome, crate::FlowError> {`);
    for (const l of bodyLines) {
      out.push(`    ${l}`);
    }
    out.push('}');
    out.push('');
  }

  // Boxed trampoline dispatch
  out.push('fn dispatch<\'a>(key: &\'a str, flow: &\'a mut FlowState, ctx: &\'a FlowContext) -> Pin<Box<dyn Future<Output = Result<StepOutcome, crate::FlowError>> + Send + \'a>> {');
  out.push('    Box::pin(async move {');
  out.push('        match key {');
  for (const s of stepNodes) {
    const fnIdent = `step_${toRustIdent(s.codeKey.toLowerCase(), 's_')}`;
    out.push(`            ${toRustStringLiteral(s.indexKey)} => ${fnIdent}(flow, ctx).await,`);
  }
  out.push('            other => Err(crate::FlowError::new(format!("Unknown step \'{other}\'"))),');
  out.push('        }');
  out.push('    })');
  out.push('}');
  out.push('');

  // Flow entry point
  out.push('pub async fn run(input: Value, ctx: &FlowContext) -> Result<Value, crate::FlowError> {');
  out.push('    let mut flow = FlowState::new();');
  out.push('    let params_map = input.as_object();');

  for (const param of flowNode.params || []) {
    const kLit = toRustStringLiteral(param.key);
    if (param.hasDefault) {
      const defExpr = emitRustExpr(param.default);
      out.push(`    flow.set_var(${kLit}, params_map.and_then(|m| m.get(${kLit})).cloned().unwrap_or_else(|| ${defExpr}));`);
    } else {
      out.push(`    if let Some(__pv) = params_map.and_then(|m| m.get(${kLit})).cloned() { flow.set_var(${kLit}, __pv); }`);
    }
  }

  if (flowNode.entryStep) {
    out.push(`    let mut cursor: Option<String> = Some(${toRustStringLiteral(flowNode.entryStep)}.to_string());`);
  } else {
    out.push('    let mut cursor: Option<String> = None;');
  }
  out.push('    while let Some(key) = cursor {');
  out.push('        match dispatch(&key, &mut flow, ctx).await? {');
  out.push('            StepOutcome::Jump(next_key) => cursor = Some(next_key),');
  out.push('            StepOutcome::Return(val) => return Ok(val),');
  out.push('            StepOutcome::End | StepOutcome::Continue => cursor = None,');
  out.push('        }');
  out.push('    }');
  out.push('    Ok(Value::Null)');
  out.push('}');
  out.push('');

  return out.join('\n');
}

/**
 * Generate all Rust flow module files (`flows/mod.rs` and `flows/<mod>.rs`) from a
 * validated `FlowProgramIR` (version 1).
 *
 * @param {object} ir - FlowProgramIR
 * @returns {{ modRs: string, flowFiles: Array<{ fileName: string, content: string }> }}
 */
export function generateRustFlowsFromIR(ir) {
  validateRustFlowIR(ir);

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
    content: generateFlowModule(ir, flowKey, flowNameToMod),
  }));

  const modLines = [];
  modLines.push('#![allow(dead_code, unused_imports)]');
  modLines.push('// Generated by Flownet CLI (Rust flow runtime). Do not edit inside .workspace/.');
  modLines.push('');
  for (const { modIdent } of flowEntries) {
    modLines.push(`pub mod ${modIdent};`);
  }
  modLines.push('');
  modLines.push('use serde_json::Value;');
  modLines.push('use crate::core::flow_engine::FlowContext;');
  modLines.push('');

  const mainMod = flowNameToMod.get('main') || flowEntries[0]?.modIdent;
  modLines.push('pub async fn run_main(input: Value, ctx: &FlowContext) -> Result<Value, crate::FlowError> {');
  if (mainMod) {
    modLines.push(`    ${mainMod}::run(input, ctx).await`);
  } else {
    modLines.push('    Ok(Value::Null)');
  }
  modLines.push('}');
  modLines.push('');

  modLines.push('pub async fn run_flow(name: &str, input: Value, ctx: &FlowContext) -> Result<Value, crate::FlowError> {');
  modLines.push('    match name {');
  for (const { flowNode, modIdent } of flowEntries) {
    modLines.push(`        ${toRustStringLiteral(flowNode.name)} => ${modIdent}::run(input, ctx).await,`);
  }
  modLines.push('        other => Err(crate::FlowError::new(format!("Unknown flow \'{other}\'"))),');
  modLines.push('    }');
  modLines.push('}');
  modLines.push('');

  return {
    modRs: modLines.join('\n'),
    flowFiles,
  };
}
