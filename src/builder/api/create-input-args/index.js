import fs from "node:fs";
import path from "node:path";
import Ajv from 'ajv/dist/2020.js';
import { _ } from 'ajv/dist/compile/codegen/index.js';
import standaloneCode from 'ajv/dist/standalone/index.js';
import addFormats from 'ajv-formats';
import { renderFromOverlay } from '../../common/render-template.js';
import { buildInputArgsView } from '../../common/views/input-args.js';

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

const AJV_RUNTIME_REQUIRE_RE =
  /^const\s+([A-Za-z_$][\w$]*)\s*=\s*require\("ajv\/dist\/runtime\/([A-Za-z0-9_]+)(?:\.js)?"\)\.([A-Za-z_$][\w$]*)\s*;$/gm;

/**
 * Rewrite Ajv standaloneCode's CommonJS `require("ajv/dist/runtime/*")` calls into static
 * ESM imports so Bun's compiler bundles every helper into single-file executables (#610).
 * Returns input unchanged byte-for-byte when no runtime require is present.
 */
export function rewriteAjvRuntimeRequires(code) {
  const modules = new Set();
  const rewritten = code.replace(AJV_RUNTIME_REQUIRE_RE, (_match, ident, modName, prop) => {
    modules.add(modName);
    const ns = `__ajvRt_${modName}`;
    if (prop === 'default') {
      return `const ${ident} = typeof ${ns}.default === 'function' ? ${ns}.default : (${ns}.default?.default ?? ${ns});`;
    }
    return `const ${ident} = ${ns}.${prop} ?? ${ns}.default?.${prop};`;
  });
  if (modules.size === 0) return code;
  const importsHeader = [...modules]
    .map((modName) => `import * as __ajvRt_${modName} from 'ajv/dist/runtime/${modName}.js';`)
    .join('\n') + '\n';
  return importsHeader + rewritten;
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
  const schemaDeclaresJson = Boolean(input?.properties && Object.hasOwn(input.properties, 'json'));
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

  const ajv = new Ajv({
    allErrors: true,
    useDefaults: true,
    formats: {},
    strict: false,
    code: {
      esm: true,
      lines: true,
      optimize: false,
      source: true,
      formats: _`__ajvFormats`,
    },
  });

  addFormats(ajv);
  const validate = ajv.compile(schema);
  const validateCode = rewriteAjvRuntimeRequires(standaloneCode(ajv, validate));
  const formatsImport = validateCode.includes('__ajvFormats')
    ? `import * as __ajvFormatsMod from 'ajv-formats/dist/formats.js';\nconst __ajvFormats = __ajvFormatsMod.fullFormats || __ajvFormatsMod.default?.fullFormats;\n`
    : '';
  const modifiedValidateCode = formatsImport + validateCode + '\nexport { schema31 as schema };';

  fs.writeFileSync(path.resolve(projectDir, `src/default/validate_input.js`), modifiedValidateCode, 'utf8');
}