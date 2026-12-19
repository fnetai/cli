/**
 * Pure derived template views for Bun/JS CLI and play templates (#386).
 *
 * Centralises MCP/HTTP endpoint path defaults and play entry constants so
 * templates read plain values without mutating `atom.doc.features`.
 */

/**
 * Resolve MCP and HTTP endpoint paths for CLI templates (`create-cli`).
 * `mcpBasePath` omits the leading slash (matching generated `basePath` and
 * distinguishing it from Rust's `rust.mcpPath`, which includes `/`).
 */
export function buildCliView(atom) {
  const doc = atom?.doc || {};
  const features = doc.features || {};
  const cli = features.cli || {};
  const receiveAsk = features.receive_ask_enabled === true;
  const mcpSdk2 = cli.mcp?.enabled === true && cli.mcp?.sdk === 2;
  const a2aEnabled = cli.a2a?.enabled === true;
  return {
    mcpBasePath: cli.mcp?.path || 'mcp',
    httpPath: `/${cli.http?.path || doc.name || ''}`,
    receiveAsk,
    cliExtend: cli.extend === true,
    mcpSdk2,
    elicitAsk: receiveAsk && (mcpSdk2 || a2aEnabled),
    serves: cli.serves
      ? {
          portEnv: cli.serves.port_env,
          hostEnv: cli.serves.host_env,
          port: cli.port || null,
          host: cli.host || null,
        }
      : null,
  };
}

/**
 * Resolve entry paths and feature flags for the play runner (`create-play`).
 */
export function buildPlayView(atom) {
  const features = atom?.doc?.features || {};
  const app = features.app || {};
  const cli = features.cli || {};
  const { mcpBasePath, httpPath } = buildCliView(atom);
  return {
    app: app.enabled ? (app.output?.file ?? null) : null,
    mcpBasePath,
    httpPath,
    mcpSdk: cli.mcp?.enabled === true ? (cli.mcp.sdk || 0) : 0,
    program: cli.enabled ? (cli.output?.file ?? null) : null,
  };
}
