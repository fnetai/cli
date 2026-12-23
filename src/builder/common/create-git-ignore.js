import fs from "node:fs";
import path from "node:path";
import { createPartialEnv, renderPartialFile } from './render-template.js';

export default async function createGitIgnore({ atom, setProgress, context, packageDependencies }) {
    await setProgress({ message: "Creating .gitignore" });

    const templateContext = {
        atom: atom,
        packageDependencies: packageDependencies
    };

    const templateDir = context.templateDir;
    const templatePath = path.resolve(templateDir, `.gitignore.njk`);
    const env = createPartialEnv(templateDir, { stripPartialNewline: false });
    const templateRender = await renderPartialFile(templatePath, env, templateContext, ".gitignore.njk");

    const projectDir = context.projectDir;
    const filePath = path.resolve(projectDir, `.gitignore`);
    fs.writeFileSync(filePath, templateRender, 'utf8');
}
