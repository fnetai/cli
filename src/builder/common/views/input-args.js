/**
 * Closed, pure, non-mutating input-args view for Bun `src/default/input.args.js.njk`.
 */
import { formatByteSize } from '../cli-serves.js';
import { normalizeCliErrorFormat } from '../cli-error-format.js';
import { buildAvailableModes, buildModeOwnOpts } from '../cli-own-opts.js';
import { buildCliHelpOptionLines, buildCliHelpText } from '../cli-help.js';
import { extractFlags } from '../../schema/flags.js';
import {
  flagHelpLinesFromTable,
  flagNodesForBun,
  schemaDeclaresRootProp,
} from '../input-schema.js';
import { buildCliView } from './cli.js';
import { buildProjectView } from './project.js';

function extractFlowParamNames(params) {
  const names = [];
  for (const param of Array.isArray(params) ? params : []) {
    if (typeof param === 'string') {
      names.push(param);
    } else if (param !== null && typeof param === 'object' && !Array.isArray(param)) {
      const key = Object.keys(param)[0];
      if (key !== undefined) names.push(key);
    }
  }
  return names;
}

export function buildInputArgsView(atom, opts = {}) {
  const project = opts.projectView || buildProjectView(atom, opts);
  const doc = atom?.doc || {};
  const cli = doc.features?.cli || {};
  const input = doc.input;
  const hasInputSchema = Boolean(input && typeof input === 'object' && !Array.isArray(input));
  const validateInput = Boolean(hasInputSchema && doc.features?.runtime?.validate_input !== false);

  const inputTable = hasInputSchema ? extractFlags(input) : { root: 0, nodes: [] };
  const schemaDeclaresJson = hasInputSchema && schemaDeclaresRootProp(inputTable, 'json');
  const flowParamNames = extractFlowParamNames(opts.cliEntryFlowParams);
  const hasFlowParams = flowParamNames.length > 0;
  const flowParamDeclaresJson = flowParamNames.includes('json');
  const enableJsonFlag = (hasInputSchema || hasFlowParams) && !schemaDeclaresJson && !flowParamDeclaresJson;

  const cliView = buildCliView(atom, { ...opts, projectView: project });
  const availableModes = buildAvailableModes(cliView);
  const modeOwnOpts = buildModeOwnOpts(cliView);
  const ownOptNames = modeOwnOpts.flatMap((o) => [o.hyphen, o.underscore]);
  const errorFormat = normalizeCliErrorFormat(cli);
  const cliErrorFormatHelp = errorFormat === 'json' ? 'json (default) or text' : 'text (default) or json';
  const cliMaxBodyHelp = typeof cli.max_body === 'number' ? formatByteSize(cli.max_body) : null;

  const builtPackage = {
    name: doc['npm::name'] || doc['name'] || atom?.id || '',
    version: doc['npm::version'] || '0.1.0',
  };
  const optionLines = buildCliHelpOptionLines({
    availableModes,
    cliErrorFormatHelp,
    httpEnabled: cliView.httpEnabled,
    webhookEnabled: cliView.webhookEnabled,
    websocketEnabled: cliView.websocketEnabled,
    mcpEnabled: cliView.mcpEnabled,
    a2aEnabled: cliView.a2aEnabled,
    anyServerEnabled: cliView.anyServerEnabled,
    pipelineEnabled: cliView.pipelineEnabled,
    cliPort: cli.port ?? null,
    cliHost: cli.host ?? null,
    cliMaxBodyHelp,
    showJsonFlag: enableJsonFlag,
    fargsEnabled: Boolean(project.fargs?.enabled),
  });
  const inputHelpLines = hasInputSchema ? flagHelpLinesFromTable(inputTable) : [];
  const helpText = buildCliHelpText({
    name: builtPackage.name,
    version: builtPackage.version,
    description: doc.description || '',
    showJsonFlag: enableJsonFlag,
    pipelineEnabled: cliView.pipelineEnabled,
    inputHelpLines,
    optionLines,
  });
  const schemaJson = hasInputSchema ? JSON.stringify(input, null, 2) : '{}';
  const flagGraphJson = JSON.stringify(flagNodesForBun(inputTable));
  const flagGraphLiteral = flagGraphJson.includes('"__proto__"')
    ? `JSON.parse(${JSON.stringify(flagGraphJson)})`
    : flagGraphJson;

  return {
    validateImportPath: project.isFlow ? './validate_input.js' : './validate_input',
    validateInput,
    cliFargs: project.fargs,
    enableJsonFlag,
    builtPackage,
    helpText,
    schemaJson,
    flagGraphLiteral,
    ownOptNames,
  };
}
