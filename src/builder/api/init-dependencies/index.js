import fnetListNpmVersions from '@fnet/npm-list-versions';

export default async function initDependencies(apiContext) {
  const { atom, packageDependencies, packageDevDependencies, setProgress } = apiContext;

  setProgress('Initializing dependencies');

  const userDependencies = atom.doc.dependencies || [];
  userDependencies.filter(w => !w.dev).forEach(dep => packageDependencies.push(dep));
  userDependencies.filter(w => w.dev).forEach(dep => packageDevDependencies.push(dep));

  if (atom.type === 'workflow') {
    packageDependencies.push({ package: "dot-prop", version: "^10" });
    // packageDependencies.push({ package: "get-value", version: "^3" });
    // packageDependencies.push({ package: "set-value", version: "^4" });
  }

  if (atom.doc.features.form_enabled) {
    if (atom.doc.features.dependency_auto_enabled) {
      let reactVersion = '^18.2';
      setProgress('Fetching React versions');
      const versions = await fnetListNpmVersions({ name: "react", groupBy: { major: true } });
      const found = versions.find(w => w[0] === atom.doc.features.react_version.toString());
      reactVersion = `^${found[0]}`;
      packageDependencies.push({ package: "react", version: reactVersion });
      packageDependencies.push({ package: "react-dom", version: reactVersion });

      if (atom.type === 'workflow') {
        packageDependencies.push({ package: "@fnet/react-app", version: "^0.1" });
        packageDependencies.push({ package: "@fnet/react-app-state", version: "^0.1" });
      }
    }
  }

  if (atom.doc.features.preact_enabled) {
    packageDependencies.push({ package: "preact", version: "^10" });
  }

  if (atom.doc.features.cli.enabled === true) {
    packageDependencies.push({ package: "@fnet/args", version: "^0.1" });
    // packageDevDependencies.push({ package: "ajv", version: "^8" });

    if (atom.doc.features.cli.fargs && atom.doc.features.cli.fargs?.enabled !== false) {
      packageDependencies.push({ package: "@fnet/config", version: "0.2.21" });
    }

    // Add MCP dependencies if MCP mode is enabled
    if (atom.doc.features.cli.mcp && atom.doc.features.cli.mcp.enabled === true) {
      packageDependencies.push({ package: "@modelcontextprotocol/sdk", version: "^1.10" });
      packageDependencies.push({ package: "express", version: "^4.18" });
    }

    // HTTP mode uses Node.js built-in http module, no additional dependencies needed
  }

  if (atom.doc.features.render && atom.doc.features.render.enabled !== false) {
    packageDevDependencies.push({ package: "@flownet/lib-render-templates-dir", version: "0.1.19" });
  }

  // The player of the play lists goes through the forms in a DOM.
  if (atom.doc.features.play?.enabled === true) {
    // ~31.0: jsdom 31.1.0 (2026-12-10) calls undici's interceptors.decompress, which the undici
    // that Bun gives (redirect, retry, dump) does not have, so a play under bun stopped at the
    // first page.
    packageDevDependencies.push({ package: "jsdom", version: "~31.0" });
    // ... and plays an MCP server also with the SDK's own client: as a 2026-07-28 client, and
    // over HTTP.
    if (Object.values(apiContext.playLists || {}).some(list => list?.entry === 'mcp')) {
      packageDevDependencies.push({ package: "@modelcontextprotocol/client", version: "^2.4" });
    }
  }

  // DEV DEPENDENCIES
  packageDevDependencies.push({ package: "@babel/core", version: "^7" });
  packageDevDependencies.push({ package: "@rollup/plugin-commonjs", version: "^28" });
  packageDevDependencies.push({ package: "@rollup/plugin-node-resolve", version: "^16" });
  packageDevDependencies.push({ package: "@rollup/plugin-replace", version: "^6" });
  packageDevDependencies.push({ package: "rollup", version: "^4" });
  if (atom.doc.features.dts_enabled) {
    packageDevDependencies.push({ package: "rollup-plugin-dts", version: "^6" });
    // tsc writes the declarations and rollup-plugin-dts joins them into one file. TypeScript 7
    // has no compiler API, so the plugin reads the declarations with this package next to it.
    packageDevDependencies.push({ package: "typescript", version: "^7" });
    packageDevDependencies.push({ package: "@typescript/typescript6", version: "^6" });
  }
  packageDevDependencies.push({ package: "rollup-plugin-peer-deps-external", version: "^2" });
  packageDevDependencies.push({ package: "@rollup/plugin-alias", version: "^5" });
  packageDevDependencies.push({ package: "fs-extra", version: "^11" });

  if (atom.doc.features.babel_enabled) {
    packageDevDependencies.push({ package: "@rollup/plugin-babel", version: "^6" });
    packageDevDependencies.push({ package: "@babel/preset-env", version: "^7" });
    packageDevDependencies.push({ package: "@babel/preset-react", version: "^7" });

    atom.doc.features.babel?.options?.plugins?.forEach(plugin => {
      const pluginName = plugin[0];
      switch (pluginName) {
        case '@babel/plugin-proposal-decorators':
          packageDevDependencies.push({ package: "@babel/plugin-proposal-decorators", version: "^7" });
          break;
        case '@babel/plugin-proposal-class-properties':
          packageDevDependencies.push({ package: "@babel/plugin-proposal-class-properties", version: "^7" });
          break;
        case '@babel/plugin-proposal-private-methods':
          packageDevDependencies.push({ package: "@babel/plugin-proposal-private-methods", version: "^7" });
          break;
        case '@babel/plugin-proposal-private-property-in-object':
          packageDevDependencies.push({ package: "@babel/plugin-proposal-private-property-in-object", version: "^7" });
          break;
        case '@babel/plugin-proposal-optional-chaining':
          packageDevDependencies.push({ package: "@babel/plugin-proposal-optional-chaining", version: "^7" });
          break;
      }
    });
  }

  packageDevDependencies.push({ package: "@fnet/rollup-plugin-delete", version: "0.1.10" });

  if (atom.doc.features.browsersync_enabled) {
    packageDevDependencies.push({ package: "@fnet/rollup-plugin-browsersync", version: "0.1.11" });
  }
}