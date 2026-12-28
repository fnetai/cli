import fs from "node:fs";
import path from "node:path";
import resolveTemplatePath from '../../../utils/resolve-template-path.js';
import { renderFromOverlay } from '../../common/render-template.js';
import { buildInputArgsView } from '../../common/views/input-args.js';
import { decide, isInputValidationEnabled } from '../../schema/decide.js';
import { buildBunSchemaView } from '../../runtimes/bun/schema-view.js';

export default async function createInputArgs({ atom, setProgress, context, cliEntryFlowParams }) {
  if (atom.doc.features.cli.enabled !== true) return;

  await setProgress({ message: "Creating input args." });

  const input = atom.doc.input;
  const schema = input || {
    type: "object",
    properties: {},
    required: [],
  };

  const inputArgsView = buildInputArgsView(atom, {
    kind: context.kind,
    runtime: 'bun',
    cliEntryFlowParams,
  });

  const projectDir = context.projectDir;
  const defaultDir = path.resolve(projectDir, 'src/default');
  fs.mkdirSync(defaultDir, { recursive: true });
  fs.copyFileSync(resolveTemplatePath('./template/common/args-yargs.js'), path.join(defaultDir, 'args-yargs.js'));
  fs.copyFileSync(resolveTemplatePath('./template/common/lines.js'), path.join(defaultDir, 'lines.js'));
  fs.copyFileSync(resolveTemplatePath('./template/common/args-reader.js'), path.join(defaultDir, 'args-reader.js'));

  const templateRender = await renderFromOverlay({
    dirs: context.templateDirs,
    file: `src/default/input.args.js.njk`,
    context: { inputArgsView },
    name: "src/default/input.args.js.njk",
  });

  fs.writeFileSync(path.resolve(defaultDir, 'input.args.js'), templateRender, 'utf8');

  const validateEnabled = isInputValidationEnabled(atom?.doc?.features);
  let decision;
  const mcpChecksInput = Boolean(
    atom?.doc?.features?.cli?.mcp?.enabled === true &&
    atom?.doc?.features?.cli?.mcp?.sdk === 2 &&
    !(Array.isArray(atom?.doc?.features?.mcp_tools) && atom.doc.features.mcp_tools.length > 0)
  );
  if (!validateEnabled) {
    decision = { mode: 'none', reasons: [] };
  } else {
    decision = decide({ schema, runtime: 'bun', mcpChecksInput });
    if (decision.mode !== 'own') {
      throw new Error(decision.errorMessage || decision.reasons.join('; '));
    }
  }
  const schemaView = buildBunSchemaView({ schema, decision });
  const validateRender = await renderFromOverlay({
    dirs: context.templateDirs,
    file: `src/default/validate_input.js.njk`,
    context: { schemaView },
    name: "src/default/validate_input.js.njk",
  });
  fs.writeFileSync(path.resolve(defaultDir, 'validate_input.js'), validateRender, 'utf8');
}
