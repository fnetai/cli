import { initSecrets } from '../../common/secrets.js';
import {
  extractInputSchemaFields,
  extractInputSchemaHelpLines,
} from '../../common/input-schema.js';

export const PYTHON_JSONSCHEMA_VERSION = '4.26.0';

/**
 * Compute Python CLI metadata from `atom.doc` without mutating `atom.doc.features`,
 * so `.workspace/fnode.yml` stays byte-identical on existing Python projects.
 */
export function computePythonCliMeta(doc = {}) {
  const runtime = doc.features?.runtime || {};
  const inputSchema = (doc.input && typeof doc.input === 'object' && !Array.isArray(doc.input))
    ? doc.input
    : null;
  const validateInput = runtime.validate_input === true && Boolean(inputSchema);
  // Input schema validation requires typed CLI flags (--count 5 -> 5, --flag -> True),
  // so enabling validate_input: true implies typed_flags automatically.
  const typedFlags = runtime.typed_flags === true || runtime.validate_input === true;
  const pipelineEnabled = doc.features?.cli?.pipeline?.enabled === true;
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
  const requiredPackages = validateInput
    ? [{ package: 'jsonschema', version: PYTHON_JSONSCHEMA_VERSION }]
    : [];

  return {
    typedFlags,
    validateInput,
    pipelineEnabled,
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