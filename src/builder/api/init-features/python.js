import { initSecrets } from '../../common/secrets.js';
import { normalizeCliServes } from '../../common/cli-serves.js';
import {
  extractInputSchemaFields,
  extractInputSchemaHelpLines,
} from '../../common/input-schema.js';

export const PYTHON_JSONSCHEMA_VERSION = '4.26.0';
export const PYTHON_H11_VERSION = '0.16.0';

/**
 * Compute Python CLI metadata from `atom.doc` without mutating `atom.doc.features`,
 * so `.workspace/fnode.yml` stays byte-identical on existing Python projects.
 */
export function computePythonCliMeta(doc = {}) {
  const runtime = doc.features?.runtime || {};
  const cli = (doc.features?.cli && typeof doc.features.cli === 'object' && !Array.isArray(doc.features.cli))
    ? doc.features.cli
    : {};
  const inputSchema = (doc.input && typeof doc.input === 'object' && !Array.isArray(doc.input))
    ? doc.input
    : null;
  const validateInput = runtime.validate_input === true && Boolean(inputSchema);
  // Input schema validation requires typed CLI flags (--count 5 -> 5, --flag -> True),
  // so enabling validate_input: true implies typed_flags automatically.
  const typedFlags = runtime.typed_flags === true || runtime.validate_input === true;
  const pipelineEnabled = cli.pipeline?.enabled === true;
  const httpEnabled = cli.http?.enabled === true;
  const webhookEnabled = cli.webhook?.enabled === true;
  const httpServerEnabled = httpEnabled || webhookEnabled;
  const anyServerEnabled = httpServerEnabled;

  let cliServes = null;
  let cliPort = null;
  let cliHost = null;
  if (anyServerEnabled) {
    const cliCopy = { ...cli };
    const binNameForEnv = (typeof cliCopy.bin === 'string' && cliCopy.bin.trim())
      ? cliCopy.bin.trim()
      : (doc.name || 'fnode');
    normalizeCliServes(cliCopy, binNameForEnv);
    if (cliCopy.serves) cliServes = cliCopy.serves;
    if (cliCopy.port !== undefined) cliPort = cliCopy.port;
    if (cliCopy.host !== undefined) cliHost = cliCopy.host;
  }

  const rawHttpPath = String(cli.http?.path || doc.name || 'fnode').replace(/^\/+/, '');
  const httpPath = `/${rawHttpPath}`;

  const inputSchemaFields = ((typedFlags || validateInput) && inputSchema)
    ? extractInputSchemaFields(inputSchema, { resolveRefs: true })
    : [];
  const inputSchemaHelpLines = inputSchema
    ? extractInputSchemaHelpLines(inputSchema)
    : [];
  const inputHasJsonProp = Boolean(
    inputSchema?.properties &&
    typeof inputSchema.properties === 'object' &&
    Object.hasOwn(inputSchema.properties, 'json')
  );
  const availableModes = ['default'];
  if (pipelineEnabled) availableModes.push('pipeline');
  if (httpEnabled) availableModes.push('http');
  if (webhookEnabled) availableModes.push('webhook');

  const requiredPackages = [];
  if (validateInput) {
    requiredPackages.push({ package: 'jsonschema', version: PYTHON_JSONSCHEMA_VERSION });
  }
  if (httpServerEnabled) {
    requiredPackages.push({ package: 'h11', version: PYTHON_H11_VERSION });
  }

  return {
    typedFlags,
    validateInput,
    pipelineEnabled,
    httpEnabled,
    webhookEnabled,
    httpServerEnabled,
    httpPath,
    cliServes,
    cliPort,
    cliHost,
    availableModes,
    hasInputSchema: Boolean(inputSchema),
    inputSchemaJson: validateInput ? JSON.stringify(inputSchema) : null,
    inputSchemaFields,
    inputSchemaHelpLines,
    inputHasJsonProp,
    requiredPackages,
  };
}

export default async function initPythonFeature(apiContext) {
  const { atom, setProgress } = apiContext;
  setProgress('Initializing features...');

  atom.doc.features = atom.doc.features || {};
  const features = atom.doc.features;

  // secrets: is not read by a python node yet: refused, not dropped (fnetai/cli#215).
  initSecrets({ atom, runtime: 'python' });

  // CLI PROPS (preserve nested cli.* config such as port, host, bin, http, webhook, websocket, mcp)
  if (features.cli === false) {
    features.cli = {
      enabled: false
    };
  } else if (features.cli === true) {
    features.cli = {
      enabled: true,
    };
  } else if (features.cli && typeof features.cli === 'object' && !Array.isArray(features.cli)) {
    features.cli = {
      ...features.cli,
      enabled: features.cli.enabled !== false,
    };
  } else {
    features.cli = {
      enabled: true
    };
  }

  features.cli.enabled = features.cli.enabled === true && (atom.doc.features.form_enabled === false || features.cli.extend === true || features.cli.enabled === true);

  atom.pythonCli = computePythonCliMeta(atom.doc);
}