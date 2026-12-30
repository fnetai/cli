import { rustViewFlags, resolveRustSchemaDecision } from './template-context.js';
import { buildRustMcpSchemaViews, buildRustSchemaView } from '../schema-view.js';

/**
 * Refuse unquoted non-integer YAML float versions (e.g. `itertools: 0.10` becomes float `0.1`,
 * losing trailing zeros and selecting the wrong crate release). Integer versions (`serde: 1`)
 * lose nothing and are accepted as `"1"`.
 */
function assertValidVersion(name, value) {
  if (typeof value === 'number' && !Number.isInteger(value)) {
    throw new Error(
      `Crate "${name}" has an unquoted float version (${value}) in fnode.yml. ` +
      `Quote the version as you wrote it (e.g. ${name}: "0.10") because YAML drops trailing zeros.`
    );
  }
}

/**
 * Format a single Cargo dependency value into a valid TOML inline value.
 */
function formatCargoSpec(name, spec) {
  assertValidVersion(name, spec);
  if (typeof spec === 'string' || typeof spec === 'number') {
    return JSON.stringify(String(spec));
  }
  if (!spec || typeof spec !== 'object') {
    return JSON.stringify('*');
  }

  assertValidVersion(name, spec.version);
  const fields = [];
  if (spec.version !== undefined) fields.push(`version = ${JSON.stringify(String(spec.version))}`);
  if (spec.package !== undefined) fields.push(`package = ${JSON.stringify(String(spec.package))}`);
  if (spec.path !== undefined) fields.push(`path = ${JSON.stringify(String(spec.path))}`);
  if (spec.git !== undefined) fields.push(`git = ${JSON.stringify(String(spec.git))}`);
  if (spec.branch !== undefined) fields.push(`branch = ${JSON.stringify(String(spec.branch))}`);
  if (spec.tag !== undefined) fields.push(`tag = ${JSON.stringify(String(spec.tag))}`);
  if (spec.rev !== undefined) fields.push(`rev = ${JSON.stringify(String(spec.rev))}`);
  if (Array.isArray(spec.features) && spec.features.length > 0) {
    fields.push(`features = [${spec.features.map(f => JSON.stringify(String(f))).join(', ')}]`);
  }
  if (typeof spec['default-features'] === 'boolean') {
    fields.push(`default-features = ${spec['default-features']}`);
  } else if (typeof spec.defaultFeatures === 'boolean') {
    fields.push(`default-features = ${spec.defaultFeatures}`);
  }
  if (typeof spec.optional === 'boolean') {
    fields.push(`optional = ${spec.optional}`);
  }

  return `{ ${fields.join(', ')} }`;
}

/**
 * Merge a base Cargo dependency spec with an optional user override,
 * preserving required features (e.g. `serde/derive`, `tokio/rt-multi-thread`).
 */
function mergeDep(name, base, override) {
  if (override === undefined || override === null) return base;
  assertValidVersion(name, override);
  if (typeof override === 'string' || typeof override === 'number') {
    const version = String(override);
    if (typeof base === 'string' || typeof base === 'number') return version;
    return { ...base, version };
  }
  assertValidVersion(name, override.version);
  const baseObj = (typeof base === 'string' || typeof base === 'number')
    ? { version: String(base) }
    : { ...base };
  const mergedFeatures = Array.from(new Set([
    ...(Array.isArray(baseObj.features) ? baseObj.features : []),
    ...(Array.isArray(override.features) ? override.features : [])
  ]));
  return {
    ...baseObj,
    ...override,
    ...(mergedFeatures.length > 0 ? { features: mergedFeatures } : {})
  };
}

/**
 * Collect base crates (serde, serde_json, and tokio when async) merged with
 * user-declared Cargo dependencies from `fnode.yml` (`dependencies:`).
 */
export default async function initDependenciesRust(apiContext) {
  const { atom, setProgress } = apiContext;
  setProgress('Initializing Rust dependencies...');

  const rust = atom.doc.features.rust;
  const schemaDecision = resolveRustSchemaDecision(atom);
  const schemaView = schemaDecision.mode === 'own'
    ? buildRustSchemaView({ schema: atom?.doc?.input, decision: schemaDecision })
    : null;
  const mcpSchemaView = buildRustMcpSchemaViews(rust);
  const schemaNeedsRegex = Boolean(schemaView?.own?.needsRegex || mcpSchemaView.needsRegex);
  const schemaNeedsRegress = Boolean(schemaView?.own?.needsRegress || mcpSchemaView.needsRegress);
  const views = rustViewFlags(rust, atom.doc.features?.mcp_project_resources, {
    schemaMode: schemaDecision.mode,
    schemaNeedsRegex,
    schemaNeedsRegress,
  });
  const depMap = new Map();
  const unixDepMap = new Map();

  // Base dependencies required by the Flownet Rust Layers
  depMap.set('serde', { version: '1', features: ['derive'] });
  depMap.set('serde_json', { version: '1', features: ['preserve_order', 'float_roundtrip'] });

  const pipelineEnabled = rust.pipelineDisabled !== true;
  if (rust.isAsync || rust.isFlow) {
    const baseTokioFeatures = ['rt-multi-thread', 'macros', 'io-std', 'io-util', 'time'];
    if (pipelineEnabled) baseTokioFeatures.push('fs');
    depMap.set('tokio', { version: '1', features: baseTokioFeatures });
  }

  if (rust.isFlow) {
    const flowFeatures = ['rt-multi-thread', 'macros', 'time', 'sync'];
    if (rust.flowNeedsProcess) {
      flowFeatures.push('process', 'io-util', 'signal');
    }
    if (views.shellNeedsFile) {
      flowFeatures.push('fs');
    }
    const flowTokio = { version: '1', features: flowFeatures };
    depMap.set('tokio', depMap.has('tokio') ? mergeDep('tokio', depMap.get('tokio'), flowTokio) : flowTokio);
    if (views.flowNeedsSha2) {
      const sha2Crate = views.callBinSha2Crate;
      depMap.set(
        sha2Crate,
        sha2Crate === 'sha2' ? '0.11' : { package: 'sha2', version: '0.11' }
      );
    }
    if (views.shellNeedsMd5) {
      depMap.set('md-5', '0.11');
    }
    if (views.flowNeedsJiff) {
      depMap.set('jiff', '1');
    }
    if (views.flowNeedsPrompt) {
      unixDepMap.set('libc', '0.2');
    }
    if (views.flowNeedsCrossterm) {
      depMap.set('crossterm', '0.28');
      depMap.set('unicode-width', '0.2');
    }
    if (rust.flowNeedsHttp) {
      depMap.set('reqwest', {
        version: '0.12',
        defaultFeatures: false,
        features: ['rustls-tls-webpki-roots', 'json'],
      });
    }
  }

  if (rust.httpServerEnabled || rust.websocketEnabled) {
    const tokioFeatures = ['rt-multi-thread', 'macros', 'net', 'io-util', 'time'];
    if (rust.websocketEnabled) tokioFeatures.push('sync');
    const tokioServerSpec = { version: '1', features: tokioFeatures };
    depMap.set('tokio', depMap.has('tokio') ? mergeDep('tokio', depMap.get('tokio'), tokioServerSpec) : tokioServerSpec);
    depMap.set('socket2', '0.6');
  }

  if (rust.httpServerEnabled) {
    depMap.set('hyper', { version: '1', features: ['http1', 'server'] });
    depMap.set('hyper-util', { version: '0.1', features: ['tokio'] });
    depMap.set('http-body-util', '0.1');
  }

  if (rust.webhookEnabled) {
    depMap.set('hmac', '0.12');
    depMap.set('sha2', '0.10');
    depMap.set('hex', '0.4');
  }

  if (rust.websocketEnabled) {
    depMap.set('tokio-tungstenite', { version: '0.30', defaultFeatures: false, features: ['handshake'] });
    depMap.set('futures-util', { version: '0.3', defaultFeatures: false, features: ['std', 'sink'] });
  }

  if (rust.mcpEnabled) {
    const tokioMcpSpec = { version: '1', features: ['rt-multi-thread', 'macros', 'net', 'time', 'io-std', 'io-util', 'fs', 'sync'] };
    depMap.set('tokio', depMap.has('tokio') ? mergeDep('tokio', depMap.get('tokio'), tokioMcpSpec) : tokioMcpSpec);
    const rmcpFeatures = views.mcpNeedsElicitation
      ? ['server', 'transport-io', 'transport-streamable-http-server', 'elicitation', 'request-state']
      : ['server', 'transport-io', 'transport-streamable-http-server'];
    depMap.set('rmcp', { version: '=3.15.0', defaultFeatures: false, features: rmcpFeatures });
    if (views.mcpNeedsElicitation) {
      depMap.set('sha2', '0.10');
    }
    unixDepMap.set('libc', '0.2');
    depMap.set('socket2', '0.6');
    depMap.set('hyper', { version: '1', features: ['http1', 'server'] });
    depMap.set('hyper-util', { version: '0.1', features: ['tokio'] });
    depMap.set('http-body-util', '0.1');
    if (rust.mcpWsEndpointEnabled) {
      depMap.set('tokio-tungstenite', { version: '0.30', defaultFeatures: false, features: ['handshake'] });
      depMap.set('futures-util', { version: '0.3', defaultFeatures: false, features: ['std', 'sink'] });
    }
  }

  if (rust.a2aEnabled) {
    const tokioA2aSpec = { version: '1', features: ['rt-multi-thread', 'macros', 'net', 'io-util', 'time', 'sync', 'signal'] };
    depMap.set('tokio', depMap.has('tokio') ? mergeDep('tokio', depMap.get('tokio'), tokioA2aSpec) : tokioA2aSpec);
    depMap.set('socket2', '0.6');
    depMap.set('hyper', { version: '1', features: ['http1', 'server'] });
    depMap.set('hyper-util', { version: '0.1', features: ['tokio'] });
    depMap.set('http-body-util', '0.1');
  }

  if (rust.appEnabled) {
    const tokioAppSpec = { version: '1', features: ['rt-multi-thread', 'macros', 'net', 'io-util', 'fs', 'time', 'sync', 'signal'] };
    depMap.set('tokio', depMap.has('tokio') ? mergeDep('tokio', depMap.get('tokio'), tokioAppSpec) : tokioAppSpec);
    unixDepMap.set('libc', '0.2');
    depMap.set('socket2', '0.6');
    depMap.set('hyper', { version: '1', features: ['http1', 'server'] });
    depMap.set('hyper-util', { version: '0.1', features: ['tokio'] });
    depMap.set('http-body-util', '0.1');
  }

  if (views.needsRegexCrate) {
    depMap.set('regex', '1');
  }
  if (views.needsRegressCrate) {
    depMap.set('regress', '0.12');
  }

  if (views.mcpHasFlowResources || views.flowNeedsReceiveAsk) {
    depMap.set('url', '2');
  }

  if (views.mcpUpdatesHasWatch) {
    depMap.set('notify', '8');
  }

  if (rust.secretsEnabled) {
    depMap.set('saphyr-parser', { version: '=0.4.1', defaultFeatures: false });
  }

  // Merge user-declared dependencies from fnode.yml (supports map or array form)
  const rawDeps = atom.doc.dependencies;
  if (Array.isArray(rawDeps)) {
    for (const entry of rawDeps) {
      if (!entry) continue;
      if (typeof entry === 'string') {
        if (!depMap.has(entry)) depMap.set(entry, '*');
      } else if (typeof entry === 'object' && entry.package) {
        const { package: name, repo, type, ...rest } = entry;
        if (type === 'npm' || (repo && repo !== 'crates' && repo !== 'cargo')) continue;
        assertValidVersion(name, rest.version);
        const spec = Object.keys(rest).length === 1 && (typeof rest.version === 'string' || typeof rest.version === 'number')
          ? String(rest.version)
          : rest;
        depMap.set(name, depMap.has(name) ? mergeDep(name, depMap.get(name), spec) : spec);
      }
    }
  } else if (rawDeps && typeof rawDeps === 'object') {
    for (const [name, spec] of Object.entries(rawDeps)) {
      assertValidVersion(name, spec);
      if (spec && typeof spec === 'object') assertValidVersion(name, spec.version);
      depMap.set(name, depMap.has(name) ? mergeDep(name, depMap.get(name), spec) : spec);
    }
  }

  // If the user explicitly declared a Unix-only crate (e.g. libc) in [dependencies],
  // keep it only in [dependencies] to avoid duplicate Cargo entries across targets.
  for (const name of depMap.keys()) {
    unixDepMap.delete(name);
  }

  atom.rustDependencies = Array.from(depMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, spec]) => ({
      name,
      tomlLine: `${name} = ${formatCargoSpec(name, spec)}`
    }));
  atom.rustUnixDependencies = Array.from(unixDepMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, spec]) => ({
      name,
      tomlLine: `${name} = ${formatCargoSpec(name, spec)}`
    }));
}
