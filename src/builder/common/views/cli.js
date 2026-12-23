/**
 * Closed, pure, non-mutating CLI view shared by Bun and Rust CLI/play templates.
 */
import { assertValidCliServes } from '../cli-serves.js';

export function buildCliView(atom, { kind = 'node', runtime = 'bun' } = {}) {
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
  const fargsRaw = cli.fargs && typeof cli.fargs === 'object' ? cli.fargs : null;
  const fargs = {
    enabled: Boolean(fargsRaw && fargsRaw.enabled !== false),
    default: fargsRaw?.default ?? null,
    tags: Array.isArray(fargsRaw?.tags) ? [...fargsRaw.tags] : [],
  };
  const availableModes = Array.isArray(cli.available_modes) ? [...cli.available_modes] : [];
  const serverModes = Array.isArray(cli.server_modes) ? [...cli.server_modes] : [];
  return {
    isFlow: kind === 'flow',
    runtime: runtime === 'rust' ? 'rust' : 'bun',
    enabled: cli.enabled === true,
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
    secretsEnabled: features.secrets_enabled === true,
    fargs,
    printRunners: features.print_runners === true,
    defaultEntryFile: features.cli_default_entry_file ?? 'index.js',
    mainDefaultEntryFile: features.main_default_entry_file ?? 'index.js',
    cliHasEntry: features.cli_has_entry === true,
  };
}
