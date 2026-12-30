/**
 * Closed capability table and pure view-model builder for Bun flow block templates
 * (`template/fnet/bun/src/default/{blocks,macros,types/block.js.njk}`, fnetai/cli#536).
 *
 * Mirrors `src/builder/runtimes/rust/flow-views.js`:
 * - Every step kind is declared in `STEP_CAPABILITIES` (7 groups across 21 kinds).
 * - Wait/handoff decisions, library import classification, and child partitions live here
 *   instead of `{% set %}` flags inside templates.
 * - No defaults are duplicated here: block builders (`block/http`, `block/retry`,
 *   `block/schedule`, `block/parallel`, `block/pipeline`) own all defaults.
 * - Required fields use `need()` so missing values fail the build instead of becoming `null`
 *   (and rendering empty JS via `{{ null | safe }}`).
 * - Optional expressions carry explicit `has*` booleans so templates never pass `null` to
 *   `| safe` or compare `null !== undefined`.
 * - Each kind gets only its own `payload` keys (`library` is shared by `call`, `new`, `form`).
 * - Must run in `createBlockFromTemplate()` (after `atom.relativePath` is populated), never
 *   in `lower-ir.js`.
 */

import { markStrictArray } from '../../common/render-template.js';
import { need } from '../../flow-frontend/ir.js';

const hasOwn = (obj, key) => obj !== null && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);

const SIMPLE_CAP = Object.freeze({
  hasResult: false,
  assigns: true,
  signals: true,
  goesOn: true,
  waitForNext: false,
  answers: false,
  endsWithChildren: false,
  ownChildrenOnly: false,
  closesWayBack: true,
  template: 'simple',
});

const ACTION_CAP = Object.freeze({
  hasResult: true,
  assigns: true,
  signals: true,
  goesOn: true,
  waitForNext: false,
  answers: false,
  endsWithChildren: false,
  ownChildrenOnly: false,
  closesWayBack: true,
});

const CONTAINER_CAP = Object.freeze({
  hasResult: false,
  assigns: true,
  signals: true,
  goesOn: true,
  waitForNext: false,
  answers: false,
  endsWithChildren: false,
  ownChildrenOnly: true,
  closesWayBack: true,
});

/**
 * Closed table of all 21 Bun flow step kinds (7 groups).
 * Note: `goesOn` replaces the legacy `resolve` flag to avoid clashing with the generated
 * `resolve()` function name in block output.
 * `closesWayBack` is false only for `form` (screens manage their own back state) and
 * `schedule` (completes when scheduled, not when the task runs).
 */
export const STEP_CAPABILITIES = Object.freeze({
  // Group 1 — action blocks that produce a `result`
  call: Object.freeze({ ...ACTION_CAP, template: 'call' }),
  http: Object.freeze({ ...ACTION_CAP, template: 'http' }),
  new: Object.freeze({ ...ACTION_CAP, template: 'new' }),
  parallel: Object.freeze({ ...ACTION_CAP, template: 'parallel' }),
  pipeline: Object.freeze({ ...ACTION_CAP, template: 'pipeline' }),

  // Group 2 — plain blocks (`blocks/simple.js.njk`) and non-result containers
  assign: SIMPLE_CAP,
  modules: SIMPLE_CAP,
  next: SIMPLE_CAP,
  output: SIMPLE_CAP,
  return: SIMPLE_CAP,
  signal: SIMPLE_CAP,
  wait: SIMPLE_CAP,
  for: Object.freeze({ ...CONTAINER_CAP, template: 'for' }),
  switch: Object.freeze({ ...CONTAINER_CAP, template: 'switch' }),
  tryexcept: Object.freeze({ ...CONTAINER_CAP, template: 'tryexcept' }),

  // Group 3 — sequential child list (next is its first child)
  steps: Object.freeze({
    hasResult: false,
    assigns: true,
    signals: true,
    goesOn: true,
    waitForNext: false,
    answers: false,
    endsWithChildren: true,
    ownChildrenOnly: false,
    closesWayBack: true,
    template: 'steps',
  }),

  // Group 4 — wrappers (inner step assigns/signals)
  retry: Object.freeze({
    hasResult: false,
    assigns: false,
    signals: false,
    goesOn: true,
    waitForNext: false,
    answers: false,
    endsWithChildren: false,
    ownChildrenOnly: false,
    closesWayBack: true,
    template: 'retry',
  }),
  schedule: Object.freeze({
    hasResult: false,
    assigns: false,
    signals: false,
    goesOn: true,
    waitForNext: false,
    answers: false,
    endsWithChildren: false,
    ownChildrenOnly: false,
    closesWayBack: false,
    template: 'schedule',
  }),

  // Group 5 — interactive form (waits, answered; footer still emits before wait.done)
  form: Object.freeze({
    hasResult: false,
    assigns: true,
    signals: true,
    goesOn: false,
    waitForNext: true,
    answers: true,
    endsWithChildren: false,
    ownChildrenOnly: false,
    closesWayBack: false,
    template: 'form',
  }),

  // Group 6 — durable host wait
  receive: Object.freeze({
    hasResult: false,
    assigns: false,
    signals: false,
    goesOn: false,
    waitForNext: false,
    answers: false,
    endsWithChildren: false,
    ownChildrenOnly: false,
    closesWayBack: true,
    template: 'receive',
  }),

  // Group 7 — always fails (with wait: and a next, registers a wait and then fails)
  raise: Object.freeze({
    hasResult: false,
    assigns: false,
    signals: false,
    goesOn: false,
    waitForNext: false,
    answers: false,
    endsWithChildren: false,
    ownChildrenOnly: false,
    closesWayBack: true,
    template: 'raise',
  }),
});

export function getStepCapabilities(kind) {
  if (!Object.prototype.hasOwnProperty.call(STEP_CAPABILITIES, kind)) {
    throw new Error(`Unknown Bun flow step kind: '${String(kind)}'`);
  }
  return STEP_CAPABILITIES[kind];
}

function buildChildRef(child) {
  if (!child) return null;
  const t = child.context?.transform || {};
  return {
    indexKey: child.indexKey,
    codeKey: child.codeKey,
    name: child.name ?? null,
    dynamic: Boolean(child.definition?.dynamic),
    hasCondition: hasOwn(t, 'condition') && t.condition !== undefined && t.condition !== null && t.condition !== '',
    condition: hasOwn(t, 'condition') && t.condition !== undefined ? t.condition : null,
  };
}

function buildModuleRef(child) {
  const t = child.context?.transform || {};
  const hasExport = hasOwn(t, 'export') && Boolean(t.export);
  return {
    indexKey: child.indexKey,
    codeKey: child.codeKey,
    name: child.name,
    dynamic: Boolean(child.definition?.dynamic),
    hasExport,
    exportExpr: hasExport ? t.export : null,
  };
}

/**
 * Classifies how `block-library-header.js.njk` imports a library for `call`, `new`, or `form`.
 * Computes `importKind` and `defaultMode` once so inner macros never read `with context` flags
 * (protecting #148 `unwrap-default` and #157 `reads-part`).
 * Throws on missing or unknown library types (except `call: use:...` where `node.target`
 * holds the `use:` protocol and `ctx.lib` is intentionally absent after lowering).
 */
export function buildLibraryView(node, flowView) {
  const ctx = node.context || {};
  const t = ctx.transform || {};
  const lib = ctx.lib;
  const targetIsUse = node.type === 'call' && node.target?.atom?.protocol === 'use:';

  if (!lib) {
    if (targetIsUse) {
      return {
        type: 'inline-use',
        importKind: 'none',
        defaultMode: 'plain',
        protocol: 'use:',
        name: node.target.atom.name ?? null,
        atomId: null,
        relativePath: null,
        importName: null,
        libMember: null,
        indexKey: null,
        codeKey: null,
        isWorkflowSubtype: false,
        isUseProtocol: true,
      };
    }
    throw new Error(`Step ${node.indexKey} (${node.type}) has no resolved library.`);
  }

  if (lib.type === 'subworkflow') {
    if (node.type === 'form') {
      throw new Error(`Step ${node.indexKey} (form) cannot target subworkflow '${lib.indexKey}'.`);
    }
    return {
      type: 'subworkflow',
      importKind: 'subworkflow',
      defaultMode: 'plain',
      protocol: null,
      name: lib.name ?? null,
      atomId: null,
      relativePath: null,
      importName: null,
      libMember: null,
      indexKey: lib.indexKey,
      codeKey: lib.codeKey,
      isWorkflowSubtype: false,
      isUseProtocol: false,
    };
  }

  if (lib.type === 'atom') {
    const atom = lib.atom || {};
    const protocol = atom.protocol ?? null;
    const relativePath = atom.relativePath ?? null;
    const hasLibExp = Boolean(t.libExp);
    const libMember = t.libMember ?? null;
    const hasFrom = Boolean(t.from);
    const hasImport = Boolean(t.import);
    const hasNew = hasOwn(t, 'new') && t.new !== undefined;

    let defaultMode = 'plain';
    if (protocol === 'npm:' && hasLibExp && libMember) {
      defaultMode = 'reads-part';
    } else if (protocol === 'npm:' && !hasLibExp && flowView?.cjsCompat) {
      defaultMode = 'unwrap-default';
    }

    let importKind;
    let importName = null;
    if (protocol === 'use:') {
      importKind = 'use';
    } else if (protocol === 'bin:') {
      importKind = 'bin';
    } else if (protocol === 'api:') {
      importKind = 'api';
    } else {
      if (!relativePath) {
        throw new Error(`Step ${node.indexKey} (${node.type}) library '${atom.name}' has no relativePath.`);
      }
      if (hasFrom && hasImport) {
        if (t.import === 'default') {
          importKind = 'default';
        } else {
          importKind = 'named';
          importName = t.import;
        }
      } else if (hasImport) {
        if (hasLibExp || hasNew) {
          importKind = 'default';
        } else {
          importKind = 'named';
          importName = need(t, 'call', node, 'call export name');
        }
      } else {
        if (
          hasFrom &&
          node.type === 'call' &&
          !hasLibExp &&
          !hasNew &&
          typeof t.call === 'string' &&
          t.call.trim() &&
          !t.call.startsWith('use:')
        ) {
          console.warn(
            `Warning: Step ${node.indexKey} uses 'from: ${t.from}' with 'call: ${t.call}' without 'import:'. ` +
            `The name '${t.call}' is not used and the module's default export is called instead. ` +
            `Use 'import: ${t.from}' with 'call: ${t.call}' to call the named export.`
          );
        }
        importKind = 'default';
      }
    }

    return {
      type: 'atom',
      importKind,
      defaultMode,
      protocol,
      name: atom.name ?? null,
      atomId: atom.id ?? null,
      relativePath,
      importName,
      libMember,
      indexKey: null,
      codeKey: null,
      isWorkflowSubtype: atom.doc?.subtype === 'workflow',
      isUseProtocol: protocol === 'use:',
    };
  }

  throw new Error(`Step ${node.indexKey} (${node.type}) has unsupported library type '${String(lib.type)}'.`);
}

function buildWaitView(t, node, caps) {
  const ctx = node.context || {};
  const hasReturn = hasOwn(t, 'return') && Boolean(t.return);
  const hasNext = Boolean(ctx.next);
  const hasEndModifiers = Boolean(node.hasEndModifiers);
  const endIsPassed = Boolean(node.endIsPassed);
  const waitName = hasOwn(t, 'wait') && t.wait ? t.wait : null;

  // A step that contains steps (hasEndModifiers) waits at its end: its steps run, then its own
  // modifiers, then it holds what it hands on until the signal came. It hands something on when
  // it returns, when the way on from its steps passes its end (endIsPassed), or when it goes on
  // itself (an if no branch of which ran). Without one of these it has nothing to hold and does
  // not wait, as any step.
  const waitsOnSteps = Boolean(waitName && hasEndModifiers && caps.goesOn === true);
  // The wait of a step that contains steps holds what the step hands on, as the wait of any step
  // does: with nothing after it and no return, the step does not wait. Its wait begins with the
  // step, so a signal that came while its steps ran (including one that also released a step
  // inside that waited) counts.
  const waitsAtEnd = Boolean(
    waitsOnSteps && (hasReturn || endIsPassed || (hasNext && !caps.endsWithChildren))
  );
  // Any other step waits for a signal before it goes on or returns. A raise with wait: and a next
  // (or return) still registers a wait here and then fails; form always waits for its answer.
  const waits = Boolean(
    !waitsOnSteps && ((waitName && (hasNext || hasReturn)) || caps.waitForNext === true)
  );
  const handsOn = Boolean(caps.goesOn === true && hasEndModifiers && !hasReturn);

  return {
    wait: {
      name: waitName,
      waitsOnSteps,
      waitsAtEnd,
      waits,
    },
    handsOn,
  };
}

function buildPayload(kind, node, ctx, t, ownChildren, childs, { flowView, library } = {}) {
  switch (kind) {
    case 'call': {
      const hasArgs = hasOwn(t, 'args') && Boolean(t.args);
      const hasNew = hasOwn(t, 'new') && t.new !== undefined;
      const hasContext = hasOwn(t, 'context') && t.context !== undefined;
      const hasTimeout = hasOwn(t, 'timeout') && t.timeout !== undefined;
      const hasMaxBytes = hasOwn(t, 'maxBytes') && t.maxBytes !== undefined;
      const hasEnv = hasOwn(t, 'env') && t.env !== undefined;
      const hasCwd = hasOwn(t, 'cwd') && t.cwd !== undefined;
      const hasLibExp = hasOwn(t, 'libExp') && Boolean(t.libExp);
      const isBinCall = Boolean(ctx.isBinCall);
      const isApiCall = Boolean(ctx.isApiCall);
      const isShell = Boolean(ctx.isShell);
      const asks = Boolean(ctx.asks);
      const isPlainCall = Boolean(
        !isBinCall &&
        !isApiCall &&
        !isShell &&
        library?.type !== 'subworkflow' &&
        !library?.isWorkflowSubtype &&
        !asks
      );
      const forwardsModule = Boolean(flowView?.parallelEnabled && isPlainCall);
      const racesStop = Boolean(flowView?.parallelCancelEnabled && isPlainCall);
      const runQueueNames = [];
      if (asks) runQueueNames.push('raceSignal');
      if (forwardsModule) runQueueNames.push('forCaller');
      if (racesStop) runQueueNames.push('raceCall');
      const runQueueImports = runQueueNames.join(', ');
      return {
        isBinCall,
        isApiCall,
        apiFlow: ctx.apiFlow ?? null,
        apiStepLabel: ctx.apiStepLabel ?? node.name ?? node.indexKey,
        binName: ctx.binName ?? null,
        binStepLabel: ctx.binStepLabel ?? node.name ?? node.indexKey,
        binHasArgs: Boolean(ctx.binHasArgs),
        hasArgs,
        args: hasArgs ? t.args : null,
        hasNew,
        newTruthy: hasNew && Boolean(t.new),
        newExpr: hasNew ? t.new : null,
        hasContext,
        contextExpr: hasContext ? t.context : null,
        hasTimeout,
        timeout: hasTimeout ? t.timeout : null,
        hasMaxBytes,
        maxBytes: hasMaxBytes ? t.maxBytes : null,
        hasEnv,
        env: hasEnv ? t.env : null,
        hasCwd,
        cwd: hasCwd ? t.cwd : null,
        callExpr: hasOwn(t, 'call') && t.call !== undefined ? t.call : null,
        importExpr: hasOwn(t, 'import') && t.import !== undefined ? t.import : null,
        targetIsUseProtocol: Boolean(node.target?.atom?.protocol === 'use:'),
        asks,
        isShell,
        hasLibExp,
        libExp: hasLibExp ? t.libExp : null,
        libMember: t.libMember ?? null,
        runQueueImports,
        racesStop,
        forwardsModule,
      };
    }

    case 'new': {
      const hasNew = hasOwn(t, 'new') && t.new !== undefined;
      return {
        hasNew,
        newTruthy: hasNew && Boolean(t.new),
        newExpr: hasNew ? t.new : null,
        importExpr: hasOwn(t, 'import') && t.import !== undefined ? t.import : null,
      };
    }

    case 'form': {
      const hasProps = hasOwn(t, 'props') && Boolean(t.props);
      const screen = ctx.screen
        ? {
            own: Boolean(ctx.screen.own),
            kind: ctx.screen.kind ?? null,
            index: ctx.screen.index ?? 0,
            of: ctx.screen.of ?? 0,
          }
        : null;
      const transition = ctx.transition
        ? { value: ctx.transition.value }
        : null;
      return {
        hasProps,
        props: hasProps ? t.props : null,
        screen,
        transition,
        backFalse: t.back === false,
      };
    }

    case 'http': {
      const h = need(t, 'http', node);
      const hasBody = hasOwn(h, 'body') && h.body !== undefined;
      const hasParams = hasOwn(h, 'params') && Boolean(h.params);
      return {
        url: need(h, 'url', node, 'http.url'),
        method: need(h, 'method', node, 'http.method'),
        headers: need(h, 'headers', node, 'http.headers'),
        timeout: need(h, 'timeout', node, 'http.timeout'),
        hasBody,
        body: hasBody ? h.body : null,
        hasParams,
        params: hasParams ? h.params : null,
      };
    }

    case 'pipeline': {
      const dynamicError = ctx.pipelineDynamicError ?? null;
      const hasArgs = Boolean(ctx.pipelineHasArgs);
      const hasInput = Boolean(ctx.pipelineHasInput);
      const hasTimeout = hasOwn(t, 'timeout') && t.timeout !== undefined;
      const hasIsolate = hasOwn(t, 'isolate') && t.isolate !== undefined;
      const hasEnv = hasOwn(t, 'env') && t.env !== undefined;
      const hasCwd = hasOwn(t, 'cwd') && t.cwd !== undefined;
      return {
        dynamicError,
        binaryName: dynamicError ? null : need(ctx, 'binaryName', node),
        stepLabel: ctx.pipelineStepLabel ?? node.name ?? node.indexKey,
        format: dynamicError ? null : need(ctx, 'pipelineFormat', node),
        stderr: ctx.pipelineStderr ?? null,
        hasArgs,
        args: hasArgs ? t.args : null,
        hasInput,
        input: hasInput ? t.input : null,
        hasTimeout,
        timeout: hasTimeout ? t.timeout : null,
        hasIsolate,
        isolate: hasIsolate ? t.isolate : null,
        hasEnv,
        env: hasEnv ? t.env : null,
        hasCwd,
        cwd: hasCwd ? t.cwd : null,
      };
    }

    case 'for': {
      const f = need(t, 'for', node);
      return {
        as: need(f, 'as', node, 'for.as'),
        inExpr: need(f, 'in', node, 'for.in'),
      };
    }

    case 'parallel':
      return {
        strategy: need(t, 'strategy', node),
        unordered: t.unordered === true,
        cancel: t.cancel === true,
        children: markStrictArray(childs.map(buildChildRef)),
      };

    case 'retry': {
      const r = need(t, 'retry', node);
      const hasMaxDelay = hasOwn(r, 'maxDelay') && Boolean(r.maxDelay);
      const hasOnRetry = hasOwn(r, 'onRetry') && Boolean(r.onRetry);
      if (!childs[0]) {
        throw new Error(`Step ${node.indexKey} (retry) has no child`);
      }
      return {
        attempts: need(r, 'attempts', node, 'retry.attempts'),
        delay: need(r, 'delay', node, 'retry.delay'),
        backoff: need(r, 'backoff', node, 'retry.backoff'),
        hasMaxDelay,
        maxDelay: hasMaxDelay ? need(r, 'maxDelay', node, 'retry.maxDelay') : null,
        hasOnRetry,
        onRetry: hasOnRetry ? r.onRetry : null,
        child: buildChildRef(childs[0]),
      };
    }

    case 'schedule': {
      const s = need(t, 'schedule', node);
      if (!childs[0]) {
        throw new Error(`Step ${node.indexKey} (schedule) has no child`);
      }
      const hasTimezone = s.timezone !== null && s.timezone !== undefined;
      return {
        cron: need(s, 'cron', node, 'schedule.cron'),
        hasTimezone,
        timezone: hasTimezone ? s.timezone : null,
        enabled: need(s, 'enabled', node, 'schedule.enabled'),
        child: buildChildRef(childs[0]),
      };
    }

    case 'receive': {
      const hasFor = hasOwn(t, 'receiveFor') && Boolean(t.receiveFor);
      const hasUntil = hasOwn(t, 'receiveUntil') && Boolean(t.receiveUntil);
      const hasTell = hasOwn(t, 'receiveTell') && Boolean(t.receiveTell);
      const hasAsk = hasOwn(t, 'receiveAsk') && Boolean(t.receiveAsk);
      const hasAs = hasOwn(t, 'receiveAs') && Boolean(t.receiveAs);
      return {
        hasFor,
        forExpr: hasFor ? t.receiveFor : null,
        hasUntil,
        untilExpr: hasUntil ? t.receiveUntil : null,
        hasTell,
        tellExpr: hasTell ? t.receiveTell : null,
        hasAsk,
        askExpr: hasAsk ? t.receiveAsk : null,
        hasAs,
        asName: hasAs ? t.receiveAs : null,
      };
    }

    case 'raise':
      return {
        valueExpr: need(t, 'raise', node),
        written: Boolean(t.raiseWritten),
      };

    case 'tryexcept':
      return {
        tryChild: buildChildRef(need(ctx, 'try', node, 'try child')),
        exceptChild: buildChildRef(need(ctx, 'except', node, 'except child')),
      };

    case 'switch':
      return {
        branches: ownChildren,
      };

    default:
      return {};
  }
}

/**
 * Builds the closed, pure, `sealStrictViews`-ready `stepView` for a single Bun flow step.
 * Leaves `node` untouched.
 */
export function buildStepView(node, { flowView } = {}) {
  const kind = node.type;
  const caps = getStepCapabilities(kind);
  const ctx = node.context || {};
  const t = ctx.transform || {};
  const childs = Array.isArray(node.childs) ? node.childs : [];
  const modules = markStrictArray(childs.filter((c) => c.module === true).map(buildModuleRef));
  // The children that are the step's own (its try and except, its body, its branches): not its
  // modules, which block.header imports and block.definition sets up. A module among them was
  // imported a second time, or taken for the body or a branch, and the step could not be built
  // (fnetai/cli#160).
  const ownChildren = markStrictArray(childs.filter((c) => c.module !== true).map(buildChildRef));
  const { wait, handsOn } = buildWaitView(t, node, caps);

  const hasSleep = hasOwn(t, 'sleep') && Boolean(t.sleep);
  const hasPage = hasOwn(t, 'page') && Boolean(t.page);
  const hasPrint = hasOwn(t, 'print') && Boolean(t.print);
  const hasAssert = hasOwn(t, 'assert') && Boolean(t.assert);
  const hasReturn = hasOwn(t, 'return') && Boolean(t.return);
  const hasOutput = hasOwn(t, 'output') && Boolean(t.output);
  const hasSignal = hasOwn(t, 'signal') && Boolean(t.signal);

  const assignEntries = markStrictArray(
    Array.isArray(t.assign)
      ? t.assign.map((a) => ({ key: a.key, value: a.value }))
      : []
  );
  const resultEntries = markStrictArray(
    Array.isArray(t.result)
      ? t.result.map((a) => ({ key: a.key, value: a.value }))
      : []
  );

  const nextBlock = ctx.next
    ? {
        indexKey: ctx.next.indexKey,
        codeKey: ctx.next.codeKey,
        dynamic: Boolean(ctx.next.definition?.dynamic),
        ends: Array.isArray(ctx.ends) ? ctx.ends.map((s) => s.typeId) : [],
      }
    : null;

  const library = (kind === 'call' || kind === 'new' || kind === 'form')
    ? buildLibraryView(node, flowView)
    : null;

  const view = {
    kind,
    template: caps.template,
    indexKey: node.indexKey,
    codeKey: node.codeKey,
    typeId: node.typeId,
    parentTypeId: node.parent?.typeId ?? null,
    name: node.name ?? null,
    workflowName: node.workflow?.name ?? null,
    caps,
    isContainer:
      ['steps', 'for', 'switch', 'tryexcept', 'retry'].includes(kind) ||
      (kind === 'call' && library?.type === 'subworkflow'),
    hasEndModifiers: Boolean(node.hasEndModifiers),
    hasOwnEndWork: Boolean(
      hasReturn ||
      (caps.hasResult && resultEntries.length > 0) ||
      hasOutput ||
      (caps.assigns && assignEntries.length > 0) ||
      (caps.signals && hasSignal) ||
      hasPrint ||
      hasAssert ||
      wait.waits ||
      wait.waitsAtEnd
    ),
    endIsPassed: Boolean(node.endIsPassed),
    hasModules: Boolean(node.hasModules),
    definesAfterWait: Boolean(node.definesAfterWait),
    closesWayBack: Boolean(t.back === false && caps.closesWayBack && flowView?.backEnabled),
    guardsFormCancel: Boolean(flowView?.parallelCancelEnabled && kind === 'form'),
    debugger: Boolean(t.debugger),
    hasSleep,
    sleep: hasSleep ? t.sleep : null,
    hasPage,
    page: hasPage ? t.page : null,
    modules,
    ownChildren,
    wait,
    handsOn,
    after: {
      result: resultEntries,
      assign: assignEntries,
      hasSignal,
      signal: hasSignal ? t.signal : null,
      hasPrint,
      print: hasPrint ? t.print : null,
      hasAssert,
      assert: hasAssert ? t.assert : null,
      hasReturn,
      return: hasReturn ? t.return : null,
      hasOutput,
      output: hasOutput ? t.output : null,
    },
    nextBlock,
    payload: buildPayload(kind, node, ctx, t, ownChildren, childs, { flowView, library }),
  };

  if (library) {
    view.library = library;
  }

  return view;
}
