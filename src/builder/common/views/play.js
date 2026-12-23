/**
 * Closed, pure, non-mutating play view for Bun `play/<file>`.
 */
import { buildCliView } from './cli.js';

export function buildPlayView(atom) {
  const features = atom?.doc?.features || {};
  const app = features.app || {};
  const cli = features.cli || {};
  const cliView = buildCliView(atom, { kind: 'flow', runtime: 'bun' });
  return {
    app: app.enabled ? (app.output?.file ?? null) : null,
    mcpBasePath: cliView.mcpBasePath,
    httpPath: cliView.httpPath,
    mcpSdk: cli.mcp?.enabled === true ? (cli.mcp.sdk || 0) : 0,
    program: cli.enabled ? (cli.output?.file ?? null) : null,
    secretsEnabled: features.secrets_enabled === true,
    a2aEnabled: cli.a2a?.enabled === true,
  };
}
