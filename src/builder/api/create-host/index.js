import fs from "node:fs";
import path from "node:path";
import { renderTemplateFiles } from '../../common/render-template.js';
import { buildHostView } from '../../common/views/host.js';

// host: true on a node: the entry of the one file an Atom runs (src/host/index.js), which holds
// the function of the node as the flow main. build.js bundles it into dist/host/esm/index.js.
// A flow project needs none: its library entry is that already.
export default async function createHost({ atom, setProgress, context }) {

  if (atom.doc.features.host_enabled !== true) return;

  await setProgress({ message: "Creating host." });

  const outDir = path.resolve(context.projectDir, `src/host`);
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  await renderTemplateFiles({
    dir: path.resolve(context.templateDir, `src/host`),
    files: ["index.js.njk"],
    outDir,
    context: { atom, hostView: buildHostView(atom, { kind: context.kind, runtime: 'bun' }) },
    overwriteExisting: true,
  });
}
