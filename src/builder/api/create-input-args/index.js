import fs from "node:fs";
import path from "node:path";
import { renderFromOverlay } from '../../common/render-template.js';
import { buildInputArgsView } from '../../common/views/input-args.js';
import { decide, isInputValidationEnabled } from '../../schema/decide.js';
import { buildBunSchemaView } from '../../runtimes/bun/schema-view.js';
import { extractFlags } from '../../schema/flags.js';
import { schemaDeclaresRootProp } from '../../common/input-schema.js';

function extractFlowParamsInfo(params) {
  const names = [];
  const nonBooleanNames = [];
  for (const param of Array.isArray(params) ? params : []) {
    if (typeof param === 'string') {
      names.push(param);
      nonBooleanNames.push(param);
    } else if (param !== null && typeof param === 'object' && !Array.isArray(param)) {
      const key = Object.keys(param)[0];
      if (key === undefined) continue;
      names.push(key);
      if (typeof param[key] !== 'boolean') nonBooleanNames.push(key);
    }
  }
  return { names, nonBooleanNames };
}

export default async function createInputArgs({ atom, setProgress, context, njEnv, cliEntryFlowParams }) {

  if (atom.doc.features.cli.enabled !== true) return;

  await setProgress({ message: "Creating input args." });

  let schema = {};
  const imports = [];

  const input = atom.doc.input;
  if (input) {
    schema = atom.doc.input;
  }
  else {
    schema = {
      type: "object",
      properties: {},
      required: []
    };
  };

  if (atom.doc.features.cli.fargs && atom.doc.features.cli.fargs !== false && atom.doc.features.cli.fargs?.enabled !== false) {

    const fargsOptions = typeof atom.doc.features.cli.fargs === 'object' ? atom.doc.features.cli.fargs : {};

    const fargs = { type: "string", description: "Config name to load args", hidden: false };
    const ftag = { type: "array", description: "Tags to filter the config", hidden: false };

    if (Reflect.has(fargsOptions, 'default')) fargs.default = fargsOptions.default;

    // if (schema.properties) {
    //   schema.properties["fargs"] = fargs;
    //   schema.properties["ftag"] = ftag;
    // }
  }

  // Decide at build time whether to emit the Bun `--json '<object>'` CLI input flag:
  // only when the project declares an `input:` schema or CLI entry-flow `params:`,
  // and never when `input.properties.json` or an entry-flow param named `json` exists.
  const hasInputSchema = Boolean(input && typeof input === 'object');
  const schemaDeclaresJson = hasInputSchema && schemaDeclaresRootProp(extractFlags(input), 'json');
  const flowParamsInfo = extractFlowParamsInfo(cliEntryFlowParams);
  const hasFlowParams = flowParamsInfo.names.length > 0;
  const flowParamDeclaresJson = flowParamsInfo.names.includes('json');
  const enableJsonFlag = (hasInputSchema || hasFlowParams) && !schemaDeclaresJson && !flowParamDeclaresJson;

  const templateContext = {
    imports,
    atom: atom,
    inputArgsView: buildInputArgsView(atom, { kind: context.kind, runtime: 'bun' }),
    enableJsonFlag,
    flowNonBooleanParams: flowParamsInfo.nonBooleanNames,
  };

  const templateRender = await renderFromOverlay({
    dirs: context.templateDirs,
    file: `src/default/input.args.js.njk`,
    context: templateContext,
    name: "src/default/input.args.js.njk",
  });

  const projectDir = context.projectDir;
  const filePath = path.resolve(projectDir, `src/default/input.args.js`);
  fs.writeFileSync(filePath, templateRender, 'utf8');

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
  fs.writeFileSync(path.resolve(projectDir, `src/default/validate_input.js`), validateRender, 'utf8');
}
