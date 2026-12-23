/**
 * Backward-compatibility shim for Bun/JS play template view (#386).
 *
 * Canonical closed, non-mutating view modules live under `./views/`.
 * Preserves the exact `#386` key shape expected by `create-play` and tests.
 */
import { buildPlayView as buildFullPlayView } from './views/play.js';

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
