/**
 * Pure derived template views for Bun/JS CLI and play templates (#386).
 *
 * Centralises MCP/HTTP endpoint path defaults and play entry constants so
 * templates read plain values without mutating `atom.doc.features`.
 */

/**
 * Resolve MCP and HTTP endpoint paths for CLI templates (`create-cli`).
 */
export function buildCliView(atom) {
  const doc = atom?.doc || {};
  const cli = doc.features?.cli || {};
  return {
    mcpPath: cli.mcp?.path || 'mcp',
    httpPath: `/${cli.http?.path || doc.name || ''}`,
  };
}

/**
 * Resolve entry paths and feature flags for the play runner (`create-play`).
 */
export function buildPlayView(atom) {
  const features = atom?.doc?.features || {};
  const app = features.app || {};
  const cli = features.cli || {};
  const { mcpPath, httpPath } = buildCliView(atom);
  return {
    app: app.enabled ? (app.output?.file ?? null) : null,
    mcpPath,
    httpPath,
    mcpSdk: cli.mcp?.enabled === true ? (cli.mcp.sdk || 0) : 0,
    program: cli.enabled ? (cli.output?.file ?? null) : null,
  };
}
