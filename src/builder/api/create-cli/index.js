import fs from "node:fs";
import path from "node:path";
import resolveTemplatePath from '../../../utils/resolve-template-path.js';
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

    const cliTemplateDir = path.resolve(context.templateDir, "src/cli");

    const outDir = path.resolve(context.projectDir, `src/cli`);
    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

    const patterns = ["index.js.njk"];
    if (fs.existsSync(path.resolve(cliTemplateDir, "divert.js.njk"))) {
        patterns.push("divert.js.njk");
    }

    const env = createPartialEnv(cliTemplateDir);
    for (const file of patterns) {
        const from = path.resolve(cliTemplateDir, file);
        const text = await renderPartialFile(from, env, templateContext, `src/cli/${file}`);
        fs.writeFileSync(path.resolve(outDir, file.replace(/\.njk$/, "")), text, "utf8");
    }

    if (atom.doc.features?.cli?.pipeline?.enabled === true) {
        const pipelineFrom = resolveTemplatePath('./template/common/pipeline.js.njk');
        const pipelineEnv = createPartialEnv(path.dirname(pipelineFrom), { autoescape: false });
        const pipelineText = await renderPartialFile(pipelineFrom, pipelineEnv, {}, 'template/common/pipeline.js.njk');
        fs.writeFileSync(path.resolve(outDir, 'pipeline.js'), pipelineText, 'utf8');
    }

    // Emit one shared src/default/end-tree.js for CLI root ownership (G2), reused by src/default/call-bin.js.
    const defaultDir = path.resolve(context.projectDir, 'src', 'default');
    if (!fs.existsSync(defaultDir)) fs.mkdirSync(defaultDir, { recursive: true });
    fs.copyFileSync(resolveTemplatePath('./template/common/end-tree.js'), path.join(defaultDir, 'end-tree.js'));

    // Side-effect module imported FIRST in src/cli/index.js so armRoot() runs before ES-imported Core modules evaluate.
    fs.writeFileSync(
        path.resolve(outDir, 'arm-root.js'),
        `import { armRoot } from '../default/end-tree.js';\narmRoot({ leaves: false });\n`,
        'utf8'
    );
}
