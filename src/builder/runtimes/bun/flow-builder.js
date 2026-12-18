import fs from 'node:fs';
import { isExportName } from '../../../utils/export-name.js';
import path from 'node:path';
import yaml from "yaml";
import fnetShellJs from '@fnet/shelljs';
import nunjucks from "nunjucks";
// import createRedisClient from '../../../redisClient.js';
import { randomUUID, createHash } from 'node:crypto';
import { treeLogger, bpmnLogger, isLogEnabled } from '../../common/logger.js';
import { getProjectFileName } from '../../../utils/project-file.js';
import { readProjectResources, fillProjectResources, warnProjectResourcesOnSdk1 } from '../../api/project-resources/index.js';
import initFeatures from "../../api/init-features/index.js";
import initDependencies from "../../api/init-dependencies/index.js";
import initDependenciesBun from "../../api/init-dependencies/bun.js";
import createApp from "../../api/create-app/index.js";
import createPackageJson from "../../api/create-package-json/index.js";
import createCli from "../../api/create-cli/index.js";
import createPlay, { playListsOf } from "../../api/create-play/index.js";
import { checkSecretReads, checkPlaySecrets, createSecrets } from "../../common/secrets.js";
import { createAsk } from "../../common/ask.js";
import { createCallBin, parseBinTarget } from "../../common/call-bin.js";
import createRollup from "../../api/create-rollup/index.js";
import createBuildJs from "../../api/create-build-js/index.js";
import createInputArgs from "../../api/create-input-args/index.js";
import createGitIgnore from "../../common/create-git-ignore.js";
import createTsConfig from "../../api/create-ts-config/index.js";
import createProjectReadme from "../../common/create-project-readme.js";
import formatFiles from '../../api/format-files/index.js';
import createDts from '../../api/create-dts/index.js';
import installNpmPackages from '../../api/install-npm-packages/index.js';
import runNpmBuild from '../../api/run-npm-build/index.js';
import pickNpmVersions from '../../api/common/pick-npm-versions.js';
import deployTo, { assertTargetsCanRun } from '../../deploy/deploy-to/index.js';
import fnetParseNodeUrl from '@fnet/parse-node-url';
import fnetBpmnFromFlow, { generateBpmnModelsPerFlow } from '../../bpmn/index.js';
import fnetParseImports from '@fnet/parse-imports-js';
import rewriteOnError from '../../block/common/onerror.js';
import { warn, stepPath, checkStepItem, warnExtraKeys, closestName } from '../../common/report.js';
import { parseFlowExpression } from '../../expression/index.js';  // ← Flow-specific parser (build-time only)
import restoreExpression from '../../expression/restore.js';
import fnetYaml from '@fnet/yaml';
import chalk from '../../../utils/color.js';
import fnetListFiles from '@fnet/list-files';
import ifBlock from '../../block/if/index.js';
import tryExceptBlock from '../../block/try-except/index.js';
import assignBlock from '../../block/assign/index.js';
import forBlock from '../../block/for/index.js';
import switchBlock from '../../block/switch/index.js';
import parralelBlock from '../../block/parallel/index.js';
import raiseBlock from '../../block/raise/index.js';
import returnBlock from '../../block/return/index.js';
import callBlock from '../../block/call/index.js';
import stepsBlock from '../../block/steps/index.js';
import formBlock from '../../block/form/index.js';
import signalBlock from '../../block/signal/index.js';
import waitBlock from '../../block/wait/index.js';
import receiveBlock from '../../block/receive/index.js';
import nextBlock from '../../block/next/index.js';
import modulesBlock from '../../block/modules/index.js';
import { renderTemplate } from '../../common/render-template.js';
import resolveNextBlock from '../../block-api/resolve-next-block/index.js';
import npmBlock from '../../block/npm-block/index.js';
import newBlock from '../../block/new/index.js';
import outputBlock from '../../block/output/index.js';
import pipelineBlock from '../../block/pipeline/index.js';
import retryBlock from '../../block/retry/index.js';
import scheduleBlock from '../../block/schedule/index.js';
import httpBlock from '../../block/http/index.js';
import which from '../../common/which.js';
import fnetParseNpmPath from '@fnet/parse-npm-path';
import os from 'node:os';
import Ajv from 'ajv';
import Ajv2019 from 'ajv/dist/2019.js';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
// The top-level keys of a flows file that describe the file; every other key is a flow.
const RESERVED_FLOW_KEYS = ['$meta', '$play', '$project', '$features', '$input', '$output', '$commands'];

// The flows that are entries of the built package (see initEntryFiles).
const ENTRY_FLOWS = ['main', 'cli', 'app', 'api'];

// The input schema of a tool whose flow does not write one: its params. A param with a
// default is that kind of value and has it as its default; a param without one is asked for
// (required) and may be anything.
const inputOfParams = (params) => {
  const properties = {};
  const required = [];
  for (const param of Array.isArray(params) ? params : []) {
    if (typeof param === 'string') {
      properties[param] = {};
      required.push(param);
    }
    else if (param !== null && typeof param === 'object' && !Array.isArray(param)) {
      const key = Object.keys(param)[0];
      if (key === undefined) continue;
      const value = param[key];
      const type = Array.isArray(value) ? 'array'
        : value === null ? undefined
          : typeof value === 'number' ? 'number'
            : ['string', 'boolean', 'object'].includes(typeof value) ? typeof value : undefined;
      properties[key] = { ...(type ? { type } : {}), default: value };
    }
  }
  return { type: 'object', properties, ...(required.length ? { required } : {}) };
};

// What completes the arguments of a prompt or the variables of a resource template (fnetai/cli#121):
// for each name, a list of values, or the name of a flow that gives them. Unknown names are
// warned about and left out.
const readComplete = ({ said, names, what, of }) => {
  if (said === undefined || said === null) return {};
  if (typeof said !== 'object' || Array.isArray(said)) {
    warn(`${what} has complete: ${JSON.stringify(said)}, which is not read; complete is a map of a ${of} to its values (a list) or to the flow that gives them.`);
    return {};
  }
  const complete = {};
  for (const [name, value] of Object.entries(said)) {
    if (!names.includes(name)) {
      warn(`${what} completes '${name}', which is not one of its ${of}s (${names.join(', ') || 'none'}).`);
      continue;
    }
    if (Array.isArray(value)) complete[name] = { values: value.map(String) };
    else if (typeof value === 'string' && value) complete[name] = { flow: value };
    else warn(`${what} completes '${name}' with ${JSON.stringify(value)}, which is not read; it is a list of values or the name of a flow.`);
  }
  return complete;
};

// What the build writes for `call: <name>` when nothing has that name: src/<name>.js.
const EMPTY_FUNCTION = 'export default async (input)=>{\n}';

// Whether a file still holds that empty function. Earlier releases named its argument `args`,
// and a file they wrote is the same thing.
const isEmptyFunction = (content) => /^export default async \((input|args)\)=>\{\s*\}$/.test(content.trim());

// What the build writes for a form step that names a file which is not there. A form is a
// React component, so the file starts as one: it says where it is, shows the names of the
// props the flow gave it, and has a button that lets the step go on. A flow of forms can then
// be run before its forms are written.
// The forms a module is asked for by name (form: Login, from: forms/all): one named export
// for each, so that the steps that name them find them; and a default export when a step
// shows the module itself, or asks for form: default.
const emptyForms = (file, names, withDefault) => `import React from 'react';

// The forms of the steps that name this module: React components. Each gets the props
// written in the flow, and actionClick: calling it lets the step go on.
${names.map(name => `export function ${name}({ actionClick, form, ...props }) {
  return (
    <div style={{ padding: 24, fontFamily: 'sans-serif' }}>
      <p>${file}, ${name}: write the form here.</p>
      <p>{'props: ' + (Object.keys(props).join(', ') || 'none')}</p>
      <button onClick={actionClick}>Next</button>
    </div>
  );
}
`).join('\n')}${withDefault ? `
export default function Form({ actionClick, form, ...props }) {
  return (
    <div style={{ padding: 24, fontFamily: 'sans-serif' }}>
      <p>${file}: write the form here.</p>
      <p>{'props: ' + (Object.keys(props).join(', ') || 'none')}</p>
      <button onClick={actionClick}>Next</button>
    </div>
  );
}
` : ''}`;

const emptyForm = (file) => `import React from 'react';

// The form of the step that names it: a React component. It gets the props written in the
// flow, and actionClick: calling it lets the step go on.
export default function Form({ actionClick, form, ...props }) {
  return (
    <div style={{ padding: 24, fontFamily: 'sans-serif' }}>
      <p>${file}: write the form here.</p>
      <p>{'props: ' + (Object.keys(props).join(', ') || 'none')}</p>
      <button onClick={actionClick}>Next</button>
    </div>
  );
}
`;

class Builder {

  #context;
  #atom;
  #workflow;
  // The flows as they are written, before the build turns them into its own shape (if:: into
  // switch, retry: 3 into its map): what cli.mcp.resources serves as flows.
  #flowsAsWritten = {};
  #njEnv;
  #packageDependencies;
  #packageDevDependencies;
  #stepTemplateCache;
  #root;
  #buildId;
  #typeIdsMet = new Map();
  #buildKey;
  #protocol;

  #mode;
  #fileMode;
  #buildMode;
  #deployMode;
  #bpmnMode;
  #apiContext;
  #blockBuilderContext;
  #npmBlocks = []
  #blockTypes = []
  // call names with a YAML file in src/ that is not run as a flow, and why (addFlowsFromSrc)
  #srcFlowsNotRun = new Map()

  constructor(context) {

    this.#context = context;
    this.#packageDependencies = [];
    this.#packageDevDependencies = [];
    this.#stepTemplateCache = {};

    this._expire_ttl = 3600; // 1-hour
    this._expire_ttl_short = 300; // 5-minutes

    this.#npmBlocks.push(npmBlock({ key: 'config', npm: '@fnet/config', master: "name" }));
    this.#npmBlocks.push(npmBlock({ key: 'yaml', npm: '@fnet/yaml', master: "file" }));
    this.#npmBlocks.push(npmBlock({ key: 'prompt', npm: '@fnet/prompt', master: "message" }));
    this.#npmBlocks.push(npmBlock({ key: 'html-link', npm: '@fnet/load-browser-link-url', master: "src" }));
    this.#npmBlocks.push(npmBlock({ key: 'html-script', npm: '@fnet/load-browser-script-url', master: "src" }));
    this.#npmBlocks.push(npmBlock({ key: 'http-server', npm: '@fnet/node-express', master: "server_port" }));
    this.#npmBlocks.push(npmBlock({ key: 'shell', npm: '@fnet/shell-flow', master: "commands" }));
    this.#npmBlocks.push(npmBlock({ key: 'list-files', npm: '@fnet/list-files', master: "pattern" }));
    this.#npmBlocks.push(npmBlock({ key: 'up-list-files', npm: '@fnet/up-list-files', master: "pattern" }));
    this.#npmBlocks.push(npmBlock({ key: 'auto-conda-env', npm: '@fnet/auto-conda-env', master: "envDir" }));
    this.#npmBlocks.push(npmBlock({ key: 'ollama-chat', npm: '@fnet/ollama-chat', master: "model" }));
    this.#npmBlocks.push(npmBlock({ key: 'ai', npm: '@fnet/ai', master: "prompt", extras: { subtype: "flow" } }));
    this.#npmBlocks.push(npmBlock({ key: 'invoke', npm: '@fnet/invoke', master: "method", extras: {} }));
    this.#npmBlocks.push(npmBlock({ key: 'fetch', npm: '@fnet/fetch', master: "url", extras: {} }));
    this.#npmBlocks.push(npmBlock({ key: 'filemap', npm: '@fnet/filemap', master: "target", extras: {} }));

    // THE BLOCK TYPES, in the order a step is read: the first one whose key the step has is
    // the type of the step.
    //   action  - what the step does. A step does one thing: a second action is ignored,
    //             and the build says so.
    //   wraps   - takes the rest of the step as its child (retry, schedule).
    //   neither - a key that is added to an action, and is a step of its own without one.
    //   modules - the type reads the `modules` of the step.
    //   takes   - a key of another type that this one reads as part of its own work:
    //             `call` with `new` makes an instance and calls a method of it.
    //   alone   - the type refuses the other keys of the step itself, by name (receive).
    this.#blockTypes = [
      // receive: first, so that a step with it is always built as it: what else the step has is
      // refused by name (block/receive), never dropped beside a wait.
      { key: 'receive', type: 'receive', block: receiveBlock, action: true, alone: true },
      { key: 'try/except', type: 'tryexcept', block: tryExceptBlock, action: true, modules: true },
      { key: 'switch', type: 'switch', block: switchBlock, action: true, modules: true },
      { key: 'if', type: 'if', block: ifBlock, action: true, modules: true },
      { key: 'for', type: 'for', block: forBlock, action: true, modules: true },
      { key: 'retry', type: 'retry', block: retryBlock, wraps: true },
      { key: 'schedule', type: 'schedule', block: scheduleBlock, wraps: true },
      { key: 'parallel', type: 'parallel', block: parralelBlock, action: true },
      { key: 'pipeline', type: 'pipeline', block: pipelineBlock, action: true },
      { key: 'http', type: 'http', block: httpBlock, action: true, modules: true },
      { key: 'call', type: 'call', block: callBlock, action: true, modules: true, takes: ['new'] },
      { key: 'new', type: 'new', block: newBlock, action: true, modules: true },
      { key: 'raise', type: 'raise', block: raiseBlock, action: true },
      { key: 'form', type: 'form', block: formBlock, action: true, modules: true },
      { key: 'steps', type: 'steps', block: stepsBlock, action: true },
      // The built-in blocks (shell, config, ai ...) are calls. They stand before the keys below,
      // which are added to an action: `shell` with `next` runs the shell, then follows next.
      ...this.#npmBlocks.map(block => ({ key: block.key, type: 'npm-block', block, action: true, modules: true, takes: ['new'] })),
      { key: 'signal', type: 'signal', block: signalBlock },
      { key: 'wait', type: 'wait', block: waitBlock },
      { key: 'next', type: 'next', block: nextBlock },
      { key: 'modules', type: 'modules', block: modulesBlock, modules: true },
      { key: 'assign', type: 'assign', block: assignBlock, modules: true },
      { key: 'output', type: 'output', block: outputBlock, modules: true },
      { key: 'return', type: 'return', block: returnBlock, modules: true },
    ];

    this.#apiContext = {
      packageDependencies: this.#packageDependencies,
      packageDevDependencies: this.#packageDevDependencies,
      setProgress: this.setProgress.bind(this),
      context: this.#context
    }

    this.#blockBuilderContext = {
      initNode: this.initNode.bind(this),
      cloneDeep: structuredClone,
      resolveTypeCommon: this.resolveTypeCommon.bind(this),
      resolveNextBlock: resolveNextBlock,
      transformExpression: this.transformExpression.bind(this),
      transformValue: this.transformValue.bind(this),
    }
  }

  async _cache_set(key, value, expire_ttl) {
    // if (!this._redis_client) return;

    // await this._redis_client.SETEX(
    //   key,
    //   expire_ttl || this._expire_ttl,
    //   JSON.stringify(value),
    // ).catch(console.error);
  }

  async init() {

    // this._redis_client = await createRedisClient();

    this.#buildId = this.#context.buildId || randomUUID();
    this.#apiContext.buildId = this.#buildId;

    this.#mode = this.#context.mode;
    this.#fileMode = ['all', 'deploy', 'build', 'file'].includes(this.#mode);
    this.#buildMode = ['all', 'deploy', 'build'].includes(this.#mode);
    this.#deployMode = ['all', 'deploy'].includes(this.#mode);
    this.#bpmnMode = this.#mode === 'bpmn' || this.#context.bpmn === true;

    this.#protocol = this.#context.protocol;
    this.#buildKey = "BUILD:" + this.#buildId;

    try {
      await this.setProgress({ message: "Initialization started." });

      const project = this.#apiContext.context.project;

      await this.initWorkflow();

      // The play lists of the flows file ($play): with any, the build writes the player.
      // (features: play: false in the project file leaves the player out.)
      this.#apiContext.playLists = playListsOf(this.#workflow);
      if (Object.keys(this.#apiContext.playLists).length > 0 && this.#atom.doc.features.play !== false && this.#atom.doc.features.play?.enabled !== false) {
        this.#atom.doc.features.play = { ...(this.#atom.doc.features.play || {}), enabled: true };
      }

      // await initFeatures(this.#apiContext);
      // await initDependencies(this.#apiContext);

      this.checkMainFlow({ workflow: this.#workflow });
      this.#flowsAsWritten = Object.fromEntries(Object.entries(this.#workflow || {})
        .filter(([key, flow]) => !key.startsWith('$') && !(flow && typeof flow === 'object' && flow.enabled === false))
        .map(([key, flow]) => [key, structuredClone(flow)]));
      this.transformWorkflow({ workflow: this.#workflow });

      const root = await this.initNodeTree({ workflow: this.#workflow });
      await this.initNodeTreeIndex({ root });

      await this.initNodeCalls({ root });
      await this.addFlowsFromSrc({ root, workflow: this.#workflow });
      await this.initNodeCallLibs({ root });

      await this.initNodeForms({ root });
      await this.initNodeFormLibs({ root });
      this.initReceives({ root });

      await this.initEntryFiles({ root, features: this.#atom.doc.features });
      this.initTools({ root, features: this.#atom.doc.features });
      this.initResources({ root, features: this.#atom.doc.features });
      readProjectResources({ features: this.#atom.doc.features, name: this.#atom.doc.name, kind: 'flow', taken: this.#atom.doc.features.mcp_resources || [] });
      this.initPromptTemplates({ root, features: this.#atom.doc.features });
      this.initCompleters({ root, features: this.#atom.doc.features });
      this.initChanges({ root, features: this.#atom.doc.features });
      this.initSkills({ root, features: this.#atom.doc.features, runtime: project.runtime.type });
      await this.initFeaturesFromNodes({ childs: root.childs, features: this.#atom.doc.features });

      await initFeatures(this.#apiContext);
      // secrets: (checked by initFeatures): a step that reads a name the project does not
      // declare, and a play list that gives one, are refused here.
      checkSecretReads({ flows: this.#flowsAsWritten, names: this.#atom.doc.features.secret_names });
      checkPlaySecrets({ lists: this.#apiContext.playLists, names: this.#atom.doc.features.secret_names });
      this.initHost({ root, features: this.#atom.doc.features });
      this.checkToolSchemas({ features: this.#atom.doc.features });
      this.checkResourceRuntime({ features: this.#atom.doc.features, runtime: project.runtime.type });

      if (project.runtime.type === 'bun')
        await initDependenciesBun(this.#apiContext);
      else
        await initDependencies(this.#apiContext);

      await this.initAtomLibsAndDeps({ libs: root.context.libs, packageDependencies: this.#packageDependencies });

      await this.resolveNodeTree({ root });

      this.#root = root;
    }
    catch (error) {
      await this._cache_set(this.#buildKey, { status: "FAILED", message: error?.message || error });
      throw error;
    }
  }

  async initWorkflow() {
    // The project as the builders and the templates read it (atom.doc), made from the project file.
    this.#atom = this.#context.project?.workflowAtom;
    if (!this.#atom) throw new Error(this.#context.projectError || 'No project here: fnet.yml file not found in current directory.');
    this.#workflow = typeof this.#atom.doc.content === 'string' ? (await fnetYaml({ content: this.#atom.doc.content, tags: this.#context.tags })).parsed : this.#atom.doc.content;
    let bundleName = this.#atom.doc.bundleName;
    bundleName = bundleName || (this.#atom.doc.name || "").toUpperCase().replace(/[^A-Z0-9]/g, "_");
    this.#atom.doc.bundleName = bundleName;
    this.#atom.type = this.#atom.type || "workflow";

    this.#apiContext.atom = this.#atom;

    this.#atom.doc.features = this.#atom.doc.features || {};
  }

  #recursiveDelete(filePath) {
    console.log('filePath', filePath);
    if (fs.statSync(filePath).isDirectory()) {
      fs.readdirSync(filePath).forEach(file => {
        const curPath = path.join(filePath, file);
        this.#recursiveDelete(curPath);
      });
      fs.rmSync(filePath);
    } else {
      fs.unlinkSync(filePath);
    }
  }
  #copyRecursiveSync(src, dest) {
    const exists = fs.existsSync(src);
    const stats = exists && fs.statSync(src);
    const isDirectory = exists && stats.isDirectory();
    if (isDirectory) {
      fs.mkdirSync(dest, { recursive: true });
      fs.readdirSync(src).forEach(childItemName => {
        this.#copyRecursiveSync(path.join(src, childItemName), path.join(dest, childItemName));
      });
    } else {
      fs.copyFileSync(src, dest);
    }
  }
  async initWorkflowDir() {

    this.setProgress({ message: "Initializing library directory." });

    const projectDir = this.#context.projectDir;
    const projectSrcDir = this.#context.projectSrcDir;
    const coreDir = this.#context.coreDir;

    this.setProgress({ message: "Cleaning project directory." });

    const assets = fnetListFiles({ dir: projectDir, ignore: ['.cache', 'node_modules', '.conda', 'target', '.bin', '.dev'], absolute: true });

    for (const asset of assets) {
      fs.rmSync(asset, { recursive: true, force: true });
    }

    this.setProgress({ message: "Creating project directory." });

    // Create projectDir if it doesn't exist.
    if (!fs.existsSync(projectDir)) {
      fs.mkdirSync(projectDir, { recursive: true });
    }

    // Create src directory.
    const srcDir = path.join(projectDir, 'src');
    if (!fs.existsSync(srcDir)) {
      fs.mkdirSync(srcDir, { recursive: true });
    }

    // Copy coreDir to src/core
    const srcCoreDir = path.join(srcDir, 'core');
    this.#copyRecursiveSync(coreDir, srcCoreDir);

    // Create src/default/blocks directory.
    const blocksDir = path.join(srcDir, 'default', 'blocks');
    if (!fs.existsSync(blocksDir)) {
      fs.mkdirSync(blocksDir, { recursive: true });
    }

    // .dev
    let target = path.join(projectDir, ".dev");
    if (!fs.existsSync(target)) {
      fs.mkdirSync(target, { recursive: true });
    }

    // create multi-platform symlink projectSrcDir to projectDir/src/ as src-core
    if (this.#atom.doc.features?.symlinks === true) {
      target = this.#context.projectSrcDirSymlink;
      if (!fs.existsSync(target)) {
        try {
          if (os.platform() === 'win32') {
            // Windows requires special handling
            fs.symlinkSync(projectSrcDir, target, 'junction');
          } else {
            // For Unix-like systems
            fs.symlinkSync(projectSrcDir, target, 'dir');
          }
        } catch (err) {
          throw new Error(`Couldn't create symlink. Error: ${err.message}`);
        }
      }
    }
  }

  async initNunjucks() {
    this.setProgress({ message: "Initializing nunjucks." });

    const templateDir = this.#context.templateDir;
    this.#njEnv = nunjucks.configure(templateDir, { watch: false, dev: true });
    this.#apiContext.njEnv = this.#njEnv;
  }

  /**
   * A flows file needs `main`: it is the flow that runs, and the entry of the built package.
   * Without it the bundler used to fail much later, with ModuleNotFound for
   * src/default/index.js. Where nothing is bundled (--mode file, --mode bpmn) the files were
   * written all the same, so there it is a warning.
   * @param {Object} workflow - The flows of the file, by name.
   */
  checkMainFlow({ workflow }) {
    if (workflow === null || typeof workflow !== 'object' || Array.isArray(workflow))
      throw new Error(`The flows file is empty or does not hold flows; it needs a 'main' flow with steps.`);

    if (Reflect.has(workflow, 'main')) return;

    const flows = Object.keys(workflow).filter(name => !RESERVED_FLOW_KEYS.includes(name));
    const has = flows.length > 0 ? ` It has: ${flows.join(', ')}.` : '';
    const message = `The flows file has no 'main' flow; main is required (cli and app are optional).${has}`;

    if (this.#buildMode) throw new Error(message);
    warn(message);
  }

  /**
   * A flow kept in a file of its own. `call: <name>` runs `src/<name>.yml` (or `.yaml`) when
   * the flows file has no flow of that name and `src/<name>.js` does not exist. The file holds
   * one flow, its `params` and `steps`, as a flow of the flows file holds them under its name.
   *
   * The order stays what it was for what existed: a flow of the flows file first, then the
   * function in `src/<name>.js`. Only where the build used to create an empty
   * `src/<name>.js` does it now look for the YAML file first. So the files are looked for
   * from the call steps of the tree, the ones that are built: a `call` key in data, in a
   * step that is left out or next to an action that wins over it never asks for a file.
   *
   * A flow that is found joins the tree as a flow of the flows file would, and its own call
   * steps are looked at in turn.
   * @param {Object} root - The tree. root.context.calls holds its call steps.
   * @param {Object} workflow - The flows of the file, by name. Flows found in `src/` are added.
   */
  async addFlowsFromSrc({ root, workflow }) {
    // Only where a bare name means a file in src/ (the default protocol of a project).
    if (this.#protocol !== 'src:') return;

    const srcDir = this.#context.projectSrcDir;
    if (!srcDir || !fs.existsSync(srcDir)) return;

    const calls = root.context.calls;
    const looked = new Set();

    // calls grows while flows are added
    for (let i = 0; i < calls.length; i++) {
      const node = calls[i];
      const { call: name } = node.definition;

      // A bare name, a file of src/: no protocol (npm:, use:, m:: ...), no folder, and not a
      // member of something else (from, import).
      if (node.type !== 'call' || typeof name !== 'string' || !/^[\w.-]+$/.test(name)) continue;
      if (Reflect.has(node.definition, 'from') || Reflect.has(node.definition, 'import')) continue;

      const fileOf = () => [`${name}.yml`, `${name}.yaml`].map(w => path.resolve(srcDir, w)).find(w => fs.existsSync(w));

      // main, cli, app and api are the entries of the package. A file does not become one
      // because a step calls it.
      if (ENTRY_FLOWS.includes(name)) {
        const entryFile = name !== 'main' && fileOf();
        if (entryFile)
          this.#srcFlowsNotRun.set(name,
            `src/${path.basename(entryFile)} is not run: '${name}' is the name of an entry of the package ` +
            `(${ENTRY_FLOWS.join(', ')}). Give the file another name.`);
        continue;
      }

      // A flow has the name: one of the flows file, also one that is left out (enabled:
      // false), or one that the call finds the way it looks for its flow.
      if (Reflect.has(workflow, name)) continue;
      if (await this.findNodeCallTarget({ refNode: node, curNode: node.parent })) continue;

      if (looked.has(name)) continue;
      looked.add(name);

      const file = fileOf();
      if (!file) continue;

      const shown = path.join('src', path.basename(file));
      const isFlowOf = w => w !== null && typeof w === 'object' && Array.isArray(w.steps);

      // The function wins, as it always did, whatever the YAML file holds. One case is a
      // trap: the empty function that an earlier build created for this call, next to a flow
      // that was meant to run.
      const jsFile = path.resolve(srcDir, `${name}.js`);
      if (fs.existsSync(jsFile)) {
        if (fs.readFileSync(jsFile, 'utf8').trim() === EMPTY_FUNCTION.trim()) {
          let beside;
          try { beside = (await fnetYaml({ file, tags: this.#context.tags })).parsed; } catch { /* not ours to read */ }
          if (isFlowOf(beside) && beside.enabled !== false)
            warn(
              `call: ${name} runs src/${name}.js, the empty function a build created, and not the flow in ${shown}. ` +
              `Delete src/${name}.js to run the flow.`
            );
        }
        continue;
      }

      let flow;
      try {
        flow = (await fnetYaml({ file, tags: this.#context.tags })).parsed;
      } catch (error) {
        throw new Error(`${shown}: ${error.message}`, { cause: error });
      }

      const isFlow = isFlowOf(flow);

      if (!isFlow) {
        warn(
          `call: ${name} does not run ${shown}: the file has no steps: at its top. ` +
          `A file that call runs holds one flow, its params and steps` +
          (flow && Reflect.has(flow, 'main') ? `; this one is a flows file (it has main:).` : `.`)
        );
        continue;
      }

      // Left out, as a flow of the flows file with enabled: false is.
      if (flow.enabled === false) {
        this.#srcFlowsNotRun.set(name, `The flow in ${shown} has enabled: false, so it is not built and cannot be called.`);
        continue;
      }

      workflow[name] = flow;
      this.#flowsAsWritten[name] = structuredClone(flow);
      this.transformWorkflow({ workflow: { [name]: flow } });

      const flowNode = {
        name,
        type: 'subworkflow',
        enabled: true,
        childs: [],
        parent: root,
        definition: flow,
        // after the last flow: the flows that are left out keep their place in the count
        index: root.childs.reduce((last, w) => Math.max(last, w.index), -1) + 1,
        depth: root.depth + 1,
        context: {},
        block_child_auto_jump_to_parent: true,
      };
      root.childs.push(flowNode);

      await this.initNode({ node: flowNode });
      await this.initNodeIndex({ node: flowNode, index: root.context.index });

      const collect = (w) => {
        if (w.type === 'call' || w.type === 'new') calls.push(w);
        w.childs.forEach(collect);
      };
      collect(flowNode);
    }
  }

  /**
   * Checks the shape of the flows file before the tree is built: every flow holds a list of
   * steps, and no step is left empty by its indentation.
   *
   * This pass reads every flow and every `steps` list, also the ones that are never built (a
   * flow or a step with `enabled: false`). So it stops only where the build always stopped,
   * with a message that names the place; what else is wrong with a step is said when the
   * step is built.
   * @param {Object} workflow - The flows of the file, by name.
   */
  transformWorkflow({ workflow }) {
    for (const [flowName, flow] of Object.entries(workflow)) {
      // `$meta`, `$play` and the other reserved keys describe the file; they are not flows,
      // whatever they hold, and nothing under them is read as a step.
      if (RESERVED_FLOW_KEYS.includes(flowName)) continue;

      if (flow === null || typeof flow !== 'object') {
        throw new Error(`Flow '${flowName}' must have keys under it, such as steps; check its indentation.`);
      }

      // A flow written as a list, without `steps:`, was always built as an empty flow.
      if (Array.isArray(flow) && !RESERVED_FLOW_KEYS.includes(flowName)) {
        warn(flowName === 'modules'
          ? `modules: at the top of the flows file is read as a flow named 'modules', and as a list it is built as an empty flow. Modules are defined in a step: a step with modules: under it.`
          : `flow '${flowName}' is a list, so it is built as an empty flow. Write its steps under "steps:".`);
      }

      const where = `/${flowName}`;

      // Ensure steps exist as an array.
      flow.steps = flow.steps || [];
      if (!Array.isArray(flow.steps)) throw new Error(`The steps of flow '${flowName}' must be a list: start each step with "- ".`);

      flow.steps = flow.steps
        .filter(item => checkStepItem({ item, where }))
        .map(step => this.transformStep({ step, where }));
    }
  }

  /**
   * Checks the shape of a step and of the steps of its `steps` group.
   * @param {Object} step - The list item that holds the step.
   * @param {string} where - The path of the flow or step that holds the list.
   * @returns {Object} The same item.
   */
  transformStep({ step, where }) {
    const stepName = Object.keys(step)[0];
    const definition = step[stepName];

    // 'onerror' becomes try/except in initNode, for every node of the tree: a step in a for
    // body or in a branch never passes through here.

    // Recursively check child steps if they exist.
    if (definition !== null && typeof definition === 'object' && Object.prototype.hasOwnProperty.call(definition, 'steps')) {
      const childSteps = definition.steps;
      const inner = `${where}/${stepName}`;
      if (!Array.isArray(childSteps)) throw new Error(`The steps of step ${inner} must be a list: start each step with "- ".`);
      definition.steps = childSteps
        .filter(item => checkStepItem({ item, where: inner }))
        .map(childStep => this.transformStep({ step: childStep, where: inner }));
    }

    return step;
  }

  async initNodeTree({ workflow }) {

    const workflowKeys = Object.keys(workflow).filter(w => !RESERVED_FLOW_KEYS.includes(w));

    if (isLogEnabled('tree')) treeLogger.info('[TREE] Creating root node');

    const root = {
      definition: workflow,
      name: undefined,
      type: "root",
      parent: undefined,
      childs: [],
      block_child_auto_jump_to_parent: true,
      block_child_auto_jump_to_sibling: true,
      index: 0,
      depth: 0,
      context: {
        libs: [],
        atom: this.#atom
      }
    };

    workflowKeys.forEach(flowName => {
      if (isLogEnabled('tree')) treeLogger.info(`[TREE] Creating ${flowName === 'main' ? 'workflow' : 'subworkflow'}: ${flowName}`);

      const node = {
        name: flowName,
        type: flowName === 'main' ? 'workflow' : "subworkflow",
        enabled: workflow[flowName].enabled !== false,
        childs: [],
        parent: root,
        definition: workflow[flowName],
        index: root.childs.length,
        depth: root.depth + 1,
        context: {},
        block_child_auto_jump_to_parent: true,
      }

      root.childs.push(node);
    });

    for (let i = 0; i < root.childs.length; i++) {
      const node = root.childs[i];
      if (isLogEnabled('tree')) treeLogger.info(`[INIT] node: ${node.name}`);
      if (node.definition.enabled === false) {
        root.childs.splice(i, 1);
        i--;
        continue;
      }
      else
        await this.initNode({ node });
    }

    // for await (const node of root.childs) {
    //   if (isLogEnabled('tree')) treeLogger.info(`[INIT] node: ${node.name}`);
    //   await this.initNode({ node });
    // }

    if (isLogEnabled('tree')) treeLogger.info(`[TREE] Root node tree created (${root.childs.length} flows)`);

    return root;
  }

  async initNode({ node }) {

    const api = { ...this.#blockBuilderContext, node };

    node.workflow = node.parent.workflow || node; //?
    node.depth = node.parent.depth + 1;

    const isFlow = node.type === 'workflow' || node.type === 'subworkflow';

    // A step that no list read (the body of a for, a branch, a module) can still be empty
    if (!isFlow && (node.definition === null || typeof node.definition !== 'object' || Array.isArray(node.definition)))
      throw new Error(`Step ${stepPath(node)} is empty or has no keys under it; check its indentation.`);

    // The short form of try/except, before the block type is chosen
    if (!isFlow) {
      const onErrorIsString = typeof node.definition?.onerror === 'string';
      if (rewriteOnError(node.definition)) {
        node.context._rewroteOnError = onErrorIsString ? 'onerror-next' : 'onerror';
      }
    }

    // Every type whose key the step has, in the order of #blockTypes; the first is the type
    // of the step. They are read before init, which rewrites the definition.
    const hits = [];
    for (const entry of this.#blockTypes) {
      if (await entry.block.hits(api)) hits.push(entry);
    }

    const chosen = hits[0];
    if (!chosen) throw new Error(this.#noActionMessage(node));

    if (!isFlow) this.#reportIgnoredKeys({ node, chosen, hits });

    const blockType = chosen.type;
    await chosen.block.init(api);

    if (isLogEnabled('tree')) {
      const childInfo = node.childs?.length > 0 ? ` (${node.childs.length} childs)` : '';
      treeLogger.info(`[NODE] ${blockType}: ${node.name}${childInfo}`);
    }

    return true;
  }

  // A STEP WITHOUT AN ACTION: none of the block types has a key in it.
  #noActionMessage(node) {
    const keys = Object.keys(node.definition);
    const has = keys.length > 0 ? ` (it has: ${keys.join(', ')})` : '';
    let hint = '';
    if (keys.includes('try') !== keys.includes('except')) hint = ' try and except are written together in one step.';
    else if (keys.some(key => ['print', 'assert', 'sleep', 'result', 'args'].includes(key)))
      hint = ' print, assert, sleep, args and result are added to an action; they are not steps of their own.';
    return `Step ${stepPath(node)} has no action${has}. Give it one, such as call, assign, steps, if, for or return.${hint}`;
  }

  // KEYS OF A STEP THAT ARE NOT READ: the step builds, and runs without them.
  #reportIgnoredKeys({ node, chosen, hits }) {
    // retry and schedule hand the rest of the step to their child, which is read in its turn
    if (chosen.wraps) return;
    // receive refuses what else the step has, by name, when it is built
    if (chosen.alone) return;

    const ignored = hits.filter(entry => entry !== chosen && (entry.action || entry.wraps) && !chosen.takes?.includes(entry.key));
    if (ignored.length > 0) {
      const keys = [chosen, ...ignored].map(entry => entry.key).join(', ');
      const dropped = ignored.map(entry => `'${entry.key}'`).join(', ');
      warn(
        `step ${stepPath(node)} has more than one action (${keys}); it is built as '${chosen.key}', ` +
        `and ${dropped} ${ignored.length > 1 ? 'are' : 'is'} ignored. A step does one thing: write the other as a step of its own.`
      );
    }

    if (!chosen.modules && Reflect.has(node.definition, 'modules')) {
      warn(
        `step ${stepPath(node)} has modules next to '${chosen.key}', which does not read them: they are ignored. ` +
        `Define the modules in a step of their own.`
      );
    }
  }

  async initNodeTreeIndex({ root }) {
    const index = {};
    this.#typeIdsMet.clear();

    root.indexKey = "/";
    for await (const child of root.childs) {
      await this.initNodeIndex({ node: child, index });
    }

    root.context.index = index;

    return index;
  }

  async initNodeIndex({ node, index }) {

    const indexKey = path.join(node.parent.indexKey, node.name);
    node.indexKey = indexKey;
    index[indexKey] = node;

    const levels = [];
    let current = node;
    while (current?.parent) {
      levels.push(current.index);
      current = current.parent;
    }
    levels.reverse();

    node.codeKey = `B_${levels.join('_')}_${node.type}`;
    node.pathKey = `${levels.join('.')}`;
    node.typeId = this.typeIdOf(node.codeKey);

    for await (const child of node.childs) {
      await this.initNodeIndex({ node: child, index });
    }
  }

  /**
   * The id of a step or a flow in the code a build writes. A step asks with it whether the step
   * to go on with is one of its own (ParentTypeId against TypeId), so it only has to be the same
   * within a build and of one step alone. It follows from the project and from the place of the
   * step in the flows (its code key, which is also the name of its file): the same flows give
   * the same ids, and so the same bytes, on every build (fnetai/cli#150). Written as a UUID, as
   * the ids were before.
   */
  typeIdOf(codeKey) {
    // A place is one step's. Should two ever meet in one, they still get ids of their own.
    const met = this.#typeIdsMet.get(codeKey) || 0;
    this.#typeIdsMet.set(codeKey, met + 1);
    const hex = createHash('sha256').update(`${this.#atom?.doc?.name ?? ''}\n${codeKey}${met ? `\n${met}` : ''}`).digest('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  }

  async initNodeCalls({ root }) {

    const index = root.context.index;

    const callNodes = [];
    for await (const indexKey of Object.keys(index)) {
      const node = index[indexKey];
      if (node.type !== 'call' && node.type !== 'new') continue;

      callNodes.push(node);
    }

    root.context.calls = callNodes;

    return callNodes;
  }

  async initNodeCallLibs({ root }) {
    const libs = [];
    const calls = root.context.calls;

    for await (const node of calls) {
      const callName = node.definition.from || node.definition.import || node.definition.call;

      const targetNode =
        await this.findNodeCallTarget({ refNode: node, curNode: node.parent }) ||
        {
          name: callName,
          type: "atom",
          definition: node.definition,
        };

      const foundTargetNode = libs.find(w => w.name === targetNode.name && w.type === targetNode.type);
      if (!foundTargetNode) libs.push(targetNode);

      node.target = foundTargetNode || targetNode;
    }

    root.context.callLibs = libs;
    root.context.libs = [...root.context.libs, ...libs];
    return libs;
  }

  async findNodeCallTarget({ refNode, curNode }) {
    if (!curNode) return;

    const callName = refNode.definition.call;

    const found = curNode.childs.find(w => w.name === callName && w.type === 'subworkflow');

    if (found) return found;
    else return await this.findNodeCallTarget({ refNode, curNode: curNode.parent });
  }

  async initNodeForms({ root }) {

    const index = root.context.index;

    const formNodes = [];
    for await (const indexKey of Object.keys(index)) {
      const node = index[indexKey];
      if (node.type !== 'form') continue;

      formNodes.push(node);
    }

    root.context.forms = formNodes;

    return formNodes;
  }

  async initNodeFormLibs({ root }) {
    const libs = [];

    const forms = root.context.forms;

    for await (const node of forms) {
      const formName = node.definition.from || node.definition.import || node.definition.form;

      const targetNode =
        await this.findNodeCallTarget({ refNode: node, curNode: node.parent }) ||
        {
          name: formName,
          type: "atom"
        };

      const foundTargetNode = libs.find(w => w.name === targetNode.name && w.type === targetNode.type);
      if (!foundTargetNode) libs.push(targetNode);

      node.target = foundTargetNode || targetNode;
    }

    root.context.formLibs = libs;
    root.context.libs = [...root.context.libs, ...libs];

    return libs;
  }

  /**
   * The flows that wait for a message (receive:, fnetai/cli#212). Each keeps its steps that
   * receive (flow.receives) and a fingerprint of its definition as written: the next leg of a
   * run goes on at the place the leg before kept only in the same build of the flow. A flow
   * that receives is only run, never called: only the flow that was run can return a wait
   * (Atom's RN2), so the build refuses a call: (or new:) of it.
   */
  initReceives({ root }) {
    for (const flow of root.childs) {
      const receives = flow.childs.filter(step => step.type === 'receive');
      if (receives.length === 0) continue;
      // The place a leg goes on at is a step of the flow by its name: two steps of one name would
      // be one place.
      const names = flow.childs.map(step => step.name);
      const twice = names.find((name, index) => names.indexOf(name) !== index);
      if (twice !== undefined)
        throw new Error(`The flow ${flow.name} has two steps named ${twice}, and a step that receives (${receives[0].indexKey}). The next leg of a run goes on at a step by its name: give each step of the flow a name of its own.`);
      flow.receives = receives;
      const written = this.#flowsAsWritten[flow.name] ?? flow.definition;
      flow.fingerprint = createHash('sha256').update(JSON.stringify(written)).digest('hex');
      // The steps of the flow before each receive that export functions (modules with export:):
      // the next leg defines them again before it goes on, without doing anything else of them,
      // so that m::name is there after the wait as it was before it.
      // Only these are defined again: a function exported from a step inside another (a branch,
      // a try, a steps group, a function) is refused before a receive, and so is a name exported
      // twice, which the next leg could not tell apart.
      const exportsOf = (step) => step.childs.filter(child => child.module === true && child.definition?.export !== undefined);
      const nestedExports = (step) => step.childs.flatMap(child => [
        ...child.childs.filter(one => one.module === true && one.definition?.export !== undefined),
        ...nestedExports(child),
      ]);
      for (const receive of receives) {
        const before = flow.childs.filter(step => step.index < receive.index);
        for (const step of before) {
          const nested = nestedExports(step)[0];
          if (nested)
            throw new Error(`Step ${nested.indexKey} exports the function ${nested.definition.export} from inside step ${step.indexKey}, before the step that receives (${receive.indexKey}). The next leg of a run defines again only the functions that steps of the flow itself export (modules with export: on a step of the flow): move the modules to a step of the flow before ${receive.indexKey}.`);
        }
        receive.defines = before.filter(step => exportsOf(step).length > 0);
        const seen = new Map();
        for (const step of receive.defines) {
          for (const one of exportsOf(step)) {
            const name = JSON.stringify(one.definition.export);
            if (seen.has(name))
              throw new Error(`Steps ${seen.get(name)} and ${step.indexKey} both export the function ${one.definition.export} before the step that receives (${receive.indexKey}). The next leg of a run defines them again and cannot tell which one the leg before had: before a receive, a function name is exported once.`);
            seen.set(name, step.indexKey);
          }
        }
        for (const step of receive.defines) step.definesAfterWait = true;
      }
      flow.receiveDefines = [...new Set(receives.flatMap(receive => receive.defines))];
      // receive: { ask } answered without an Atom (terminal / MCP, fnetai/cli#221).
      if (receives.some(receive => receive.definition?.receive?.ask !== undefined)) {
        this.#atom.doc.features = this.#atom.doc.features || {};
        this.#atom.doc.features.receive_ask_enabled = true;
      }
    }
    // A flow that receives is run, never called: a call: of it (not a method of an object that
    // new: makes, and not a name in a module that from: or import: names), and a form: that
    // shows it.
    const flowOf = (target) => (target?.type === 'subworkflow' || target?.type === 'workflow') && target.receives ? target : undefined;
    for (const node of root.context.calls || []) {
      if (node.type !== 'call') continue;
      if (['new', 'from', 'import'].some(key => Reflect.has(node.definition, key))) continue;
      const target = flowOf(node.target);
      if (!target) continue;
      throw new Error(`Step ${node.indexKey} calls the flow ${target.name}, which waits for a message (receive: at step ${target.receives[0].indexKey}). A flow that receives is run, and never called by another flow: only the flow that was run can make its run wait. Call a flow that does not wait, or make ${target.name} the flow that is run.`);
    }
    for (const node of root.context.forms || []) {
      const target = flowOf(node.target);
      if (!target) continue;
      throw new Error(`Step ${node.indexKey} shows the flow ${target.name} in a form, and it waits for a message (receive: at step ${target.receives[0].indexKey}). A flow that receives is run, and never shown or called by another flow.`);
    }
  }

  /**
   * host: true. Which flows of the build an Atom can run from the one file, and whether the
   * file is built at all. The file holds the library's engine, which is that of main: when main
   * can show forms, the engine asks for a page before any flow runs, so nothing of the file
   * runs in an Atom, and it is not built. A flow with a form step has no page there either,
   * and one with a schedule step would leave its task behind: they are in the file, as they
   * are in the library, and are not named among the flows to run.
   * @param {Object} root - The tree of the flows.
   * @param {Object} features - The features of the project, after initFeatures.
   */
  initHost({ root, features }) {
    if (features.host_enabled !== true) return;

    const main = root.childs.find(flow => flow.name === 'main');
    if (features.form_enabled === true && main?.definition?.features?.server !== true) {
      console.warn("Warning: host: a flow of this project shows forms and 'main' does not say features: server: true, so the engine of the project asks for a page and no flow of it runs in an Atom. The one file an Atom runs is not built; give main that line (the forms stay with the app flow).");
      features.host_enabled = false;
      return;
    }

    // A flow is not one to run there when a step of it shows a form (no page), or sets a task
    // on a schedule (the task would outlive the run, in a process the runs share), or when it
    // calls a flow of the file that does.
    const byName = new Map(root.childs.map(flow => [flow.name, flow]));
    const stepsOf = (node) => (node.childs || []).flatMap(child => [child, ...stepsOf(child)]);
    const unfit = new Set(root.childs.filter(flow => stepsOf(flow).some(step => step.type === 'form' || step.type === 'schedule')).map(flow => flow.name));
    const calls = (flow) => stepsOf(flow).map(step => step.definition?.call).filter(name => typeof name === 'string' && byName.has(name));
    for (let grew = true; grew;) {
      grew = false;
      for (const flow of root.childs) {
        if (!unfit.has(flow.name) && calls(flow).some(name => unfit.has(name))) { unfit.add(flow.name); grew = true; }
      }
    }
    // The atom target names the others in its doc (entries.host.flows).
    this.#apiContext.hostFlows = root.childs.filter(flow => !unfit.has(flow.name)).map(flow => flow.name);
    // ... and the build says them.
    features.host_flows = this.#apiContext.hostFlows;
  }

  async initFeaturesFromNodes({ childs, features }) {

    for await (const child of childs) {

      if (child.type === 'form' && !Reflect.has(features, 'form')) features.form = true;

      await this.initFeaturesFromNodes({ childs: child.childs, features });
    }
  }

  async initEntryFiles({ root, features }) {

    for await (const flow of root.childs) {

      let fileName;

      if (flow.name === 'main') fileName = `index.js`;
      else if (flow.name === 'cli') fileName = `cli.js`;
      else if (flow.name === 'app') fileName = `app.js`;
      else if (flow.name === 'api') fileName = `api.js`;
      else continue;

      // main has two entries: index.js is the library of the package, which also gives the
      // other flows by name (engine.flow(name), fnetai/cli#146); main.js is main alone, and is
      // what the page and the command line program import.
      features[`${flow.name}_default_entry_file`] = flow.name === 'main' ? 'main.js' : fileName;

      flow.entryFile = fileName;
    }
  }

  /**
   * The flows that are tools of the MCP server of the project: every flow that says `tool:`.
   *
   *   tool: true                       the flow is a tool, named after it
   *   tool: Adds a task to the list.   ... and this is what it does
   *   tool:                            ... or all that can be said of it:
   *     name: add_task                 its name (the name of the flow when not given)
   *     title: Add a task              a name for people
   *     description: Adds a task ...   what it does, for the one who chooses the tool
   *     input: { type: object, ... }   what it takes (JSON schema; from params when not given)
   *     output: { type: object, ... }  what it gives (JSON schema); the result is then also
   *                                    given as structured content
   *     annotations: { readOnlyHint: true }   hints for the client, as MCP names them
   *
   * A flow that is a tool gets an entry of its own (src/default/tool_<flow>.js) that runs it
   * with the arguments of the call as its params. When any flow is a tool, the MCP mode of the
   * command line program is switched on, as play lists switch the player on; `cli.mcp:
   * false` in the project file keeps it off. When no flow is a tool, the server has one tool,
   * the project, as it always had.
   * @param {Object} root - The tree of the flows.
   * @param {Object} features - The features of the project file.
   */
  initTools({ root, features }) {
    const KEYS = ['name', 'title', 'description', 'input', 'output', 'annotations'];
    const tools = [];

    for (const flow of root.childs) {
      const said = flow.definition?.tool;
      if (said === undefined || said === null || said === false) continue;

      let tool;
      if (said === true) tool = {};
      else if (typeof said === 'string') tool = { description: said };
      else if (typeof said === 'object' && !Array.isArray(said)) tool = { ...said };
      else {
        warn(`flow '${flow.name}' has tool: ${JSON.stringify(said)}, which is not read. tool: is true, what the tool does, or a map of ${KEYS.join(', ')}.`);
        continue;
      }

      const unknown = Object.keys(tool).filter(key => !KEYS.includes(key));
      if (unknown.length) {
        const near = unknown.map(key => closestName(key, KEYS)).filter(Boolean);
        warn(`the tool of flow '${flow.name}' has ${unknown.map(key => `'${key}'`).join(', ')}, which is not read; a tool has ${KEYS.join(', ')}.${near.length ? ` Did you mean ${near.map(key => `'${key}'`).join(', ')}?` : ''}`);
      }

      const name = tool.name === undefined ? flow.name : String(tool.name);
      if (!/^[A-Za-z0-9_.-]{1,128}$/.test(name)) {
        warn(`the tool of flow '${flow.name}' is named '${name}'. A tool name of MCP is letters, digits, '_', '-' and '.', at most 128; some clients do not take other names.`);
      }
      const same = tools.find(other => other.name === name);
      if (same) {
        throw new Error(`Flows '${same.flow}' and '${flow.name}' are both the tool '${name}'; give one of them another name (tool: name: ...).`);
      }

      for (const key of ['input', 'output']) {
        const schema = tool[key];
        if (schema === undefined) continue;
        if (schema === null || typeof schema !== 'object' || Array.isArray(schema) || schema.type !== 'object') {
          throw new Error(`The ${key} of the tool of flow '${flow.name}' must be a JSON schema of an object (type: object), as MCP takes it.`);
        }
      }
      if (tool.annotations !== undefined && (tool.annotations === null || typeof tool.annotations !== 'object' || Array.isArray(tool.annotations))) {
        throw new Error(`The annotations of the tool of flow '${flow.name}' must be a map, such as readOnlyHint: true.`);
      }

      // A tool runs in the program, without a page: a form step has nowhere to show.
      const forms = [];
      const findForms = (node) => { for (const child of node.childs || []) { if (child.type === 'form') forms.push(stepPath(child)); findForms(child); } };
      findForms(flow);
      // A question inside parallel: the tool runs the flow again for each answer, and the other
      // branches go on each time.
      const parallelQuestions = [];
      const findParallelQuestions = (node, inParallel) => {
        for (const child of node.childs || []) {
          const asks = child.type === 'call' && typeof child.definition?.call === 'string' && /^npm:@fnet\/prompt(@[^/]+)?$/.test(child.definition.call);
          if (asks && inParallel) parallelQuestions.push(stepPath(child));
          findParallelQuestions(child, inParallel || child.type === 'parallel');
        }
      };
      findParallelQuestions(flow, false);
      if (parallelQuestions.length) {
        warn(`flow '${flow.name}' is a tool and asks inside parallel (${parallelQuestions.map(name => `'${name}'`).join(', ')}). A tool runs its flow again with each answer, and the other branches of the parallel run again each time.`);
      }
      if (forms.length) {
        warn(`flow '${flow.name}' is a tool and has a form step (${forms.map(form => `'${form}'`).join(', ')}). A tool runs in the program, without a page, so a call fails when it reaches the form.`);
      }

      flow.tool = {
        flow: flow.name,
        // The flow the command line program runs: with cli/index.js of the project, its
        // calls go through it, as the program's own runs do.
        entry: flow.name === 'cli' || (flow.name === 'main' && !root.childs.some(other => other.name === 'cli')),
        name,
        title: tool.title === undefined ? undefined : String(tool.title),
        description: tool.description === undefined ? '' : String(tool.description),
        input: tool.input || inputOfParams(flow.definition.params),
        output: tool.output,
        annotations: tool.annotations,
        entryFile: `tool_${flow.codeKey}.js`,
        module: `Tool_${tools.length}`,
      };
      // What tools/list gives for it, as MCP names it.
      flow.tool.definition = {
        name: flow.tool.name,
        title: flow.tool.title,
        description: flow.tool.description,
        inputSchema: flow.tool.input,
        outputSchema: flow.tool.output,
        annotations: flow.tool.annotations,
      };
      tools.push(flow.tool);
    }

    features.mcp_tools = tools;
    if (tools.length === 0) return;

    const project = features.cli?.mcp?.tool;
    if (project !== undefined && project !== null) {
      warn(`the project file names the one tool of the project (cli.mcp.tool), and ${tools.length > 1 ? 'flows say' : 'a flow says'} tool:, so the server lists the flows (${tools.map(tool => tool.name).join(', ')}) and not that tool. Say tool: on the flow it runs instead.`);
    }

    const cli = features.cli;
    if (cli === false || cli?.enabled === false) {
      warn(`${tools.map(tool => `'${tool.flow}'`).join(', ')} ${tools.length > 1 ? 'are tools' : 'is a tool'} of an MCP server, and the project has no command line program (features: cli is off), which is the server; nothing serves ${tools.length > 1 ? 'them' : 'it'}.`);
      return;
    }
    const mcp = cli?.mcp;
    if (mcp === false || mcp?.enabled === false) return;

    features.cli = cli !== null && typeof cli === 'object' ? cli : { enabled: true };
    features.cli.mcp = { ...(mcp !== null && typeof mcp === 'object' ? mcp : {}), enabled: true };
  }

  /**
   * The flows that are resources of the MCP server: `resource:` on a flow (fnetai/cli#119).
   *
   *   resource: cafe://menu                  the URI
   *   resource:
   *     uri: cafe://orders/{id}              a URI template: each variable is a param of the flow
   *     name: order                          the name in the list (default: the name of the flow)
   *     title: An order
   *     description: The state of an order.
   *     mimeType: application/json           of what the flow returns, when it is not JSON or text
   *     annotations: { audience: [user] }    as MCP names them
   *
   * A client that reads the resource runs the flow, with the variables of the URI as its params,
   * and what the flow returns is the content. A flow that is a resource gets the entry a tool
   * gets (the same file when it is both). A resource switches the MCP mode on, as a tool does.
   * @param {Object} root - The tree of the flows.
   * @param {Object} features - The features of the project file.
   */
  initResources({ root, features }) {
    const KEYS = ['uri', 'name', 'title', 'description', 'mimeType', 'annotations', 'complete', 'list', 'updates'];
    const resources = [];

    for (const flow of root.childs) {
      const said = flow.definition?.resource;
      if (said === undefined || said === null || said === false) continue;

      let resource;
      if (typeof said === 'string') resource = { uri: said };
      else if (typeof said === 'object' && !Array.isArray(said)) resource = { ...said };
      else {
        warn(`flow '${flow.name}' has resource: ${JSON.stringify(said)}, which is not read. resource: is the URI of the resource, or a map of ${KEYS.join(', ')}.`);
        continue;
      }

      const unknown = Object.keys(resource).filter(key => !KEYS.includes(key));
      if (unknown.length) {
        const near = unknown.map(key => closestName(key, KEYS)).filter(Boolean);
        warn(`the resource of flow '${flow.name}' has ${unknown.map(key => `'${key}'`).join(', ')}, which is not read; a resource has ${KEYS.join(', ')}.${near.length ? ` Did you mean ${near.map(key => `'${key}'`).join(', ')}?` : ''}`);
      }

      let uri = typeof resource.uri === 'string' ? resource.uri.trim() : '';
      if (!/^[A-Za-z][A-Za-z0-9+.-]*:/.test(uri)) {
        throw new Error(`The resource of flow '${flow.name}' needs a URI with a scheme, such as resource: cafe://menu or resource: { uri: file:///report.md }.`);
      }
      // The variables of a URI template (RFC 6570), as the SDK reads them: {id}, {+path},
      // {?q,lang}, {ids*} (a list).
      const variables = [...uri.matchAll(/\{([^}]*)\}/g)]
        .flatMap(match => match[1].replace(/^[+#./?&]/, '').split(','))
        .map(name => name.replace(/[*]$/, '').trim())
        .filter(Boolean);
      // A URI without variables is read by its form as a URL (the SDK looks a read up so): it is
      // listed in that form, or a client could never read it.
      if (variables.length === 0) {
        let canonical;
        try { canonical = new URL(uri).href; } catch { canonical = undefined; }
        if (canonical === undefined) {
          throw new Error(`The resource of flow '${flow.name}' has the URI ${uri}, which is not a URL a client can read.`);
        }
        if (canonical !== uri) {
          warn(`the resource of flow '${flow.name}' has the URI ${uri}; it is listed and read as ${canonical}, the form a URL has.`);
          uri = canonical;
        }
      }
      const same = resources.find(other => other.uri === uri);
      if (same) {
        throw new Error(`Flows '${same.flow}' and '${flow.name}' are both the resource ${uri}; give one of them another URI.`);
      }
      const name = resource.name === undefined ? flow.name : String(resource.name);
      if (resources.some(other => other.name === name)) {
        throw new Error(`Two resources are named '${name}' (flows '${resources.find(other => other.name === name).flow}' and '${flow.name}'); give one of them another name (resource: name: ...).`);
      }
      if (resource.annotations !== undefined && (resource.annotations === null || typeof resource.annotations !== 'object' || Array.isArray(resource.annotations))) {
        throw new Error(`The annotations of the resource of flow '${flow.name}' must be a map, such as audience: [user].`);
      }
      const params = inputOfParams(flow.definition.params).properties;
      const unknownVariables = variables.filter(variable => !(variable in params));
      if (unknownVariables.length) {
        warn(`the resource of flow '${flow.name}' has ${unknownVariables.map(variable => `{${variable}}`).join(', ')} in its URI, and the flow has no param of ${unknownVariables.length > 1 ? 'these names' : 'that name'}, so it does not get ${unknownVariables.length > 1 ? 'them' : 'it'}; add ${unknownVariables.length > 1 ? 'them' : 'it'} to its params (- ${unknownVariables[0]}: "").`);
      }

      const forms = [];
      const findForms = (node) => { for (const child of node.childs || []) { if (child.type === 'form') forms.push(stepPath(child)); findForms(child); } };
      findForms(flow);
      if (forms.length) {
        warn(`flow '${flow.name}' is a resource and has a form step (${forms.map(form => `'${form}'`).join(', ')}). A resource is read in the program, without a page, so a read fails when it reaches the form.`);
      }

      // What completes the variables of the template (complete: { id: [..] | <flow> }).
      const complete = readComplete({ said: resource.complete, names: variables, what: `the resource of flow '${flow.name}'`, of: 'variable' });

      // The flow that gives the resources a template holds (list: <flow>), for resources/list.
      let list;
      if (resource.list !== undefined) {
        if (typeof resource.list !== 'string' || !resource.list) warn(`the resource of flow '${flow.name}' has list: ${JSON.stringify(resource.list)}, which is not read; list is the name of a flow that gives the resources of the template.`);
        else if (variables.length === 0) warn(`the resource of flow '${flow.name}' has list:, and ${uri} has no variable: it is one resource, listed as it is; list is for a template.`);
        else list = resource.list;
      }

      // When the resource changes, for those who subscribe (updates: { every, watch }).
      let updates;
      if (resource.updates !== undefined && resource.updates !== null) {
        const said = resource.updates;
        if (typeof said !== 'object' || Array.isArray(said)) {
          warn(`the resource of flow '${flow.name}' has updates: ${JSON.stringify(said)}, which is not read; updates is a map of every (seconds) and watch (a file or a folder).`);
        } else {
          const other = Object.keys(said).filter(key => key !== 'every' && key !== 'watch');
          if (other.length) warn(`the updates of the resource of flow '${flow.name}' have ${other.map(key => `'${key}'`).join(', ')}, which is not read; updates has every and watch.`);
          // A number of seconds, from a tenth of a second to the longest a timer takes (about 24 days).
          const every = said.every === undefined ? undefined : (typeof said.every === 'number' || (typeof said.every === 'string' && said.every.trim() !== '') ? Number(said.every) : NaN);
          const fits = every >= 0.1 && every <= 2147483;
          if (said.every !== undefined && !fits) warn(`the updates of the resource of flow '${flow.name}' have every: ${JSON.stringify(said.every)}; every is a number of seconds from 0.1 to 2147483, so it is not read.`);
          let watch = said.watch === undefined ? [] : (Array.isArray(said.watch) ? said.watch : [said.watch]).filter(one => typeof one === 'string' && one);
          if (watch.length && variables.length) {
            warn(`the resource of flow '${flow.name}' watches ${watch.join(', ')}, and ${uri} is a template: a change of a file cannot say which of its resources changed, so watch is not read here (every is).`);
            watch = [];
          }
          if (fits || watch.length) updates = { ...(fits ? { every } : {}), ...(watch.length ? { watch } : {}) };
        }
      }

      flow.resource = {
        flow: flow.name,
        uri,
        template: variables.length > 0,
        variables,
        name,
        complete,
        list,
        updates,
        // The flow the command line program runs: with cli/index.js of the project, its reads
        // go through it, as the program's own runs (and the calls of its tool) do.
        entry: flow.name === 'cli' || (flow.name === 'main' && !root.childs.some(other => other.name === 'cli')),
        // The entry of a flow that is offered: the one its tool has, when it is a tool too.
        entryFile: flow.tool?.entryFile || `tool_${flow.codeKey}.js`,
        module: flow.tool?.module || `Resource_${resources.length}`,
      };
      // What resources/list (or resources/templates/list) gives for it, besides its URI and name.
      flow.resource.metadata = Object.fromEntries(Object.entries({
        title: resource.title === undefined ? undefined : String(resource.title),
        description: resource.description === undefined ? undefined : String(resource.description),
        mimeType: resource.mimeType === undefined ? undefined : String(resource.mimeType),
        annotations: resource.annotations,
      }).filter(([, value]) => value !== undefined));
      resources.push(flow.resource);
    }

    features.mcp_resources = resources;
    if (resources.length === 0) return;

    const cli = features.cli;
    if (cli === false || cli?.enabled === false) {
      warn(`${resources.map(one => `'${one.flow}'`).join(', ')} ${resources.length > 1 ? 'are resources' : 'is a resource'} of an MCP server, and the project has no command line program (features: cli is off), which is the server; nothing serves ${resources.length > 1 ? 'them' : 'it'}.`);
      return;
    }
    const mcp = cli?.mcp;
    if (mcp === false || mcp?.enabled === false) return;

    features.cli = cli !== null && typeof cli === 'object' ? cli : { enabled: true };
    features.cli.mcp = { ...(mcp !== null && typeof mcp === 'object' ? mcp : {}), enabled: true };
  }

  /**
   * The completions of the MCP server (completion/complete, fnetai/cli#121): for each argument of
   * a prompt and variable of a resource template that says complete:, its values, or the flow that
   * gives them. A flow that gives values gets the entry of a flow that is offered.
   * @param {Object} root - The tree of the flows.
   * @param {Object} features - The features of the project file.
   */
  initCompleters({ root, features }) {
    const completions = { prompts: [], resources: [] };
    let completers = 0;
    const resolve = (spec, where, verb = 'is completed by') => {
      if (spec.values) return { values: spec.values };
      const flow = root.childs.find(one => one.name === spec.flow);
      if (!flow) throw new Error(`${where} ${verb} the flow '${spec.flow}', and the flows file has no flow of that name.`);
      if (!flow.completer) {
        const shared = flow.tool || flow.resource || flow.promptTemplate;
        flow.completer = {
          flow: flow.name,
          entryFile: shared?.entryFile || `tool_${flow.codeKey}.js`,
          module: shared?.module || `Completer_${completers++}`,
        };
      }
      return { module: flow.completer.module };
    };
    for (const prompt of features.mcp_prompts || []) {
      for (const [argument, spec] of Object.entries(prompt.complete || {})) {
        completions.prompts.push({ name: prompt.name, argument, ...resolve(spec, `The argument '${argument}' of the prompt '${prompt.name}'`) });
      }
    }
    for (const resource of features.mcp_resources || []) {
      if (!resource.template) continue;
      for (const [variable, spec] of Object.entries(resource.complete || {})) {
        completions.resources.push({ uri: resource.uri, variable, ...resolve(spec, `The variable '${variable}' of the resource ${resource.uri}`) });
      }
      // The flow that lists the resources of the template: an entry of its own, as a completer.
      if (resource.list) resource.listModule = resolve({ flow: resource.list }, `The resource template ${resource.uri}`, 'is listed by').module;
    }
    // What a completion may name: every prompt, and every resource (a static one gives none).
    completions.knownPrompts = (features.mcp_prompts || []).map(prompt => prompt.name);
    completions.knownResources = (features.mcp_resources || []).map(resource => resource.uri);
    features.mcp_completions = completions;
    features.mcp_completers = root.childs.filter(flow => flow.completer).map(flow => flow.completer);
    // A completing flow has nobody to answer a question or to show a form to.
    for (const flow of root.childs.filter(one => one.completer)) {
      const asking = [];
      const find = (node) => { for (const child of node.childs || []) { if (child.type === 'form' || (child.type === 'call' && typeof child.definition?.call === 'string' && /^npm:@fnet\/prompt(@[^/]+)?$/.test(child.definition.call))) asking.push(stepPath(child)); find(child); } };
      find(flow);
      if (asking.length) warn(`flow '${flow.name}' completes values (complete:) or lists resources (list:) and asks or shows a form (${asking.map(one => `'${one}'`).join(', ')}). A completion or a list has nobody to answer: the step fails (a completion gives the client an error, a list lists nothing).`);
    }
  }

  /**
   * What a tool changes (fnetai/cli#121): `changes:` on a flow that is a tool, the resources a
   * call of it changes. After a call that succeeds, the server tells those who subscribe to them
   * (resources/subscribe, subscriptions/listen). A template is filled from the arguments of the
   * call ({id} from id); one whose list: may have changed also says the list changed.
   *
   *   place-order:
   *     tool: Places an order.
   *     changes: [cafe://orders/{id}, cafe://menu]
   * @param {Object} root - The tree of the flows.
   * @param {Object} features - The features of the project file.
   */
  initChanges({ root, features }) {
    const resources = features.mcp_resources || [];
    let any = false;
    for (const flow of root.childs) {
      const said = flow.definition?.changes;
      if (said === undefined || said === null) continue;
      if (!flow.tool) {
        warn(`flow '${flow.name}' has changes:, and it is not a tool; changes: says what a call of a tool changes, so it is not read here.`);
        continue;
      }
      const list = Array.isArray(said) ? said : [said];
      const changes = [];
      for (const item of list) {
        if (typeof item !== 'string' || !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(item.trim())) {
          warn(`the tool of flow '${flow.name}' has ${JSON.stringify(item)} in changes:, which is not read; an item is the URI of a resource (or of a template).`);
          continue;
        }
        const uri = item.trim();
        // Braces that do not close (or open inside one) are no URI template a call can fill.
        if (!/^[^{}]*(\{[^{}]*\}[^{}]*)*$/.test(uri)) {
          warn(`the tool of flow '${flow.name}' has ${uri} in changes:, whose braces do not close; it is not read.`);
          continue;
        }
        const variables = [...uri.matchAll(/\{([^}]*)\}/g)]
          .flatMap(match => match[1].replace(/^[+#./?&]/, '').split(','))
          .map(name => name.replace(/[*]$/, '').trim())
          .filter(Boolean);
        const resource = resources.find(one => one.uri === uri);
        if (!resource) warn(`the tool of flow '${flow.name}' changes ${uri}, which no flow serves as a resource (resource:); subscribers of it are told all the same.`);
        const params = (flow.tool.input && flow.tool.input.properties) || inputOfParams(flow.definition.params).properties;
        const unknown = variables.filter(name => !(name in params));
        if (unknown.length) warn(`the tool of flow '${flow.name}' changes ${uri}, and ${unknown.map(name => `{${name}}`).join(', ')} ${unknown.length > 1 ? 'are not params' : 'is not a param'} of the tool, so a call cannot fill ${unknown.length > 1 ? 'them' : 'it'}.`);
        changes.push({ uri, variables, lists: !!resource?.list });
      }
      if (changes.length) {
        flow.tool.changes = changes;
        any = true;
      }
    }
    // The server declares that it takes subscriptions only when something tells of changes: a
    // tool that says changes:, or a resource that says updates:.
    features.mcp_updates = resources.some(resource => resource.updates);
    features.mcp_subscriptions = any || features.mcp_updates;
  }

  /**
   * The flows that are prompts of the MCP server: `prompt-template:` on a flow (fnetai/cli#119).
   * The key is not `prompt:`, which is the step that asks a question.
   *
   *   prompt-template: Reviews a piece of code.      what the prompt is for (its description)
   *   prompt-template:
   *     name: review                                 its name (default: the name of the flow)
   *     title: Code review
   *     description: Reviews a piece of code.
   *     arguments: { code: The code to review }      what each argument is
   *
   * The arguments are the params of the flow, as texts (MCP gives a prompt texts); a param
   * without a default is required. Getting the prompt runs the flow, and what it returns is the
   * messages: a text is one message of the user, a list is the messages ({ role, text }), and
   * { description, messages } is given as it is. A prompt-template switches the MCP mode on.
   * @param {Object} root - The tree of the flows.
   * @param {Object} features - The features of the project file.
   */
  initPromptTemplates({ root, features }) {
    const KEYS = ['name', 'title', 'description', 'arguments'];
    const prompts = [];

    for (const flow of root.childs) {
      const said = flow.definition?.['prompt-template'];
      if (said === undefined || said === null || said === false) continue;

      let prompt;
      if (said === true) prompt = {};
      else if (typeof said === 'string') prompt = { description: said };
      else if (typeof said === 'object' && !Array.isArray(said)) prompt = { ...said };
      else {
        warn(`flow '${flow.name}' has prompt-template: ${JSON.stringify(said)}, which is not read. prompt-template: is true, what the prompt is for, or a map of ${KEYS.join(', ')}.`);
        continue;
      }

      const unknown = Object.keys(prompt).filter(key => !KEYS.includes(key));
      if (unknown.length) {
        const near = unknown.map(key => closestName(key, KEYS)).filter(Boolean);
        warn(`the prompt-template of flow '${flow.name}' has ${unknown.map(key => `'${key}'`).join(', ')}, which is not read; a prompt-template has ${KEYS.join(', ')}.${near.length ? ` Did you mean ${near.map(key => `'${key}'`).join(', ')}?` : ''}`);
      }

      const name = prompt.name === undefined ? flow.name : String(prompt.name);
      if (!/^[A-Za-z0-9_.-]{1,128}$/.test(name)) {
        warn(`the prompt-template of flow '${flow.name}' is named '${name}'. A prompt name of MCP is letters, digits, '_', '-' and '.', at most 128; some clients do not take other names.`);
      }
      const same = prompts.find(other => other.name === name);
      if (same) {
        throw new Error(`Flows '${same.flow}' and '${flow.name}' are both the prompt '${name}'; give one of them another name (prompt-template: name: ...).`);
      }

      const args = prompt.arguments;
      if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) {
        throw new Error(`The arguments of the prompt-template of flow '${flow.name}' must be a map of a param to what it is, such as code: The code to review.`);
      }
      // An argument is what it is (a text), or { description, complete }.
      const described = {};
      const completing = {};
      for (const [key, value] of Object.entries(args || {})) {
        if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
          if (value.description !== undefined) described[key] = value.description;
          if (value.complete !== undefined) completing[key] = value.complete;
          const other = Object.keys(value).filter(one => one !== 'description' && one !== 'complete');
          if (other.length) warn(`the argument '${key}' of the prompt-template of flow '${flow.name}' has ${other.map(one => `'${one}'`).join(', ')}, which is not read; an argument has description and complete.`);
        }
        else described[key] = value;
      }
      // The arguments: the params of the flow, as texts.
      const params = inputOfParams(flow.definition.params);
      const extra = Object.keys(args || {}).filter(key => !(key in params.properties));
      if (extra.length) {
        warn(`the prompt-template of flow '${flow.name}' describes ${extra.map(key => `'${key}'`).join(', ')}, which ${extra.length > 1 ? 'are not params' : 'is not a param'} of the flow; a prompt has the params of its flow as its arguments.`);
      }
      const properties = Object.fromEntries(Object.keys(params.properties).map(key => [key, {
        type: 'string',
        ...(described?.[key] !== undefined ? { description: String(described[key]) } : {}),
      }]));
      const argumentsSchema = Object.keys(properties).length
        ? { type: 'object', properties, ...(params.required ? { required: params.required } : {}) }
        : undefined;
      // The kind of value a param with a default is: an argument (a text) given for it is read
      // as that kind ("5" for a number, "false" for a boolean), as the flow expects it.
      const kinds = Object.fromEntries(Object.entries(params.properties)
        .filter(([, property]) => ['number', 'boolean', 'array', 'object'].includes(property.type))
        .map(([key, property]) => [key, property.type]));

      const forms = [];
      const findForms = (node) => { for (const child of node.childs || []) { if (child.type === 'form') forms.push(stepPath(child)); findForms(child); } };
      findForms(flow);
      if (forms.length) {
        warn(`flow '${flow.name}' is a prompt-template and has a form step (${forms.map(form => `'${form}'`).join(', ')}). A prompt is got in the program, without a page, so getting it fails when it reaches the form.`);
      }

      const complete = readComplete({ said: Object.keys(completing).length ? completing : undefined, names: Object.keys(params.properties), what: `the prompt-template of flow '${flow.name}'`, of: 'argument' });

      const shared = flow.tool || flow.resource;
      flow.promptTemplate = {
        flow: flow.name,
        name,
        complete,
        title: prompt.title === undefined ? undefined : String(prompt.title),
        description: prompt.description === undefined ? undefined : String(prompt.description),
        arguments: argumentsSchema,
        kinds,
        // The flow the command line program runs: with cli/index.js of the project, it goes
        // through it, as the program's own runs do.
        entry: flow.name === 'cli' || (flow.name === 'main' && !root.childs.some(other => other.name === 'cli')),
        // The entry of a flow that is offered: the one its tool or resource has, when it is one.
        entryFile: shared?.entryFile || `tool_${flow.codeKey}.js`,
        module: shared?.module || `Prompt_${prompts.length}`,
      };
      prompts.push(flow.promptTemplate);
    }

    features.mcp_prompts = prompts;
    if (prompts.length === 0) return;

    const cli = features.cli;
    if (cli === false || cli?.enabled === false) {
      warn(`${prompts.map(one => `'${one.flow}'`).join(', ')} ${prompts.length > 1 ? 'are prompts' : 'is a prompt'} of an MCP server, and the project has no command line program (features: cli is off), which is the server; nothing serves ${prompts.length > 1 ? 'them' : 'it'}.`);
      return;
    }
    const mcp = cli?.mcp;
    if (mcp === false || mcp?.enabled === false) return;

    features.cli = cli !== null && typeof cli === 'object' ? cli : { enabled: true };
    features.cli.mcp = { ...(mcp !== null && typeof mcp === 'object' ? mcp : {}), enabled: true };
  }

  /**
   * The resources need the SDK v2 (the bun runtime); a server built with the SDK v1 lists none.
   * @param {Object} features - The features of the project, after initFeatures.
   */
  checkResourceRuntime({ features, runtime }) {
    if (features.cli?.mcp?.enabled !== true || features.cli.mcp.sdk === 2) return;
    const why = runtime === 'bun' ? 'cli.mcp.sdk: 1' : 'the node runtime';
    const resources = features.mcp_resources || [];
    if (resources.length) {
      warn(`${resources.map(one => `'${one.flow}'`).join(', ')} ${resources.length > 1 ? 'are resources' : 'is a resource'} of the MCP server, which is built with the SDK v1 (${why}); it lists no resources. The bun runtime builds it with the SDK v2.`);
    }
    warnProjectResourcesOnSdk1({ features, runtime });
    const changing = (features.mcp_tools || []).filter(tool => tool.changes?.length);
    if (changing.length) {
      warn(`${changing.map(one => `'${one.flow}'`).join(', ')} ${changing.length > 1 ? 'say' : 'says'} changes:, and the MCP server is built with the SDK v1 (${why}); it takes no subscriptions and tells of no changes. The bun runtime builds it with the SDK v2.`);
    }
    const prompts = features.mcp_prompts || [];
    if (prompts.length) {
      warn(`${prompts.map(one => `'${one.flow}'`).join(', ')} ${prompts.length > 1 ? 'are prompts' : 'is a prompt'} of the MCP server, which is built with the SDK v1 (${why}); it lists no prompts. The bun runtime builds it with the SDK v2.`);
    }
  }

  /**
   * Compiles the input and output schemas of the tools as the SDK v2 compiles them when the
   * server starts, so that a schema it cannot compile stops the build with the name of its
   * tool, instead of every request of the server failing (the SDK v1 listed any schema as it
   * was written, and it is not checked for it). The engine is the one the SDK chooses: no
   * $schema or 2020-12, Ajv2020; 2019-09, Ajv2019; draft-07 or draft-06, Ajv; any other
   * dialect is refused.
   * @param {Object} features - The features of the project, after initFeatures.
   */
  checkToolSchemas({ features }) {
    if (features.cli?.mcp?.enabled !== true || features.cli.mcp.sdk !== 2) return;
    const engines = {};
    const engineOf = (schema) => {
      const dialect = typeof schema.$schema === 'string' ? schema.$schema.replace(/#$/, '') : undefined;
      if (!dialect || /2020-12/.test(dialect)) return engines.v2020 ||= new Ajv2020({ strict: false, validateSchema: false, allErrors: true });
      if (/2019-09/.test(dialect)) return engines.v2019 ||= new Ajv2019({ strict: false, validateSchema: false, allErrors: true });
      if (/draft-0[67]/.test(dialect)) {
        if (!engines.v7) { engines.v7 = new Ajv({ strict: false, validateFormats: true, validateSchema: false, allErrors: true, logger: false }); addFormats(engines.v7); }
        return engines.v7;
      }
      throw new Error(`its $schema is ${schema.$schema}, a dialect the MCP SDK does not take (2020-12, 2019-09, draft-07 or draft-06)`);
    };
    for (const tool of features.mcp_tools || []) {
      for (const [key, schema] of [['input', tool.input], ['output', tool.output]]) {
        if (!schema) continue;
        try {
          engineOf(schema).compile(schema);
        }
        catch (error) {
          throw new Error(`The ${key} schema of the tool '${tool.name}' (flow '${tool.flow}') cannot be compiled, so its MCP server could not start: ${error.message}`);
        }
      }
    }
  }

  /**
   * The flows that are skills of the A2A agent of the project: every flow that says `skill:`.
   *
   *   skill: true                       the flow is a skill, named after it
   *   skill: Takes an order.            ... and this is what it does
   *   skill:                            ... or all that can be said of it:
   *     id: order                       its id (the name of the flow when not given)
   *     name: Order a drink             a name for people (the id when not given)
   *     description: Takes an order ... what it does
   *     tags: [coffee, order]           words it is found by
   *     examples: [A latte, please]     what one may ask it
   *     inputModes: [application/json]  what it takes (the agent's when not given)
   *     outputModes: [application/json] what it gives
   *     steps: false                    its task shows no step as it works (each step the
   *                                     flow starts is its status, working, when not said)
   *
   * A flow that says `agent:` is the front desk of the agent: every message that names no skill
   * goes to it, and it routes it (a step that calls a skill, or any flow), answers it itself, or
   * asks. At most one flow says it; it is not a skill (it is not on the card), unless it says
   * skill: too.
   *
   *   agent: true                       the flow is the front desk
   *   agent: Takes orders and brews.    ... and this is what the agent does (the description
   *                                     of the card, when the project file gives none)
   *   agent:
   *     description: Takes orders ...   the same
   *     steps: false                    its task shows no step as it works
   *
   * A flow that is a skill (or the front desk) gets the entry of a flow that is offered (the one
   * a tool gets, the same file when it is both). When any flow is a skill, the A2A mode of the command line
   * program is switched on (`cli.a2a: false` keeps it off); it needs the bun runtime.
   * @param {Object} root - The tree of the flows.
   * @param {Object} features - The features of the project file.
   * @param {string} runtime - The runtime of the project.
   */
  initSkills({ root, features, runtime }) {
    const KEYS = ['id', 'name', 'description', 'tags', 'examples', 'inputModes', 'outputModes', 'steps'];
    const skills = [];
    const texts = (value, what, flow) => {
      if (value === undefined) return [];
      if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
        throw new Error(`The ${what} of the skill of flow '${flow.name}' must be a list of texts.`);
      }
      return value;
    };

    for (const flow of root.childs) {
      const said = flow.definition?.skill;
      if (said === undefined || said === null || said === false) continue;

      let skill;
      if (said === true) skill = {};
      else if (typeof said === 'string') skill = { description: said };
      else if (typeof said === 'object' && !Array.isArray(said)) skill = { ...said };
      else {
        warn(`flow '${flow.name}' has skill: ${JSON.stringify(said)}, which is not read. skill: is true, what the skill does, or a map of ${KEYS.join(', ')}.`);
        continue;
      }

      const unknown = Object.keys(skill).filter(key => !KEYS.includes(key));
      if (unknown.length) {
        const near = unknown.map(key => closestName(key, KEYS)).filter(Boolean);
        warn(`the skill of flow '${flow.name}' has ${unknown.map(key => `'${key}'`).join(', ')}, which is not read; a skill has ${KEYS.join(', ')}.${near.length ? ` Did you mean ${near.map(key => `'${key}'`).join(', ')}?` : ''}`);
      }

      if (skill.steps !== undefined && typeof skill.steps !== 'boolean') {
        throw new Error(`The steps of the skill of flow '${flow.name}' is true or false (false: its task shows no step as it works), not ${JSON.stringify(skill.steps)}.`);
      }

      const id = skill.id === undefined ? flow.name : String(skill.id);
      const same = skills.find(other => other.id === id);
      if (same) throw new Error(`Flows '${same.flow}' and '${flow.name}' are both the skill '${id}'; give one of them another id (skill: id: ...).`);

      flow.skill = {
        flow: flow.name,
        id,
        // The entry of a flow that is offered: the one its tool has, when it is a tool too.
        entryFile: flow.tool?.entryFile || `tool_${flow.codeKey}.js`,
        module: flow.tool?.module || `Skill_${skills.length}`,
        entry: flow.name === 'cli' || (flow.name === 'main' && !root.childs.some(other => other.name === 'cli')),
        // Each step the flow starts is the status of its task (working), unless it says steps: false.
        steps: skill.steps !== false,
        // What the agent card says of it, as A2A names it.
        card: {
          id,
          name: skill.name === undefined ? id : String(skill.name),
          description: skill.description === undefined ? '' : String(skill.description),
          tags: texts(skill.tags, 'tags', flow),
          examples: texts(skill.examples, 'examples', flow),
          inputModes: texts(skill.inputModes, 'inputModes', flow),
          outputModes: texts(skill.outputModes, 'outputModes', flow),
        },
      };
      skills.push(flow.skill);
    }

    // The front desk of the agent: the flow that says agent:.
    const AGENT_KEYS = ['description', 'steps'];
    let desk = null;
    for (const flow of root.childs) {
      const said = flow.definition?.agent;
      if (said === undefined || said === null || said === false) continue;
      let agent;
      if (said === true) agent = {};
      else if (typeof said === 'string') agent = { description: said };
      else if (typeof said === 'object' && !Array.isArray(said)) agent = { ...said };
      else {
        warn(`flow '${flow.name}' has agent: ${JSON.stringify(said)}, which is not read. agent: is true, what the agent does, or a map of ${AGENT_KEYS.join(', ')}.`);
        continue;
      }
      if (desk) throw new Error(`Flows '${desk.flow}' and '${flow.name}' both say agent:; an agent has one front desk (the flow every message that names no skill goes to).`);
      const unknown = Object.keys(agent).filter(key => !AGENT_KEYS.includes(key));
      if (unknown.length) {
        const near = unknown.map(key => closestName(key, AGENT_KEYS)).filter(Boolean);
        warn(`the agent: of flow '${flow.name}' has ${unknown.map(key => `'${key}'`).join(', ')}, which is not read; agent: has ${AGENT_KEYS.join(', ')}.${near.length ? ` Did you mean ${near.map(key => `'${key}'`).join(', ')}?` : ''}`);
      }
      if (agent.steps !== undefined && typeof agent.steps !== 'boolean') {
        throw new Error(`The steps of the agent: of flow '${flow.name}' is true or false (false: its task shows no step as it works), not ${JSON.stringify(agent.steps)}.`);
      }
      desk = {
        flow: flow.name,
        // The entry of a flow that is offered: the one its tool or skill has, when it is one.
        entryFile: flow.tool?.entryFile || flow.skill?.entryFile || `tool_${flow.codeKey}.js`,
        module: flow.tool?.module || flow.skill?.module || 'Agent_0',
        entry: flow.name === 'cli' || (flow.name === 'main' && !root.childs.some(other => other.name === 'cli')),
        steps: agent.steps !== false,
        description: agent.description === undefined ? undefined : String(agent.description),
      };
      flow.agentDesk = desk;
    }

    features.a2a_skills = skills;
    features.a2a_agent = desk;
    // The flows that show no step of their own (steps: false), also when the desk calls them.
    features.a2a_quiet_flows = [...skills.filter(skill => !skill.steps).map(skill => skill.flow), ...(desk && !desk.steps ? [desk.flow] : [])];
    // The entries the command line program imports: each offered flow once, a tool, a skill or
    // the front desk.
    const offered = [...(features.mcp_tools || []), ...(features.mcp_resources || []), ...(features.mcp_prompts || []), ...(features.mcp_completers || []), ...skills, ...(desk ? [desk] : [])];
    features.offered_entries = offered.filter((one, index) => offered.findIndex(other => other.module === one.module) === index).map(one => ({ module: one.module, entryFile: one.entryFile }));
    if (skills.length === 0 && !desk) return;
    // Who the warnings below name: the skills, and the front desk.
    const named = [...skills, ...(desk && !skills.some(skill => skill.flow === desk.flow) ? [desk] : [])];
    const who = named.length === skills.length
      ? `${skills.map(skill => `'${skill.flow}'`).join(', ')} ${skills.length > 1 ? 'are skills' : 'is a skill'} of an A2A agent`
      : `${named.map(one => `'${one.flow}'`).join(', ')} ${named.length > 1 ? 'are flows' : 'is a flow'} of an A2A agent (skill:, agent:)`;

    const cli = features.cli;
    const a2a = cli?.a2a;
    if (a2a === false || a2a?.enabled === false) return;
    if (cli === false || cli?.enabled === false) {
      warn(`${who}, and the project has no command line program (features: cli is off), which is the agent; nothing serves ${named.length > 1 ? 'them' : 'it'}.`);
      return;
    }
    if (runtime !== 'bun') {
      warn(`${who}, which needs the bun runtime; this project runs on ${runtime || 'node'}, so no agent is built.`);
      // Not even when the project file switches it on: the agent is served by Bun.serve.
      if (a2a !== null && typeof a2a === 'object') a2a.enabled = false;
      return;
    }
    features.cli = cli !== null && typeof cli === 'object' ? cli : { enabled: true };
    features.cli.a2a = { ...(a2a !== null && typeof a2a === 'object' ? a2a : {}), enabled: true };
  }

  async findNodeFormTarget({ refNode, curNode }) {
    if (!curNode) return;

    const formName = refNode.definition.form;

    const found = curNode.childs.find(w => w.name === formName && w.type === 'subworkflow');

    if (found) return found;
    else return await this.findNodeFormTarget({ refNode, curNode: curNode.parent });
  }

  async initAtomLibsAndDeps({ libs, packageDependencies }) {
    const atomLibRefs = libs.filter(w => w.type === 'atom');
    for (let i = 0; i < atomLibRefs.length; i++) {
      const atomLibRef = atomLibRefs[i];

      const atomLib = await this.findAtomLibrary({ url: atomLibRef.name, libRef: atomLibRef });
      atomLibRef.atom = atomLib;

      const packageDeps = atomLib.doc.dependencies?.filter(w => typeof w.repo === 'undefined' || w.repo === 'npm');
      packageDeps?.forEach(npmDep => {
        const found = packageDependencies.find(w => w.package === npmDep.package);
        if (found) {
          if (typeof npmDep.path === 'string') {
            if (!(found.path || []).some(w => w === npmDep.path)) {
              found.path = found.path || [];
              found.path.push(npmDep.path);
            }
          }
          else if (Array.isArray(npmDep.path)) {
            npmDep.path.forEach(item => {
              if (!(found.path || []).some(w => w === item)) {
                found.path = found.path || [];
                found.path.push(item);
              }
            });
          }
        }
        else packageDependencies.push(npmDep);
      });
    }

    packageDependencies.sort((a, b) => a.package?.localeCompare(b.package));
  }

  async findAtomLibrary({ url, libRef }) {
    const parsedUrl = fnetParseNodeUrl({ url: url });
    if (!parsedUrl) throw new Error(`Invalid package name: ${url}`);

    if (!parsedUrl.protocol) parsedUrl.protocol = this.#protocol;

    if (parsedUrl.protocol === 'src:') {

      const srcFilePath = path.resolve(this.#context.projectSrcDir, `${parsedUrl.pathname}.js`);
      const dependencies = [];

      const parsedImports = await fnetParseImports({ file: srcFilePath, recursive: true });
      const targetImports = parsedImports.all;

      for await (const parsedImport of targetImports) {
        if (parsedImport.type !== 'npm') continue;

        if (dependencies.find(w => w.package === parsedImport.package)) continue;

        const npmVersions = await pickNpmVersions({
          name: parsedImport.package,
          projectDir: this.#context.projectDir,
          setProgress: this.#apiContext.setProgress
        });

        dependencies.push({
          package: parsedImport.package,
          subpath: parsedImport.subpath,
          version: npmVersions.minorRange,
          type: "npm"
        })
      }

      const atom = {
        name: parsedUrl.pathname,
        doc: {
          type: "workflow.lib",
          "content-type": "javascript",
          language: "js",
          dependencies,
        },
        protocol: parsedUrl.protocol,
      }
      return atom;
    }
    else if (parsedUrl.protocol === 'npm:') {

      const parsed = fnetParseNpmPath({ path: parsedUrl.pathname });

      const npmVersions = await pickNpmVersions({
        name: parsed.package,
        subpath: parsed.subpath,
        projectDir: this.#context.projectDir,
        setProgress: this.#apiContext.setProgress
      });

      const atom = {
        name: parsedUrl.pathname,
        doc: {
          type: "workflow.lib",
          subtype: libRef?.definition?.subtype === 'flow' ? "workflow" : null,
          "content-type": "javascript",
          language: "js",
          dependencies: [
            {
              package: parsed.package,
              version: npmVersions.minorRange,
              type: "npm"
            }
          ],
        },
        protocol: parsedUrl.protocol,
      }
      return atom;
    }
    else if (parsedUrl.protocol === 'use:') {
      const atom = {
        name: parsedUrl.pathname,
        doc: {
          type: "function",
          dependencies: []
        },
        protocol: parsedUrl.protocol,
      }
      return atom;
    }
    else if (parsedUrl.protocol === 'node:') {

      const atom = {
        name: parsedUrl.pathname,
        doc: {
          type: "workflow.lib",
          "content-type": "javascript",
          language: "js",
          dependencies: [],
        },
        protocol: parsedUrl.protocol,
      }
      return atom;
    }
    else if (parsedUrl.protocol === 'bin:') {
      const runtimeType = this.#atom?.doc?.features?.runtime?.type;
      if (runtimeType !== 'bun') {
        throw new Error(`call: bin: is built for the bun runtime (features: runtime: type: bun), and this project is built for ${runtimeType || 'node'}. The node runtime is deprecated (fnetai/cli#196): move the project to bun (fnet migrate).`);
      }
      if (!libRef?.definition || Reflect.has(libRef.definition, 'form')) {
        throw new Error(`${url} names an installed binary and cannot be used as a form. Write call: bin:<name>.`);
      }
      if (Reflect.has(libRef.definition, 'new') || Reflect.has(libRef.definition, 'from') || Reflect.has(libRef.definition, 'import')) {
        throw new Error(`Cannot combine ${url} with new:, from:, or import:. call: bin:<name> invokes an fbin-installed binary directly.`);
      }
      const binName = parseBinTarget(url);
      this.#atom.doc.features = this.#atom.doc.features || {};
      this.#atom.doc.features.call_bin_enabled = true;
      const atom = {
        name: binName,
        doc: {
          type: "workflow.bin",
          dependencies: [],
        },
        protocol: parsedUrl.protocol,
      };
      return atom;
    }
    else if (parsedUrl.protocol === 'ac:') {
      throw new Error(`'${url}' names a library kept in the earlier Atom (ac:), which the Flownet CLI no longer reads (since 1.36.0). Call a file of src/, or a package (npm:<name>).`);
    }
  }

  async resolveNodeTree({ root }) {
    for await (const node of root.childs) {
      await this.resolveTypeWorkflow({ node });
    }
  }

  async resolveTypeWorkflow({ node }) {
    node.context.transform = node.context.transform || structuredClone(node.definition);
    const transform = node.context.transform;
    // console.log('params', transform.params);
    for (let i = 0; i < transform.params?.length; i++) {
      const param = transform.params[i];
      // console.log('param', param);
      if (typeof param === 'string') transform.params[i] = { key: param, hasDefault: false };
      else {

        if (Object.keys(param).length === 0) {
          transform.params.splice(i, 1);
          i--;
          continue;
        }

        warnExtraKeys({ item: param, what: 'a params item', where: `flow '${node.name}'`, advice: 'Write one param per item.' });

        const paramKey = Object.keys(param)[0];
        transform.params[i] = { key: paramKey, hasDefault: true, default: param[paramKey], type: typeof param[paramKey] };
      }
    }

    node.context.next = node.childs[0];

    for await (const child of node.childs) {
      await this.resolveType({ node: child })
    }
  }

  async resolveType({ node }) {

    const api = { ...this.#blockBuilderContext, node };

    if (typeof node.resolve === 'function') await node.resolve(api);

    for await (const child of node.childs) {
      await this.resolveType({ node: child })
    }
  }

  async resolveTypeCommon({ node }) {
    const transform = node.context.transform;

    if (transform.hasOwnProperty('page'))
      transform.page = await this.transformExpression(transform.page);

    if (transform.hasOwnProperty('print'))
      transform.print = await this.transformExpression(transform.print);

    if (transform.hasOwnProperty('sleep'))
      transform.sleep = await this.transformExpression(transform.sleep);

    if (transform.hasOwnProperty('assert'))
      transform.assert = await this.transformExpression(transform.assert);
  }

  // CREATE
  async createAtomLibFiles({ root }) {
    await this.setProgress({ message: "Creating external lib files." });

    // Where tsc writes the declarations of the entry, and the folder it counts paths from
    // (rootDir). With functions in the project's src/, the sources are in two places, the
    // project and the generated folder, so paths are counted from the project folder.
    this.#atom.typesDir = './types';
    this.#atom.typesRootDir = './src';

    const libs = root.context.libs;
    const atomLibRefs = libs.filter(w => w.type === 'atom');
    for (let i = 0; i < atomLibRefs.length; i++) {
      const atomLibRef = atomLibRefs[i];

      const atomLib = atomLibRef.atom;
      const projectDir = this.#context.projectDir;
      if (atomLib.protocol === 'src:') {
        let srcFilePath = this.#atom.doc.features?.symlinks === true ? this.#context.projectSrcDirSymlink : this.#context.projectSrcDir;
        srcFilePath = path.resolve(srcFilePath, `${atomLib.fileName || atomLib.name}.js`);
        // const srcFilePath = path.resolve(this.#context.projectSrcDir, `${atomLib.fileName || atomLib.name}.js`);
        const relativePath = path.relative(`${this.#context.projectDir}/src/default/blocks`, srcFilePath);

        // A file named by a form step is a component, not a function
        const isForm = root.context.formLibs?.includes(atomLibRef) === true;
        const file = `src/${atomLib.fileName || atomLib.name}.js`;

        if (!fs.existsSync(srcFilePath)) {
          fs.mkdirSync(path.dirname(srcFilePath), { recursive: true });
          // Named in from: or import: of form steps, the module holds the forms they name
          const libName = atomLibRef.name;
          const forms = root.context.forms || [];
          const asked = forms.filter(w => (w.definition.from || w.definition.import) === libName).map(w => w.definition.form);
          const named = !isForm ? [] : [...new Set(asked.filter(isExportName))];
          const withDefault = asked.includes('default')
            || forms.some(w => !w.definition.from && !w.definition.import && w.definition.form === libName);
          const content = !isForm ? EMPTY_FUNCTION
            : named.length > 0 ? emptyForms(file, named, withDefault)
            : emptyForm(file);
          fs.writeFileSync(srcFilePath, content, 'utf8');
          this.#reportCreatedFunction({ root, libRef: atomLibRef, file, isForm, named });
        }
        else if (isForm && isEmptyFunction(fs.readFileSync(srcFilePath, 'utf8'))) {
          // The empty function of an earlier build, or of a call to the same name: the page
          // cannot show it. The file is the project's, so it is left as it is.
          const called = root.context.callLibs?.find(w => w.type === 'atom' && w.atom?.protocol === 'src:'
            && (w.atom.fileName || w.atom.name) === (atomLib.fileName || atomLib.name));
          warn(
            `form: ${atomLibRef.name} shows ${file}, which holds an empty function and not a form. ` + (called
              // Deleting the file would not help here: the call comes first and writes the function again.
              ? `call: ${called.name} names the same file. A form and a function need a file each: give one of them another name.`
              : `Write a React component there, or delete the file and build again to get a form to start from.`)
          );
        }

        atomLib.relativePath = relativePath.split(path.sep).join('/');

        this.#atom.typesDir = `./types/${path.basename(projectDir)}/src`;
        this.#atom.typesRootDir = '..';
      }
      else if (atomLib.protocol === 'npm:') {
        // nothing
        atomLib.relativePath = atomLib.name;
      }
      else if (atomLib.protocol === 'node:') {
        // nothing
        atomLib.relativePath = atomLib.name;
      }
      else if (atomLib.protocol === 'use:') {
        // nothing
        // console.log('USE:', atomLib.name);
      }
      else if (atomLib.protocol === 'bin:') {
        // Handled by self-contained src/default/call-bin.js written in createEngine.
      }
      else {
        const atomLibPath = `${projectDir}/src/libs/${atomLib.id}.js`;
        const content = atomLib.doc.contents?.find(w => w.format === 'esm') || atomLib.doc;
        fs.writeFileSync(path.normalize(atomLibPath), content.content, 'utf8');
      }
    }
  }

  // A CALL TO A NAME THAT IS NEITHER A FLOW NOR A FUNCTION YET: the build writes an empty
  // function for it. That is how a new function starts, and it is also what a misspelt flow
  // name turns into, so the build says what it created.
  #reportCreatedFunction({ root, libRef, file, isForm, named = [] }) {
    const name = libRef.name;
    const definition = libRef.definition;

    // The key of the step that names the file: call, or from / import next to it, or form
    const key = !definition ? 'form' : ['from', 'import', 'call'].find(w => definition[w] === name) || 'call';
    const created = `created ${file} for ${key}: ${name}`;

    if (isForm && named.length > 0) {
      console.warn(`Note: created ${file}, the module of from:/import: ${libRef.name}, with a placeholder for ${named.join(', ')}; write the forms there.`);
      return;
    }
    else if (isForm) {
      console.warn(`Note: ${created}, as no form has that name. It shows a placeholder with a Next button; write the form there.`);
      return;
    }

    // Only `call: <name>` is looked up among the flows of the file
    if (key === 'call') {
      if (name === 'main')
        return warn(`${created}. The main flow is not a call target: a step can call the other flows of the file, not main.`);

      if (this.#workflow?.[name]?.enabled === false)
        return warn(`${created}. The flow '${name}' has enabled: false, so it is not built and cannot be called.`);

      if (this.#srcFlowsNotRun.has(name))
        return warn(`${created}. ${this.#srcFlowsNotRun.get(name)}`);

      const flows = root.childs.filter(w => w.type === 'subworkflow').map(w => w.name);
      const similar = closestName(name, flows);
      if (similar)
        return warn(`${created}, as no flow and no function has that name. Did you mean the flow '${similar}'?`);
    }

    console.warn(`Note: ${created}, as no ${key === 'call' ? 'flow and no ' : ''}function has that name. Write the function there.`);
  }

  async createEngine({ root }) {

    await this.setProgress({ message: "Creating engine file." });

    // The reader of the secrets the project declares (src/default/secrets.js), which the
    // engines import; nothing without secrets:.
    await createSecrets({ atom: this.#atom, projectDir: this.#context.projectDir });
    // The local ask runtime (src/default/ask.js), written only when a flow has receive: { ask }.
    await createAsk({ atom: this.#atom, projectDir: this.#context.projectDir });
    // The call/1 binary caller (src/default/call-bin.js), written only when a flow has call: bin:.
    await createCallBin({ atom: this.#atom, projectDir: this.#context.projectDir });

    const templateDir = this.#context.templateDir;
    const template = nunjucks.compile(
      fs.readFileSync(path.resolve(templateDir, `src/default/engine.js.njk`), "utf8"),
      this.#njEnv
    );

    for (let i = 0; i < root.childs.length; i++) {
      const flow = root.childs[i];

      const projectDir = this.#context.projectDir;

      // A flow that is a tool of the MCP server: an entry that runs it, without a page.
      // A flow that is a tool of the MCP server or a skill of the A2A agent: one entry that runs
      // it for a client, without a page.
      const offered = flow.tool || flow.resource || flow.promptTemplate || flow.completer || flow.skill || flow.agentDesk;
      if (offered) {
        const toolRender = await renderTemplate(template, { flow, ui: { package: "@fnet/react-app" }, tool: true }, "src/default/engine.js.njk");
        fs.writeFileSync(path.resolve(projectDir, `src/default/${offered.entryFile}`), toolRender, 'utf8');
      }

      if (!flow.entryFile) continue;
      const templateRender = await renderTemplate(template, { flow, ui: { package: "@fnet/react-app" } }, "src/default/engine.js.njk");

      const filePath = path.resolve(projectDir, `src/default/${flow.entryFile}`);
      if (flow.name === 'main') {
        // main alone (for the page and the program), and the library: main and the flows by name.
        fs.writeFileSync(path.resolve(projectDir, `src/default/main.js`), templateRender, 'utf8');
        const libraryRender = await renderTemplate(template, { flow, ui: { package: "@fnet/react-app" }, library: true }, "src/default/engine.js.njk");
        fs.writeFileSync(filePath, libraryRender, 'utf8');
      }
      else fs.writeFileSync(filePath, templateRender, 'utf8');
    }
  }

  async createNodeTree({ root }) {
    await this.setProgress({ message: "Creating block files." });

    for await (const node of root.childs) {
      await this.createTypeWorkflow({ node });
    }
  }

  async createTypeWorkflow({ node }) {
    const templateDir = this.#context.templateDir;
    const template = nunjucks.compile(
      fs.readFileSync(path.resolve(templateDir, `src/default/workflow.js.njk`), "utf8"),
      this.#njEnv
    );

    const flowTemplateRender = await renderTemplate(template, node, "src/default/workflow.js.njk");

    const projectDir = this.#context.projectDir;
    const flowFilePath = path.resolve(projectDir, `src/default/${node.codeKey}.js`);
    fs.writeFileSync(flowFilePath, flowTemplateRender, 'utf8');

    for await (const child of node.childs) {
      await this.createType({ node: child });
    }
  }

  async createType({ node }) {

    switch (node.type) {
      case "assign":
      case "steps":
      case "return":
      case "call":
      case "new":
      case "form":
      case "raise":
      case "switch":
      case "next":
      case "tryexcept":
      case "for":
      case "parallel":
      case "signal":
      case "wait":
      case "receive":
      case "modules":
      case "output":
      case "pipeline":
      case "retry":
      case "schedule":
      case "http":
        await this.createBlockFromTemplate({ node });
        break;
      default:
        break;
    }

    for await (const child of node.childs) {
      await this.createType({ node: child });
    }
  }

  async createBlockFromTemplate({ node }) {
    const template = this.getBlockTemplate({ node });
    node.context.render = await renderTemplate(template, node, `of step ${node.indexKey} (${node.type})`);
    this.createStepFile({ node });
  }

  getBlockTemplate({ node }) {
    let template = this.#stepTemplateCache[node.type];
    if (template) return template;

    const templateDir = this.#context.templateDir;

    template = nunjucks.compile(
      fs.readFileSync(path.resolve(templateDir, `src/default/blocks/${node.type}.js.njk`), "utf8"),
      this.#njEnv
    );

    this.#stepTemplateCache[node.type] = template;

    return template;
  }

  createStepFile({ node }) {
    const projectDir = this.#context.projectDir;
    const stepFileName = `${node.codeKey}.js`;
    const stepFilePath = path.resolve(projectDir, `src/default/blocks/${stepFileName}`);
    fs.writeFileSync(stepFilePath, node.context.render, 'utf8');
    node.context.fileName = stepFileName;
    node.context.filePath = stepFilePath;
  }

  async transformExpression(value) {
    try {
      let temp = await this.transformValue(value);
      // if(temp===value) return value;
      temp = JSON.stringify(temp);
      temp = this.replaceSpecialPattern(temp);
      return temp;
    } catch (error) {
      console.error('❌ transformExpression error:', error.message);
      console.error('   Input value:', value);
      console.error('   Stack:', error.stack);
      throw error;
    }
  }

  async transformValue(value) {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        value[i] = await this.transformValue(value[i]);
      }
    }
    else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const keys = Object.keys(value);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const exp = parseFlowExpression({ expression: key });
        if (exp) {
          if (exp.processor === 'e') {
            // Multiline normalization is now handled by @fnet/exp (default: true)
            // Just use the value as-is
            const transformedValue = typeof value[key] === 'string'
              ? value[key]
              : value[key];
            value[exp.statement] = `$::${transformedValue}::`;
            delete value[key];
          }
          else value[key] = await this.transformValue(value[key]);
        }
        else {
          value[key] = await this.transformValue(value[key]);
        }
      }
    }
    else if (typeof value === 'string') {
      // Use flow-specific parser with transform support
      const expResult = parseFlowExpression({
        expression: value,
        transform: {
          v: 'v.{stmt}',
          for: 'c.for.{stmt}',
          // In parentheses: m::double(21) calls whichever of the two is there. Without them the
          // call bound to the second one only, and `await` or `typeof` to the first one only.
          m: '(c.module?.{stmt}||flow.module?.{stmt})',
          f: 'c.form.{stmt}'
        }
      });

      if (expResult) {
        const { processor, transformed } = expResult;

        switch (processor) {
          // @fnet/yaml reserved processors
          // s:: reserved for yaml setter
          // g:: reserved for yaml getter
          // r:: reserved for yaml replacer
          // b:: reserved for yaml builder/blocks
          case 'v':
          case 'for':
          case 'm':
          case 'f':
          case 'e':
            // For e:: processor, use transformed value (nested processors already transformed)
            value = `$::${transformed || expResult.statement}::`;
            break;
        }
      }
    }

    return value;
  }

  replaceSpecialPattern(text) {
    // Ensure text is a string
    if (typeof text !== 'string') {
      console.error('❌ replaceSpecialPattern received non-string:', typeof text, text);
      return text;
    }
    const pattern1 = /"\$::(.*?)::"/g;
    // The text inside a marker is still JSON-escaped: give the code the expression as it was written
    let temp = text.replace(pattern1, (match, inner) => restoreExpression(inner));
    // remove new lines
    // temp = temp.replace(/(\r\n|\n|\r)/g, "");
    return temp;
  }

  replaceExpressionLegacy(value) {
    // https://regex101.com/r/ZC9Wxb/1
    const regex = /(?<outer>"\${(?<inner>[^{]*)}")/g;
    return value.replaceAll(regex, "$2");
  }

  async createProjectYaml() {

    const fileBase = getProjectFileName('fnet');
    const message = `Creating ${fileBase}`;

    await this.setProgress({ message: message });

    const { content: main, ...content } = this.#atom.doc;

    const projectDir = this.#context.projectDir;
    const filePath = path.resolve(projectDir, `${fileBase}`);
    fs.writeFileSync(filePath, yaml.stringify(content), 'utf8');
  }

  async createProjectMainYaml() {

    const fileBase = `flow.main.yaml`;
    const message = `Creating ${fileBase}`;

    await this.setProgress({ message: message });

    // const { content: main, ...content } = this.#atom.doc;

    const templateContext = { content: yaml.stringify(this.#workflow) }

    const templateDir = this.#context.templateDir;
    const template = nunjucks.compile(
      fs.readFileSync(path.resolve(templateDir, `${fileBase}.njk`), "utf8"),
      this.#njEnv
    );

    const templateRender = await renderTemplate(template, templateContext, `${fileBase}.njk`);

    const projectDir = this.#context.projectDir;
    const filePath = path.resolve(projectDir, `${fileBase}`);
    fs.writeFileSync(filePath, templateRender, 'utf8');
  }

  /**
   * The step whose code cannot be read as JavaScript, when a reader of the generated code
   * failed without saying which file it was (a name declared twice is one such case, which
   * the formatter lets pass): each file of a step is read alone. Undefined when all can be.
   */
  async unreadStepOf() {
    const projectDir = this.#context.projectDir;
    for (const node of Object.values(this.#root?.context?.index || {})) {
      const isFlow = node.type === 'workflow' || node.type === 'subworkflow';
      const file = node.context?.filePath || (isFlow ? path.resolve(projectDir, `src/default/${node.codeKey}.js`) : undefined);
      if (!file || !fs.existsSync(file)) continue;
      let reason;
      try {
        // bun's own parser says what is wrong; under node the parser of the imports is asked.
        if (typeof Bun !== 'undefined') new Bun.Transpiler({ loader: 'js' }).scan(fs.readFileSync(file, 'utf8'));
        else await fnetParseImports({ file, recursive: false, verbose: false });
      }
      catch (error) {
        reason = String(error?.message || error).split('\n')[0];
        // The parser of the imports fails on its own way out and hides what it found.
        if (/buildError/.test(reason)) reason = 'it cannot be parsed (often a name that is declared twice)';
      }
      if (reason === undefined) continue;
      return `${isFlow ? 'The flow' : 'Step'} ${node.indexKey} (${node.type}) could not be written as JavaScript: ${reason} (.workspace/${path.relative(projectDir, file).split(path.sep).join('/')}).`
        + `\nThe step has a form the build does not read, or the build wrote it wrongly. If the step looks right to you, report it with the step: https://github.com/fnetai/cli/issues`;
    }
    return undefined;
  }

  /**
   * What to say when the formatter cannot read the code the build wrote: the step it was written
   * for, what is wrong, and the line. The formatter is the first to parse the generated code, so
   * it is where a form of a step the templates do not read shows (fnetai/cli#160). Before, the
   * build ended with "Building workflow failed! undefined".
   */
  unwrittenStepOf(said) {
    // [error] default/blocks/B_0_0_new.js: SyntaxError: Unexpected token, expected "," (39:24)
    const first = said.split('\n').map(line => /^\[error\] (.+?): (\w*Error): (.+?)(?: \((\d+):(\d+)\))?$/.exec(line.trim())).find(Boolean);
    if (!first) return undefined;
    const [, file, , reason, line] = first;
    // [error] > 39 |           import {  as LIBRARY } from "yocto-queue";
    const marked = said.split('\n').map(one => /^\[error\]\s*>\s*\d+ \|(.*)$/.exec(one)).find(Boolean)?.[1]?.trim();
    const base = path.basename(file);
    const node = Object.values(this.#root?.context?.index || {}).find(one => `${one.codeKey}.js` === base);
    const where = node
      ? `${node.type === 'workflow' || node.type === 'subworkflow' ? 'The flow' : 'Step'} ${node.indexKey} (${node.type})`
      : `The file ${file} of the build`;
    return `${where} could not be written as JavaScript: ${reason}${line ? `, at line ${line} of .workspace/${file}` : ''}.`
      + (marked ? `\n    ${marked}` : '')
      + `\nThe step has a form the build does not read, or the build wrote it wrongly. If the step looks right to you, report it with the step: https://github.com/fnetai/cli/issues`;
  }

  async deploy() {

    await this.setProgress({ message: "Deploying." });

    if (this.#context.project?.devops) {
      const devopsProjects = [this.#context.project?.devops];
      for (let i = 0; i < devopsProjects.length; i++) {
        let deploymentProject = devopsProjects[i];
        // What a target published is written down also when a later target fails: the version
        // it raised is taken, and the next deploy must begin after it.
        try {
          await this.deployProject({ deploymentProject });
        }
        finally {
          if (deploymentProject.isDirty === true) {
            await deploymentProject.save();
          }
        }
      }

    }
  }

  async deployProject(context) {
    const { deploymentProject } = context;
    const { yamlDocument } = deploymentProject;

    if (deploymentProject.doc.targets && Array.isArray(deploymentProject.doc.targets))
      throw new Error("Deployment project targets are deprecated. Please update targets in the yaml file.");

    const targetKeys = Object.keys(deploymentProject.doc || {});
    const yamlTargets = yamlDocument || {};
    // Before any target runs: one that cannot run stops the deploy with nothing published.
    assertTargetsCanRun(deploymentProject.doc);
    for (let i = 0; i < targetKeys.length; i++) {
      const deploymentProjectTarget = deploymentProject.doc[targetKeys[i]];
      deploymentProjectTarget.name = targetKeys[i];
      const yamlTarget = yamlTargets.get(targetKeys[i]);
      await deployTo({ ...this.#apiContext, deploymentProject, deploymentProjectTarget, yamlTarget });
    }
  }

  async setProgress(args) {

    const message = typeof args === 'string' ? args : args?.message;

    console.log(chalk.blue(message));

    await this._cache_set(this.#buildKey, { status: "IN_PROGRESS", message });
  }

  async build() {
    if (this.#bpmnMode && !this.#fileMode) return await this.createNetwork();

    try {
      const network = this.#bpmnMode ? await fnetBpmnFromFlow({ root: this.#root }) : undefined;

      if (this.#fileMode) {

        const project = this.#apiContext.context.project;

        await this.initWorkflowDir();
        await this.initNunjucks();

        if (this.#bpmnMode) {
          const features = this.#atom.doc.features || {};
          const bpmnFeatures = features.bpmn || {};

          // Where the diagram goes: the folder named by features.bpmn.dir; without it the
          // fnet/ folder of the project, as it always did; and in a project that has no
          // fnet/ folder, .workspace, where the generated files are. It used to be skipped
          // there, without a word.
          const baseDir = this.#context.project?.projectDir || this.#context.projectDir;
          let bpmnDir = path.resolve(baseDir, 'fnet');
          if (typeof bpmnFeatures.dir === 'string' && bpmnFeatures.dir) {
            bpmnDir = path.resolve(baseDir, bpmnFeatures.dir);
            fs.mkdirSync(bpmnDir, { recursive: true });
          }
          else if (!fs.existsSync(bpmnDir)) bpmnDir = this.#context.projectDir;

          // delete if flow.bpmn exists (old naming): in fnet/ only, where it was written
          if (bpmnDir === path.resolve(baseDir, 'fnet') && fs.existsSync(path.resolve(bpmnDir, 'flow.bpmn'))) {
            fs.unlinkSync(path.resolve(bpmnDir, 'flow.bpmn'));
          }

          // Write full engine BPMN (all flows)
          const bpmnFile = path.resolve(bpmnDir, 'flows.bpmn');
          fs.writeFileSync(bpmnFile, network.diagramXML, 'utf8');
          console.log(`BPMN diagram written to ${path.relative(baseDir, bpmnFile) || bpmnFile}`);

          // Check if per-flow BPMN generation is enabled
          const perFlowEnabled = bpmnFeatures.per_flow === true;

          if (perFlowEnabled) {
            // Create bpmn directory for individual flow files
            const bpmnSubDir = path.resolve(bpmnDir, 'bpmn');
            if (!fs.existsSync(bpmnSubDir)) {
              fs.mkdirSync(bpmnSubDir, { recursive: true });
            }

            // Generate and write individual BPMN files for each flow
            const perFlowBpmns = await generateBpmnModelsPerFlow({ root: this.#root });
            for (const flowBpmn of perFlowBpmns) {
              const flowFileName = `${flowBpmn.flowName}.bpmn`;
              const flowFilePath = path.resolve(bpmnSubDir, flowFileName);
              fs.writeFileSync(flowFilePath, flowBpmn.diagramXML, 'utf8');
            }
          }
        }

        await this.createAtomLibFiles({ root: this.#root });
        await this.createEngine({ root: this.#root });
        await this.createNodeTree({ root: this.#root });
        await this.createProjectYaml();
        // await this.createProjectMainYaml();

        await createProjectReadme(this.#apiContext);
        await fillProjectResources({
          features: this.#atom.doc.features,
          projectDir: this.#context.projectDir,
          texts: {
            // The flows that are built, as they are written, and those a step calls from src/.
            flows: () => yaml.stringify(this.#flowsAsWritten),
            bpmn: async () => (network || await fnetBpmnFromFlow({ root: this.#root })).diagramXML,
          },
        });
        await createTsConfig(this.#apiContext);
        await createGitIgnore(this.#apiContext);
        const cliEntryFlow = this.#root?.childs?.find(f => f.name === 'cli') || this.#root?.childs?.find(f => f.name === 'main');
        this.#apiContext.cliEntryFlowParams = cliEntryFlow?.definition?.params;
        await createInputArgs(this.#apiContext);
        await createCli(this.#apiContext);
        await createApp(this.#apiContext);
        await createPlay(this.#apiContext);

        if (project.runtime.type === 'bun')
          await createBuildJs(this.#apiContext);
        else
          await createRollup(this.#apiContext);

        // The first to read the code the build wrote: a file that is not JavaScript fails here,
        // with what the parser says and no word of which file. Say the step it was written for.
        await createPackageJson(this.#apiContext).catch(async (error) => {
          const step = await this.unreadStepOf();
          throw step ? new Error(step, { cause: error }) : error;
        });

        // A file the formatter cannot read is a step the build could not write: say which.
        await formatFiles(this.#apiContext).catch((error) => {
          const step = typeof error?.formatter === 'string' ? this.unwrittenStepOf(error.formatter) : undefined;
          throw step ? new Error(step, { cause: error }) : error;
        });

        await createDts(this.#apiContext);

        if (this.#buildMode) {

          await installNpmPackages(this.#apiContext);
          await runNpmBuild(this.#apiContext);

          if (this.#deployMode)
            await this.deploy();
        }
      }

      await this._cache_set(this.#buildKey, { status: "COMPLETED", data: { network } });
    }
    catch (error) {
      await this._cache_set(this.#buildKey, { status: "FAILED", message: error.message || error });
      throw error;
    }
  }

  async createNetwork() {
    try {
      const network = await fnetBpmnFromFlow({ root: this.#root });

      await this._cache_set(this.#buildKey, { status: "COMPLETED", data: { ...network } });
    }
    catch (error) {
      await this._cache_set(this.#buildKey, { status: "FAILED", message: error.message || error });
      throw error;
    }
  }
}
export default Builder;