import fs from "node:fs";
import path from "node:path";
import { renderFromOverlay } from './render-template.js';

export default async function createGitIgnore({ atom, setProgress, context, packageDependencies }) {
    await setProgress({ message: "Creating .gitignore" });

    const templateContext = {
        atom: atom,
        packageDependencies: packageDependencies
    };

    const dirs = context.templateDirs || [context.templateDir];
    const templateRender = await renderFromOverlay({
        dirs,
        file: `.gitignore.njk`,
        context: templateContext,
        name: ".gitignore.njk",
    });

    const projectDir = context.projectDir;
    const filePath = path.resolve(projectDir, `.gitignore`);
    fs.writeFileSync(filePath, templateRender, 'utf8');
}
