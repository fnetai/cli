import fs from 'node:fs';
import path from 'node:path';
import fnetYaml from '@fnet/yaml';
import fnetParseNodeUrl from '@fnet/parse-node-url';
import { playListsOf } from '../api/create-play/index.js';
import { readProjectResources } from '../api/project-resources/index.js';
import { initSecrets, checkSecretReads, checkPlaySecrets } from '../common/secrets.js';
import { warnExtraKeys, warnPlainBackslashKey } from '../common/report.js';
import { parseBinTarget } from '../common/call-bin.js';
import resolveNextBlock from '../block-api/resolve-next-block/index.js';
import fnetBpmnFromFlow, { generateBpmnModelsPerFlow } from '../bpmn/index.js';
import { createBlockRegistry } from './block-registry.js';
import { parseExprIR, isExprIR, substituteMarkers } from './expr-ir.js';
import { buildFlowProgramIR } from './ir.js';
import { normalizeCliApp, splitAppGraph, isApiTarget, parseApiTarget } from './app-split.js';
import {
  RESERVED_FLOW_KEYS,
  ENTRY_FLOWS,
  checkMainFlow,
  transformWorkflow,
  initNodeTree,
  initNode,
  initNodeTreeIndex,
  initNodeCalls,
  addFlowsFromSrc,
  initNodeCallLibs,
  initNodeForms,
  initNodeFormLibs,
} from './tree.js';
import {
  initReceives,
  initFeaturesFromNodes,
  initTools,
  initResources,
  initCompleters,
  initChanges,
  initPromptTemplates,
  initSkills,
} from './triggers.js';

export {
  RESERVED_FLOW_KEYS,
  ENTRY_FLOWS,
  createBlockRegistry,
  parseExprIR,
  isExprIR,
  substituteMarkers,
  buildFlowProgramIR,
  normalizeCliApp,
  splitAppGraph,
  isApiTarget,
  parseApiTarget,
};

/**
 * Runtime-independent flow compiler front-end (Phase 8a).
 *
 * Parses flows, builds and indexes the step tree, discovers calls/forms/receives/triggers,
 * resolves control-flow links and ExprIR payloads, emits JSON-serialisable FlowProgramIR,
 * and drives BPMN diagram generation without depending on any runtime's bundler, templates,
 * entry file names, or code emitter.
 */
export class FlowFrontend {
  #context;
  #atom;
  #workflow;
  #flowsAsWritten = {};
  #root;
  #typeIdsMet = new Map();
  #srcFlowsNotRun = new Map();
  #appSplit = null;
  #blockTypes;
  #npmBlocks;
  #blockBuilderContext;

  constructor(context, { blockBuilderContext } = {}) {
    this.#context = context;
    const { npmBlocks, blockTypes } = createBlockRegistry();
    this.#npmBlocks = npmBlocks;
    this.#blockTypes = blockTypes;

    this.#blockBuilderContext = {
      initNode: ({ node }) => initNode({
        node,
        blockTypes: this.#blockTypes,
        blockBuilderContext: this.#blockBuilderContext,
      }),
      cloneDeep: structuredClone,
      resolveNextBlock,
      resolveTypeCommon: this.resolveTypeCommon.bind(this),
      transformExpression: async (value) => parseExprIR(value),
      transformValue: async (value) => parseExprIR(value),
      ...(blockBuilderContext || {}),
    };
  }

  get atom() { return this.#atom; }
  get workflow() { return this.#workflow; }
  get flowsAsWritten() { return this.#flowsAsWritten; }
  get root() { return this.#root; }
  get srcFlowsNotRun() { return this.#srcFlowsNotRun; }
  get appSplit() { return this.#appSplit; }
  get blockTypes() { return this.#blockTypes; }
  get blockBuilderContext() { return this.#blockBuilderContext; }

  async initWorkflow({ apiContext } = {}) {
    this.#atom = this.#context.project?.workflowAtom;
    if (!this.#atom) {
      throw new Error(this.#context.projectError || 'No project here: fnet.yml file not found in current directory.');
    }

    this.#workflow = typeof this.#atom.doc.content === 'string'
      ? (await fnetYaml({ content: this.#atom.doc.content, tags: this.#context.tags })).parsed
      : this.#atom.doc.content;

    let bundleName = this.#atom.doc.bundleName;
    bundleName = bundleName || (this.#atom.doc.name || '').toUpperCase().replace(/[^A-Z0-9]/g, '_');
    this.#atom.doc.bundleName = bundleName;
    this.#atom.type = this.#atom.type || 'workflow';

    if (apiContext) apiContext.atom = this.#atom;

    this.#atom.doc.features = this.#atom.doc.features || {};
    return { atom: this.#atom, workflow: this.#workflow };
  }

  async compile({ apiContext, buildMode = false, protocol, srcFileConflict, onBeforeTriggers, onAfterTriggers, validateSecrets = true, allowedApiFlows = null, skipMainCheck = false } = {}) {
    const effectiveApiContext = apiContext || {
      packageDependencies: [],
      packageDevDependencies: [],
      setProgress: async () => {},
      context: this.#context,
    };
    const project = effectiveApiContext.context.project;
    const effectiveProtocol = protocol ?? this.#context.protocol;

    await this.initWorkflow({ apiContext: effectiveApiContext });

    // The play lists of the flows file ($play): with any, the Bun build writes the player.
    // On Rust, keep what the user wrote in features.play untouched so $play only prints a note
    // while explicit features.play: true refuses the build.
    const playLists = playListsOf(this.#workflow);
    const rawPlay = this.#atom.doc.features.play;
    const explicitPlay = rawPlay === true || rawPlay?.enabled === true;
    effectiveApiContext.playLists = playLists;
    effectiveApiContext.hasPlayLists = Object.keys(playLists).length > 0;
    effectiveApiContext.explicitPlay = explicitPlay;
    if (
      project?.runtime?.type !== 'rust' &&
      Object.keys(playLists).length > 0 &&
      rawPlay !== false &&
      rawPlay?.enabled !== false
    ) {
      this.#atom.doc.features.play = { ...(rawPlay || {}), enabled: true };
    }

    if (!skipMainCheck) {
      checkMainFlow({ workflow: this.#workflow, buildMode });
    }
    normalizeCliApp(this.#atom.doc.features);
    this.#flowsAsWritten = Object.fromEntries(
      Object.entries(this.#workflow || {})
        .filter(([key, flow]) => !key.startsWith('$') && !(flow && typeof flow === 'object' && flow.enabled === false))
        .map(([key, flow]) => [key, structuredClone(flow)])
    );
    transformWorkflow({ workflow: this.#workflow });

    const root = await initNodeTree({
      workflow: this.#workflow,
      atom: this.#atom,
      blockTypes: this.#blockTypes,
      blockBuilderContext: this.#blockBuilderContext,
    });
    const atomName = this.#atom?.doc?.name ?? '';
    await initNodeTreeIndex({ root, atomName, typeIdsMet: this.#typeIdsMet });

    await initNodeCalls({ root });
    await addFlowsFromSrc({
      root,
      workflow: this.#workflow,
      protocol: effectiveProtocol,
      projectSrcDir: this.#context.projectSrcDir,
      tags: this.#context.tags,
      srcFlowsNotRun: this.#srcFlowsNotRun,
      flowsAsWritten: this.#flowsAsWritten,
      blockTypes: this.#blockTypes,
      blockBuilderContext: this.#blockBuilderContext,
      atomName,
      typeIdsMet: this.#typeIdsMet,
      srcFileConflict,
      extraFlowNames: allowedApiFlows ? [] : (this.#atom.doc.features?.cli?.app?.flows || []),
      skipApiSrcLookup: Array.isArray(allowedApiFlows),
      runtime: project?.runtime?.type || 'bun',
    });
    await initNodeCallLibs({ root });

    await initNodeForms({ root });
    await initNodeFormLibs({ root });
    initReceives({ root, flowsAsWritten: this.#flowsAsWritten, atom: this.#atom });

    if (typeof onBeforeTriggers === 'function') {
      await onBeforeTriggers({ root, features: this.#atom.doc.features });
    }
    initTools({ root, features: this.#atom.doc.features });
    initResources({ root, features: this.#atom.doc.features });
    readProjectResources({
      features: this.#atom.doc.features,
      name: this.#atom.doc.name,
      kind: 'flow',
      taken: this.#atom.doc.features.mcp_resources || [],
    });
    initPromptTemplates({ root, features: this.#atom.doc.features });
    initCompleters({ root, features: this.#atom.doc.features });
    initChanges({ root, features: this.#atom.doc.features });
    initSkills({ root, features: this.#atom.doc.features });
    if (typeof onAfterTriggers === 'function') {
      await onAfterTriggers({ root, features: this.#atom.doc.features });
    }
    await initFeaturesFromNodes({ childs: root.childs, features: this.#atom.doc.features });

    const projectRootDir = project?.projectDir || this.#context.projectDir;
    const hasAppEntry = Boolean(
      projectRootDir &&
      ['index.tsx', 'index.ts', 'index.jsx', 'index.js'].some((f) => fs.existsSync(path.resolve(projectRootDir, 'app', f)))
    );
    this.#appSplit = splitAppGraph({
      root,
      workflow: this.#workflow,
      features: this.#atom.doc.features,
      runtime: project?.runtime?.type || 'bun',
      allowedApiFlows,
      srcFlowsNotRun: this.#srcFlowsNotRun,
      hasAppEntry,
    });

    if (validateSecrets) {
      initSecrets({ atom: this.#atom, runtime: project?.runtime?.type });
      checkSecretReads({ flows: this.#flowsAsWritten, names: this.#atom.doc.features.secret_names });
      checkPlaySecrets({ lists: effectiveApiContext.playLists, names: this.#atom.doc.features.secret_names });
    }

    this.#root = root;

    return {
      atom: this.#atom,
      workflow: this.#workflow,
      flowsAsWritten: this.#flowsAsWritten,
      srcFlowsNotRun: this.#srcFlowsNotRun,
      root: this.#root,
      playLists,
      appSplit: this.#appSplit,
    };
  }

  /**
   * Resolve all flows and steps into ExprIR payloads and control-flow links (runtime-independent).
   */
  async resolve() {
    if (!this.#root) {
      throw new Error('FlowFrontend.compile() must be called before resolve().');
    }

    // When resolve() is called standalone (without a runtime's package/atom resolver),
    // populate minimal protocol metadata on unresolved atom libs so `use:`, `bin:`, `src:`,
    // `npm:`, and `node:` steps resolve identically to a full build.
    const defaultProtocol = this.#context.protocol || 'src:';
    for (const lib of this.#root.context?.libs || []) {
      if (lib.type !== 'atom' || lib.atom) continue;
      const parsedUrl = fnetParseNodeUrl({ url: lib.name });
      if (!parsedUrl) continue;
      const protocol = parsedUrl.protocol || defaultProtocol;
      if (protocol === 'use:') {
        lib.atom = { name: parsedUrl.pathname, doc: { type: 'function', dependencies: [] }, protocol };
      } else if (protocol === 'bin:') {
        lib.atom = { name: parseBinTarget(lib.name), doc: { type: 'workflow.bin', dependencies: [] }, protocol };
      } else if (protocol === 'api:') {
        lib.atom = { name: parseApiTarget(lib.name), doc: { type: 'workflow.api', dependencies: [] }, protocol };
      } else {
        lib.atom = { name: parsedUrl.pathname, doc: { type: 'workflow.lib', dependencies: [] }, protocol };
      }
    }

    for await (const node of this.#root.childs) {
      await this.resolveTypeWorkflow({ node });
    }
    return this.#root;
  }

  async resolveTypeWorkflow({ node }) {
    node.context.transform = node.context.transform || structuredClone(node.definition);
    const transform = node.context.transform;
    for (let i = 0; i < transform.params?.length; i++) {
      const param = transform.params[i];
      if (typeof param === 'string') {
        warnPlainBackslashKey({ key: param, where: `Flow '${node.name}'` });
        transform.params[i] = { key: param, hasDefault: false };
      } else {
        if (Object.keys(param).length === 0) {
          transform.params.splice(i, 1);
          i--;
          continue;
        }
        warnExtraKeys({ item: param, what: 'a params item', where: `flow '${node.name}'`, advice: 'Write one param per item.' });
        const paramKey = Object.keys(param)[0];
        warnPlainBackslashKey({ key: paramKey, where: `Flow '${node.name}'` });
        transform.params[i] = { key: paramKey, hasDefault: true, default: param[paramKey], type: typeof param[paramKey] };
      }
    }

    node.context.next = node.childs[0];

    for await (const child of node.childs) {
      await this.resolveType({ node: child });
    }
  }

  async resolveType({ node }) {
    const api = { ...this.#blockBuilderContext, node };

    if (typeof node.resolve === 'function') await node.resolve(api);

    for await (const child of node.childs) {
      await this.resolveType({ node: child });
    }
  }

  async resolveTypeCommon({ node }) {
    const transform = node.context.transform;
    const lower = this.#blockBuilderContext.transformExpression;

    if (Object.prototype.hasOwnProperty.call(transform, 'page')) {
      transform.page = await lower(transform.page);
    }
    if (Object.prototype.hasOwnProperty.call(transform, 'print')) {
      transform.print = await lower(transform.print);
    }
    if (Object.prototype.hasOwnProperty.call(transform, 'sleep')) {
      transform.sleep = await lower(transform.sleep);
    }
    if (Object.prototype.hasOwnProperty.call(transform, 'assert')) {
      transform.assert = await lower(transform.assert);
    }
  }

  /**
   * Build the full JSON-serialisable FlowProgramIR (version 1) after resolve().
   */
  buildIR({ runtime } = {}) {
    if (!this.#root) {
      throw new Error('FlowFrontend.compile() must be called before buildIR().');
    }
    return buildFlowProgramIR({
      root: this.#root,
      atom: this.#atom,
      runtime: runtime ?? this.#context.project?.runtime?.type,
      appSplit: this.#appSplit,
    });
  }

  /**
   * Generate BPMN 2.0 XML from the compiled front-end graph.
   */
  async generateBpmn({ perFlow = false } = {}) {
    if (!this.#root) {
      throw new Error('FlowFrontend.compile() must be called before generateBpmn().');
    }
    if (perFlow) {
      return await generateBpmnModelsPerFlow({ frontend: this });
    }
    return await fnetBpmnFromFlow({ frontend: this });
  }

  /**
   * Produce a cycle-free, JSON-serialisable view of the compiled flow graph using
   * indexKey references instead of object pointers.
   */
  toSerializableGraph() {
    if (!this.#root) return null;
    const serializeNode = (node) => ({
      name: node.name,
      kind: node.type,
      indexKey: node.indexKey,
      pathKey: node.pathKey,
      codeKey: node.codeKey,
      typeId: node.typeId,
      ...(node.module ? { module: true } : {}),
      ...(node.context?._rewroteOnError ? { sugar: node.context._rewroteOnError } : {}),
      next: node.context?.next?.indexKey ?? null,
      children: (node.childs || []).filter((c) => !c.virtual).map((c) => c.indexKey),
    });

    const nodes = {};
    for (const [key, node] of Object.entries(this.#root.context?.index || {})) {
      if (node.virtual) continue;
      nodes[key] = serializeNode(node);
    }

    return {
      project: {
        name: this.#atom?.doc?.name ?? null,
        bundleName: this.#atom?.doc?.bundleName ?? null,
      },
      flows: (this.#root.childs || []).map((f) => f.indexKey),
      nodes,
    };
  }
}

export default FlowFrontend;
