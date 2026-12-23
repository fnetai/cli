/**
 * Closed, pure, non-mutating host view for Bun `src/host/index.js.njk`.
 */
import { buildProjectView } from './project.js';

export function buildHostView(atom, opts = {}) {
  const project = opts.projectView || buildProjectView(atom, opts);
  return {
    enabled: project.hostEnabled,
    defaultEntryFile: project.mainDefaultEntryFile,
    secretsEnabled: project.secretsEnabled,
  };
}
