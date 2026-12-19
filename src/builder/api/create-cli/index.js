import fs from "node:fs";
import path from "node:path";
import { createPartialEnv, renderPartialFile } from '../../common/render-template.js';
import { buildCliView } from '../../common/cli-views.js';

export default async function createCli({ atom, setProgress, context, packageDependencies }) {

    if (atom.doc.features.cli.enabled !== true) return;

    await setProgress({ message: "Creating cli." });

    const templateContext = {
        atom: atom,
        cliView: buildCliView(atom),
        packageDependencies: packageDependencies
    };

    const templateDir = context.templateDir;

    const outDir = path.resolve(context.projectDir, `src/cli`);
    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

    const patterns = ["index.js.njk"];
    const isBunRuntime = atom.doc.features?.runtime?.type === "bun";
    if (isBunRuntime && fs.existsSync(path.resolve(templateDir, "src/cli/divert.js.njk"))) {
        patterns.push("divert.js.njk");
    }

    const cliTemplateDir = path.resolve(templateDir, "src/cli");
    const env = createPartialEnv(cliTemplateDir);
    for (const file of patterns) {
        const from = path.resolve(cliTemplateDir, file);
        const text = await renderPartialFile(from, env, templateContext, `src/cli/${file}`);
        fs.writeFileSync(path.resolve(outDir, file.replace(/\.njk$/, "")), text, "utf8");
    }
}
