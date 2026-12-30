/**
 * Closed, pure, non-mutating CLI view shared by Bun and Rust CLI/play templates.
 */
import { assertValidCliServes, cliServesEnvNames } from '../cli-serves.js';
import { normalizeCliErrorFormat } from '../cli-error-format.js';
import { buildProjectView } from './project.js';

export function buildCliView(atom, opts = {}) {
  const project = opts.projectView || buildProjectView(atom, opts);
  const doc = atom?.doc || {};
  const features = doc.features || {};
  const cli = features.cli || {};
  const receiveAsk = features.receive_ask_enabled === true;
  const mcpSdk2 = cli.mcp?.enabled === true && cli.mcp?.sdk === 2;
  const rawA2aEnabled = cli.a2a?.enabled === true;
  const a2aEnabled = project.isFlow && rawA2aEnabled;
  const appEnabled = project.isFlow && cli.app?.enabled === true;
  const httpEnabled = cli.http?.enabled === true;
  const webhookEnabled = cli.webhook?.enabled === true;
  const websocketEnabled = cli.websocket?.enabled === true;
  const pipelineEnabled = cli.pipeline?.enabled === true;
  const mcpEnabled = cli.mcp?.enabled === true;
  const anyServerEnabled = Boolean(httpEnabled || webhookEnabled || websocketEnabled || mcpEnabled || a2aEnabled || appEnabled);
  // Keep jsonDepthGuard on the raw flag so Bun node with cli.a2a.enabled: true stays byte-identical.
  const jsonDepthGuard = httpEnabled || webhookEnabled || websocketEnabled || mcpSdk2 || rawA2aEnabled || appEnabled;
  const rawAppOrigins = cli.app?.origin;
  const appOrigins = Array.isArray(rawAppOrigins)
    ? rawAppOrigins
    : typeof rawAppOrigins === 'string' && rawAppOrigins.trim()
      ? [rawAppOrigins.trim()]
      : [];
  const appEnv = cliServesEnvNames(cli.bin || doc.name || '');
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
  const errorFormat = normalizeCliErrorFormat(cli);
  const validateInput = Boolean(
    doc.input &&
    typeof doc.input === 'object' &&
    !Array.isArray(doc.input) &&
    features.runtime?.validate_input !== false
  );
  return {
    enabled: project.cliEnabled,
    isFlow: project.isFlow,
    validateInput,
    httpEnabled,
    httpPath: `/${rawHttpPath}`,
    webhookEnabled,
    websocketEnabled,
    pipelineEnabled,
    a2aEnabled,
    appEnabled,
    mcpEnabled,
    mcpSdk2,
    mcpBasePath: rawMcpPath || 'mcp',
    anyServerEnabled,
    maxBody: cli.max_body ?? null,
    errorFormat,
    serves,
    cliExtend: cli.extend === true,
    receiveAsk,
    elicitAsk: receiveAsk && (mcpSdk2 || a2aEnabled),
    elicitRedaction: Boolean(mcpSdk2 || (project.secretsEnabled && a2aEnabled)),
    needsRedaction: project.needsRedaction,
    jsonDepthGuard,
    parallelEnabled: features.parallel_enabled === true,
    secretsEnabled: project.secretsEnabled,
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
    app: {
      flows: features.app_api_flows ?? [],
      origins: appOrigins,
      maxBody: cli.app?.max_body ?? 33554432,
      maxJson: cli.app?.max_json ?? 1048576,
      portEnv: appEnv.port_env,
      hostEnv: appEnv.host_env,
      port: cli.port ?? null,
      host: cli.host ?? null,
      dir: features.app?.dir || './dist/app/esm',
    },
  };
}
