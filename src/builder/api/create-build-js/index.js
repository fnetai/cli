import fs from "node:fs";
import path from "node:path";
import nunjucks from "nunjucks";
import { renderTemplate } from '../../common/render-template.js';
import { registerJsEscapeFilters } from '../../common/js-escape.js';

export default async function createBuildJs({ atom, setProgress, context, packageDependencies }) {
  await setProgress({ message: "Creating build.js file." });

  const templateContext = {
    atom,
    packageDependencies
  }

  // A template of this runtime only (template/<kind>/<runtime>).
  const templateDir = context.runtimeTemplateDir;
  const template = nunjucks.compile(
    fs.readFileSync(path.resolve(templateDir, `build.js.njk`), "utf8"),
    registerJsEscapeFilters(nunjucks.configure(templateDir))
  );

  const templateRender = await renderTemplate(template, templateContext, "build.js.njk");

  const projectDir = context.projectDir;
  const filePath = path.resolve(projectDir, `build.js`);
  fs.writeFileSync(filePath, templateRender, 'utf8');
  
  // Make the file executable
  fs.chmodSync(filePath, '755');
}
