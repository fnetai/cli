import fnetListNpmVersions from '@fnet/npm-list-versions';

export default async function initDependenciesBun(apiContext) {
  const { atom, packageDependencies, packageDevDependencies, setProgress } = apiContext;

  setProgress('Initializing dependencies for Bun');

  const userDependencies = atom.doc.dependencies || [];
  userDependencies.filter(w => !w.dev).forEach(dep => packageDependencies.push(dep));
  userDependencies.filter(w => w.dev).forEach(dep => packageDevDependencies.push(dep));

  if (atom.type === 'workflow') {
    packageDependencies.push({ package: "dot-prop", version: "^10" });
    // packageDependencies.push({ package: "get-value", version: "^3" });
    // packageDependencies.push({ package: "set-value", version: "^4" });
  }

  const explicitReact = apiContext.explicitReactVersion ?? null;
  const shouldPinReact = atom.doc.features.form_enabled || (atom.doc.features.app?.react === true && explicitReact !== null);
  if (shouldPinReact) {
    if (atom.doc.features.dependency_auto_enabled) {
      let reactVersion = '^18.2';
      setProgress('Fetching React versions');
      const versions = await fnetListNpmVersions({ name: "react", groupBy: { major: true } });
      const targetMajor = (explicitReact ?? atom.doc.features.react_version).toString();
      const found = versions.find(w => w[0] === targetMajor);
      reactVersion = found ? `^${found[0]}` : `^${targetMajor}`;
      packageDependencies.push({ package: "react", version: reactVersion });
      packageDependencies.push({ package: "react-dom", version: reactVersion });

      if (atom.doc.features.form_enabled && atom.type === 'workflow') {
        packageDependencies.push({ package: "@fnet/react-app", version: "^0.1" });
        packageDependencies.push({ package: "@fnet/react-app-state", version: "^0.1" });
      }
    }
  }

  if (atom.doc.features.preact_enabled) {
    packageDependencies.push({ package: "preact", version: "^10" });
  }

  if (atom.doc.features.cli.enabled === true) {
    if (atom.doc.features.cli.fargs && atom.doc.features.cli.fargs?.enabled !== false) {
      packageDependencies.push({ package: "@fnet/config", version: "0.2.21" });
    }

    // Add MCP dependencies if MCP mode is enabled
    if (atom.doc.features.cli.mcp && atom.doc.features.cli.mcp.enabled === true) {
      if (atom.doc.features.cli.mcp.sdk === 2) {
        if (userDependencies.some(d => d.package === '@modelcontextprotocol/server')) {
          atom.doc.features.cli.mcp._core_uses_server_sdk = true;
        }
        // The SDK v2 serves stdio itself and HTTP on Bun.serve: no web framework.
        packageDependencies.push({ package: "@modelcontextprotocol/server", version: "^2.4" });
      } else {
        packageDependencies.push({ package: "@modelcontextprotocol/sdk", version: "^1.10" });
        packageDependencies.push({ package: "express", version: "^4.18" });
      }
    }

    // The A2A agent: the SDK of the protocol, served on Bun.serve (no web framework).
    if (atom.doc.features.cli.a2a && atom.doc.features.cli.a2a.enabled === true) {
      packageDependencies.push({ package: "@a2a-js/sdk", version: "^1.3" });
    }

    // HTTP mode uses Node.js built-in http module, no additional dependencies needed

    // receive: { ask } answered in the terminal uses @fnet/prompt (fnetai/cli#221).
    if (atom.doc.features.receive_ask_enabled === true && !packageDependencies.some(d => d.package === '@fnet/prompt')) {
      packageDependencies.push({ package: "@fnet/prompt", version: "^0.2.17" });
    }
  }

  if (atom.doc.features.render && atom.doc.features.render.enabled !== false) {
    packageDevDependencies.push({ package: "@fnet/render-templates-dir", version: "0.1.20" });
  }

  // dts: true: tsc writes the declarations, and the build brings them into the package.
  if (atom.doc.features.dts_enabled) {
    packageDevDependencies.push({ package: "typescript", version: "^7" });
  }

  // check: true: @types/bun lets bun check resolve node:* and Bun/process globals.
  if (atom.doc.features.check_enabled) {
    const hasTypesBun =
      packageDevDependencies.some(d => d.package === '@types/bun') ||
      packageDependencies.some(d => d.package === '@types/bun');
    if (!hasTypesBun) {
      packageDevDependencies.push({ package: '@types/bun', version: '^1.5.0' });
    }
  }

  // The player of the play lists goes through the forms in a DOM.
  if (atom.doc.features.play?.enabled === true) {
    // ~31.0: jsdom 31.1.0 (2026-12-10) calls undici's interceptors.decompress, which the undici
    // that Bun gives (redirect, retry, dump) does not have, so a play under bun stopped at the
    // first page.
    packageDevDependencies.push({ package: "jsdom", version: "~31.0" });
    // ... and plays an MCP server also with the SDK's own client: as a 2026-07-28 client, and
    // over HTTP.
    const lists = Object.values(apiContext.playLists || {});
    if (lists.some(list => list?.entry === 'mcp')) {
      packageDevDependencies.push({ package: "@modelcontextprotocol/client", version: "^2.4" });
    }
  }
}