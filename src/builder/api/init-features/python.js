import fs from 'node:fs';
import path from 'node:path';
import fnetYaml from '@fnet/yaml';
import { initSecrets, secretsSaidOf } from '../../common/secrets.js';
import { normalizeCliServes } from '../../common/cli-serves.js';
import { formatPythonRequirement, normalizePythonDependencies } from '../../common/python-requirements.js';
import {
  extractInputSchemaFields,
  extractInputSchemaHelpLines,
} from '../../common/input-schema.js';
import { readProjectResources } from '../project-resources/index.js';

export const PYTHON_JSONSCHEMA_VERSION = '4.26.0';
export const PYTHON_H11_VERSION = '0.16.0';
export const PYTHON_WEBSOCKETS_VERSION = '15.0.1';
export const PYTHON_MCP_VERSION = '2.3.0';
export const PYTHON_PYYAML_VERSION = '6.0.3';

function parsePep440Tuple(raw) {
  const cleaned = String(raw || '').trim().replace(/\.\*$/, '');
  const m = cleaned.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?(.*)$/);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = m[2] !== undefined ? Number(m[2]) : 0;
  const patch = m[3] !== undefined ? Number(m[3]) : 0;
  const suffix = (m[4] || '').trim();
  // Any pre-release suffix (a/b/rc/dev) sorts strictly below the final release.
  const isPrerelease = /^(a|alpha|b|beta|c|rc|pre|preview|\.dev)/i.test(suffix);
  return { major, minor, patch, isPrerelease };
}

function cmpVersion(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.isPrerelease !== b.isPrerelease) return a.isPrerelease ? -1 : 1;
  return 0;
}

const MIN_H11 = { major: 0, minor: 16, patch: 0, isPrerelease: false };
const MIN_WEBSOCKETS = { major: 14, minor: 0, patch: 0, isPrerelease: false };
const MIN_MCP = { major: 2, minor: 0, patch: 0, isPrerelease: false };
const MIN_PYYAML = { major: 6, minor: 0, patch: 0, isPrerelease: false };

function assertSafePythonPackagePin(dependencies, { pkgName, minVersion, minLabel, defaultVersion, reason }) {
  if (!dependencies) return;
  const entries = Array.isArray(dependencies)
    ? dependencies
    : normalizePythonDependencies(dependencies);

  for (const dep of entries) {
    const req = formatPythonRequirement(dep);
    if (!req) continue;
    const nameMatch = req.match(/^([A-Za-z0-9_.-]+)(?:\[[^\]]*\])?\s*(.*)$/);
    if (!nameMatch) continue;
    if (nameMatch[1].toLowerCase() !== pkgName) continue;

    const specStr = (nameMatch[2] || '').trim();
    if (!specStr) {
      throw new Error(
        `${reason} requires ${pkgName}>=${minLabel}; found unpinned "${req}". Pin ${pkgName}>=${minLabel} or remove ${pkgName} from dependencies to use the default ${pkgName}==${defaultVersion}.`
      );
    }

    const clauses = specStr.split(',').map((s) => s.trim()).filter(Boolean);
    let enforcesFloor = false;

    for (const clause of clauses) {
      const cm = clause.match(/^(===|==|~=|\!=|<=|>=|<|>)\s*(.+)$/);
      if (!cm) {
        throw new Error(
          `${reason} requires ${pkgName}>=${minLabel}; cannot verify specifier "${req}".`
        );
      }
      const [, op, verRaw] = cm;
      const ver = parsePep440Tuple(verRaw);
      if (!ver) {
        throw new Error(
          `${reason} requires ${pkgName}>=${minLabel}; invalid version in "${req}".`
        );
      }
      const cmp = cmpVersion(ver, minVersion);
      if (op === '==' || op === '===' || op === '~=' || op === '>=' || op === '>') {
        if (cmp < 0) {
          throw new Error(
            `${reason} requires ${pkgName}>=${minLabel}; found "${req}". Update or remove the ${pkgName} pin in dependencies.`
          );
        }
        enforcesFloor = true;
      } else if (op === '<' && cmp <= 0) {
        throw new Error(
          `${reason} requires ${pkgName}>=${minLabel}; found "${req}". Update or remove the ${pkgName} pin in dependencies.`
        );
      } else if (op === '<=' && cmp < 0) {
        throw new Error(
          `${reason} requires ${pkgName}>=${minLabel}; found "${req}". Update or remove the ${pkgName} pin in dependencies.`
        );
      }
    }

    if (!enforcesFloor) {
      throw new Error(
        `${reason} requires ${pkgName}>=${minLabel}; found "${req}" without a >=${minLabel} lower bound. Update or remove the ${pkgName} pin in dependencies.`
      );
    }
  }
}

/**
 * Refuse any user-declared `h11` pin that allows versions below 0.16.0
 * (older h11 releases reintroduce CVE-2025-43859 request-smuggling bugs).
 */
export function assertSafePythonH11Pin(dependencies) {
  return assertSafePythonPackagePin(dependencies, {
    pkgName: 'h11',
    minVersion: MIN_H11,
    minLabel: '0.16.0',
    defaultVersion: PYTHON_H11_VERSION,
    reason: 'Python HTTP/webhook server (CVE-2025-43859)',
  });
}

/**
 * Refuse any user-declared `websockets` pin below 14.0 (websockets.asyncio.server API).
 */
export function assertSafePythonWebsocketsPin(dependencies) {
  return assertSafePythonPackagePin(dependencies, {
    pkgName: 'websockets',
    minVersion: MIN_WEBSOCKETS,
    minLabel: '14.0',
    defaultVersion: PYTHON_WEBSOCKETS_VERSION,
    reason: 'Python WebSocket server (websockets.asyncio.server)',
  });
}

/**
 * Refuse any user-declared `mcp` pin below 2.0.0 (official MCP Python SDK v2 API).
 */
export function assertSafePythonMcpPin(dependencies) {
  return assertSafePythonPackagePin(dependencies, {
    pkgName: 'mcp',
    minVersion: MIN_MCP,
    minLabel: '2.0.0',
    defaultVersion: PYTHON_MCP_VERSION,
    reason: 'Python MCP server (mcp SDK v2)',
  });
}

/**
 * Refuse any user-declared `pyyaml` pin below 6.0 (SafeLoader / CSafeLoader event API).
 */
export function assertSafePythonPyyamlPin(dependencies) {
  return assertSafePythonPackagePin(dependencies, {
    pkgName: 'pyyaml',
    minVersion: MIN_PYYAML,
    minLabel: '6.0',
    defaultVersion: PYTHON_PYYAML_VERSION,
    reason: 'Python secrets: YAML 1.2 reader (PyYAML)',
  });
}

/**
 * Compute Python CLI metadata from `atom.doc` without mutating `atom.doc.features`,
 * so `.workspace/fnode.yml` stays byte-identical on existing Python projects.
 */
export function computePythonCliMeta(doc = {}, { resolvedOutputSchema = undefined } = {}) {
  const runtime = doc.features?.runtime || {};
  const cli = (doc.features?.cli && typeof doc.features.cli === 'object' && !Array.isArray(doc.features.cli))
    ? doc.features.cli
    : {};
  const inputSchema = (doc.input && typeof doc.input === 'object' && !Array.isArray(doc.input))
    ? doc.input
    : null;
  const outputSchema = resolvedOutputSchema !== undefined
    ? resolvedOutputSchema
    : ((doc.output && typeof doc.output === 'object' && !Array.isArray(doc.output)) ? doc.output : null);
  const secretsEnabled = Boolean(
    doc.features?.secrets_enabled === true ||
    (Object.hasOwn(doc, 'secrets') && doc.secrets && typeof doc.secrets === 'object' && !Array.isArray(doc.secrets))
  );
  const secretNames = secretsEnabled
    ? (Array.isArray(doc.features?.secret_names) ? doc.features.secret_names : Object.keys(doc.secrets || {}))
    : [];
  const secretEntries = secretsEnabled
    ? (() => {
        const said = secretsSaidOf({ doc });
        return secretNames.map((name) => ({ name, said: said[name] || '' }));
      })()
    : [];
  const validateInput = runtime.validate_input === true && Boolean(inputSchema);
  // Input schema validation requires typed CLI flags (--count 5 -> 5, --flag -> True),
  // so enabling validate_input: true implies typed_flags automatically.
  const typedFlags = runtime.typed_flags === true || runtime.validate_input === true;
  const pipelineEnabled = cli.pipeline?.enabled === true;
  const httpEnabled = cli.http?.enabled === true;
  const webhookEnabled = cli.webhook?.enabled === true;
  const wsEnabled = cli.websocket?.enabled === true;
  const mcpResourcesOpt = cli.mcp?.resources;
  const mcpImpliedByResources =
    cli.enabled !== false &&
    cli.mcp !== false &&
    cli.mcp?.enabled !== false &&
    (mcpResourcesOpt === true ||
      (Array.isArray(mcpResourcesOpt) &&
        mcpResourcesOpt.some((one) => String(one) === 'readme' || String(one) === 'input')));
  const mcpEnabled = cli.mcp?.enabled === true || mcpImpliedByResources;
  const mcpHttpEndpointEnabled = mcpEnabled && cli.mcp?.http === true;
  const mcpWsEndpointEnabled = mcpEnabled && cli.mcp?.ws === true;
  const httpServerEnabled = httpEnabled || webhookEnabled;
  const anyServerEnabled = httpServerEnabled || wsEnabled || mcpEnabled;
  const anyExtraMode = Boolean(pipelineEnabled || anyServerEnabled);

  let mcpToolConfig = {};
  if (mcpEnabled) {
    const rawTool = cli.mcp?.tool;
    if (rawTool && typeof rawTool === 'object' && !Array.isArray(rawTool)) {
      mcpToolConfig = { ...rawTool };
      if (mcpToolConfig.title !== undefined) {
        mcpToolConfig.title = String(mcpToolConfig.title);
      }
      if (
        mcpToolConfig.annotations !== undefined &&
        (mcpToolConfig.annotations === null ||
          typeof mcpToolConfig.annotations !== 'object' ||
          Array.isArray(mcpToolConfig.annotations))
      ) {
        throw new Error(
          "The annotations of the project's tool (cli.mcp.tool.annotations) must be a map, such as readOnlyHint: true."
        );
      }
      if (mcpToolConfig.output === true) {
        if (!doc.output) {
          throw new Error(
            "cli.mcp.tool.output: true takes the project's output: schema, and the project file has none."
          );
        }
        mcpToolConfig.output = doc.output;
      }
      if (mcpToolConfig.output === false || mcpToolConfig.output === null) {
        delete mcpToolConfig.output;
      }
      if (
        mcpToolConfig.output !== undefined &&
        (typeof mcpToolConfig.output !== 'object' ||
          Array.isArray(mcpToolConfig.output) ||
          mcpToolConfig.output.type !== 'object')
      ) {
        throw new Error(
          "The output of the project's tool (cli.mcp.tool.output) must be a JSON schema of an object (type: object), as MCP takes it."
        );
      }
    }
  }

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
  if (wsEnabled) availableModes.push('websocket');
  if (mcpEnabled) availableModes.push('mcp');

  const mcpInputSchema = inputSchema || { type: 'object', properties: {}, required: [] };
  const mcpNeedsValidation = Boolean(mcpEnabled && (inputSchema || mcpToolConfig.output));
  const needsSchemaValidator = Boolean(validateInput || mcpNeedsValidation);

  const requiredPackages = [];
  if (needsSchemaValidator) {
    requiredPackages.push({ package: 'jsonschema', version: PYTHON_JSONSCHEMA_VERSION });
  }
  if (httpServerEnabled) {
    assertSafePythonH11Pin(doc.dependencies);
    requiredPackages.push({ package: 'h11', version: PYTHON_H11_VERSION });
  } else if (mcpEnabled) {
    // mcp==2.3.0 pulls h11>=0.16 transitively; still enforce the CVE-2025-43859 floor on user pins.
    assertSafePythonH11Pin(doc.dependencies);
  }
  if (wsEnabled || mcpWsEndpointEnabled) {
    assertSafePythonWebsocketsPin(doc.dependencies);
    requiredPackages.push({ package: 'websockets', version: PYTHON_WEBSOCKETS_VERSION });
  }
  if (mcpEnabled) {
    assertSafePythonMcpPin(doc.dependencies);
    requiredPackages.push({ package: 'mcp', version: PYTHON_MCP_VERSION });
  }
  if (secretsEnabled) {
    assertSafePythonPyyamlPin(doc.dependencies);
    requiredPackages.push({ package: 'PyYAML', version: PYTHON_PYYAML_VERSION });
  }

  const rawMcpPath = String(cli.mcp?.path || 'mcp').replace(/^\/+/, '');
  const mcpPath = rawMcpPath ? `/${rawMcpPath}` : '/mcp';
  const rawSessionIdle = Number(cli.mcp?.session_idle ?? 1800);
  const mcpSessionIdleSeconds =
    Number.isFinite(rawSessionIdle) && rawSessionIdle > 0
      ? Math.max(0.1, rawSessionIdle)
      : 1800;
  const mcpHosts = Array.isArray(cli.mcp?.hosts) ? cli.mcp.hosts.map(String) : null;
  const mcpOrigins = Array.isArray(cli.mcp?.origins) ? cli.mcp.origins.map(String) : null;
  return {
    typedFlags,
    validateInput,
    pipelineEnabled,
    httpEnabled,
    webhookEnabled,
    wsEnabled,
    mcpEnabled,
    mcpNeedsValidation,
    mcpHttpEndpointEnabled,
    mcpWsEndpointEnabled,
    httpServerEnabled,
    anyServerEnabled,
    anyExtraMode,
    needsSchemaValidator,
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
    secretsEnabled,
    secretEntries,
    outputSchemaJson: outputSchema ? JSON.stringify(outputSchema) : null,
    resolvedOutputSchema: outputSchema,
    ...(mcpEnabled ? {
      mcpServerName: String(cli.mcp?.name || doc.name || 'fnode'),
      mcpServerVersion: String(doc.version || '0.0.1'),
      mcpToolName: String(mcpToolConfig.name || doc.name || 'fnode'),
      mcpToolTitle: mcpToolConfig.title !== undefined ? mcpToolConfig.title : null,
      mcpToolDescription: String(mcpToolConfig.description || doc.description || ''),
      mcpToolHasInputSchema: Boolean(inputSchema),
      mcpToolInputSchemaJson: JSON.stringify(mcpInputSchema),
      mcpToolInputSchemaPrettyJson: JSON.stringify(mcpInputSchema, null, 2),
      mcpToolOutputSchemaJson: mcpToolConfig.output ? JSON.stringify(mcpToolConfig.output) : null,
      mcpToolAnnotationsJson: mcpToolConfig.annotations ? JSON.stringify(mcpToolConfig.annotations) : null,
      mcpPath,
      mcpSessionIdleSeconds,
      mcpHosts,
      mcpOrigins,
      mcpHttpInputPath: `${mcpPath}/input`,
      mcpWsPath: `${mcpPath}/ws`,
    } : {}),
  };
}

export default async function initPythonFeature(apiContext) {
  const { atom, context, setProgress } = apiContext;
  setProgress('Initializing features...');

  atom.doc.features = atom.doc.features || {};
  const features = atom.doc.features;

  // secrets: in fnode.yml (fnetai/cli#215 / #253 Phase 6.5).
  initSecrets({ atom, runtime: 'python' });

  // Resolve output: schema identically to Bun & Rust: inline `output:` first, then `fnet/output.yaml`.
  let resolvedOutputSchema = null;
  if (atom.doc.output !== undefined && atom.doc.output !== null && typeof atom.doc.output === 'object' && !Array.isArray(atom.doc.output)) {
    resolvedOutputSchema = atom.doc.output;
  } else {
    const projectDir = context?.project?.projectDir;
    const outputYamlPath = projectDir && path.resolve(projectDir, 'fnet', 'output.yaml');
    if (outputYamlPath && fs.existsSync(outputYamlPath)) {
      const parsed = (await fnetYaml({ file: outputYamlPath, tags: context?.tags })).parsed;
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        resolvedOutputSchema = parsed;
      }
    }
  }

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

  // Project resources (cli.mcp.resources): only invoke when declared so non-MCP Python projects
  // keep byte-identical `.workspace/fnode.yml`.
  const mcpResourcesOpt = features.cli?.mcp?.resources;
  if (mcpResourcesOpt !== undefined && mcpResourcesOpt !== null && mcpResourcesOpt !== false) {
    readProjectResources({ features, name: atom.doc.name, kind: 'node' });
  }

  atom.pythonCli = computePythonCliMeta(atom.doc, { resolvedOutputSchema });
}