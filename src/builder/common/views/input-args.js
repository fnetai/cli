/**
 * Closed, pure, non-mutating input-args view for Bun `src/default/input.args.js.njk`.
 */
import { buildProjectView } from './project.js';

export function buildInputArgsView(atom, opts = {}) {
  const project = opts.projectView || buildProjectView(atom, opts);
  const input = atom?.doc?.input;
  const validateInput = Boolean(
    input &&
    typeof input === 'object' &&
    !Array.isArray(input) &&
    atom?.doc?.features?.runtime?.validate_input !== false
  );
  return {
    validateImportPath: project.isFlow ? './validate_input.js' : './validate_input',
    validateInput,
    cliFargs: project.fargs,
  };
}
