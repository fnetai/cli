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
import {
  detectRustFlowRequirements,
  generateRustFlowsFromIR,
  toRustIdent,
  validateRustFlowIR,
} from './flow-codegen.js';

/**
 * Scan project `src/` for Rust source modules (`src/<name>.rs`, `src/<dir>/<name>.rs`,
 * `src/<dir>/mod.rs`) and build a lookup map for `call: src:<module>` validation & codegen.
 * Detects and refuses colliding module paths (`src/m.rs` + `src/m/mod.rs`, `my-mod.rs` +
 * `my_mod.rs`, or colliding directory segments).
 */
function collectRustSrcModules(projectSrcDir) {
  const modules = new Map();
  const byRustModPath = new Map();
  const byDirIdent = new Map(); // parentRelPosix + '/' + rustIdent -> raw dir name
  if (!projectSrcDir || !fs.existsSync(projectSrcDir)) return modules;

  const walk = (dir, relParts) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const dirIdent = toRustIdent(entry.name, 'm_');
        const dirKey = `${relParts.join('/')}/${dirIdent}`;
        const existingDir = byDirIdent.get(dirKey);
        if (existingDir && existingDir !== entry.name) {
          const prefix = relParts.length > 0 ? `src/${relParts.join('/')}/` : 'src/';
          throw new Error(
            `Rust src module name collision: directories '${prefix}${existingDir}' and '${prefix}${entry.name}' ` +
            `both map to the same Rust module identifier '${dirIdent}'. Rename one of them.`
          );
        }
        byDirIdent.set(dirKey, entry.name);
        walk(full, [...relParts, entry.name]);
      } else if (entry.isFile() && entry.name.endsWith('.rs')) {
        const stem = entry.name.slice(0, -3);
        const source = fs.readFileSync(full, 'utf8');
        const relFile = path.posix.join('src', ...relParts, entry.name);
        const modParts = stem === 'mod' ? relParts : [...relParts, stem];
        if (modParts.length === 0) continue;
        const moduleKey = modParts.join('/');
        const rustModPath = `crate::core::user_src::${modParts.map((p) => toRustIdent(p, 'm_')).join('::')}`;
        const existingByKey = modules.get(moduleKey);
        if (existingByKey) {
          throw new Error(
            `Rust src module collision: both '${existingByKey.relFile}' and '${relFile}' define module 'src:${moduleKey}'. ` +
            `Remove or rename one of them.`
          );
        }
        const existingByRustPath = byRustModPath.get(rustModPath);
        if (existingByRustPath) {
          throw new Error(
            `Rust src module name collision: '${existingByRustPath.relFile}' and '${relFile}' both map to the same Rust module identifier '${rustModPath}'. ` +
            `Rename one of them.`
          );
        }
        const info = { relFile, absPath: full, source, rustModPath, relParts, stem };
        modules.set(moduleKey, info);
        byRustModPath.set(rustModPath, info);
      }
    }
  };

  walk(projectSrcDir, []);
  return modules;
}

/**
 * Select only the `src/` modules actually referenced by the flow so unrelated or broken
 * `.rs` files in `src/` are not compiled. When a directory module (`src/<dir>/mod.rs`) is
 * referenced, its nested sibling files under `src/<dir>/` are included alongside it.
 */
function selectReferencedRustSrcModules(allModules, srcCalls) {
  const selected = new Map();
  if (!allModules || allModules.size === 0 || !Array.isArray(srcCalls) || srcCalls.length === 0) {
    return selected;
  }
  const referencedDirs = new Set();
  for (const sc of srcCalls) {
    const info = allModules.get(sc.moduleName);
    if (!info) continue;
    selected.set(sc.moduleName, info);
    if (info.stem === 'mod') {
      referencedDirs.add(sc.moduleName);
    }
  }
  if (referencedDirs.size > 0) {
    for (const [key, info] of allModules.entries()) {
      for (const dirKey of referencedDirs) {
        if (key.startsWith(`${dirKey}/`)) {
          selected.set(key, info);
        }
      }
    }
  }
  return selected;
}

/**
 * Copy all user Rust source modules under `src/` into `.workspace/src/user_src/` and generate
 * `mod.rs` declarations for root and subdirectories without explicit `mod.rs`.
 */
function writeRustUserSrc(projectSrcDir, workspaceDir, srcModules) {
  if (!srcModules || srcModules.size === 0) return;
  const destRoot = path.join(workspaceDir, 'src', 'user_src');
  fs.mkdirSync(destRoot, { recursive: true });

  // Build directory tree of modules to emit `mod.rs`
  const dirChildren = new Map(); // relDir ('' for root) -> Set<childIdent>
  const explicitModDirs = new Set();

  for (const modInfo of srcModules.values()) {
    const destRelParts = modInfo.relParts.map((p) => toRustIdent(p, 'm_'));
    const destFileName = modInfo.stem === 'mod' ? 'mod.rs' : `${toRustIdent(modInfo.stem, 'm_')}.rs`;
    const destDir = path.join(destRoot, ...destRelParts);
    fs.mkdirSync(destDir, { recursive: true });
    fs.writeFileSync(path.join(destDir, destFileName), modInfo.source, 'utf8');

    if (modInfo.stem === 'mod') {
      explicitModDirs.add(destRelParts.join('/'));
    } else {
      const parentKey = destRelParts.join('/');
      if (!dirChildren.has(parentKey)) dirChildren.set(parentKey, new Set());
      dirChildren.get(parentKey).add(toRustIdent(modInfo.stem, 'm_'));
    }

    // Register every ancestor directory as a child module of its parent
    for (let i = 0; i < destRelParts.length; i++) {
      const parentKey = destRelParts.slice(0, i).join('/');
      const childIdent = destRelParts[i];
      if (!dirChildren.has(parentKey)) dirChildren.set(parentKey, new Set());
      dirChildren.get(parentKey).add(childIdent);
    }
  }

  for (const [relDir, children] of dirChildren.entries()) {
    if (explicitModDirs.has(relDir)) continue;
    const modRsDir = relDir ? path.join(destRoot, ...relDir.split('/')) : destRoot;
    fs.mkdirSync(modRsDir, { recursive: true });
    const lines = [
      '#![allow(dead_code, unused_imports)]',
      '// Generated by Flownet CLI (Rust user src modules). Do not edit inside .workspace/.',
      '',
      ...Array.from(children).sort().map((ident) => `pub mod ${ident};`),
      '',
    ];
    fs.writeFileSync(path.join(modRsDir, 'mod.rs'), lines.join('\n'), 'utf8');
  }
}

/**
 * Inspect local `{ path: "..." }` Cargo dependencies in `fnet.yml` so `call: crate:<name>::<fn>`
 * can auto-detect `async` / `Result` / typed parameter signatures from `<path>/src/lib.rs`.
 */
function collectPathCrates(atom, workspaceDir, projectRootDir) {
  const pathCrates = new Map();
  const rawDeps = atom?.doc?.dependencies;
  const entries = [];
  if (Array.isArray(rawDeps)) {
    for (const e of rawDeps) {
      if (e && typeof e === 'object' && e.package && typeof e.path === 'string') {
        entries.push([e.package, e.path]);
      }
    }
  } else if (rawDeps && typeof rawDeps === 'object') {
    for (const [name, spec] of Object.entries(rawDeps)) {
      if (spec && typeof spec === 'object' && typeof spec.path === 'string') {
        entries.push([name, spec.path]);
      }
    }
  }
  for (const [name, depPath] of entries) {
    const candidates = path.isAbsolute(depPath)
      ? [depPath]
      : [path.resolve(workspaceDir, depPath), ...(projectRootDir ? [path.resolve(projectRootDir, depPath)] : [])];
    for (const resolved of candidates) {
      const libRs = path.join(resolved, 'src', 'lib.rs');
      if (fs.existsSync(libRs)) {
        const source = fs.readFileSync(libRs, 'utf8');
        pathCrates.set(name, { source, absPath: libRs });
        pathCrates.set(name.replace(/-/g, '_'), { source, absPath: libRs });
        break;
      }
    }
  }
  return pathCrates;
}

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
 * does not declare an explicit `input:` schema, so `cli.rs` generates typed flags, `--help`,
 * and MCP tool schemas. Matches Bun semantics: a param with no default is optional (never
 * added to `required`), numeric defaults use `number` (accepting integers & floats), and
 * homogeneous default arrays infer `items: { type }`.
 */
function synthesizeInputSchemaFromParams(params) {
  if (!Array.isArray(params) || params.length === 0) return null;
  const properties = {};
  for (const param of params) {
    if (!param || typeof param.key !== 'string' || !param.key) continue;
    if (param.hasDefault) {
      const def = param.default;
      if (Array.isArray(def)) {
        const itemTypes = new Set(
          def.map((item) => {
            if (item === null) return 'null';
            if (Array.isArray(item)) return 'array';
            return typeof item;
          })
        );
        let items;
        if (itemTypes.size === 1) {
          const [only] = itemTypes;
          if (['string', 'number', 'boolean', 'object', 'array'].includes(only)) {
            items = { type: only };
          }
        }
        properties[param.key] = { type: 'array', ...(items ? { items } : {}), default: def };
      } else if (def === null) {
        properties[param.key] = { default: null };
      } else if (typeof def === 'number') {
        properties[param.key] = { type: 'number', default: def };
      } else if (['string', 'boolean', 'object'].includes(typeof def)) {
        properties[param.key] = { type: typeof def, default: def };
      } else {
        properties[param.key] = { default: def };
      }
    } else {
      properties[param.key] = {};
    }
  }
  if (Object.keys(properties).length === 0) return null;
  return {
    type: 'object',
    properties,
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
  #srcModules;
  #referencedSrcModules;
  #pathCrates;
  #flowReqs;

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

    // Discover user `src/**/*.rs` modules & local path crates before validating IR.
    this.#srcModules = collectRustSrcModules(this.#context.projectSrcDir);
    this.#pathCrates = collectPathCrates(
      this.#atom,
      this.#context.projectDir,
      this.#context.project?.projectDir
    );
    this.#flowReqs = detectRustFlowRequirements(this.#ir);

    // Validate Rust flow support early (refuse npm:/node:/form: etc. with actionable errors).
    validateRustFlowIR(this.#ir, {
      srcModules: this.#srcModules,
      pathCrates: this.#pathCrates,
    });
    this.#referencedSrcModules = selectReferencedRustSrcModules(
      this.#srcModules,
      this.#flowReqs.srcCalls
    );

    // Synthesize `input:` schema from `main` flow params if none is declared on `fnet.yml`.
    const mainFlow = this.#ir.nodes['/main'];
    const mainParams = Array.isArray(mainFlow?.params) ? mainFlow.params : [];
    const schemaDeclaresJson = Boolean(
      this.#atom.doc.input?.properties && Object.hasOwn(this.#atom.doc.input.properties, 'json')
    );
    const flowParamDeclaresJson = mainParams.some((p) => p && p.key === 'json');
    if (schemaDeclaresJson || flowParamDeclaresJson) {
      this.#apiContext.flowDisableJsonFlag = true;
    }
    if (!this.#atom.doc.input) {
      const synthetic = synthesizeInputSchemaFromParams(mainParams);
      if (synthetic) {
        this.#atom.doc.input = synthetic;
        this.#apiContext.flowSynthesizedInput = true;
      }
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
    if (this.#flowReqs.needsProcess) {
      this.#atom.doc.features.rust.flowNeedsProcess = true;
    }
    if (this.#flowReqs.needsCallBin) {
      this.#atom.doc.features.rust.flowNeedsCallBin = true;
    }
    if (this.#referencedSrcModules.size > 0) {
      this.#atom.doc.features.rust.flowHasUserSrc = true;
    }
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

      // Render Rust flow engine runtime + optional call_bin/pipeline/shell + referenced user src modules
      await this.#renderFlowTemplate(path.join('src', 'flow_engine.rs.njk'), path.join('src', 'flow_engine.rs'));
      if (this.#flowReqs?.needsProcess) {
        await this.#renderFlowTemplate(path.join('src', 'call_bin.rs.njk'), path.join('src', 'call_bin.rs'));
      }
      if (this.#referencedSrcModules?.size > 0) {
        writeRustUserSrc(this.#context.projectSrcDir, this.#context.projectDir, this.#referencedSrcModules);
      }
      await this.#renderFlowTemplate(path.join('src', 'flow_core.rs.njk'), path.join('src', 'flow_core.rs'));

      const { modRs, flowFiles } = generateRustFlowsFromIR(this.#ir, {
        printSteps: Boolean(this.#atom.doc.features?.print_steps),
        srcModules: this.#referencedSrcModules,
        pathCrates: this.#pathCrates,
        secretsEnabled: Boolean(this.#atom.doc.features.rust.secretsEnabled),
      });
      const flowsDir = path.join(this.#context.projectDir, 'src', 'flows');
      fs.writeFileSync(path.join(flowsDir, 'mod.rs'), modRs, 'utf8');
      for (const file of flowFiles) {
        fs.writeFileSync(path.join(flowsDir, file.fileName), file.content, 'utf8');
      }

      this.#writeFlowIr();

      if (this.#buildMode) {
        try {
          await runCargoBuild(this.#apiContext);
        } catch (err) {
          const allCalls = [
            ...(this.#flowReqs?.crateCalls || []).map((c) => ({
              stepKey: c.stepKey,
              label: `crate:${c.crateName}::${c.memberName}`,
              matchTokens: [c.rustPath, c.crateIdent],
            })),
            ...(this.#flowReqs?.srcCalls || []).map((s) => ({
              stepKey: s.stepKey,
              label: `src:${s.moduleName}::${s.memberName}`,
              matchTokens: [s.moduleName, s.memberName],
            })),
          ];
          if (allCalls.length > 0 && err instanceof Error) {
            const matched = allCalls.filter((c) =>
              c.matchTokens.some((tok) => tok && err.message.includes(tok))
            );
            const targets = matched.length > 0 ? matched : allCalls;
            const stepHint = targets
              .map((c) => `step ${c.stepKey} ('${c.label}')`)
              .join(', ');
            const hintLine = `Hint: Cargo build failed while compiling Rust call at ${stepHint}. Check the dependency, argument types (serde::Deserialize), and return type (serde::Serialize).`;
            console.error(hintLine);
            err.message = `${hintLine}\n${err.message}`;
          }
          throw err;
        }
      }
    }
  }

  async createNetwork() {
    return await this.#frontend.generateBpmn();
  }
}

export default RustFlowBuilder;
