/**
 * Closed, pure, non-mutating MCP view shared by Bun and Rust MCP templates.
 */
export function buildMcpView(atom, { kind = 'node', runtime = 'bun' } = {}) {
  const doc = atom?.doc || {};
  const features = doc.features || {};
  const mcp = features.cli?.mcp || {};
  const rawBase = String(mcp.path || 'mcp').replace(/^\/+/, '');
  // Guaranteed arrays by flow-frontend/triggers.js:247 and api/project-resources/index.js:32,61,89,105.
  const tools = Array.isArray(features.mcp_tools) ? features.mcp_tools : [];
  const projectResources = Array.isArray(features.mcp_project_resources) ? features.mcp_project_resources : [];
  const flowResources = Array.isArray(features.mcp_flow_resources) ? features.mcp_flow_resources : [];
  const flowPrompts = Array.isArray(features.mcp_flow_prompts) ? features.mcp_flow_prompts : [];
  const tool = mcp.tool ?? null;
  const subscriptions = Boolean(features.mcp_subscriptions);
  const updates = features.mcp_updates && typeof features.mcp_updates === 'object' ? features.mcp_updates : null;
  // Guaranteed object by flow-frontend/triggers.js:459.
  const completions = features.mcp_completions && typeof features.mcp_completions === 'object' ? features.mcp_completions : null;
  const hasProjectResources = projectResources.length > 0;
  const hasFlowResources = flowResources.length > 0;
  const hasFlowPrompts = flowPrompts.length > 0;
  const hasFlowTools = tools.length > 0;
  const hasResources = hasProjectResources || hasFlowResources;
  const hasToolChanges = tools.some((t) => Array.isArray(t?.changes) && t.changes.length > 0);
  const updatesHasEvery = Boolean(updates?.hasEvery);
  const updatesHasWatch = Boolean(updates?.hasWatch);
  const hasUpdates = Boolean(updates && (updatesHasEvery || updatesHasWatch));
  const hasCompletions = Boolean(
    completions && (
      (Array.isArray(completions.resources) && completions.resources.length > 0) ||
      (Array.isArray(completions.prompts) && completions.prompts.length > 0)
    )
  );
  return {
    isFlow: kind === 'flow',
    runtime: runtime === 'rust' ? 'rust' : 'bun',
    enabled: mcp.enabled === true,
    sdk: mcp.sdk ?? 0,
    httpEnabled: mcp.http === true,
    wsEnabled: mcp.ws === true,
    basePath: rawBase || 'mcp',
    sessionIdleMs: mcp.session_idle_ms ?? null,
    tool,
    tools,
    hasFlowTools,
    projectResources,
    hasProjectResources,
    flowResources,
    hasFlowResources,
    flowPrompts,
    hasFlowPrompts,
    hasResources,
    hasResourceTemplates: flowResources.some((r) => Boolean(r?.isTemplate)),
    hasResourceLists: flowResources.some((r) => Boolean(r?.listFlowName)),
    hasToolChanges,
    enableResourcesCap: hasResources || Boolean(mcp.resources),
    subscriptions,
    updates,
    updatesHasEvery,
    updatesHasWatch,
    hasUpdates,
    completions,
    hasCompletions,
    needsValidation: Boolean(doc.input || tools.some((t) => Boolean(t?.input))),
    needsUriTemplate: flowResources.some((r) => Boolean(r?.isTemplate)),
    needsCallFlow: kind === 'flow' && (hasFlowTools || hasFlowResources || hasFlowPrompts || hasCompletions),
    needsFlowInvoke: kind === 'flow' && (hasFlowResources || hasFlowPrompts || hasCompletions),
    toolHasMeta: Boolean(tool && (tool.title || tool.output || tool.annotations)),
    hasInputResource: projectResources.some((r) => r === 'input' || r?.id === 'input'),
  };
}
