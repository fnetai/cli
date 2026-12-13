// sourcemap: whether the bun build writes source maps, and how. The word is worked out here
// once, as features.sourcemap_bun, and build.js prints it for every output it builds (the
// library, the program, the page and their chunks).
//
//   not said, or true   external: a map beside each output, not named by it (as up to 1.41.0)
//   false, or none      none: no maps
//   linked              a map beside each output, named by it (//# sourceMappingURL=...)
//   external, inline    Bun's own words, passed as they are
//
// true is read as nothing said, so a project written for the node runtime (where true turns
// the maps on) builds to the same bytes as before. The node runtime (rollup) reads the key as
// it always did: only true writes maps there.
const BUN_WORDS = ['none', 'linked', 'external', 'inline'];

export default function initSourcemapFeature({ atom, context }) {
  const features = atom.doc.features;
  const said = features.sourcemap;
  const runtime = context.project?.runtime?.type || features.runtime?.type;

  features.sourcemap_bun = 'external';

  if (said === undefined || said === null || said === true) return;

  if (runtime !== 'bun') {
    if (said === false || said === 'none') return;
    if (BUN_WORDS.includes(said)) console.warn(`Warning: sourcemap: ${JSON.stringify(said)} is read by the bun runtime; the node runtime writes maps only for sourcemap: true, so this build writes none.`);
    else console.warn(`Warning: sourcemap: ${JSON.stringify(said)} is not read; the node runtime writes maps for sourcemap: true and none otherwise, so this build writes none.`);
    return;
  }

  if (said === false) features.sourcemap_bun = 'none';
  else if (BUN_WORDS.includes(said)) features.sourcemap_bun = said;
  else console.warn(`Warning: sourcemap: ${JSON.stringify(said)} is not read; it is true, false, none, linked, external or inline. The build writes the maps beside the outputs, as when nothing is said (external).`);
}
