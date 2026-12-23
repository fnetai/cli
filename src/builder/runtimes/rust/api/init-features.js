import fs from 'node:fs';
import path from 'node:path';
import fnetYaml from '@fnet/yaml';
import { initSecrets, secretsSaidOf } from '../../../common/secrets.js';
import { normalizeCliServes } from '../../../common/cli-serves.js';
import { evaluateFeatureCapabilities } from '../../../common/capabilities.js';
import {
  resolveLocalRef,
  extractInputSchemaFields,
  extractInputSchemaHelpLines as extractInputSchemaHelpPlainLines,
} from '../../../common/input-schema.js';
import { readProjectResources } from '../../../api/project-resources/index.js';
import { rustViewFlags } from './template-context.js';

export { resolveLocalRef };

/**
 * Convert an arbitrary project/package name (e.g. `@fnet/my-node`) into a valid Cargo crate name.
 * Cargo names must start with an ASCII letter or underscore and contain only `[a-z0-9_-]`.
 */
export function toCrateName(raw) {
  let name = String(raw || 'fnode')
    .trim()
    .toLowerCase()
    .replace(/^@/, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '');

  if (!name) name = 'fnode';
  if (/^[0-9]/.test(name)) name = `fnode-${name}`;
  return name;
}

/**
 * Strip Rust line comments, nested block comments, and string literals
 * so signature checks never match commented-out or quoted code.
 */
export function stripRustCommentsAndStrings(source) {
  let out = '';
  let i = 0;
  const n = source.length;

  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];

    // Line comment
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && source[i] !== '\n') i++;
      continue;
    }

    // Block comment (Rust allows nested /* /* ... */ */)
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (source[i] === '/' && source[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (source[i] === '*' && source[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      out += ' ';
      continue;
    }

    // Byte char literal b'...' or char literal '...' (preserving lifetimes like 'a or 'static)
    if ((ch === 'b' && next === "'") || ch === "'") {
      const q = ch === 'b' ? i + 1 : i;
      const afterQ = source[q + 1];
      if (afterQ === '\\') {
        let j = q + 2;
        if (j < n) j++;
        while (j < n && source[j] !== "'" && source[j] !== '\n') j++;
        if (j < n && source[j] === "'") {
          i = j + 1;
          out += "' '";
          continue;
        }
      } else if (afterQ !== undefined && afterQ !== "'" && afterQ !== '\n' && source[q + 2] === "'") {
        i = q + 3;
        out += "' '";
        continue;
      }
    }

    // Raw string literal r"...", r#"..."#, br#"..."#
    if ((ch === 'r' || (ch === 'b' && next === 'r')) && (source[i + (ch === 'b' ? 2 : 1)] === '"' || source[i + (ch === 'b' ? 2 : 1)] === '#')) {
      const start = i + (ch === 'b' ? 2 : 1);
      let hashes = 0;
      let j = start;
      while (j < n && source[j] === '#') {
        hashes++;
        j++;
      }
      if (j < n && source[j] === '"') {
        j++;
        const closing = '"' + '#'.repeat(hashes);
        const end = source.indexOf(closing, j);
        i = end === -1 ? n : end + closing.length;
        out += '""';
        continue;
      }
    }

    // Normal string literal
    if (ch === '"') {
      i++;
      while (i < n) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      out += '""';
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

/**
 * Return only top-level Rust items (brace depth 0) with comments, strings, char literals,
 * and nested block bodies (`impl`, `mod`, function bodies) collapsed to `{}`.
 */
export function stripRustToTopLevel(source) {
  const stripped = stripRustCommentsAndStrings(source);
  let out = '';
  let depth = 0;
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (ch === '{') {
      if (depth === 0) out += '{';
      depth++;
    } else if (ch === '}') {
      if (depth > 0) depth--;
      if (depth === 0) out += '}';
    } else if (depth === 0) {
      out += ch;
    }
  }
  return out;
}

/**
 * Detect whether the Rust Core declares a top-level `pub async fn default`.
 */
function detectAsyncCore(coreFilePath) {
  if (!coreFilePath || !fs.existsSync(coreFilePath)) return false;
  const source = fs.readFileSync(coreFilePath, 'utf8');
  const topLevel = stripRustToTopLevel(source);
  return /\bpub\s+async\s+fn\s+default\b/.test(topLevel);
}

/**
 * Format a JavaScript string as a valid Rust string literal (`"..."`), escaping `\` / `"`
 * and converting C0/C1 control characters to Rust `\u{hex}` syntax (JSON `\u0007` is invalid Rust).
 */
export function toRustStringLiteral(str) {
  let out = '"';
  for (const ch of String(str)) {
    const code = ch.codePointAt(0);
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      out += `\\u{${code.toString(16)}}`;
    } else {
      out += ch;
    }
  }
  out += '"';
  return out;
}

/**
 * Sanitize an arbitrary string for interpolation into a single-line Rust `//` comment,
 * turning line breaks (`\r`, `\n`, `\u2028`, `\u2029`) into visible escapes so user-controlled
 * keys can never break out of a comment into live Rust code (#374).
 */
export function escapeRustComment(str) {
  return String(str ?? '')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\u2028/g, '\\u{2028}')
    .replace(/\u2029/g, '\\u{2029}');
}

function extractInputSchemaHelpLines(schema) {
  return extractInputSchemaHelpPlainLines(schema).map(toRustStringLiteral);
}

/**
 * Normalize Rust runtime features on `atom.doc.features`.
 */
export default async function initFeaturesRust(apiContext) {
  const { atom, context, setProgress } = apiContext;
  setProgress('Initializing Rust features...');

  atom.doc.features = atom.doc.features || {};
  const features = atom.doc.features;
  features.runtime = features.runtime || {};

  // secrets: in fnode.yml (fnetai/cli#215 / #253 Phase 4).
  const secretNames = initSecrets({ atom, runtime: 'rust' });
  const secretsEnabled = features.secrets_enabled === true && Array.isArray(secretNames);
  const secretEntries = secretsEnabled
    ? (() => {
        const said = secretsSaidOf(atom);
        return secretNames.map((name) => ({
          nameLiteral: toRustStringLiteral(name),
          saidLiteral: toRustStringLiteral(said[name] || ''),
        }));
      })()
    : null;

  // Resolve output: schema identically to Bun: inline `output:` first, then `fnet/output.yaml`.
  let resolvedOutputSchema = null;
  if (atom.doc.output !== undefined && atom.doc.output !== null && typeof atom.doc.output === 'object' && !Array.isArray(atom.doc.output)) {
    resolvedOutputSchema = atom.doc.output;
  } else {
    const projectDir = context.project?.projectDir;
    const outputYamlPath = projectDir && path.resolve(projectDir, 'fnet', 'output.yaml');
    if (outputYamlPath && fs.existsSync(outputYamlPath)) {
      const parsed = (await fnetYaml({ file: outputYamlPath, tags: context.tags })).parsed;
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        resolvedOutputSchema = parsed;
      }
    }
  }

  // CLI feature normalization (enabled by default unless explicitly false)
  if (features.cli === false) {
    features.cli = { enabled: false };
  } else if (features.cli === true) {
    features.cli = { enabled: true };
  } else {
    features.cli = { enabled: true, ...(features.cli || {}) };
  }

  const crateName = toCrateName(atom.doc['cargo::name'] || atom.doc.name || atom.id);
  const libIdent = crateName.replace(/-/g, '_');
  const explicitCliBin = features.cli.bin;
  const binName = explicitCliBin || crateName;
  features.cli.bin = binName;

  const httpEnabled = features.cli?.http?.enabled === true;
  const webhookEnabled = features.cli?.webhook?.enabled === true;
  const websocketEnabled = features.cli?.websocket?.enabled === true;
  const httpServerEnabled = httpEnabled || webhookEnabled;

  evaluateFeatureCapabilities({
    runtime: 'rust',
    kind: atom.type === 'workflow' ? 'flow' : 'node',
    features,
    warn: console.warn,
  });

  // Project resources (cli.mcp.resources): for workflows, FlowFrontend.compile() already ran
  // readProjectResources(..., kind: 'flow') preserving readme/input/flows/bpmn. Only invoke
  // kind: 'node' here for fnode projects so non-MCP Rust projects keep byte-identical `.workspace/fnode.yml`.
  const mcpResourcesOpt = features.cli?.mcp?.resources;
  if (atom.type !== 'workflow' && mcpResourcesOpt !== undefined && mcpResourcesOpt !== null && mcpResourcesOpt !== false) {
    readProjectResources({ features, name: atom.doc.name || crateName, kind: 'node' });
  }

  const mcpEnabled = features.cli?.mcp?.enabled === true;
  const { anyServerEnabled } = rustViewFlags({ httpServerEnabled, websocketEnabled, mcpEnabled });
  if (anyServerEnabled) {
    // Normalize cli.port / cli.host / cli.serves using Bun's exact algorithm on
    // explicit cli.bin or atom.doc.name so switching runtimes reads the same env vars.
    normalizeCliServes(features.cli, explicitCliBin || atom.doc.name || crateName);
  }
  const rawHttpPath = String(features.cli?.http?.path || atom.doc.name || crateName).replace(/^\/+/, '');
  const httpPath = `/${rawHttpPath}`;
  let mcpToolConfig = null;
  if (mcpEnabled) {
    const rawTool = features.cli.mcp.tool;
    if (rawTool && typeof rawTool === 'object' && !Array.isArray(rawTool)) {
      if (rawTool.title !== undefined) rawTool.title = String(rawTool.title);
      if (rawTool.annotations !== undefined && (rawTool.annotations === null || typeof rawTool.annotations !== 'object' || Array.isArray(rawTool.annotations))) {
        throw new Error("The annotations of the project's tool (cli.mcp.tool.annotations) must be a map, such as readOnlyHint: true.");
      }
      if (rawTool.output === true) {
        if (!atom.doc.output) {
          throw new Error("cli.mcp.tool.output: true takes the project's output: schema, and the project file has none.");
        }
        rawTool.output = atom.doc.output;
      }
      if (rawTool.output === false || rawTool.output === null) delete rawTool.output;
      if (rawTool.output !== undefined && (typeof rawTool.output !== 'object' || Array.isArray(rawTool.output) || rawTool.output.type !== 'object')) {
        throw new Error("The output of the project's tool (cli.mcp.tool.output) must be a JSON schema of an object (type: object), as MCP takes it.");
      }
      mcpToolConfig = rawTool;
    } else {
      mcpToolConfig = {};
    }
  }

  const edition = String(features.runtime.edition || '2021');
  const profile = context.dev ? 'debug' : (features.runtime.profile || 'release');

  const isAsync = typeof features.runtime.async === 'boolean'
    ? features.runtime.async
    : detectAsyncCore(atom.coreFilePath);

  const version = String(atom.doc['cargo::version'] || atom.doc.version || '0.1.0');
  const kindLabel = atom.type === 'workflow' ? 'flow' : 'node';
  const description = String(atom.doc.description || atom.doc.title || `${crateName} (Flownet Rust ${kindLabel})`);
  // Only set license when explicitly stated by the project (never assume MIT).
  const license = atom.doc.license ? String(atom.doc.license) : null;
  const hasInputSchema = Boolean(atom.doc.input && typeof atom.doc.input === 'object' && !Array.isArray(atom.doc.input));
  const validateInput = features.runtime.validate_input !== false && hasInputSchema;
  const inputSchemaFields = extractInputSchemaFields(atom.doc.input, { resolveRefs: validateInput });
  const inputSchemaHelpLiterals = extractInputSchemaHelpLines(atom.doc.input);

  features.rust = {
    crateName,
    libIdent,
    binName,
    version,
    description,
    license,
    edition,
    profile,
    isAsync,
    inputSchemaFields,
    ...(inputSchemaHelpLiterals.length > 0 ? { inputSchemaHelpLiterals } : {}),
    ...(apiContext.flowDisableJsonFlag ? { disableJsonFlag: true } : {}),
    ...(validateInput ? { validateInput: true, inputSchemaJson: JSON.stringify(atom.doc.input) } : {}),
    ...(resolvedOutputSchema ? { outputSchemaLiteral: toRustStringLiteral(JSON.stringify(resolvedOutputSchema)) } : {}),
    ...(secretsEnabled ? { secretsEnabled: true, secretEntries } : {}),
    ...(httpEnabled ? { httpEnabled: true, httpPath } : {}),
    ...(webhookEnabled ? { webhookEnabled: true } : {}),
    ...(websocketEnabled ? { websocketEnabled: true } : {}),
    ...(httpServerEnabled ? { httpServerEnabled: true } : {}),
    ...(mcpEnabled ? (() => {
      const mcpInputSchema = hasInputSchema
        ? atom.doc.input
        : { type: 'object', properties: {}, required: [] };
      const rawMcpPath = String(features.cli.mcp.path || 'mcp').replace(/^\/+/, '');
      const mcpPath = rawMcpPath ? `/${rawMcpPath}` : '/mcp';
      const rawSessionIdle = Number(features.cli.mcp.session_idle ?? 1800);
      const mcpSessionIdleMs = Number.isFinite(rawSessionIdle) && rawSessionIdle > 0
        ? Math.max(100, Math.round(rawSessionIdle * 1000))
        : 1_800_000;
      const mcpHosts = Array.isArray(features.cli.mcp.hosts)
        ? features.cli.mcp.hosts.map(String)
        : null;
      const mcpOrigins = Array.isArray(features.cli.mcp.origins)
        ? features.cli.mcp.origins.map(String)
        : null;
      const mcpHttpEndpointEnabled = features.cli.mcp.http === true;
      const mcpWsEndpointEnabled = features.cli.mcp.ws === true;
      const rawFlowTools = Array.isArray(features.mcp_tools) && features.mcp_tools.length > 0
        ? features.mcp_tools
        : null;
      const mcpFlowTools = rawFlowTools
        ? rawFlowTools.map((t) => {
            const toolInput = (t.input && typeof t.input === 'object' && !Array.isArray(t.input))
              ? t.input
              : { type: 'object', properties: {} };
            const changes = Array.isArray(t.changes) && t.changes.length > 0
              ? t.changes.map((c) => ({
                  uriLiteral: toRustStringLiteral(c.uri),
                  variableLiterals: (c.variables || []).map(toRustStringLiteral),
                  lists: Boolean(c.lists),
                }))
              : null;
            return {
              flowNameLiteral: toRustStringLiteral(t.flow),
              nameLiteral: toRustStringLiteral(t.name),
              ...(t.title !== undefined ? { titleLiteral: toRustStringLiteral(t.title) } : {}),
              descriptionLiteral: toRustStringLiteral(t.description || ''),
              inputSchemaJson: JSON.stringify(toolInput),
              ...(t.output ? { outputSchemaJson: JSON.stringify(t.output) } : {}),
              ...(t.annotations ? { annotationsJson: JSON.stringify(t.annotations) } : {}),
              ...(changes ? { changes } : {}),
            };
          })
        : null;
      const rawFlowResources = Array.isArray(features.mcp_resources) && features.mcp_resources.length > 0
        ? features.mcp_resources
        : null;
      const mcpFlowResources = rawFlowResources
        ? rawFlowResources.map((r) => {
            const meta = r.metadata || {};
            const updatesEveryMs = typeof r.updates?.every === 'number' && Number.isFinite(r.updates.every)
              ? Math.max(100, Math.round(r.updates.every * 1000))
              : undefined;
            const updatesWatchLiterals = Array.isArray(r.updates?.watch) && r.updates.watch.length > 0
              ? r.updates.watch.map(toRustStringLiteral)
              : undefined;
            return {
              flowNameLiteral: toRustStringLiteral(r.flow),
              nameLiteral: toRustStringLiteral(r.name),
              uriLiteral: toRustStringLiteral(r.uri),
              isTemplate: Boolean(r.template),
              variableLiterals: (r.variables || []).map(toRustStringLiteral),
              ...(meta.title !== undefined ? { titleLiteral: toRustStringLiteral(meta.title) } : {}),
              ...(meta.description !== undefined ? { descriptionLiteral: toRustStringLiteral(meta.description) } : {}),
              ...(meta.mimeType !== undefined ? { mimeTypeLiteral: toRustStringLiteral(meta.mimeType) } : {}),
              ...(meta.annotations !== undefined ? { annotationsJson: JSON.stringify(meta.annotations) } : {}),
              ...(r.list ? { listFlowNameLiteral: toRustStringLiteral(r.list) } : {}),
              ...(updatesEveryMs !== undefined ? { updatesEveryMs } : {}),
              ...(updatesWatchLiterals ? { updatesWatchLiterals } : {}),
            };
          })
        : null;
      const rawFlowPrompts = Array.isArray(features.mcp_prompts) && features.mcp_prompts.length > 0
        ? features.mcp_prompts
        : null;
      const KIND_TO_VARIANT = {
        number: 'Number',
        boolean: 'Boolean',
        array: 'Array',
        object: 'Object',
      };
      const mcpFlowPrompts = rawFlowPrompts
        ? rawFlowPrompts.map((p) => {
            const props = p.arguments?.properties || {};
            const requiredSet = new Set(Array.isArray(p.arguments?.required) ? p.arguments.required : []);
            const kinds = p.kinds || {};
            const args = Object.entries(props).map(([argName, prop]) => ({
              nameLiteral: toRustStringLiteral(argName),
              ...(prop?.description !== undefined ? { descriptionLiteral: toRustStringLiteral(prop.description) } : {}),
              required: requiredSet.has(argName),
              kindVariant: (Object.hasOwn(kinds, argName) && Object.hasOwn(KIND_TO_VARIANT, kinds[argName]))
                ? KIND_TO_VARIANT[kinds[argName]]
                : 'String',
            }));
            return {
              flowNameLiteral: toRustStringLiteral(p.flow),
              nameLiteral: toRustStringLiteral(p.name),
              ...(p.title !== undefined ? { titleLiteral: toRustStringLiteral(p.title) } : {}),
              ...(p.description !== undefined ? { descriptionLiteral: toRustStringLiteral(p.description) } : {}),
              arguments: args,
            };
          })
        : null;
      const rawComp = features.mcp_completions;
      const hasResourceCompletions = Array.isArray(rawComp?.resources) && rawComp.resources.length > 0;
      const hasPromptCompletions = Array.isArray(rawComp?.prompts) && rawComp.prompts.length > 0;
      const mcpCompletions = (hasResourceCompletions || hasPromptCompletions)
        ? {
            resources: (rawComp.resources || []).map((c) => ({
              uriLiteral: toRustStringLiteral(c.uri),
              variableLiteral: toRustStringLiteral(c.variable),
              ...(Array.isArray(c.values) ? { valueLiterals: c.values.map(toRustStringLiteral) } : {}),
              ...(c.flow ? { flowNameLiteral: toRustStringLiteral(c.flow) } : {}),
            })),
            prompts: (rawComp.prompts || []).map((c) => ({
              nameLiteral: toRustStringLiteral(c.name),
              argumentLiteral: toRustStringLiteral(c.argument),
              ...(Array.isArray(c.values) ? { valueLiterals: c.values.map(toRustStringLiteral) } : {}),
              ...(c.flow ? { flowNameLiteral: toRustStringLiteral(c.flow) } : {}),
            })),
            knownResourceLiterals: (rawComp.knownResources || []).map(toRustStringLiteral),
            knownPromptLiterals: (rawComp.knownPrompts || []).map(toRustStringLiteral),
          }
        : null;
      const mcpSubscriptions = features.mcp_subscriptions === true;
      const mcpUpdates = features.mcp_updates === true;
      return {
        mcpEnabled: true,
        mcpServerNameLiteral: toRustStringLiteral(features.cli.mcp.name || atom.doc.name || crateName),
        mcpServerVersionLiteral: toRustStringLiteral(atom.doc.version || '0.0.1'),
        mcpToolNameLiteral: toRustStringLiteral(mcpToolConfig.name || atom.doc.name || crateName),
        ...(mcpToolConfig.title ? { mcpToolTitleLiteral: toRustStringLiteral(mcpToolConfig.title) } : {}),
        mcpToolDescriptionLiteral: toRustStringLiteral(mcpToolConfig.description || atom.doc.description || ''),
        mcpToolInputSchemaJson: JSON.stringify(mcpInputSchema),
        mcpToolInputSchemaPrettyJson: JSON.stringify(mcpInputSchema, null, 2),
        mcpToolHasInputSchema: hasInputSchema,
        ...(mcpToolConfig.output ? { mcpToolOutputSchemaJson: JSON.stringify(mcpToolConfig.output) } : {}),
        ...(mcpToolConfig.annotations ? { mcpToolAnnotationsJson: JSON.stringify(mcpToolConfig.annotations) } : {}),
        ...(mcpFlowTools ? { mcpFlowTools } : {}),
        ...(mcpFlowResources ? { mcpFlowResources } : {}),
        ...(mcpFlowPrompts ? { mcpFlowPrompts } : {}),
        ...(mcpCompletions ? { mcpCompletions } : {}),
        ...(mcpSubscriptions ? { mcpSubscriptions: true } : {}),
        ...(mcpUpdates ? { mcpUpdates: true } : {}),
        mcpPathLiteral: toRustStringLiteral(mcpPath),
        mcpSessionIdleMs,
        ...(mcpHosts ? { mcpHostLiterals: mcpHosts.map(toRustStringLiteral) } : {}),
        ...(mcpOrigins ? { mcpOriginLiterals: mcpOrigins.map(toRustStringLiteral) } : {}),
        ...(mcpHttpEndpointEnabled ? { mcpHttpEndpointEnabled: true, mcpHttpInputPathLiteral: toRustStringLiteral(`${mcpPath}/input`) } : {}),
        ...(mcpWsEndpointEnabled ? { mcpWsEndpointEnabled: true, mcpWsPathLiteral: toRustStringLiteral(`${mcpPath}/ws`) } : {}),
      };
    })() : {}),
    ...(anyServerEnabled && features.cli.serves ? { cliServes: features.cli.serves } : {}),
    ...(anyServerEnabled && features.cli.port !== undefined ? { cliPort: features.cli.port } : {}),
    ...(anyServerEnabled && features.cli.host !== undefined ? { cliHost: features.cli.host } : {}),
  };
}
