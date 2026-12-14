import fs from "node:fs";
import path from "node:path";
import { renderTemplatesDir as fnetRender } from '../../common/render-template.js';

// host: true on a node: the entry of the one file an Atom runs (src/host/index.js), which holds
// the function of the node as the flow main. build.js bundles it into dist/host/esm/index.js.
// A flow project needs none: its library entry is that already.
export default async function createHost({ atom, setProgress, context }) {

  if (atom.doc.features.host_enabled !== true) return;

  await setProgress({ message: "Creating host." });

  const outDir = path.resolve(context.projectDir, `src/host`);
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  await fnetRender({
    pattern: ["index.js.njk"],
    dir: path.resolve(context.templateDir, `src/host`),
    outDir,
    context: { atom },
  });
}
