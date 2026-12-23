/**
 * Closed, pure, non-mutating input-args view for Bun `src/default/input.args.js.njk`.
 */
export function buildInputArgsView(atom, { kind = 'node' } = {}) {
  const features = atom?.doc?.features || {};
  const fargsRaw = features.cli?.fargs;
  const hasFargs = Boolean(fargsRaw && typeof fargsRaw === 'object' && fargsRaw.enabled !== false);
  return {
    isFlow: kind === 'flow',
    validateImportPath: kind === 'flow' ? './validate_input.js' : './validate_input',
    trailingNewline: kind === 'flow',
    cliFargs: {
      enabled: hasFargs,
      default: hasFargs ? (fargsRaw.default ?? null) : null,
      tags: hasFargs && Array.isArray(fargsRaw.tags) ? [...fargsRaw.tags] : [],
    },
  };
}
