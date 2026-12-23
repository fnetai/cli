import fs from "node:fs";
import path from "node:path";
import { renderFromOverlay } from '../../common/render-template.js';

export default async function createTsConfig({ atom, setProgress, context, packageDependencies }) {
    await setProgress({ message: "Creating tsconfig.json." });

    const templateContext = {
        atom: atom,
        packageDependencies:
            packageDependencies
    }

    const dirs = context.templateDirs || [context.templateDir];
    const templateRender = await renderFromOverlay({
        dirs,
        file: `tsconfig.json.njk`,
        context: templateContext,
        name: "tsconfig.json.njk",
    });

    const projectDir = context.projectDir;
    const filePath = path.resolve(projectDir, `tsconfig.json`);
    fs.writeFileSync(filePath, templateRender, 'utf8');
}