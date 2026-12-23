import fs from 'node:fs';
import path from 'node:path';
import { renderTemplateFiles } from '../../common/render-template.js';
import { buildAppView } from '../../common/views/app.js';
export default async function createApp({ atom, setProgress, context, packageDependencies }) {

  if (atom.doc.features.app.enabled !== true) return;

  await setProgress({ message: "Creating app folder" });

  const templateContext = {
    atom: atom,
    appView: buildAppView(atom, { kind: context.kind, runtime: 'bun' }),
    packageDependencies: packageDependencies,
    ts: Date.now()
  }
  const appDirs = context.templateDirs
    .map((d) => path.resolve(d, `src/app`))
    .filter((d) => fs.existsSync(d));

  const outDir = path.resolve(context.projectDir, `src/app`);
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  let pattern = ["index.js.njk"];
  if (atom.doc.features.app.html !== false) pattern.push("index.html.njk");
  await renderTemplateFiles({
    dir: appDirs,
    files: pattern,
    outDir,
    context: templateContext,
    overwriteExisting: true,
  });
}