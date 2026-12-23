/**
 * Closed, pure, non-mutating MCP view for Bun CLI MCP v1 and v2 templates.
 */
export function buildMcpView(atom, { kind = 'node' } = {}) {
  const isFlow = kind === 'flow';
  const doc = atom?.doc || {};
  const features = doc.features || {};
  const mcp = features.cli?.mcp || {};
  const rawBase = String(mcp.path || 'mcp').replace(/^\/+/, '');
  const rawTool = mcp.tool || {};

  // Producer-guaranteed arrays/objects:
  // - mcp_tools: flow-frontend/triggers.js:247
  // - mcp_resources: flow-frontend/triggers.js:410
  // - mcp_prompts: flow-frontend/triggers.js:636
  // - mcp_project_resources: api/project-resources/index.js:32,61,89,105
  // - mcp_completions: flow-frontend/triggers.js:459
  // - mcp_updates (boolean): flow-frontend/triggers.js:523
  // - mcp_subscriptions (boolean): flow-frontend/triggers.js:524
  const tools = isFlow && Array.isArray(features.mcp_tools) ? features.mcp_tools : [];
  const resources = isFlow && Array.isArray(features.mcp_resources) ? features.mcp_resources : [];
  const prompts = isFlow && Array.isArray(features.mcp_prompts) ? features.mcp_prompts : [];
  const projectResources = Array.isArray(features.mcp_project_resources) ? features.mcp_project_resources : [];
  const completions = isFlow && features.mcp_completions && typeof features.mcp_completions === 'object'
    ? features.mcp_completions
    : null;
  const hasCompletions = Boolean(
    completions &&
    ((completions.prompts?.length ?? 0) > 0 || (completions.resources?.length ?? 0) > 0)
  );

  return {
    enabled: mcp.enabled === true,
    sdk: mcp.sdk ?? 0,
    httpEnabled: mcp.http === true,
    httpRaw: mcp.http || false,
    wsEnabled: mcp.ws === true,
    wsRaw: mcp.ws || false,
    basePath: rawBase || 'mcp',
    serverName: mcp.name || doc.name || '',
    serverVersion: doc.version || '0.0.1',
    hosts: mcp.hosts || null,
    origins: mcp.origins || null,
    sessionIdle: mcp.session_idle || 1800,
    projectTool: {
      name: rawTool?.name || doc.name || '',
      title: rawTool?.title ?? null,
      description: rawTool?.description || doc.description || '',
      output: rawTool?.output ?? null,
      hasOutput: Boolean(rawTool?.output),
      annotations: rawTool?.annotations ?? null,
    },
    tools,
    hasFlowTools: tools.length > 0,
    resources,
    hasResources: resources.length > 0,
    hasResourceTemplates: resources.some((r) => Boolean(r?.template)),
    hasResourceLists: resources.some((r) => Boolean(r?.list || r?.listModule)),
    prompts,
    hasPrompts: prompts.length > 0,
    projectResources,
    hasProjectResources: projectResources.length > 0,
    hasInputResource: projectResources.some((r) => r?.kind === 'input'),
    subscriptions: isFlow && Boolean(features.mcp_subscriptions),
    updates: isFlow && Boolean(features.mcp_updates),
    completions,
    hasCompletions,
  };
}
