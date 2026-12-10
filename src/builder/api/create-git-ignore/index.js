import fs from "node:fs";
import path from "node:path";
import nunjucks from "nunjucks";
import { renderTemplate } from '../common/render-template.js';

export default async function createGitIgnore({ atom, setProgress, context, packageDependencies }) {
    await setProgress({ message: "Creating .gitignore" });

    const templateContext = {
        atom: atom,
        packageDependencies:
            packageDependencies
    }

    const templateDir = context.templateDir;
    const template = nunjucks.compile(
        fs.readFileSync(path.resolve(templateDir, `.gitignore.njk`), "utf8"),
        nunjucks.configure(templateDir)
    );

    const templateRender = await renderTemplate(template, templateContext, ".gitignore.njk");

    const projectDir = context.projectDir;
    const filePath = path.resolve(projectDir, `.gitignore`);
    fs.writeFileSync(filePath, templateRender, 'utf8');
}