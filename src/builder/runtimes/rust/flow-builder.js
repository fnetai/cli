import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import yaml from 'yaml';
import { prepareWorkspace, workspaceUmbrellaOf } from '../../../utils/workspace.js';

import chalk from '../../../utils/color.js';
import resolveTemplatePath from '../../../utils/resolve-template-path.js';
import { getProjectFileName } from '../../../utils/project-file.js';
import { createPartialEnv, renderPartialFile } from '../../common/render-template.js';
import { evaluateCapability } from '../../common/capabilities.js';
import { resolveAllTargetSecrets } from '../../common/deploy-secret.js';
import deployTo, { assertTargetsCanRun } from '../../deploy/deploy-to/index.js';
import { checkRustSecretReads, checkPageSecretReads } from '../../common/secrets.js';
import { checkToolSchemas } from '../../common/tool-schemas.js';
import { removeLegacyFlowBpmn } from '../../bpmn/index.js';
import createGitIgnore from '../../common/create-git-ignore.js';
import createProjectReadme from '../../common/create-project-readme.js';
import copyTargets, { splitCopyTargetsForApp } from '../../common/copy-targets.js';
import { fillProjectResources } from '../../api/project-resources/index.js';
import FlowFrontend from '../../flow-frontend/index.js';

import { resolvePrintSteps } from '../../common/print-steps.js';
import initFeaturesRust, { toRustStringLiteral } from './api/init-features.js';
import { buildRustTemplateContext, rustViewFlags } from './api/template-context.js';
import initDependenciesRust from './api/init-dependencies.js';
import createCargoToml from './api/create-cargo-toml.js';
import createLibRs from './api/create-lib-rs.js';
import createCliRs from './api/create-cli-rs.js';
import createPackageJsonRust from './api/create-package-json.js';
import runCargoBuild from './api/run-cargo-build.js';
import { resolveProjectPaths, WRITTEN_COPY_SRC } from '../../../utils/project-paths.js';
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
 * Generate `src/user_src/.../mod.rs` pointing directly to user Rust source files under `src/` via
 * `#[path = "..."]` instead of copying them into the workspace. This preserves Rust diagnostics
 * naming the user's own files and resolves `include_str!`/`include_bytes!` relative to `src/`.
 *
 * For explicit `src/<dir>/mod.rs` directory modules, emits `#[path]` on the directory module in
 * its parent `mod.rs` so Rust resolves sibling submodules natively relative to `src/<dir>/`.
 */
function writeRustUserSrc(projectSrcDir, workspaceDir, srcModules) {
  if (!srcModules || srcModules.size === 0) return;
  const destRoot = path.join(workspaceDir, 'src', 'user_src');
  fs.mkdirSync(destRoot, { recursive: true });

  const posix = (p) => p.split(path.sep).join('/');
  const explicitModDirs = new Set();
  const dirChildren = new Map(); // relDir ('' for root) -> Map<ident, { kind: 'dir'|'path', absPath? }>
  const addChild = (parentKey, ident, entry) => {
    if (!dirChildren.has(parentKey)) dirChildren.set(parentKey, new Map());
    dirChildren.get(parentKey).set(ident, entry);
  };
  const hasExplicitAncestor = (parts, inclusive = true) => {
    const limit = inclusive ? parts.length : parts.length - 1;
    for (let i = 1; i <= limit; i++) {
      if (explicitModDirs.has(parts.slice(0, i).join('/'))) return true;
    }
    return false;
  };

  // Pass 1: discover explicit `mod.rs` directories so children inside them stay owned by `mod.rs`
  for (const modInfo of srcModules.values()) {
    if (modInfo.stem !== 'mod') continue;
    const destRelParts = modInfo.relParts.map((p) => toRustIdent(p, 'm_'));
    explicitModDirs.add(destRelParts.join('/'));
  }

  // Pass 2: register explicit `mod.rs` entries on their parent directory
  for (const modInfo of srcModules.values()) {
    if (modInfo.stem !== 'mod') continue;
    const destRelParts = modInfo.relParts.map((p) => toRustIdent(p, 'm_'));
    if (hasExplicitAncestor(destRelParts, false)) continue;
    const parentKey = destRelParts.slice(0, -1).join('/');
    const dirIdent = destRelParts[destRelParts.length - 1];
    addChild(parentKey, dirIdent, { kind: 'path', absPath: modInfo.absPath });
    for (let i = 0; i < destRelParts.length - 1; i++) {
      addChild(destRelParts.slice(0, i).join('/'), destRelParts[i], { kind: 'dir' });
    }
  }

  // Pass 3: register standalone `.rs` files not owned by an explicit `mod.rs` directory
  for (const modInfo of srcModules.values()) {
    if (modInfo.stem === 'mod') continue;
    const destRelParts = modInfo.relParts.map((p) => toRustIdent(p, 'm_'));
    if (hasExplicitAncestor(destRelParts, true)) continue;
    const parentKey = destRelParts.join('/');
    const ident = toRustIdent(modInfo.stem, 'm_');
    addChild(parentKey, ident, { kind: 'path', absPath: modInfo.absPath });
    for (let i = 0; i < destRelParts.length; i++) {
      addChild(destRelParts.slice(0, i).join('/'), destRelParts[i], { kind: 'dir' });
    }
  }

  for (const [relDir, children] of dirChildren.entries()) {
    if (relDir && hasExplicitAncestor(relDir.split('/'), true)) continue;
    const modRsDir = relDir ? path.join(destRoot, ...relDir.split('/')) : destRoot;
    fs.mkdirSync(modRsDir, { recursive: true });
    const lines = [
      '#![allow(dead_code, unused_imports)]',
      '// Generated by Flownet CLI (Rust user src modules). Do not edit inside .workspace/.',
      '',
    ];
    for (const [ident, entry] of Array.from(children.entries()).sort(([a], [b]) => a.localeCompare(b))) {
      if (entry.kind === 'path') {
        const relPath = posix(path.relative(modRsDir, entry.absPath));
        lines.push(`#[path = ${JSON.stringify(relPath)}]`);
      }
      lines.push(`pub mod ${ident};`);
    }
    lines.push('');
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
 * When `features.cli.app` is enabled, a `src/<name>.js` file beside `src/<name>.rs` also
 * resolves cleanly so each side uses its own file without pulling YAML (#640 Point 5).
 */
function checkRustSrcConflict({ name, projectSrcDir, isApi }) {
  const rsFile = path.resolve(projectSrcDir, `${name}.rs`);
  if (fs.existsSync(rsFile)) return true;
  if (!isApi) {
    const jsFile = path.resolve(projectSrcDir, `${name}.js`);
    if (fs.existsSync(jsFile)) return true;
  }
  return false;
}

/**
 * Filter a FlowProgramIR down to a subset of flow indexKeys (e.g. program-side only when
 * `features.cli.app.enabled === true`), keeping full IR intact for `--emit-ir`.
 */
function filterIrForFlows(ir, allowedFlowKeys) {
  if (!ir || !Array.isArray(allowedFlowKeys)) return ir;
  const allowedSet = new Set(allowedFlowKeys);
  const flows = (ir.flows || []).filter((fk) => allowedSet.has(fk));
  const nodes = {};
  for (const [key, node] of Object.entries(ir.nodes || {})) {
    if (allowedSet.has(key) || flows.some((fk) => key.startsWith(`${fk}/`))) {
      nodes[key] = node;
    }
  }
  return { ...ir, flows, nodes };
}

/**
 * Rust-specific flow builder (`fnet` with `features.runtime.type: rust`, #253 Phase 8b).
 *
 * Consumes `FlowProgramIR` produced by the shared runtime-independent `FlowFrontend`,
 * generates idiomatic async Rust modules under `.workspace/<name>/src/flows/`, and reuses the
 * Rust node Cargo/lib.rs/cli.rs templates (`template/fnode/rust/`) via `flow_core.rs`.
 */
class RustFlowBuilder {
  #context;
  #frontend;
  #ir;
  #programIr;
  #appSplit;
  #pageDir;
  #wsCopyTargets = null;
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
  #resolvedTargetSecrets;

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
        templateDirs: [this.#nodeTemplateDir],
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

    if (this.#deployMode) {
      evaluateCapability('fnet-deploy', { runtime: 'rust', kind: 'flow' });
      if (this.#context.project?.devops?.doc) {
        assertTargetsCanRun(this.#context.project.devops.doc, { runtime: 'rust', kind: 'flow' });
        this.#resolvedTargetSecrets = await resolveAllTargetSecrets(this.#context.project.devops.doc, {
          projectDir: this.#context.project?.projectDir || this.#context.projectDir,
          hostSecret: this.#context.secret,
        });
      }
    }

    const compiled = await this.#frontend.compile({
      apiContext: this.#apiContext,
      buildMode: this.#buildMode,
      protocol: this.#protocol,
      srcFileConflict: checkRustSrcConflict,
    });
    this.#atom = compiled.atom;
    this.#apiContext.atom = this.#atom;
    resolveProjectPaths(this.#atom.doc, {
      projectRoot: this.#context.project.projectDir,
      workspaceDir: this.#context.projectDir,
      legacyWorkspaceDir: workspaceUmbrellaOf(this.#context.project.projectDir),
      kind: 'fnet',
    });

    await this.#frontend.resolve();
    this.#ir = this.#frontend.buildIR({ runtime: 'rust' });
    this.#appSplit = compiled.appSplit || null;
    this.#pageDir = null;

    if (this.#appSplit?.enabled === true) {
      const pageFlowsAsWritten = {};
      for (const name of this.#appSplit.pageFlows) {
        if (Object.hasOwn(compiled.flowsAsWritten, name)) {
          pageFlowsAsWritten[name] = compiled.flowsAsWritten[name];
        }
      }
      checkPageSecretReads({
        flows: pageFlowsAsWritten,
        declaredNames: this.#atom.doc.secrets ? Object.keys(this.#atom.doc.secrets) : undefined,
      });
      this.#programIr = filterIrForFlows(this.#ir, this.#appSplit.programFlowKeys);
    } else {
      this.#programIr = this.#ir;
    }

    // Discover user `src/**/*.rs` modules & local path crates before validating IR.
    this.#srcModules = collectRustSrcModules(this.#context.projectSrcDir);
    this.#pathCrates = collectPathCrates(
      this.#atom,
      this.#context.projectDir,
      this.#context.project?.projectDir
    );
    this.#flowReqs = detectRustFlowRequirements(this.#programIr);

    // Validate Rust flow support early (refuse npm:/node:/form: etc. with actionable errors).
    validateRustFlowIR(this.#programIr, {
      srcModules: this.#srcModules,
      pathCrates: this.#pathCrates,
    });
    this.#referencedSrcModules = selectReferencedRustSrcModules(
      this.#srcModules,
      this.#flowReqs.srcCalls
    );

    // Mirror Bun's `create-input-args`: disable `--json '<object>'` hijack when `input.properties`
    // or `main.params` declares a `json` parameter. Never synthesize `atom.doc.input` from
    // `main.params` — flows without an explicit `input:` schema keep an empty schema, matching Bun.
    const cliEntryFlow = this.#ir.nodes['/cli'] || this.#ir.nodes['/main'];
    const cliEntryParams = Array.isArray(cliEntryFlow?.params) ? cliEntryFlow.params : [];
    const schemaDeclaresJson = Boolean(
      this.#atom.doc.input?.properties && Object.hasOwn(this.#atom.doc.input.properties, 'json')
    );
    const flowParamDeclaresJson = cliEntryParams.some((p) => p && p.key === 'json');
    if (schemaDeclaresJson || flowParamDeclaresJson) {
      this.#apiContext.flowDisableJsonFlag = true;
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

    // Mirror Bun's initA2aRuntime: enable features.cli.a2a when any flow declares skill: or agent:.
    const a2aSkills = this.#atom.doc.features.a2a_skills || [];
    const a2aDesk = this.#atom.doc.features.a2a_agent;
    if (a2aSkills.length > 0 || a2aDesk) {
      const cliCfg = this.#atom.doc.features.cli;
      const a2aCfg = cliCfg?.a2a;
      if (a2aCfg !== false && a2aCfg?.enabled !== false) {
        if (cliCfg === false || cliCfg?.enabled === false) {
          const named = [...a2aSkills, ...(a2aDesk && !a2aSkills.some((s) => s.flow === a2aDesk.flow) ? [a2aDesk] : [])];
          const who = named.length === a2aSkills.length
            ? `${a2aSkills.map((s) => `'${s.flow}'`).join(', ')} ${a2aSkills.length > 1 ? 'are skills' : 'is a skill'} of an A2A agent`
            : `${named.map((o) => `'${o.flow}'`).join(', ')} ${named.length > 1 ? 'are flows' : 'is a flow'} of an A2A agent (skill:, agent:)`;
          console.warn(`Warning: ${who}, and the project has no command line program (features: cli is off), which is the agent; nothing serves ${named.length > 1 ? 'them' : 'it'}.`);
        } else {
          this.#atom.doc.features.cli = (cliCfg && typeof cliCfg === 'object') ? cliCfg : { enabled: true };
          this.#atom.doc.features.cli.a2a = {
            ...(a2aCfg && typeof a2aCfg === 'object' ? a2aCfg : {}),
            enabled: true,
          };
        }
      }
    }

    if (this.#appSplit?.enabled === true) {
      this.#atom.doc.features.app_api_flows = this.#appSplit.apiFlows;
    }

    await initFeaturesRust(this.#apiContext);
    for (const flow of this.#frontend.root?.childs || []) {
      if (flow?.definition?.features?.back === true) {
        evaluateCapability('feature-back', { runtime: 'rust', kind: 'flow' });
      }
    }
    if (this.#appSplit?.enabled !== true && this.#apiContext.hasPlayLists && !this.#apiContext.explicitPlay && this.#atom.doc.features.play !== false && this.#atom.doc.features.play?.enabled !== false) {
      console.warn("Note: $play lists are ignored on the Rust runtime; run 'fnet play' on the Bun runtime.");
    }
    checkToolSchemas({ features: this.#atom.doc.features, runtime: 'rust' });
    for (const modInfo of this.#referencedSrcModules.values()) {
      checkRustSecretReads({
        source: modInfo.source,
        filePath: modInfo.relFile,
        names: this.#atom.doc.features?.secret_names,
      });
    }
    this.#atom.doc.features.rust.isFlow = true;
    if (this.#programIr.nodes['/cli']) {
      this.#atom.doc.features.rust.hasCliFlow = true;
    }
    if (this.#flowReqs.needsProcess) {
      this.#atom.doc.features.rust.flowNeedsProcess = true;
    }
    if (this.#flowReqs.needsCallBin) {
      this.#atom.doc.features.rust.flowNeedsCallBin = true;
    }
    if (this.#flowReqs.needsShell) {
      this.#atom.doc.features.rust.flowNeedsShell = true;
    }
    for (const key of ['Json', 'Txt', 'Encode', 'Sha256', 'Md5', 'Time', 'Assert', 'Env', 'File', 'Http', 'Regress', 'Prompt', 'Pause']) {
      if (this.#flowReqs[`needsShell${key}`]) {
        this.#atom.doc.features.rust[`flowNeedsShell${key}`] = true;
      }
    }
    if (this.#flowReqs.needsHttp) {
      this.#atom.doc.features.rust.flowNeedsHttp = true;
      const cliVersion = process.env.FNET_CLI_VERSION || '0.0.0';
      this.#atom.doc.features.rust.flowHttpUserAgentLiteral = toRustStringLiteral(`flownet/${cliVersion} (rust)`);
    }
    if (this.#flowReqs.needsSignals) {
      this.#atom.doc.features.rust.flowNeedsSignals = true;
    }
    if (this.#flowReqs.needsParallel) {
      this.#atom.doc.features.rust.flowNeedsParallel = true;
    }
    if (this.#flowReqs.needsUnorderedParallel && this.#atom.doc.features.rust.mcpEnabled) {
      this.#atom.doc.features.rust.flowNeedsUnorderedParallel = true;
    }
    if (this.#flowReqs.needsParallelCancel) {
      this.#atom.doc.features.rust.flowNeedsParallelCancel = true;
    }
    if (this.#flowReqs.needsSchedule) {
      this.#atom.doc.features.rust.flowNeedsSchedule = true;
    }
    if (this.#flowReqs.needsPromptStep) {
      this.#atom.doc.features.rust.flowNeedsPromptStep = true;
    }
    if (this.#flowReqs.needsReceiveAsk) {
      this.#atom.doc.features.rust.flowNeedsReceiveAsk = true;
    }
    if (this.#flowReqs.needsPromptSecret) {
      this.#atom.doc.features.rust.flowNeedsPromptSecret = true;
    }
    if (this.#referencedSrcModules.size > 0) {
      this.#atom.doc.features.rust.flowHasUserSrc = true;
    }
    await initDependenciesRust(this.#apiContext);
  }

  async #initWorkspaceDir() {
    await this.setProgress({ message: 'Initializing Rust flow workspace directory.' });

    const projectDir = this.#context.projectDir;
    const keep = ['.cache', 'node_modules', 'target', 'Cargo.lock', '.bin', '.dev', '.window'];
    if (this.#appSplit?.enabled === true) {
      keep.push('.page');
    }
    prepareWorkspace(projectDir, {
      keep,
      marker: {
        name: this.#context.workspaceName,
        kind: 'fnet',
        runtime: 'rust',
        projectRoot: this.#context.project.projectDir,
      },
      mkdir: [path.join('src', 'bin'), path.join('src', 'flows'), '.dev'],
    });
  }

  #initNunjucks() {
    this.#nodeNjEnv = createPartialEnv([this.#nodeTemplateDir, this.#flowTemplateDir]);
    this.#flowNjEnv = createPartialEnv(this.#flowTemplateDir);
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

    removeLegacyFlowBpmn(bpmnDir, path.resolve(baseDir, 'fnet'));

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
    const rendered = await renderPartialFile(
      templatePath,
      this.#flowNjEnv,
      buildRustTemplateContext(this.#atom),
      relPath
    );
    const outPath = path.resolve(this.#context.projectDir, outRelPath);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, rendered, 'utf8');
  }

  /**
   * Build the page side of a Rust flow project through the Bun builder inside
   * `.workspace/<workspace || runtime>/.page/` (#640 Commit 2, Points 3-8).
   */
  async #buildPageWithBun() {
    if (this.#appSplit?.enabled !== true) return null;

    const { default: BunFlowBuilder } = await import('../bun/flow-builder.js');
    const pageWorkspaceDir = path.join(this.#context.projectDir, '.page');
    const flowsAsWritten = this.#frontend.flowsAsWritten;
    const pageWorkflow = {};
    const rustPlayEnabled =
      this.#apiContext.hasPlayLists === true &&
      this.#atom.doc.features.play !== false &&
      this.#atom.doc.features.play?.enabled !== false;
    for (const key of rustPlayEnabled ? ['$meta', '$project', '$play'] : ['$meta', '$project']) {
      if (Object.hasOwn(this.#frontend.workflow || {}, key)) {
        pageWorkflow[key] = structuredClone(this.#frontend.workflow[key]);
      }
    }
    for (const name of this.#appSplit.pageFlows) {
      if (Object.hasOwn(flowsAsWritten, name)) {
        pageWorkflow[name] = structuredClone(flowsAsWritten[name]);
      }
    }

    // Point 6: keep Cargo crates out of the page's package.json.
    const rawDeps = this.#atom.doc.dependencies;
    const pageDeps = Array.isArray(rawDeps)
      ? rawDeps.filter((entry) => entry && typeof entry === 'object' && (entry.repo === 'npm' || entry.type === 'npm'))
      : [];

    // Point 8: never write `secrets:` into `.page`.
    const { secrets: _omitSecrets, content: _omitContent, ...baseDoc } = this.#atom.doc;
    const srcFeatures = this.#atom.doc.features || {};
    const pageFeatures = {
      runtime: { type: 'bun' },
      cli: false,
      bpmn: false,
      play: rustPlayEnabled ? { enabled: true } : false,
      host: false,
      dts: false,
      esm: false,
      cjs: false,
      app: srcFeatures.app && typeof srcFeatures.app === 'object'
        ? { ...structuredClone(srcFeatures.app), enabled: true }
        : { enabled: true },
    };
    for (const key of [
      'app_icon', 'css', 'sourcemap', 'react', 'react_version',
      'preact', 'print_form_mounts', 'dependency_auto', 'npm_install_flags',
      'symlinks', 'form', 'multiple', 'render',
    ]) {
      if (Object.hasOwn(srcFeatures, key)) {
        pageFeatures[key] = structuredClone(srcFeatures[key]);
      }
    }

    const rawCopyTargets = Array.isArray(srcFeatures.copy?.options?.targets)
      ? srcFeatures.copy.options.targets
      : (Array.isArray(srcFeatures.copy_options?.targets) ? srcFeatures.copy_options.targets : []);
    const copyOn = Boolean(srcFeatures.copy && srcFeatures.copy?.enabled !== false) || Boolean(srcFeatures.copy_options && !srcFeatures.copy);
    if (copyOn && rawCopyTargets.length > 0) {
      const { pageTargets, otherTargets } = splitCopyTargetsForApp(
        rawCopyTargets,
        srcFeatures.app?.dir || './dist/app/esm',
        { writtenSrcKey: WRITTEN_COPY_SRC }
      );
      this.#wsCopyTargets = otherTargets;
      if (pageTargets.length > 0) {
        pageFeatures.copy = {
          ...(srcFeatures.copy && typeof srcFeatures.copy === 'object' ? structuredClone(srcFeatures.copy) : {}),
          enabled: true,
          options: { targets: pageTargets },
        };
      }
    } else {
      this.#wsCopyTargets = [];
    }

    const pageAtom = {
      type: 'workflow',
      doc: {
        ...baseDoc,
        dependencies: pageDeps,
        features: pageFeatures,
        content: pageWorkflow,
      },
    };

    const exeExt = process.platform === 'win32' ? '.exe' : '';
    const rustBinName = srcFeatures.cli?.bin;
    const templateDir = resolveTemplatePath('./template/fnet/bun');
    const nodeTemplateDir = resolveTemplatePath('./template/fnode/bun');
    const pageContext = {
      ...this.#context,
      mode: this.#buildMode ? 'build' : 'file',
      protocol: 'src:',
      pageOnly: true,
      allowedApiFlows: this.#appSplit.apiFlows,
      ...(rustPlayEnabled ? {
        playRustRuntime: true,
        playProgramBinary: rustBinName ? `../.bin/${rustBinName}${exeExt}` : null,
      } : {}),
      templateDir,
      templateDirs: [templateDir, nodeTemplateDir],
      runtimeTemplateDir: templateDir,
      coreDir: resolveTemplatePath('./template/fnet/core'),
      projectDir: pageWorkspaceDir,
      projectSrcDir: this.#context.projectSrcDir,
      projectSrcDirSymlink: path.join(pageWorkspaceDir, 'src-core'),
      workspaceName: 'page',
      kind: 'fnet',
      project: {
        ...this.#context.project,
        runtime: { type: 'bun' },
        workflowAtom: pageAtom,
      },
    };

    const pageBuilder = new BunFlowBuilder(pageContext);
    await pageBuilder.init();
    await pageBuilder.build();

    this.#pageDir = path.resolve(pageWorkspaceDir, pageBuilder.appDir);
    return this.#pageDir;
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

      if (this.#appSplit?.enabled === true) {
        await this.#buildPageWithBun();
        this.#apiContext.context.pageDir = this.#pageDir;
      }

      await this.#writeBpmn(network);
      await this.#createProjectYaml();
      await createProjectReadme({
        ...this.#apiContext,
        context: {
          ...this.#apiContext.context,
          templateDir: this.#flowTemplateDir,
          templateDirs: [this.#flowTemplateDir],
        },
      });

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
      if (this.#flowReqs?.needsHttp) {
        await this.#renderFlowTemplate(path.join('src', 'http_client.rs.njk'), path.join('src', 'http_client.rs'));
      }
      if (this.#referencedSrcModules?.size > 0) {
        writeRustUserSrc(this.#context.projectSrcDir, this.#context.projectDir, this.#referencedSrcModules);
      }
      await this.#renderFlowTemplate(path.join('src', 'flow_core.rs.njk'), path.join('src', 'flow_core.rs'));

      const ps = resolvePrintSteps(this.#atom.doc.features?.print_steps);
      const rustFlags = rustViewFlags(
        this.#atom.doc.features.rust,
        this.#atom.doc.features?.mcp_project_resources
      );
      const { modRs, flowFiles } = await generateRustFlowsFromIR(this.#programIr, {
        printSteps: ps.enabled,
        printStepsTimestamp: ps.timestamp,
        srcModules: this.#referencedSrcModules,
        pathCrates: this.#pathCrates,
        secretsEnabled: Boolean(this.#atom.doc.features.rust.secretsEnabled),
        needsRedaction: rustFlags.needsRedaction,
        flowNeedsSignals: Boolean(this.#flowReqs?.needsSignals),
        flowNeedsParallel: Boolean(this.#flowReqs?.needsParallel),
        flowNeedsParallelCancel: Boolean(this.#flowReqs?.needsParallelCancel),
        flowNeedsCancel: Boolean(rustFlags.flowNeedsCancel),
        flowNeedsProcess: Boolean(this.#flowReqs?.needsProcess),
        a2aEnabled: Boolean(this.#atom.doc.features.rust.a2aEnabled),
        promptReplay: rustFlags.flowNeedsPromptReplay,
        warn: false,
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
        if (this.#atom.doc.features?.copy_enabled === true) {
          const targets = this.#wsCopyTargets !== null ? this.#wsCopyTargets : this.#atom.doc.features.copy_targets;
          if (targets.length > 0) {
            await copyTargets(targets, { cwd: this.#context.projectDir });
          }
        }
        if (this.#deployMode) {
          await this.deploy();
        }
      }
    }
  }

  async deploy() {
    await this.setProgress({ message: 'Deploying.' });
    if (this.#context.project?.devops) {
      const deploymentProject = this.#context.project.devops;
      try {
        await this.deployProject({ deploymentProject });
      } finally {
        if (deploymentProject.isDirty === true) {
          await deploymentProject.save();
        }
      }
    }
  }

  async deployProject({ deploymentProject }) {
    const { yamlDocument } = deploymentProject;
    if (deploymentProject.doc.targets && Array.isArray(deploymentProject.doc.targets)) {
      throw new Error('Deployment project targets are deprecated. Please update targets in the yaml file.');
    }
    const targetKeys = Object.keys(deploymentProject.doc || {});
    const yamlTargets = yamlDocument || {};
    assertTargetsCanRun(deploymentProject.doc, { runtime: 'rust', kind: 'flow' });
    if (!this.#resolvedTargetSecrets) {
      this.#resolvedTargetSecrets = await resolveAllTargetSecrets(deploymentProject.doc, {
        projectDir: this.#context.project?.projectDir || this.#context.projectDir,
        hostSecret: this.#context.secret,
      });
    }
    for (let i = 0; i < targetKeys.length; i++) {
      const targetName = targetKeys[i];
      const deploymentProjectTarget = deploymentProject.doc[targetName];
      deploymentProjectTarget.name = targetName;
      const yamlTarget = yamlTargets.get(targetName);
      const resolvedSecret = this.#resolvedTargetSecrets.get(targetName);
      await deployTo({ ...this.#apiContext, deploymentProject, deploymentProjectTarget, yamlTarget, resolvedSecret });
    }
  }

  async createNetwork() {
    return await this.#frontend.generateBpmn();
  }
}

export default RustFlowBuilder;
