/**
 * Closed, pure, non-mutating CLI view shared by Bun and Rust CLI/play templates.
 */
import { assertValidCliServes } from '../cli-serves.js';
import { buildProjectView } from './project.js';

export function buildCliView(atom, opts = {}) {
  const project = opts.projectView || buildProjectView(atom, opts);
  const doc = atom?.doc || {};
  const features = doc.features || {};
  const cli = features.cli || {};
  const receiveAsk = features.receive_ask_enabled === true;
  const mcpSdk2 = cli.mcp?.enabled === true && cli.mcp?.sdk === 2;
  const a2aEnabled = cli.a2a?.enabled === true;
  const httpEnabled = cli.http?.enabled === true;
  const webhookEnabled = cli.webhook?.enabled === true;
  const websocketEnabled = cli.websocket?.enabled === true;
  const pipelineEnabled = cli.pipeline?.enabled === true;
  const mcpEnabled = cli.mcp?.enabled === true;
  const jsonDepthGuard = httpEnabled || webhookEnabled || websocketEnabled || mcpSdk2 || a2aEnabled;
  const rawMcpPath = String(cli.mcp?.path || 'mcp').replace(/^\/+/, '');
  const rawHttpPath = String(cli.http?.path || doc.name || '').replace(/^\/+/, '');
  let serves = null;
  if (cli.serves !== undefined && cli.serves !== null) {
    assertValidCliServes(cli.serves);
    serves = {
      portEnv: cli.serves.port_env ?? null,
      hostEnv: cli.serves.host_env ?? null,
      port: cli.port ?? null,
      host: cli.host ?? null,
    };
  }
  const availableModes = cli.available_modes ?? [];
  const serverModes = cli.server_modes ?? [];
  return {
    isFlow: project.isFlow,
    runtime: project.runtime,
    enabled: project.cliEnabled,
    outputFile: cli.output?.file ?? '',
    availableModes,
    serverModes,
    anyServerEnabled: httpEnabled || webhookEnabled || websocketEnabled || mcpEnabled || a2aEnabled,
    httpEnabled,
    httpPath: `/${rawHttpPath}`,
    webhookEnabled,
    websocketEnabled,
    pipelineEnabled,
    a2aEnabled,
    mcpEnabled,
    mcpSdk2,
    mcpBasePath: rawMcpPath || 'mcp',
    serves,
    host: cli.host ?? null,
    port: cli.port ?? null,
    cliExtend: cli.extend === true,
    receiveAsk,
    elicitAsk: receiveAsk && (mcpSdk2 || a2aEnabled),
    jsonDepthGuard,
    parallelEnabled: features.parallel_enabled === true,
    secretsEnabled: project.secretsEnabled,
    fargs: project.fargs,
    printRunners: features.print_runners === true,
    defaultEntryFile: project.cliDefaultEntryFile,
    mainDefaultEntryFile: project.mainDefaultEntryFile,
    entryFile: features.cli_default_entry_file || features.main_default_entry_file || project.mainDefaultEntryFile,
    // Guaranteed array by runtimes/bun/js-frontend-hooks.js:180.
    offeredEntries: features.offered_entries ?? [],
    a2a: {
      path: cli.a2a?.path || 'a2a',
      skills: features.a2a_skills ?? [],
      agent: features.a2a_agent ?? null,
      quietFlows: features.a2a_quiet_flows ?? [],
      url: cli.a2a?.url || null,
      name: cli.a2a?.name || doc.title || doc.name || null,
      description: cli.a2a?.description || features.a2a_agent?.description || doc.description || '',
      provider: cli.a2a?.provider || null,
      hosts: cli.a2a?.hosts || null,
      origins: cli.a2a?.origins || null,
    },
    cliHasEntry: features.cli_has_entry === true,
  };
}
