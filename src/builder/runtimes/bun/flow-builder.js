import fs from 'node:fs';
import { isExportName } from '../../../utils/export-name.js';
import path from 'node:path';
import yaml from "yaml";
import nunjucks from "nunjucks";
import { randomUUID } from 'node:crypto';
import { getProjectFileName } from '../../../utils/project-file.js';
import { fillProjectResources } from '../../api/project-resources/index.js';
import initDependencies from "../../api/init-dependencies/index.js";
import initDependenciesBun from "../../api/init-dependencies/bun.js";
import createApp from "../../api/create-app/index.js";
import createPackageJson from "../../api/create-package-json/index.js";
import createCli from "../../api/create-cli/index.js";
import createPlay from "../../api/create-play/index.js";
import { createSecrets } from "../../common/secrets.js";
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
import fnetParseImports from '@fnet/parse-imports-js';
import { warn, warnExtraKeys, closestName } from '../../common/report.js';
import { parseFlowExpression } from '../../expression/index.js';
import restoreExpression from '../../expression/restore.js';
import chalk from '../../../utils/color.js';
import fnetListFiles from '@fnet/list-files';
import { renderTemplate } from '../../common/render-template.js';
import which from '../../common/which.js';
import fnetParseNpmPath from '@fnet/parse-npm-path';
import os from 'node:os';
import FlowFrontend, { EMPTY_FUNCTION } from '../../flow-frontend/index.js';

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
  #frontend;
  #atom;
  #njEnv;
  #packageDependencies;
  #packageDevDependencies;
  #stepTemplateCache;
  #root;
  #buildId;
  #protocol;

  #mode;
  #fileMode;
  #buildMode;
  #deployMode;
  #bpmnMode;
  #apiContext;

  constructor(context) {
    this.#context = context;
    this.#packageDependencies = [];
    this.#packageDevDependencies = [];
    this.#stepTemplateCache = {};

    this.#apiContext = {
      packageDependencies: this.#packageDependencies,
      packageDevDependencies: this.#packageDevDependencies,
      setProgress: this.setProgress.bind(this),
      context: this.#context,
    };

    this.#frontend = new FlowFrontend(this.#context, {
      blockBuilderContext: {
        resolveTypeCommon: this.resolveTypeCommon.bind(this),
        transformExpression: this.transformExpression.bind(this),
        transformValue: this.transformValue.bind(this),
      },
    });
  }

  async init() {
    this.#buildId = this.#context.buildId || randomUUID();
    this.#apiContext.buildId = this.#buildId;

    this.#mode = this.#context.mode;
    this.#fileMode = ['all', 'deploy', 'build', 'file'].includes(this.#mode);
    this.#buildMode = ['all', 'deploy', 'build'].includes(this.#mode);
    this.#deployMode = ['all', 'deploy'].includes(this.#mode);
    this.#bpmnMode = this.#mode === 'bpmn' || this.#context.bpmn === true;

    this.#protocol = this.#context.protocol;

    await this.setProgress({ message: "Initialization started." });

    const project = this.#apiContext.context.project;

    const compiled = await this.#frontend.compile({
      apiContext: this.#apiContext,
      buildMode: this.#buildMode,
      protocol: this.#protocol,
    });
    this.#atom = compiled.atom;
    const root = compiled.root;

    if (project.runtime.type === 'bun')
      await initDependenciesBun(this.#apiContext);
    else
      await initDependencies(this.#apiContext);

    await this.initAtomLibsAndDeps({ libs: root.context.libs, packageDependencies: this.#packageDependencies });

    await this.resolveNodeTree({ root });

    this.#root = root;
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

    const api = { ...this.#frontend.blockBuilderContext, node };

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

      if (this.#frontend.workflow?.[name]?.enabled === false)
        return warn(`${created}. The flow '${name}' has enabled: false, so it is not built and cannot be called.`);

      if (this.#frontend.srcFlowsNotRun.has(name))
        return warn(`${created}. ${this.#frontend.srcFlowsNotRun.get(name)}`);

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


  async createProjectYaml() {

    const fileBase = getProjectFileName('fnet');
    const message = `Creating ${fileBase}`;

    await this.setProgress({ message: message });

    const { content: main, ...content } = this.#atom.doc;

    const projectDir = this.#context.projectDir;
    const filePath = path.resolve(projectDir, `${fileBase}`);
    fs.writeFileSync(filePath, yaml.stringify(content), 'utf8');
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

  }

  async build() {
    if (this.#bpmnMode && !this.#fileMode) return await this.createNetwork();

    try {
      const network = this.#bpmnMode ? await this.#frontend.generateBpmn() : undefined;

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
            const perFlowBpmns = await this.#frontend.generateBpmn({ perFlow: true });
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

        await createProjectReadme(this.#apiContext);
        await fillProjectResources({
          features: this.#atom.doc.features,
          projectDir: this.#context.projectDir,
          texts: {
            // The flows that are built, as they are written, and those a step calls from src/.
            flows: () => yaml.stringify(this.#frontend.flowsAsWritten),
            bpmn: async () => (network || await this.#frontend.generateBpmn()).diagramXML,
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

    }
    catch (error) {
      throw error;
    }
  }

  async createNetwork() {
    return await this.#frontend.generateBpmn();
  }
}
export default Builder;
