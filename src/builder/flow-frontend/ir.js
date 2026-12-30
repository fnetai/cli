/**
 * Build a cycle-free, JSON-serialisable FlowProgramIR (version 1) from a compiled + resolved
 * FlowFrontend graph (#253 Phase 8a.2).
 *
 * All structural references (`flows`, `entryStep`, `next`, `children`, `tryNode`, `exceptNode`,
 * `targetFlow`) are string `indexKey` values — never live JS object pointers — so the IR can be
 * written directly to `.workspace/<name>/flow.ir.json` and consumed by Bun or Rust backends.
 */

function omitUndefined(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function serializeCommon(node) {
  const t = node.context?.transform || {};
  const common = {};

  if (Reflect.has(t, 'assign')) common.assign = t.assign;
  if (Reflect.has(t, 'result')) common.result = t.result;
  if (Reflect.has(t, 'return')) common.return = t.return;
  if (Reflect.has(t, 'output')) common.output = t.output;
  if (Reflect.has(t, 'export')) common.export = t.export;
  if (typeof t.signal === 'string') common.signal = t.signal;
  if (typeof t.wait === 'string') common.wait = t.wait;
  if (Reflect.has(t, 'page')) common.page = t.page;
  if (Reflect.has(t, 'print')) common.print = t.print;
  if (Reflect.has(t, 'sleep')) common.sleep = t.sleep;
  if (Reflect.has(t, 'assert')) common.assert = t.assert;

  return common;
}

function serializeLibRef(lib) {
  if (!lib) return null;
  if (lib.type === 'subworkflow' || lib.type === 'workflow') {
    return { kind: lib.type, name: lib.name, indexKey: lib.indexKey };
  }
  return omitUndefined({
    kind: lib.type || 'atom',
    name: lib.name,
    protocol: lib.atom?.protocol,
  });
}

function serializePayload(node) {
  const t = node.context?.transform || {};
  const ctx = node.context || {};

  switch (node.type) {
    case 'assign':
    case 'return':
    case 'output':
    case 'signal':
    case 'wait':
    case 'modules':
    case 'steps':
      return {};

    case 'parallel':
      return omitUndefined({
        strategy: t.strategy,
        unordered: t.unordered,
        cancel: t.cancel === true ? true : undefined,
      });

    case 'next':
      return omitUndefined({ target: t.next });

    case 'raise':
      return omitUndefined({
        value: t.raise,
        writtenAsMap: Boolean(t.raiseWritten),
      });

    case 'for':
      return omitUndefined({
        as: t.for?.as ?? node.definition?.for?.as,
        in: t.for?.in,
      });

    case 'switch':
      return {
        hasDefault: Boolean(node.hasDefaultCondition),
      };

    case 'tryexcept':
      return omitUndefined({
        tryNode: ctx.try?.indexKey ?? null,
        exceptNode: ctx.except?.indexKey ?? null,
        catchAs: ctx.except?.context?.transform?.as ?? 'error',
      });

    case 'retry':
      return omitUndefined({
        attempts: t.retry?.attempts,
        delay: t.retry?.delay,
        maxDelay: t.retry?.maxDelay,
        backoff: t.retry?.backoff,
        on: t.retry?.on,
        onRetry: t.retry?.onRetry,
      });

    case 'schedule':
      return omitUndefined({
        cron: t.schedule?.cron,
        timezone: t.schedule?.timezone ?? null,
        enabled: t.schedule?.enabled === undefined || t.schedule?.enabled === null ? true : t.schedule.enabled,
      });

    case 'http':
      return omitUndefined({
        method: t.http?.method,
        url: t.http?.url,
        headers: t.http?.headers,
        body: t.http?.body,
        params: t.http?.params,
        timeout: t.http?.timeout,
        responseType: t.http?.responseType,
        followRedirects: t.http?.followRedirects,
        validateStatus: t.http?.validateStatus,
      });

    case 'pipeline':
      return omitUndefined({
        binaryName: ctx.binaryName,
        dynamicError: ctx.pipelineDynamicError,
        format: ctx.pipelineFormat || 'json',
        stderr: ctx.pipelineStderr,
        stepLabel: ctx.pipelineStepLabel || node.name || node.indexKey,
        hasInput: Boolean(ctx.pipelineHasInput),
        input: ctx.pipelineHasInput ? t.input : undefined,
        hasArgs: Boolean(ctx.pipelineHasArgs),
        args: ctx.pipelineHasArgs ? t.args : undefined,
        timeout: t.timeout,
        isolate: t.isolate,
        env: t.env,
        cwd: t.cwd,
      });

    case 'call':
      if (ctx.isApiCall) {
        return omitUndefined({
          callKind: 'api',
          apiFlow: ctx.apiFlow,
          stepLabel: ctx.apiStepLabel,
          args: t.args,
          timeout: t.timeout,
        });
      }
      if (ctx.isBinCall) {
        return omitUndefined({
          callKind: 'bin',
          binName: ctx.binName,
          stepLabel: ctx.binStepLabel,
          hasArgs: Boolean(ctx.binHasArgs),
          args: ctx.binHasArgs ? t.args : undefined,
          timeout: t.timeout,
          maxBytes: t.maxBytes,
          env: t.env,
          cwd: t.cwd,
        });
      }
      return omitUndefined({
        callKind: ctx.lib?.type === 'subworkflow' || ctx.lib?.type === 'workflow'
          ? 'subworkflow'
          : node.target?.atom?.doc?.type === 'function'
            ? 'function'
            : 'atom',
        lib: serializeLibRef(ctx.lib),
        call: t.call,
        from: t.from,
        import: t.import,
        libExp: t.libExp,
        libMember: t.libMember,
        args: t.args,
        new: t.new,
        context: t.context,
        asks: Boolean(ctx.asks),
        isShell: ctx.isShell ? true : undefined,
        shorthand: ctx.shorthand === 'shell' ? 'shell' : undefined,
      });

    case 'new':
      return omitUndefined({
        lib: serializeLibRef(ctx.lib),
        from: t.from,
        import: t.import,
        new: t.new,
        args: t.args,
      });

    case 'form':
      return omitUndefined({
        lib: serializeLibRef(ctx.lib),
        form: t.form,
        from: t.from,
        import: t.import,
        props: t.props,
        screen: ctx.screen,
        transition: ctx.transition,
      });

    case 'receive':
      return omitUndefined({
        for: t.receiveFor,
        until: t.receiveUntil,
        tell: t.receiveTell,
        ask: t.receiveAsk,
        as: t.receiveAs,
      });

    default:
      return {};
  }
}

function serializeTrigger(trigger) {
  if (!trigger || typeof trigger !== 'object') return undefined;
  const { entryFile: _ef, module: _mod, listModule: _lm, ...rest } = trigger;
  return rest;
}

function serializeFlowNode(flow) {
  const t = flow.context?.transform || {};
  const triggers = omitUndefined({
    tool: serializeTrigger(flow.tool),
    resource: serializeTrigger(flow.resource),
    promptTemplate: serializeTrigger(flow.promptTemplate),
    skill: serializeTrigger(flow.skill),
    agentDesk: serializeTrigger(flow.agentDesk),
  });

  return omitUndefined({
    kind: flow.type,
    name: flow.name,
    indexKey: flow.indexKey,
    pathKey: flow.pathKey,
    codeKey: flow.codeKey,
    typeId: flow.typeId,
    params: Array.isArray(t.params) ? t.params : [],
    ...(Object.keys(triggers).length > 0 ? { triggers } : {}),
    entryStep: flow.context?.next?.indexKey ?? null,
    children: (flow.childs || []).filter((c) => !c.virtual).map((c) => c.indexKey),
  });
}

function serializeStepNode(node) {
  const t = node.context?.transform || {};
  const common = serializeCommon(node);

  return omitUndefined({
    kind: node.type,
    name: node.name,
    indexKey: node.indexKey,
    pathKey: node.pathKey,
    codeKey: node.codeKey,
    typeId: node.typeId,
    ...(node.module ? { module: true } : {}),
    ...(node.context?._rewroteOnError ? { sugar: node.context._rewroteOnError } : {}),
    ...(Reflect.has(t, 'condition') ? { branchCondition: t.condition } : {}),
    ...(node.hasReturn ? { hasReturn: true } : {}),
    ...(node.hasEndModifiers ? { hasEndModifiers: true } : {}),
    ...(node.hasModules ? { hasModules: true } : {}),
    ...(node.endIsPassed ? { endIsPassed: true } : {}),
    ...(node.type === 'steps' ? { endsWithChildren: true } : {}),
    next: node.context?.next?.indexKey ?? null,
    ...(node.context?.ends?.length ? { ends: node.context.ends.map((s) => s.indexKey) } : {}),
    children: (node.childs || []).filter((c) => !c.virtual).map((c) => c.indexKey),
    payload: serializePayload(node),
    ...(Object.keys(common).length > 0 ? { common } : {}),
  });
}

const hasOwn = (obj, key) => obj !== null && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);

export function need(obj, key, node, label = key) {
  if (!hasOwn(obj, key) || obj[key] === undefined || obj[key] === null) {
    throw new Error(`Step ${node.indexKey} (${node.type}) has no ${label}`);
  }
  return obj[key];
}

// For expression-valued fields (`for.in`, `raise`), a written YAML `null` is a valid value
// (evaluated at runtime, matching Bun on main), while absent/`undefined` is missing.
function needDefined(obj, key, node, label = key) {
  if (!hasOwn(obj, key) || obj[key] === undefined) {
    throw new Error(`Step ${node.indexKey} (${node.type}) has no ${label}`);
  }
  return obj[key];
}

/**
 * Shared required-field validation matching Bun's `block-views.js` `need()` checks.
 * Runs after block defaults are filled in and before any runtime backend is chosen,
 * so Bun and Rust refuse missing fields identically (fnetai/cli#599).
 */
export function validateRequiredStepFields(node) {
  if (!node || node.virtual || node.type === 'workflow' || node.type === 'subworkflow') return;
  const t = node.context?.transform || {};
  const ctx = node.context || {};
  const childs = (node.childs || []).filter((c) => !c.virtual);

  switch (node.type) {
    case 'http': {
      const h = need(t, 'http', node);
      need(h, 'url', node, 'http.url');
      need(h, 'method', node, 'http.method');
      need(h, 'headers', node, 'http.headers');
      need(h, 'timeout', node, 'http.timeout');
      break;
    }

    case 'pipeline': {
      if (!ctx.pipelineDynamicError) {
        need(ctx, 'binaryName', node);
        need(ctx, 'pipelineFormat', node);
      }
      break;
    }

    case 'for': {
      const f = need(t, 'for', node);
      need(f, 'as', node, 'for.as');
      needDefined(f, 'in', node, 'for.in');
      break;
    }

    case 'parallel': {
      need(t, 'strategy', node);
      break;
    }

    case 'retry': {
      const r = need(t, 'retry', node);
      if (!childs[0]) {
        throw new Error(`Step ${node.indexKey} (retry) has no child`);
      }
      need(r, 'attempts', node, 'retry.attempts');
      need(r, 'delay', node, 'retry.delay');
      need(r, 'backoff', node, 'retry.backoff');
      if (hasOwn(r, 'maxDelay') && Boolean(r.maxDelay)) {
        need(r, 'maxDelay', node, 'retry.maxDelay');
      }
      break;
    }

    case 'schedule': {
      const s = need(t, 'schedule', node);
      if (!childs[0]) {
        throw new Error(`Step ${node.indexKey} (schedule) has no child`);
      }
      need(s, 'cron', node, 'schedule.cron');
      need(s, 'enabled', node, 'schedule.enabled');
      break;
    }

    case 'raise': {
      needDefined(t, 'raise', node);
      break;
    }

    case 'tryexcept': {
      need(ctx, 'try', node, 'try child');
      need(ctx, 'except', node, 'except child');
      break;
    }

    case 'call': {
      const hasLibExp = Boolean(t.libExp);
      const hasFrom = Boolean(t.from);
      const hasImport = Boolean(t.import);
      const hasNew = hasOwn(t, 'new') && t.new !== undefined;
      const protocol = ctx.lib?.atom?.protocol;
      if (
        protocol !== 'use:' &&
        protocol !== 'bin:' &&
        protocol !== 'api:' &&
        !ctx.isBinCall &&
        !ctx.isApiCall &&
        !hasFrom &&
        hasImport &&
        !hasLibExp &&
        !hasNew
      ) {
        need(t, 'call', node, 'call export name');
      }
      break;
    }
  }
}

export function buildFlowProgramIR({ root, atom, runtime, appSplit = null }) {
  const flows = (root.childs || []).map((f) => f.indexKey);
  const nodes = {};

  for (const [key, node] of Object.entries(root.context?.index || {})) {
    if (node.virtual) continue;
    if (node.type === 'workflow' || node.type === 'subworkflow') {
      nodes[key] = serializeFlowNode(node);
    } else {
      validateRequiredStepFields(node);
      nodes[key] = serializeStepNode(node);
    }
  }

  const libs = (root.context?.libs || []).map(serializeLibRef);

  return structuredClone({
    version: 1,
    project: omitUndefined({
      name: atom?.doc?.name ?? null,
      bundleName: atom?.doc?.bundleName ?? null,
      runtime: runtime ?? atom?.doc?.features?.runtime?.type ?? null,
    }),
    flows,
    ...(appSplit?.enabled === true ? {
      app: {
        pageFlows: appSplit.pageFlowKeys,
        programFlows: appSplit.programFlowKeys,
        apiFlows: appSplit.apiFlows,
      },
    } : {}),
    libs,
    nodes,
  });
}
