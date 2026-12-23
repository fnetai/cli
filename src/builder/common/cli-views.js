/**
 * Backward-compatibility shim for Bun/JS CLI and play template views (#386).
 *
 * Canonical closed, non-mutating view modules live under `./views/`.
 * Preserves the exact `#386` key shape expected by existing CLI templates and tests.
 */
import { buildCliView as buildFullCliView } from './views/cli.js';
import { buildPlayView as buildFullPlayView } from './views/play.js';

export function buildCliView(atom) {
  const v = buildFullCliView(atom);
  return {
    mcpBasePath: v.mcpBasePath,
    httpPath: v.httpPath,
    jsonDepthGuard: v.jsonDepthGuard,
    receiveAsk: v.receiveAsk,
    cliExtend: v.cliExtend,
    mcpSdk2: v.mcpSdk2,
    a2aEnabled: v.a2aEnabled,
    elicitAsk: v.elicitAsk,
    serves: v.serves,
  };
}

export function buildPlayView(atom) {
  const v = buildFullPlayView(atom);
  return {
    app: v.app,
    mcpBasePath: v.mcpBasePath,
    httpPath: v.httpPath,
    mcpSdk: v.mcpSdk,
    program: v.program,
  };
}
