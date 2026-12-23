/**
 * Closed, pure, non-mutating input-args view for Bun `src/default/input.args.js.njk`.
 */
import { buildProjectView } from './project.js';

export function buildInputArgsView(atom, opts = {}) {
  const project = opts.projectView || buildProjectView(atom, opts);
  const fargsRaw = atom?.doc?.features?.cli?.fargs;
  const fargsTags = project.fargs.enabled && fargsRaw?.tags ? fargsRaw.tags : null;
  return {
    isFlow: project.isFlow,
    validateImportPath: project.isFlow ? './validate_input.js' : './validate_input',
    cliFargs: project.fargs,
    fargsTags,
  };
}
