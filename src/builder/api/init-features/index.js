import fs from 'node:fs';
import path from 'node:path';
import fnetParseImports from '@fnet/parse-imports-js';

import copyFeatures from './copy.js';
import cssFeatures from './css.js';
import hostFeatures from './host.js';
import { initSecrets } from '../../common/secrets.js';
import { normalizeCliServes } from '../../common/cli-serves.js';
import { normalizeCliApp } from '../../flow-frontend/app-split.js';
import { normalizeCliErrorFormat } from '../../common/cli-error-format.js';
import { evaluateFeatureCapabilities } from '../../common/capabilities.js';
import sourcemapFeatures from './sourcemap.js';
import appIconFeatures from './app-icon.js';

function findEntryFile({ dir, name = 'index' }) {
  let entryFile = path.resolve(dir, `./${name}.tsx`);

  if (!fs.existsSync(entryFile)) entryFile = path.resolve(dir, `./${name}.ts`);
  if (!fs.existsSync(entryFile)) entryFile = path.resolve(dir, `./${name}.jsx`);
  if (!fs.existsSync(entryFile)) entryFile = path.resolve(dir, `./${name}.js`);
  if (!fs.existsSync(entryFile)) return {};

  const file = entryFile;
  const ext = path.extname(entryFile);
  const ts = ext === '.ts' || ext === '.tsx';

  return { file, ext, ts, name };
}

export default async function initFeatures(apiContext) {

  const { atom, context, setProgress } = apiContext;

  setProgress('Initializing features...');

  atom.doc.features = atom.doc.features || {};
  const features = atom.doc.features;

  evaluateFeatureCapabilities({
    runtime: 'bun',
    kind: context.kind,
    features,
    warn: console.warn,
  });

  // project format
  features.project = features.project || {};
  features.project.format = features.project.format || features.project_format || "esm";
  if (!['esm', 'cjs'].includes(features.project.format)) {
    throw new Error(`Invalid features.project.format '${features.project.format}'. Supported formats: esm, cjs.`);
  }
  features.project_format = features.project.format;
  // An ES module project under bun is built as an ES module only. features.cjs: true asks for a
  // CommonJS library too, from the same source (dist/default/cjs/index.cjs, the require entry of
  // package.json). Said nothing, nothing changes.
  features.library_cjs = features.project.format === 'esm' && features.cjs === true;
  features.esm_enabled = features.esm !== false;

  features.dts_enabled = features.dts === true || (typeof features.dts !== 'undefined' && features.dts !== false);
  normalizeCliErrorFormat(features.cli);

  if (features.check !== undefined && features.check !== null && typeof features.check !== 'boolean') {
    throw new Error(`features.check must be a boolean (true or false), not ${JSON.stringify(features.check)}.`);
  }
  if (features.check === true) features.check_enabled = true;

  const projectDir = path.resolve(context.project.projectDir);

  const appEntry = findEntryFile({ dir: path.resolve(projectDir, './app') });
  if (appEntry.file) {
    setProgress('Parsing app entry imports...');

    let parsed = await fnetParseImports({ file: appEntry.file, recursive: true });
    let usesJSX = parsed.all.some(w => w.usesJSX === true && w.type === 'local');
    features.app_uses_jsx = usesJSX;
    features.app_has_entry = true;
    parsed = await fnetParseImports({ file: appEntry.file });
    usesJSX = parsed.all.some(w => w.usesJSX === true && w.type === 'local');
    features.app_entry_uses_jsx = usesJSX;
    features.app_entry_is_ts = appEntry.ts;
    features.app_entry_ext = appEntry.ext;
  }

  const cliEntry = findEntryFile({ dir: path.resolve(projectDir, './cli') });
  if (cliEntry.file) {
    setProgress('Parsing cli entry imports...');

    let parsed = await fnetParseImports({ file: cliEntry.file, recursive: true });
    let usesJSX = parsed.all.some(w => w.usesJSX === true && w.type === 'local');
    features.cli_uses_jsx = usesJSX;
    features.cli_has_entry = true;
    parsed = await fnetParseImports({ file: cliEntry.file });
    usesJSX = parsed.all.some(w => w.usesJSX === true && w.type === 'local');
    features.cli_entry_uses_jsx = usesJSX;
    features.cli_entry_is_ts = cliEntry.ts;
    features.cli_entry_ext = cliEntry.ext;
  }

  if (atom.type === 'workflow.lib') {
    let srcEntry;
    if (context.project?.entryPath && fs.existsSync(context.project.entryPath)) {
      const file = context.project.entryPath;
      const ext = path.extname(file);
      srcEntry = { file, ext, ts: ext === '.ts' || ext === '.tsx', name: path.basename(file, ext) };
    } else {
      srcEntry = findEntryFile({ dir: path.resolve(projectDir, './src') });
    }

    if (srcEntry.file) {
      setProgress('Parsing src entry imports...');

      let parsed = await fnetParseImports({ file: srcEntry.file, recursive: true });
      let usesJSX = parsed.all.some(w => w.usesJSX === true && w.type === 'local');
      features.src_uses_jsx = usesJSX;
      features.src_has_entry = true;
      parsed = await fnetParseImports({ file: srcEntry.file });
      usesJSX = parsed.all.some(w => w.usesJSX === true && w.type === 'local');
      features.src_entry_uses_jsx = usesJSX;
      features.src_entry_is_ts = srcEntry.ts;
      features.src_entry_ext = srcEntry.ext;
    }
  }

  const isAppReact = Reflect.has(features, 'app_entry_uses_jsx') ? features.app_entry_uses_jsx === true : features.src_entry_uses_jsx === true;
  const isCliReact = Reflect.has(features, 'cli_entry_uses_jsx') ? features.cli_entry_uses_jsx === true : features.src_entry_uses_jsx === true;

  features.form_enabled = (isAppReact || isCliReact) || features.form === true || features.form?.enabled === true;
  features.multiple_enabled = features.multiple_enabled || features.multiple === true || features.multiple?.enabled === true;

  // APP PROPS
  // Whether the project asks for a page in so many words; see app.asked below.
  const pageSaid = features.app === true || features.app?.enabled === true;
  if (features.app === false) {
    features.app = {
      enabled: false,
    };
  } else if (features.app === true) {
    features.app = {
      enabled: true,
      extend: features.app_has_entry === true,
      export: true,
      react: isAppReact
    };
  } else {
    features.app = { enabled: true, extend: features.app_has_entry === true, export: true, react: isAppReact, ...(features.app || {}) };
  }

  features.app.enabled = features.app.enabled === true && (atom.doc.features.form_enabled === true || features.app.extend === true || features.app.enabled === true);
  // A page is built for every project that does not turn it off. It is asked for when the
  // project says app: true, has a page of its own (app/index.js) or shows forms. The bun
  // build reads this: where nobody asked, a page that cannot be built (a flow that runs in
  // a terminal reaches for what a browser does not have) is left out with a warning; where
  // it was asked for, the build stops.
  features.app.asked = features.app.enabled === true && (pageSaid || features.app.extend === true || atom.doc.features.form_enabled === true);
  features.app.format = features.app.format || "esm";
  features.app.folder = features.app.folder || features.app.format || "default";

  // CLI PROPS
  if (features.cli === false) {
    features.cli = {
      enabled: false
    };
  } else if (features.cli === true) {
    features.cli = {
      enabled: true,
      extend: features.cli_has_entry === true,
      export: true,
      react: isCliReact
    };
  } else {
    features.cli = {
      enabled: true,
      extend: features.cli_has_entry === true,
      export: true,
      react: isCliReact, ...(features.cli || {})
    };
  }

  features.cli.enabled = features.cli.enabled === true && (atom.doc.features.form_enabled === false || features.cli.extend === true || features.cli.enabled === true);
  if (features.cli.fargs === true) {
    features.cli.fargs = { enabled: true };
  } else if (features.cli.fargs === false) {
    features.cli.fargs = { enabled: false };
  } else if (features.cli.fargs && typeof features.cli.fargs === 'object') {
    features.cli.fargs = { enabled: true, ...features.cli.fargs };
  }
  // Under the bun runtime the program is always an ES module (bun builds it so).
  features.cli.format = 'esm';
  features.cli.folder = features.cli.folder || "esm";
  features.cli.node_options = features.cli.node?.options || features.cli.node_options || '';

  // MCP: which SDK serves it. Bun defaults to SDK v2 (@modelcontextprotocol/server);
  // `cli.mcp.sdk: 1` opts into the legacy SDK v1.
  if (features.cli.mcp?.enabled === true) {
    const asked = features.cli.mcp.sdk === undefined ? undefined : String(features.cli.mcp.sdk);
    features.cli.mcp.sdk = asked === '1' ? 1 : 2;
  }

  // The one tool of the project (a node project, or a flow project none of whose flows says
  // tool:): cli.mcp.tool says of it what a flow's tool: says of its tool.
  if (features.cli.mcp?.enabled === true && features.cli.mcp.tool && typeof features.cli.mcp.tool === 'object' && !Array.isArray(features.cli.mcp.tool)) {
    const tool = features.cli.mcp.tool;
    if (tool.title !== undefined) tool.title = String(tool.title);
    if (tool.annotations !== undefined && (tool.annotations === null || typeof tool.annotations !== 'object' || Array.isArray(tool.annotations))) {
      throw new Error("The annotations of the project's tool (cli.mcp.tool.annotations) must be a map, such as readOnlyHint: true.");
    }
    if (tool.output === true) {
      if (!atom.doc.output) throw new Error("cli.mcp.tool.output: true takes the project's output: schema, and the project file has none.");
      tool.output = atom.doc.output;
    }
    if (tool.output === false || tool.output === null) delete tool.output;
    if (tool.output !== undefined && (typeof tool.output !== 'object' || Array.isArray(tool.output) || tool.output.type !== 'object')) {
      throw new Error("The output of the project's tool (cli.mcp.tool.output) must be a JSON schema of an object (type: object), as MCP takes it.");
    }
  }

  // CLI binary configuration
  features.cli.bin = features.cli.bin || atom.doc.name;

  // Where the program serves (http, webhook, websocket, mcp over http, a2a).
  normalizeCliServes(features.cli, features.cli.bin);
  normalizeCliApp(features);

  // Set npm::bin for package.json
  if (features.cli.enabled) {
    atom.doc['npm::bin'] = features.cli.bin;
  }

  // app default paths
  if (features.app.enabled === true) {
    features.app.dir = `./dist/app/${features.app.folder}`;
    features.app.output = {
      file: `./dist/app/${features.app.folder}/index.js`,
      dir: `./dist/app/${features.app.folder}/`,
      ...(features.app.output || {})
    };
    features.app.input = {
      file: `./src/app/index.js`,
      dir: `./src/app/`,
      ...(features.app.input || {})
    };
  }

  // cli default paths
  if (features.cli.enabled === true) {
    features.cli.dir = `./dist/cli/${features.cli.folder}`;
    features.cli.output = {
      file: `./dist/cli/${features.cli.folder}/index.js`,
      dir: `./dist/cli/${features.cli.folder}/`,
      ...(features.cli.output || {})
    };
    features.cli.input = {
      file: `./src/cli/index.js`,
      dir: `./src/cli/`,
      ...(features.cli.input || {})
    };
  }

  features.preact_enabled = features.preact === true || (features.preact && features.preact?.enabled !== false);
  features.dependency_auto_enabled = features.dependency_auto !== false && features.dependency_auto?.enabled !== false;
  features.npm_install_flags = features.npm_install_flags || '';
  apiContext.explicitReactVersion = features.react_version ?? features.react?.version ?? null;
  features.react_version = features.react_version || features.react?.version || 18;

  // BPMN features. The key is a map; bpmn: true and bpmn: false are its short forms
  // ({ enabled: true }, { enabled: false }), as the other features have them.
  if (features.bpmn === null || typeof features.bpmn !== 'object') features.bpmn = { enabled: features.bpmn !== false };
  features.bpmn.enabled = features.bpmn.enabled !== false; // Default: true
  features.bpmn.per_flow = features.bpmn.per_flow === true; // Default: false

  cssFeatures(apiContext);
  appIconFeatures(apiContext);
  copyFeatures(apiContext);
  hostFeatures(apiContext);
  // secrets: in the project file (fnetai/cli#215): checked, and its names on the features.
  initSecrets({ atom, runtime: context.project?.runtime?.type });
  sourcemapFeatures(apiContext);
}
