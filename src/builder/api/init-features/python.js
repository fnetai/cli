import { initSecrets } from '../../common/secrets.js';
import { normalizeCliServes } from '../../common/cli-serves.js';
import { formatPythonRequirement, normalizePythonDependencies } from '../../common/python-requirements.js';
import {
  extractInputSchemaFields,
  extractInputSchemaHelpLines,
} from '../../common/input-schema.js';

export const PYTHON_JSONSCHEMA_VERSION = '4.26.0';
export const PYTHON_H11_VERSION = '0.16.0';
export const PYTHON_WEBSOCKETS_VERSION = '15.0.1';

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
  const wsEnabled = cli.websocket?.enabled === true;
  const httpServerEnabled = httpEnabled || webhookEnabled;
  const anyServerEnabled = httpServerEnabled || wsEnabled;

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

  const requiredPackages = [];
  if (validateInput) {
    requiredPackages.push({ package: 'jsonschema', version: PYTHON_JSONSCHEMA_VERSION });
  }
  if (httpServerEnabled) {
    assertSafePythonH11Pin(doc.dependencies);
    requiredPackages.push({ package: 'h11', version: PYTHON_H11_VERSION });
  }
  if (wsEnabled) {
    assertSafePythonWebsocketsPin(doc.dependencies);
    requiredPackages.push({ package: 'websockets', version: PYTHON_WEBSOCKETS_VERSION });
  }

  return {
    typedFlags,
    validateInput,
    pipelineEnabled,
    httpEnabled,
    webhookEnabled,
    wsEnabled,
    httpServerEnabled,
    anyServerEnabled,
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