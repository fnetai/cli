import fs from "node:fs";
import path from "node:path";
import { renderFromOverlay } from '../../common/render-template.js';
import { buildBuildView } from '../../common/views/build.js';

export default async function createBuildJs({ atom, setProgress, context, packageDependencies }) {
  await setProgress({ message: "Creating build.js file." });

  const templateContext = {
    atom,
    buildView: buildBuildView(atom, { kind: context.kind, runtime: 'bun' }),
    packageDependencies
  }

  const templateRender = await renderFromOverlay({
    dirs: context.templateDirs,
    file: `build.js.njk`,
    context: templateContext,
    name: "build.js.njk",
  });

  const projectDir = context.projectDir;
  const filePath = path.resolve(projectDir, `build.js`);
  fs.writeFileSync(filePath, templateRender, 'utf8');
  
  // Make the file executable
  fs.chmodSync(filePath, '755');
}
