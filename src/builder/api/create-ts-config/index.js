import fs from "node:fs";
import path from "node:path";
import { createPartialEnv, renderPartialFile } from '../../common/render-template.js';

export default async function createTsConfig({ atom, setProgress, context, packageDependencies }) {
    await setProgress({ message: "Creating tsconfig.json." });

    const templateContext = {
        atom: atom,
        packageDependencies:
            packageDependencies
    }

    const templateDir = context.templateDir;
    const env = createPartialEnv(templateDir, { stripPartialNewline: false });
    const templateRender = await renderPartialFile(
        path.resolve(templateDir, `tsconfig.json.njk`),
        env,
        templateContext,
        "tsconfig.json.njk"
    );

    const projectDir = context.projectDir;
    const filePath = path.resolve(projectDir, `tsconfig.json`);
    fs.writeFileSync(filePath, templateRender, 'utf8');
}