import fs from "node:fs";
import path from "node:path";
import { renderFromOverlay } from '../../common/render-template.js';
import { buildBuildView } from '../../common/views/build.js';

export default async function createBuildJs({ atom, setProgress, context, packageDependencies }) {
  await setProgress({ message: "Creating build.js file." });

  const kind = atom.type === 'workflow' ? 'flow' : 'node';
  const templateContext = {
    atom,
    buildView: buildBuildView(atom, { kind, runtime: 'bun' }),
    packageDependencies
  }

  const dirs = context.templateDirs || [context.templateDir];
  const templateRender = await renderFromOverlay({
    dirs,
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
