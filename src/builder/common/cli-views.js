/**
 * Pure derived template views for Bun/JS CLI and play templates (#386).
 *
 * Centralises MCP/HTTP endpoint path defaults and play entry constants so
 * templates read plain values without mutating `atom.doc.features`.
 */
import { assertValidCliServes } from './cli-serves.js';

/**
 * Resolve normalized MCP/HTTP endpoint paths and derived feature flags for Bun CLI
 * templates (`create-cli`). Leading slashes are stripped to match Rust
 * (`init-features.js`): `mcpBasePath` omits the leading `/` (falling back to `'mcp'`
 * when empty or slash-only) while `httpPath` always starts with a single `/`.
 * Also precomputes `isBun`, `jsonDepthGuard`, `receiveAsk`, `cliExtend`, `mcpSdk2`,
 * `a2aEnabled`, `elicitAsk`, and structured `serves` (`{ portEnv, hostEnv, port, host } | null`).
 */
export function buildCliView(atom) {
  const doc = atom?.doc || {};
  const features = doc.features || {};
  const cli = features.cli || {};
  const isBun = features.runtime?.type === 'bun';
  const receiveAsk = features.receive_ask_enabled === true;
  const mcpSdk2 = cli.mcp?.enabled === true && cli.mcp?.sdk === 2;
  const a2aEnabled = cli.a2a?.enabled === true;
  const jsonDepthGuard = isBun && (
    cli.http?.enabled === true ||
    cli.webhook?.enabled === true ||
    cli.websocket?.enabled === true ||
    mcpSdk2 ||
    a2aEnabled
  );
  const rawMcpPath = String(cli.mcp?.path || 'mcp').replace(/^\/+/, '');
  const rawHttpPath = String(cli.http?.path || doc.name || '').replace(/^\/+/, '');
  let serves = null;
  if (cli.serves !== undefined && cli.serves !== null) {
    assertValidCliServes(cli.serves);
    serves = {
      portEnv: cli.serves.port_env,
      hostEnv: cli.serves.host_env,
      port: cli.port || null,
      host: cli.host || null,
    };
  }
  return {
    mcpBasePath: rawMcpPath || 'mcp',
    httpPath: `/${rawHttpPath}`,
    isBun,
    jsonDepthGuard,
    receiveAsk,
    cliExtend: cli.extend === true,
    mcpSdk2,
    a2aEnabled,
    elicitAsk: receiveAsk && (mcpSdk2 || a2aEnabled),
    serves,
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
