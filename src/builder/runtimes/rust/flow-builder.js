import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import yaml from 'yaml';
import nunjucks from 'nunjucks';
import fnetListFiles from '@fnet/list-files';

import chalk from '../../../utils/color.js';
import resolveTemplatePath from '../../../utils/resolve-template-path.js';
import { getProjectFileName } from '../../../utils/project-file.js';
import { renderTemplate } from '../../common/render-template.js';
import createGitIgnore from '../../common/create-git-ignore.js';
import createProjectReadme from '../../common/create-project-readme.js';
import { fillProjectResources } from '../../api/project-resources/index.js';
import FlowFrontend from '../../flow-frontend/index.js';

import initFeaturesRust, { toRustStringLiteral } from './api/init-features.js';
import initDependenciesRust from './api/init-dependencies.js';
import createCargoToml from './api/create-cargo-toml.js';
import createLibRs from './api/create-lib-rs.js';
import createCliRs from './api/create-cli-rs.js';
import createPackageJsonRust from './api/create-package-json.js';
import runCargoBuild from './api/run-cargo-build.js';
import { generateRustFlowsFromIR, validateRustFlowIR } from './flow-codegen.js';

/**
 * Rust `src/<name>.rs` conflict hook passed to `FlowFrontend.compile()`.
 * When a `src/<name>.rs` file exists next to `src/<name>.yaml`, the Rust module wins.
 */
function checkRustSrcConflict({ name, projectSrcDir }) {
  const rsFile = path.resolve(projectSrcDir, `${name}.rs`);
  return fs.existsSync(rsFile);
}

/**
 * Synthesize a JSON Schema `input:` object from `main` flow `params:` when `fnet.yml`
 * does not declare an explicit `input:` schema, so `cli.rs` generates typed flags and `--help`.
 */
function synthesizeInputSchemaFromParams(params) {
  if (!Array.isArray(params) || params.length === 0) return null;
  const properties = {};
  const required = [];
  for (const param of params) {
    if (!param || typeof param.key !== 'string' || !param.key) continue;
    if (param.hasDefault) {
      const def = param.default;
      const type = Array.isArray(def)
        ? 'array'
        : def === null
          ? undefined
          : typeof def === 'number'
            ? 'number'
            : ['string', 'boolean', 'object'].includes(typeof def)
              ? typeof def
              : undefined;
      properties[param.key] = { ...(type ? { type } : {}), default: def };
    } else {
      properties[param.key] = {};
      required.push(param.key);
    }
  }
  if (Object.keys(properties).length === 0) return null;
  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
  };
}

/**
 * Rust-specific flow builder (`fnet` with `features.runtime.type: rust`, #253 Phase 8b).
 *
 * Consumes `FlowProgramIR` produced by the shared runtime-independent `FlowFrontend`,
 * generates idiomatic async Rust modules under `.workspace/src/flows/`, and reuses the
 * Rust node Cargo/lib.rs/cli.rs templates (`template/fnode/rust/`) via `flow_core.rs`.
 */
class RustFlowBuilder {
  #context;
  #frontend;
  #ir;
  #atom;
  #buildId;
  #protocol;
  #mode;
  #fileMode;
  #buildMode;
  #deployMode;
  #bpmnMode;
  #apiContext;
  #nodeTemplateDir;
  #flowTemplateDir;
  #nodeNjEnv;
  #flowNjEnv;

  constructor(context) {
    this.#context = context;
    this.#nodeTemplateDir = resolveTemplatePath('./template/fnode/rust');
    this.#flowTemplateDir = resolveTemplatePath('./template/fnet/rust');

    this.#apiContext = {
      packageDependencies: [],
      packageDevDependencies: [],
      setProgress: this.setProgress.bind(this),
      context: {
        ...this.#context,
        templateDir: this.#nodeTemplateDir,
      },
    };

    this.#frontend = new FlowFrontend(this.#context);
  }

  async setProgress(args) {
    const message = typeof args === 'string' ? args : args?.message;
    console.log(chalk.blue(message));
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

    await this.setProgress({ message: 'Initialization started.' });

    const compiled = await this.#frontend.compile({
      apiContext: this.#apiContext,
      buildMode: this.#buildMode,
      protocol: this.#protocol,
      srcFileConflict: checkRustSrcConflict,
    });
    this.#atom = compiled.atom;
    this.#apiContext.atom = this.#atom;

    await this.#frontend.resolve();
    this.#ir = this.#frontend.buildIR({ runtime: 'rust' });

    // Validate Rust flow support early (refuse npm:/node:/form: etc. with actionable errors).
    validateRustFlowIR(this.#ir);

    // Synthesize `input:` schema from `main` flow params if none is declared on `fnet.yml`.
    if (!this.#atom.doc.input) {
      const mainFlow = this.#ir.nodes['/main'];
      const synthetic = synthesizeInputSchemaFromParams(mainFlow?.params);
      if (synthetic) this.#atom.doc.input = synthetic;
    }

    // Rust flows always execute inside an async Tokio runtime via `flow_core.rs`.
    this.#atom.doc.features = this.#atom.doc.features || {};
    this.#atom.doc.features.runtime = {
      ...(this.#atom.doc.features.runtime || {}),
      type: 'rust',
      async: true,
    };
    this.#atom.coreRelativePath = 'flow_core.rs';
    this.#atom.coreFilePath = null;

    await initFeaturesRust(this.#apiContext);
    this.#atom.doc.features.rust.isFlow = true;
    await initDependenciesRust(this.#apiContext);
  }

  async #initWorkspaceDir() {
    await this.setProgress({ message: 'Initializing Rust flow workspace directory.' });

    const projectDir = this.#context.projectDir;
    fs.mkdirSync(projectDir, { recursive: true });

    const assets = fnetListFiles({
      dir: projectDir,
      ignore: ['.cache', 'node_modules', '.conda', 'target', 'Cargo.lock', '.bin', '.dev'],
      absolute: true,
    });
    for (const asset of assets) {
      fs.rmSync(asset, { recursive: true, force: true });
    }

    fs.mkdirSync(path.join(projectDir, 'src', 'bin'), { recursive: true });
    fs.mkdirSync(path.join(projectDir, 'src', 'flows'), { recursive: true });
    fs.mkdirSync(path.join(projectDir, '.dev'), { recursive: true });
  }

  #initNunjucks() {
    this.#nodeNjEnv = nunjucks.configure(this.#nodeTemplateDir, { watch: false, dev: true });
    this.#flowNjEnv = nunjucks.configure(this.#flowTemplateDir, { watch: false, dev: true });
    this.#apiContext.njEnv = this.#nodeNjEnv;
  }

  async #createProjectYaml() {
    const fileBase = getProjectFileName('fnet');
    await this.setProgress({ message: `Creating ${fileBase}` });
    const { content: _main, ...content } = this.#atom.doc;
    const filePath = path.resolve(this.#context.projectDir, fileBase);
    fs.writeFileSync(filePath, yaml.stringify(content), 'utf8');
  }

  #writeFlowIr() {
    if (!this.#context.emitIr) return;
    fs.mkdirSync(this.#context.projectDir, { recursive: true });
    const irFile = path.resolve(this.#context.projectDir, 'flow.ir.json');
    fs.writeFileSync(irFile, JSON.stringify(this.#ir, null, 2) + '\n', 'utf8');
    const baseDir = this.#context.project?.projectDir || this.#context.projectDir;
    console.log(`Flow IR written to ${path.relative(baseDir, irFile) || irFile}`);
  }

  async #writeBpmn(network) {
    if (!this.#bpmnMode || !network) return;
    const features = this.#atom.doc.features || {};
    const bpmnFeatures = features.bpmn || {};
    const baseDir = this.#context.project?.projectDir || this.#context.projectDir;
    let bpmnDir = path.resolve(baseDir, 'fnet');
    if (typeof bpmnFeatures.dir === 'string' && bpmnFeatures.dir) {
      bpmnDir = path.resolve(baseDir, bpmnFeatures.dir);
      fs.mkdirSync(bpmnDir, { recursive: true });
    } else if (!fs.existsSync(bpmnDir)) {
      bpmnDir = this.#context.projectDir;
    }

    const bpmnFile = path.resolve(bpmnDir, 'flows.bpmn');
    fs.writeFileSync(bpmnFile, network.diagramXML, 'utf8');
    console.log(`BPMN diagram written to ${path.relative(baseDir, bpmnFile) || bpmnFile}`);

    if (bpmnFeatures.per_flow === true) {
      const bpmnSubDir = path.resolve(bpmnDir, 'bpmn');
      fs.mkdirSync(bpmnSubDir, { recursive: true });
      const perFlowBpmns = await this.#frontend.generateBpmn({ perFlow: true });
      for (const flowBpmn of perFlowBpmns) {
        fs.writeFileSync(path.resolve(bpmnSubDir, `${flowBpmn.flowName}.bpmn`), flowBpmn.diagramXML, 'utf8');
      }
    }
  }

  async #renderFlowTemplate(relPath, outRelPath) {
    const templatePath = path.resolve(this.#flowTemplateDir, relPath);
    const template = nunjucks.compile(fs.readFileSync(templatePath, 'utf8'), this.#flowNjEnv);
    const rendered = await renderTemplate(template, { atom: this.#atom }, relPath);
    const outPath = path.resolve(this.#context.projectDir, outRelPath);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, rendered, 'utf8');
  }

  async build() {
    if (this.#bpmnMode && !this.#fileMode) {
      this.#writeFlowIr();
      return await this.createNetwork();
    }

    const network = this.#bpmnMode ? await this.#frontend.generateBpmn() : undefined;

    if (this.#fileMode) {
      await this.#initWorkspaceDir();
      this.#initNunjucks();

      await this.#writeBpmn(network);
      await this.#createProjectYaml();
      await createProjectReadme(this.#apiContext);

      if (this.#atom.doc.features?.mcp_project_resources?.length > 0) {
        await fillProjectResources({
          features: this.#atom.doc.features,
          projectDir: this.#context.projectDir,
          texts: {
            flows: () => yaml.stringify(this.#frontend.flowsAsWritten),
            bpmn: async () => (network || await this.#frontend.generateBpmn()).diagramXML,
          },
        });
        for (const resource of this.#atom.doc.features.mcp_project_resources) {
          if (resource.kind !== 'input' && typeof resource.text === 'string') {
            resource.rustTextLiteral = toRustStringLiteral(resource.text);
          }
        }
      }

      await createGitIgnore(this.#apiContext);
      await createCargoToml(this.#apiContext);
      await createLibRs(this.#apiContext);
      await createCliRs(this.#apiContext);
      await createPackageJsonRust(this.#apiContext);

      // Render Rust flow engine runtime + core bridge + generated flow modules
      await this.#renderFlowTemplate(path.join('src', 'flow_engine.rs.njk'), path.join('src', 'flow_engine.rs'));
      await this.#renderFlowTemplate(path.join('src', 'flow_core.rs.njk'), path.join('src', 'flow_core.rs'));

      const { modRs, flowFiles } = generateRustFlowsFromIR(this.#ir, {
        printSteps: Boolean(this.#atom.doc.features?.print_steps),
      });
      const flowsDir = path.join(this.#context.projectDir, 'src', 'flows');
      fs.writeFileSync(path.join(flowsDir, 'mod.rs'), modRs, 'utf8');
      for (const file of flowFiles) {
        fs.writeFileSync(path.join(flowsDir, file.fileName), file.content, 'utf8');
      }

      this.#writeFlowIr();

      if (this.#buildMode) {
        await runCargoBuild(this.#apiContext);
      }
    }
  }

  async createNetwork() {
    return await this.#frontend.generateBpmn();
  }
}

export default RustFlowBuilder;
