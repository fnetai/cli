import fs from 'node:fs';
import path from 'node:path';
import fnetYaml from '@fnet/yaml';
import { initSecrets, secretsSaidOf } from '../../../common/secrets.js';
import { normalizeCliServes } from '../../../common/cli-serves.js';
import { readProjectResources } from '../../../api/project-resources/index.js';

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

const MAX_SCHEMA_DEPTH = 16;

/**
 * Resolve a local JSON Pointer `#/...` within `rootSchema` (with cycle guard).
 */
export function resolveLocalRef(rootSchema, schema, seen = new Set()) {
  if (!schema || typeof schema !== 'object' || typeof schema.$ref !== 'string') return schema;
  const ref = schema.$ref;
  if (!ref.startsWith('#/') || seen.has(ref)) return schema;
  const nextSeen = new Set(seen);
  nextSeen.add(ref);
  let cur = rootSchema;
  for (const rawSeg of ref.slice(2).split('/')) {
    const seg = rawSeg.replace(/~1/g, '/').replace(/~0/g, '~');
    if (cur && typeof cur === 'object' && Object.hasOwn(cur, seg)) {
      cur = cur[seg];
    } else {
      return schema;
    }
  }
  return resolveLocalRef(rootSchema, cur, nextSeen);
}

/**
 * Flatten JSON Schema `properties` into a lookup list of `(dottedKey, type, itemType)`
 * so the generated Rust CLI parses flag values according to the project's `input:` schema.
 * `$ref` resolution is gated on `resolveRefs` (only enabled when `validate_input: true`) so
 * flag-off existing projects stay byte-identical; cyclic `$ref`s are stopped via `visitedRefs` + depth limit.
 */
function extractInputSchemaFields(
  schema,
  { prefix = '', out = [], rootSchema = schema, resolveRefs = false, visitedRefs = new Set(), depth = 0 } = {}
) {
  if (!schema || typeof schema !== 'object' || (resolveRefs && depth > MAX_SCHEMA_DEPTH)) return out;
  let activeVisited = visitedRefs;
  let resolved = schema;
  if (resolveRefs && typeof schema.$ref === 'string' && schema.$ref.startsWith('#/')) {
    if (visitedRefs.has(schema.$ref)) return out;
    activeVisited = new Set(visitedRefs);
    activeVisited.add(schema.$ref);
    resolved = resolveLocalRef(rootSchema, schema, visitedRefs);
  }
  if (!resolved || typeof resolved !== 'object') return out;
  const props = resolved.properties;
  if (!props || typeof props !== 'object') return out;

  for (const [key, rawProp] of Object.entries(props)) {
    if (!rawProp || typeof rawProp !== 'object') continue;
    let propVisited = activeVisited;
    let prop = rawProp;
    if (resolveRefs && typeof rawProp.$ref === 'string' && rawProp.$ref.startsWith('#/')) {
      if (activeVisited.has(rawProp.$ref)) continue;
      propVisited = new Set(activeVisited);
      propVisited.add(rawProp.$ref);
      prop = resolveLocalRef(rootSchema, rawProp, activeVisited);
    }
    if (!prop || typeof prop !== 'object') continue;
    const fullKey = prefix ? `${prefix}.${key}` : key;
    const rawType = Array.isArray(prop.type)
      ? prop.type.find(t => t !== 'null') || prop.type[0]
      : prop.type;

    let itemType = null;
    if (rawType === 'array' && prop.items && typeof prop.items === 'object') {
      const resolvedItems = resolveRefs ? resolveLocalRef(rootSchema, prop.items, propVisited) : prop.items;
      itemType = Array.isArray(resolvedItems?.type)
        ? resolvedItems.type.find(t => t !== 'null') || resolvedItems.type[0]
        : (resolvedItems?.type || null);
    }

    if (typeof rawType === 'string') {
      out.push({ key: fullKey, type: rawType, itemType });
    }
    if (prop.properties && typeof prop.properties === 'object') {
      extractInputSchemaFields(prop, {
        prefix: fullKey,
        out,
        rootSchema,
        resolveRefs,
        visitedRefs: propVisited,
        depth: depth + 1,
      });
    }
  }
  return out;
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
 * Strip ASCII/C1 control characters from human-readable help text and collapse whitespace.
 */
function sanitizeHelpText(str) {
  return String(str)
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Build formatted `--help` Rust string literals from `input:` JSON Schema properties
 * (flag name, type, required, description, default, enum).
 * Resolves local `#/...` `$ref` pointers with a visited-set + depth cycle guard so
 * recursive `$ref` schemas never overflow the stack.
 */
function extractInputSchemaHelpLines(
  schema,
  { prefix = '', entries = [], rootSchema = schema, visitedRefs = new Set(), depth = 0 } = {}
) {
  if (!schema || typeof schema !== 'object' || depth > MAX_SCHEMA_DEPTH) return [];
  let activeVisited = visitedRefs;
  let resolved = schema;
  if (typeof schema.$ref === 'string' && schema.$ref.startsWith('#/')) {
    if (visitedRefs.has(schema.$ref)) return [];
    activeVisited = new Set(visitedRefs);
    activeVisited.add(schema.$ref);
    resolved = resolveLocalRef(rootSchema, schema, visitedRefs);
  }
  if (!resolved || typeof resolved !== 'object') return [];
  const props = resolved.properties;
  if (!props || typeof props !== 'object') return [];

  const requiredSet = new Set(Array.isArray(resolved.required) ? resolved.required : []);

  for (const [key, rawProp] of Object.entries(props)) {
    if (!rawProp || typeof rawProp !== 'object') continue;
    let propVisited = activeVisited;
    let prop = rawProp;
    let isCycleRef = false;
    if (typeof rawProp.$ref === 'string' && rawProp.$ref.startsWith('#/')) {
      if (activeVisited.has(rawProp.$ref)) {
        isCycleRef = true;
      } else {
        propVisited = new Set(activeVisited);
        propVisited.add(rawProp.$ref);
        prop = resolveLocalRef(rootSchema, rawProp, activeVisited);
      }
    }
    if (!prop || typeof prop !== 'object') continue;
    const fullKey = prefix ? `${prefix}.${key}` : key;
    const rawType = Array.isArray(prop.type)
      ? prop.type.join('|')
      : (prop.type || (isCycleRef ? 'object' : 'any'));

    let typeLabel = rawType;
    if (rawType === 'array' && prop.items && typeof prop.items === 'object') {
      const resolvedItems = resolveLocalRef(rootSchema, prop.items, propVisited);
      const it = Array.isArray(resolvedItems?.type)
        ? resolvedItems.type.join('|')
        : resolvedItems?.type;
      if (it) typeLabel = `${it}[]`;
    }

    const reqTag = requiredSet.has(key) ? ' (required)' : '';
    const left = `  --${fullKey} <${typeLabel}>${reqTag}`;

    const details = [];
    const descRaw = (typeof rawProp.description === 'string' && rawProp.description)
      || (typeof prop.description === 'string' && prop.description)
      || '';
    const desc = sanitizeHelpText(descRaw);
    if (desc) details.push(desc);
    const defVal = rawProp.default !== undefined ? rawProp.default : prop.default;
    if (defVal !== undefined) details.push(`[default: ${sanitizeHelpText(JSON.stringify(defVal))}]`);
    const enumVals = Array.isArray(rawProp.enum) ? rawProp.enum : (Array.isArray(prop.enum) ? prop.enum : null);
    if (enumVals && enumVals.length > 0) {
      details.push(`[enum: ${enumVals.map(v => sanitizeHelpText(JSON.stringify(v))).join(', ')}]`);
    }

    entries.push({ left, right: details.join(' ') });

    if (!isCycleRef && prop.properties && typeof prop.properties === 'object') {
      extractInputSchemaHelpLines(prop, {
        prefix: fullKey,
        entries,
        rootSchema,
        visitedRefs: propVisited,
        depth: depth + 1,
      });
    }
  }

  if (prefix !== '') return [];
  if (entries.length === 0) return [];
  const padWidth = Math.min(42, Math.max(...entries.map(e => e.left.length)) + 2);
  return entries.map(({ left, right }) => {
    const line = right ? `${left}${' '.repeat(Math.max(2, padWidth - left.length))}${right}` : left;
    return toRustStringLiteral(line);
  });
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

  // Project resources (cli.mcp.resources): only invoke when declared so non-MCP Rust projects
  // keep byte-identical `.workspace/fnode.yml`.
  const mcpResourcesOpt = features.cli?.mcp?.resources;
  if (mcpResourcesOpt !== undefined && mcpResourcesOpt !== null && mcpResourcesOpt !== false) {
    readProjectResources({ features, name: atom.doc.name || crateName, kind: 'node' });
  }

  const mcpEnabled = features.cli?.mcp?.enabled === true;
  const anyServerEnabled = httpServerEnabled || websocketEnabled || mcpEnabled;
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
        if (!resolvedOutputSchema) {
          throw new Error("cli.mcp.tool.output: true takes the project's output: schema, and the project file has none.");
        }
        rawTool.output = resolvedOutputSchema;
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
  const description = String(atom.doc.description || atom.doc.title || `${crateName} (Flownet Rust node)`);
  // Only set license when explicitly stated by the project (never assume MIT).
  const license = atom.doc.license ? String(atom.doc.license) : null;
  const hasInputSchema = Boolean(atom.doc.input && typeof atom.doc.input === 'object' && !Array.isArray(atom.doc.input));
  const validateInput = features.runtime.validate_input === true && hasInputSchema;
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
