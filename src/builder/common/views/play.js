/**
 * Closed, pure, non-mutating play view for Bun `play/<file>`.
 */
import { buildCliView } from './cli.js';

export function buildPlayView(atom, opts = {}) {
  const features = atom?.doc?.features || {};
  const app = features.app || {};
  const cli = features.cli || {};
  const cliView = buildCliView(atom, { kind: 'flow', runtime: 'bun' });
  return {
    app: app.enabled ? (app.output?.file ?? null) : null,
    mcpBasePath: cliView.mcpBasePath,
    httpPath: cliView.httpPath,
    mcpSdk: cli.mcp?.enabled === true ? (cli.mcp.sdk || 0) : 0,
    program: Object.hasOwn(opts, 'program') ? opts.program : (cli.enabled ? (cli.output?.file ?? null) : null),
    secretsEnabled: features.secrets_enabled === true,
    cliAppEnabled: opts.cliAppEnabled === true || cliView.appEnabled,
    rustRuntime: opts.rustRuntime === true,
  };
}
