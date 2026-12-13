// host: true (or host: { enabled: true }). The build also writes the one file an Atom runs at
// an address: dist/host/esm/index.js, an ES module for bun with the code of the project, its
// flows and every package inside it, whose default export is an Engine (new Engine(context),
// flow(name).run(params)). Only the bun build writes it; build.js checks the file it wrote.
//
// Nothing is set when the project does not say the key, so the build of such a project is
// what it was.
export default function initHostFeature({ atom, context }) {
  const features = atom.doc.features;

  const said = features.host === true || features.host?.enabled === true;
  if (!said) return;

  const runtime = context.project?.runtime?.type || features.runtime?.type;
  if (runtime !== 'bun') {
    console.warn('Warning: host: the one file an Atom runs is built by the bun runtime (features: runtime: type: bun); it is not built.');
    features.host_enabled = false;
    return;
  }

  features.host_enabled = true;
}
