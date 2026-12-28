import fs from "node:fs";
import path from "node:path";
import resolveTemplatePath from '../../../utils/resolve-template-path.js';
import { createPartialEnv, renderFromOverlay, renderPartialFile } from '../../common/render-template.js';
import { buildCliView } from '../../common/views/cli.js';
import { buildMcpView } from '../../common/views/mcp.js';
import { buildBunMcpSchemaView } from '../../runtimes/bun/schema-view.js';

export default async function createCli({ atom, setProgress, context, packageDependencies }) {

    if (atom.doc.features.cli.enabled !== true) return;

    await setProgress({ message: "Creating cli." });

    const cliView = buildCliView(atom, { kind: context.kind, runtime: 'bun' });
    const mcpView = buildMcpView(atom, { kind: context.kind });

    const templateContext = {
        atom: atom,
        cliView,
        mcpView,
        packageDependencies: packageDependencies
    };

    const cliDirs = context.templateDirs.map((dir) => path.resolve(dir, "src/cli"));

    const outDir = path.resolve(context.projectDir, `src/cli`);
    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

    const env = createPartialEnv(cliDirs);
    const loader = env.loaders[0];

    const indexFrom = loader.findFile("index.js.njk");
    if (!indexFrom) {
        throw new Error(`Template not found: index.js.njk (searched: ${cliDirs.join(', ')})`);
    }
    const entries = [["index.js.njk", indexFrom]];
    const divertFrom = loader.findFile("divert.js.njk");
    if (divertFrom) entries.push(["divert.js.njk", divertFrom]);

    for (const [file, from] of entries) {
        const text = await renderPartialFile(from, env, templateContext, `src/cli/${file}`);
        fs.writeFileSync(path.resolve(outDir, file.replace(/\.njk$/, "")), text, "utf8");
    }

    if (cliView.mcpSdk2) {
        const mcpSchemaView = buildBunMcpSchemaView({ atom, mcpView, kind: context.kind });
        const mcpValidatorsText = await renderFromOverlay({
            dirs: context.templateDirs,
            file: 'src/cli/mcp_validators.js.njk',
            context: { mcpSchemaView },
            name: 'src/cli/mcp_validators.js.njk',
        });
        fs.writeFileSync(path.resolve(outDir, 'mcp_validators.js'), mcpValidatorsText, 'utf8');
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
