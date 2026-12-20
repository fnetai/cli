// sourcemap: whether the bun build writes source maps, and how. The word is worked out here
// once, as features.sourcemap_bun, and build.js prints it for every output it builds (the
// library, the program, the page and their chunks).
//
//   not said, or true   external: a map beside each output, not named by it (as up to 1.41.0)
//   false, or none      none: no maps
//   linked              a map beside each output, named by it (//# sourceMappingURL=...)
//   external, inline    Bun's own words, passed as they are
const BUN_WORDS = ['none', 'linked', 'external', 'inline'];

export default function initSourcemapFeature({ atom }) {
  const features = atom.doc.features;
  const said = features.sourcemap;

  features.sourcemap_bun = 'external';

  if (said === undefined || said === null || said === true) return;

  if (said === false) features.sourcemap_bun = 'none';
  else if (BUN_WORDS.includes(said)) features.sourcemap_bun = said;
  else console.warn(`Warning: sourcemap: ${JSON.stringify(said)} is not read; it is true, false, none, linked, external or inline. The build writes the maps beside the outputs, as when nothing is said (external).`);
}
