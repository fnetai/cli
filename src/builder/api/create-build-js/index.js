import fs from "node:fs";
import path from "node:path";
import { createPartialEnv, renderPartialFile } from '../../common/render-template.js';

export default async function createBuildJs({ atom, setProgress, context, packageDependencies }) {
  await setProgress({ message: "Creating build.js file." });

  const templateContext = {
    atom,
    packageDependencies
  }

  // A template of this runtime only (template/<kind>/<runtime>).
  const templateDir = context.runtimeTemplateDir;
  const env = createPartialEnv(templateDir);
  const templateRender = await renderPartialFile(
    path.resolve(templateDir, `build.js.njk`),
    env,
    templateContext,
    "build.js.njk"
  );

  const projectDir = context.projectDir;
  const filePath = path.resolve(projectDir, `build.js`);
  fs.writeFileSync(filePath, templateRender, 'utf8');
  
  // Make the file executable
  fs.chmodSync(filePath, '755');
}
