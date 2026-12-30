import { formatByteSize } from '../../../common/cli-serves.js';
import { buildAvailableModes, buildModeOwnOpts } from '../../../common/cli-own-opts.js';
import { buildCliHelpOptionLines } from '../../../common/cli-help.js';
import { resolvePrintSteps } from '../../../common/print-steps.js';
import PROCESS_SPEC from '../../../common/process-spec.json' with { type: 'json' };
import { decide } from '../../../schema/decide.js';
import { buildRustMcpSchemaViews, buildRustSchemaView } from '../schema-view.js';

/**
 * Pure derived template-view flags and render-context builder for the Rust runtime (#356 Step 2).
 *
 * Kept as a single source of truth shared by `init-features.js`, `init-dependencies.js`, and all
 * Rust template render sites so Cargo dependencies and Nunjucks template guards can never drift,
 * and `atom.doc.features.rust` (serialized into `.workspace/fnode.yml` / `.workspace/fnet.yml`)
 * is never mutated with view-only flags.
 */

/**
 * Resolve the input schema validation decision for a Rust project without mutating `atom`.
 */
export function resolveRustSchemaDecision(atom) {
  const base = atom?.doc?.features?.rust || {};
  if (!base.validateInput) {
    return { mode: 'none', reasons: [] };
  }
  const schema = atom?.doc?.input;
  const isValidSchema =
    typeof schema === 'boolean' ||
    (schema !== null && typeof schema === 'object' && !Array.isArray(schema));
  if (!isValidSchema) {
    throw new Error(
      `Cannot decide input schema validator for Rust: expected atom.doc.input to be an object or boolean, got ${Array.isArray(schema) ? 'array' : (schema === null ? 'null' : typeof schema)}.`
    );
  }
  const mcpChecksInput = Boolean(
    base.mcpEnabled &&
    !(Array.isArray(base.mcpFlowTools) && base.mcpFlowTools.length > 0)
  );
  const decision = decide({ schema, runtime: 'rust', mcpChecksInput });
  if (decision.mode !== 'own') {
    throw new Error(decision.errorMessage || decision.reasons.join('; '));
  }
  return decision;
}

/**
 * Computes derived Rust view flags from `features.rust` (and optional `mcp_project_resources`).
 * All values are pure data (booleans and mode-name strings — never Rust code fragments).
 */
export function rustViewFlags(base = {}, mcpProjectResources = [], opts = {}) {
  const resources = Array.isArray(mcpProjectResources) ? mcpProjectResources : [];
  const anyServerEnabled = Boolean(
    base.httpServerEnabled ||
    base.httpEnabled ||
    base.webhookEnabled ||
    base.websocketEnabled ||
    base.mcpEnabled ||
    base.a2aEnabled ||
    base.appEnabled
  );

  const pipelineEnabled = base.pipelineDisabled !== true;
  // Exact Rust `--cli-mode` help/error order: default, [http], [pipeline], [webhook], [websocket], [mcp], [a2a], [app], call
  const availableModes = buildAvailableModes({
    httpEnabled: base.httpEnabled,
    pipelineEnabled,
    webhookEnabled: base.webhookEnabled,
    websocketEnabled: base.websocketEnabled,
    mcpEnabled: base.mcpEnabled,
    a2aEnabled: base.a2aEnabled,
    appEnabled: Boolean(base.appEnabled),
  });
  const modeOwnOpts = buildModeOwnOpts({
    anyServerEnabled,
    mcpEnabled: base.mcpEnabled,
    a2aEnabled: base.a2aEnabled,
    appEnabled: Boolean(base.appEnabled),
    webhookEnabled: base.webhookEnabled,
    websocketEnabled: base.websocketEnabled,
    pipelineEnabled,
  });

  // Pure mode names that accept `--cli-port` / `--cli-host`
  // (rendered into Rust conditions in cli/core/args/parse-cli, cli/core/help, and cli/core/main-*)
  const serverModes = [];
  if (base.httpEnabled) serverModes.push('http');
  if (base.webhookEnabled) serverModes.push('webhook');
  if (base.websocketEnabled) serverModes.push('websocket');
  if (base.mcpEnabled) serverModes.push('mcp');
  if (base.a2aEnabled) serverModes.push('a2a');
  if (base.appEnabled) serverModes.push('app');

  const mcpHasFlowTools = Array.isArray(base.mcpFlowTools) && base.mcpFlowTools.length > 0;
  const mcpHasFlowResources = Array.isArray(base.mcpFlowResources) && base.mcpFlowResources.length > 0;
  const mcpHasFlowPrompts = Array.isArray(base.mcpFlowPrompts) && base.mcpFlowPrompts.length > 0;
  const mcpHasResourceTemplates = Boolean(mcpHasFlowResources && base.mcpFlowResources.some((r) => r.isTemplate));
  const mcpHasResourceLists = Boolean(mcpHasFlowResources && base.mcpFlowResources.some((r) => Boolean(r.listFlowNameLiteral)));
  const mcpHasToolChanges = Boolean(
    mcpHasFlowTools && base.mcpFlowTools.some((t) => Array.isArray(t.changes) && t.changes.length > 0)
  );
  const mcpHasCompletions = Boolean(
    base.mcpCompletions &&
    ((base.mcpCompletions.resources?.length || 0) > 0 || (base.mcpCompletions.prompts?.length || 0) > 0)
  );
  const flowNeedsReceiveAsk = Boolean(base.flowNeedsReceiveAsk);
  const flowNeedsPromptStep = Boolean(base.flowNeedsPromptStep);
  const flowNeedsPromptWidgets = Boolean(flowNeedsPromptStep || flowNeedsReceiveAsk);
  const flowNeedsPromptSecret = Boolean(base.flowNeedsPromptSecret);
  const mcpNeedsElicitation = Boolean(base.mcpEnabled && flowNeedsPromptWidgets);
  const mcpNeedsReceiveAsk = Boolean(mcpNeedsElicitation && flowNeedsReceiveAsk);
  const mcpNeedsValidation = Boolean(
    base.mcpEnabled &&
    (base.mcpToolHasInputSchema || base.mcpToolOutputSchemaJson || base.mcpFlowTools || mcpNeedsElicitation)
  );
  const inputSchemaMode = base.validateInput ? (opts.schemaMode || 'own') : 'none';
  const inputUsesOwn = inputSchemaMode === 'own';
  const needsSchemaValidator = Boolean(inputUsesOwn);
  const mcpHasProjectResources = resources.length > 0;
  const mcpHasResources = Boolean(mcpHasProjectResources || mcpHasFlowResources);
  const mcpEnableResourcesCap = Boolean(mcpHasResources || base.mcpSubscriptions);
  const mcpNeedsUriTemplate = Boolean(mcpHasResourceTemplates || mcpHasToolChanges);
  const needsRegexCrate = Boolean(mcpNeedsUriTemplate || mcpNeedsElicitation || opts.schemaNeedsRegex);
  const needsCallFlow = Boolean(mcpHasFlowTools || mcpHasFlowResources || mcpHasFlowPrompts || mcpHasCompletions);
  const mcpNeedsFlowInvoke = Boolean(
    mcpHasCompletions ||
    mcpHasResourceLists ||
    (!mcpNeedsElicitation && (mcpHasFlowResources || mcpHasFlowPrompts))
  );
  const mcpElicitHasFlowTargets = Boolean(mcpNeedsElicitation && (mcpHasFlowResources || mcpHasFlowPrompts));
  const mcpUpdatesHasEvery = Boolean(
    base.mcpUpdates && mcpHasFlowResources && base.mcpFlowResources.some((r) => r.updatesEveryMs !== undefined)
  );
  const mcpUpdatesHasWatch = Boolean(
    base.mcpUpdates && mcpHasFlowResources && base.mcpFlowResources.some((r) => Array.isArray(r.updatesWatchLiterals) && r.updatesWatchLiterals.length > 0)
  );
  const mcpHasUpdates = Boolean(mcpUpdatesHasEvery || mcpUpdatesHasWatch);
  const mcpHasInputResource = mcpHasProjectResources && resources.some((r) => r.kind === 'input');
  const mcpToolHasMeta = Boolean(
    base.mcpToolTitleLiteral || base.mcpToolOutputSchemaJson || base.mcpToolAnnotationsJson
  );

  // First active server mode site that emits shared server helpers (write_server_log_line,
  // invoke_server_core, bind_dual_stack, bind_http_listener) while preserving exact output order.
  // Intentionally mirrors cli.rs.njk's `rust.httpServerEnabled` guard so the two stay coupled.
  const serverHelpersSite = base.httpServerEnabled
    ? 'http'
    : base.websocketEnabled
      ? 'websocket'
      : base.mcpEnabled
        ? 'mcp'
        : base.a2aEnabled
          ? 'a2a'
          : base.appEnabled
            ? 'app'
            : null;
  const jsonDepthSite = base.a2aEnabled ? 'a2a' : base.appEnabled ? 'app' : null;
  const needsInvokeServerCore = Boolean(
    base.httpServerEnabled ||
    base.websocketEnabled ||
    (base.mcpEnabled && (base.mcpHttpEndpointEnabled || base.mcpWsEndpointEnabled))
  );

  const shellNeedsJson = Boolean(base.flowNeedsShell && base.flowNeedsShellJson);
  const shellNeedsTxt = Boolean(base.flowNeedsShell && base.flowNeedsShellTxt);
  const shellNeedsEncode = Boolean(base.flowNeedsShell && base.flowNeedsShellEncode);
  const shellNeedsSha256 = Boolean(base.flowNeedsShell && base.flowNeedsShellSha256);
  const shellNeedsMd5 = Boolean(base.flowNeedsShell && base.flowNeedsShellMd5);
  const shellNeedsHash = Boolean(shellNeedsSha256 || shellNeedsMd5);
  const shellNeedsTime = Boolean(base.flowNeedsShell && base.flowNeedsShellTime);
  const shellNeedsAssert = Boolean(base.flowNeedsShell && base.flowNeedsShellAssert);
  const shellNeedsEnv = Boolean(base.flowNeedsShell && base.flowNeedsShellEnv);
  const shellNeedsFile = Boolean(base.flowNeedsShell && base.flowNeedsShellFile);
  const shellNeedsHttp = Boolean(base.flowNeedsShell && base.flowNeedsShellHttp);
  const shellNeedsRegress = Boolean(base.flowNeedsShell && base.flowNeedsShellRegress);
  const needsRegressCrate = Boolean(shellNeedsRegress || opts.schemaNeedsRegress);
  const shellNeedsPrompt = Boolean(base.flowNeedsShell && base.flowNeedsShellPrompt);
  const shellNeedsPause = Boolean(base.flowNeedsShell && base.flowNeedsShellPause);
  const flowNeedsPromptReplay = Boolean(flowNeedsPromptWidgets && (base.a2aEnabled || mcpNeedsElicitation));
  const flowNeedsPromptStepReplay = Boolean(flowNeedsPromptStep && flowNeedsPromptReplay);
  // Matches init-dependencies.js: webhook and mcpNeedsElicitation pin sha2@0.10, so call: bin: aliases sha2@0.11 as sha2_callbin.
  const callBinSha2Crate = (base.webhookEnabled || mcpNeedsElicitation) ? 'sha2_callbin' : 'sha2';
  const flowNeedsPrompt = Boolean(shellNeedsPrompt || shellNeedsPause || flowNeedsPromptWidgets);
  const flowNeedsCrossterm = Boolean(shellNeedsPrompt || flowNeedsPromptWidgets);
  const needsRedaction = Boolean(base.secretsEnabled || flowNeedsPromptSecret || base.mcpEnabled);
  const needsPanicHook = Boolean(needsRedaction || flowNeedsCrossterm);
  const shellNeedsProcs = Boolean(
    shellNeedsJson || shellNeedsTxt || shellNeedsEncode || shellNeedsHash ||
    shellNeedsTime || shellNeedsAssert || shellNeedsEnv || shellNeedsFile || shellNeedsHttp
  );
  const flowNeedsSha2 = Boolean(base.flowNeedsCallBin || shellNeedsSha256);
  const flowNeedsParallelCancel = Boolean(base.flowNeedsParallelCancel);
  const flowNeedsCancel = Boolean(
    base.flowNeedsProcess ||
    base.flowNeedsSchedule ||
    flowNeedsPromptWidgets ||
    base.a2aEnabled ||
    base.appEnabled ||
    flowNeedsParallelCancel ||
    (base.mcpEnabled && base.flowNeedsUnorderedParallel)
  );
  const flowNeedsJiff = Boolean(shellNeedsTime || base.flowNeedsSchedule);

  return {
    anyServerEnabled,
    pipelineEnabled,
    availableModes,
    modeOwnOpts,
    serverModes,
    cliMaxBodyHelp: typeof base.cliMaxBody === 'number' ? formatByteSize(base.cliMaxBody) : null,
    mcpNeedsValidation,
    inputSchemaMode,
    needsSchemaValidator,
    needsRegexCrate,
    needsRegressCrate,
    mcpProjectResources: resources,
    mcpHasProjectResources,
    mcpHasFlowResources,
    mcpHasFlowPrompts,
    mcpHasResourceTemplates,
    mcpHasResourceLists,
    mcpHasToolChanges,
    mcpHasCompletions,
    mcpHasResources,
    mcpEnableResourcesCap,
    mcpNeedsUriTemplate,
    needsCallFlow,
    mcpNeedsFlowInvoke,
    mcpUpdatesHasEvery,
    mcpUpdatesHasWatch,
    mcpHasUpdates,
    mcpHasInputResource,
    mcpToolHasMeta,
    serverHelpersSite,
    jsonDepthSite,
    needsInvokeServerCore,
    callBinSha2Crate,
    flowNeedsSha2,
    flowNeedsCancel,
    flowNeedsParallelCancel,
    flowNeedsJiff,
    shellNeedsJson,
    shellNeedsTxt,
    shellNeedsEncode,
    shellNeedsSha256,
    shellNeedsMd5,
    shellNeedsHash,
    shellNeedsTime,
    shellNeedsAssert,
    shellNeedsEnv,
    shellNeedsFile,
    shellNeedsHttp,
    shellNeedsRegress,
    shellNeedsPrompt,
    shellNeedsPause,
    flowNeedsReceiveAsk,
    flowNeedsPromptStep,
    flowNeedsPromptWidgets,
    flowNeedsPromptSecret,
    mcpNeedsElicitation,
    mcpNeedsReceiveAsk,
    mcpElicitHasFlowTargets,
    flowNeedsPromptReplay,
    flowNeedsPromptStepReplay,
    flowNeedsPrompt,
    flowNeedsCrossterm,
    needsRedaction,
    needsPanicHook,
    shellNeedsProcs,
    hasCliFlow: Boolean(base.hasCliFlow),
  };
}

/**
 * Builds the Nunjucks render context `{ atom, rust, ...extra }` for Rust templates without
 * mutating `atom.doc.features.rust`.
 */
export function buildRustTemplateContext(atom, extra = {}) {
  const base = atom?.doc?.features?.rust || {};
  const decision = resolveRustSchemaDecision(atom);
  const schemaView = buildRustSchemaView({
    schema: decision.mode === 'own' ? atom?.doc?.input : null,
    decision,
  });
  const mcpSchemaView = buildRustMcpSchemaViews(base);
  const flags = rustViewFlags(base, atom?.doc?.features?.mcp_project_resources, {
    schemaMode: decision.mode,
    schemaNeedsRegex: Boolean(schemaView.own?.needsRegex || mcpSchemaView.needsRegex),
    schemaNeedsRegress: Boolean(schemaView.own?.needsRegress || mcpSchemaView.needsRegress),
  });
  const ps = resolvePrintSteps(atom?.doc?.features?.print_steps);
  const cliErrorFormat = base.cliErrorFormat || 'text';
  const cliErrorFormatHelp = cliErrorFormat === 'json' ? 'json (default) or text' : 'text (default) or json';
  const cliHelpOptionLines = buildCliHelpOptionLines({
    availableModes: flags.availableModes,
    cliErrorFormatHelp,
    httpEnabled: base.httpEnabled,
    webhookEnabled: base.webhookEnabled,
    websocketEnabled: base.websocketEnabled,
    mcpEnabled: base.mcpEnabled,
    a2aEnabled: base.a2aEnabled,
    appEnabled: base.appEnabled,
    anyServerEnabled: flags.anyServerEnabled,
    pipelineEnabled: flags.pipelineEnabled,
    cliPort: base.cliPort,
    cliHost: base.cliHost,
    cliMaxBodyHelp: flags.cliMaxBodyHelp,
    showJsonFlag: !base.disableJsonFlag,
    fargsEnabled: false,
  });
  return {
    atom,
    rust: {
      ...base,
      ...flags,
      cliEnabled: atom?.doc?.features?.cli?.enabled === true,
      cliTrim: atom?.doc?.features?.cli?.trim !== false,
      cliErrorFormat,
      cliErrorFormatHelp,
      cliHelpOptionLines,
      printSteps: ps.enabled,
      printStepsTimestamp: ps.timestamp,
      processSpec: PROCESS_SPEC,
    },
    schemaView,
    mcpSchemaView,
    ...extra,
  };
}
