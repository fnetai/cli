import fnetYaml from '@fnet/yaml';
import initFeatures from '../api/init-features/index.js';
import { playListsOf } from '../api/create-play/index.js';
import { readProjectResources } from '../api/project-resources/index.js';
import { checkSecretReads, checkPlaySecrets } from '../common/secrets.js';
import resolveNextBlock from '../block-api/resolve-next-block/index.js';
import fnetBpmnFromFlow, { generateBpmnModelsPerFlow } from '../bpmn/index.js';
import { createBlockRegistry } from './block-registry.js';
import {
  RESERVED_FLOW_KEYS,
  ENTRY_FLOWS,
  EMPTY_FUNCTION,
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
  initHost,
  initFeaturesFromNodes,
  initEntryFiles,
  initTools,
  initResources,
  initCompleters,
  initChanges,
  initPromptTemplates,
  checkResourceRuntime,
  checkToolSchemas,
  initSkills,
} from './triggers.js';

export {
  RESERVED_FLOW_KEYS,
  ENTRY_FLOWS,
  EMPTY_FUNCTION,
  createBlockRegistry,
};

/**
 * Runtime-independent flow compiler front-end (Phase 8a.1).
 *
 * Parses flows, builds and indexes the step tree, discovers calls/forms/receives/triggers,
 * and validates project features and schemas without depending on any runtime's code emitter
 * or templates.
 *
 * Note (Phase 8a.1): `compile()` stops before control-flow (`next`) and expression resolution,
 * which remain in the runtime builder (`resolveNodeTree`) until Phase 8a.2 moves resolution
 * into the front-end. Full BPMN generation with sequence flows therefore runs via the builder
 * after `resolveNodeTree()` in 8a.1; standalone resolved `next` links and standalone BPMN
 * arrive with Phase 8a.2.
 */
export class FlowFrontend {
  #context;
  #atom;
  #workflow;
  #flowsAsWritten = {};
  #root;
  #typeIdsMet = new Map();
  #srcFlowsNotRun = new Map();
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
      ...(blockBuilderContext || {}),
    };
  }

  get atom() { return this.#atom; }
  get workflow() { return this.#workflow; }
  get flowsAsWritten() { return this.#flowsAsWritten; }
  get root() { return this.#root; }
  get srcFlowsNotRun() { return this.#srcFlowsNotRun; }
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

  async compile({ apiContext, buildMode = false, protocol } = {}) {
    const effectiveApiContext = apiContext || {
      packageDependencies: [],
      packageDevDependencies: [],
      setProgress: async () => {},
      context: this.#context,
    };
    const project = effectiveApiContext.context.project;
    const effectiveProtocol = protocol ?? this.#context.protocol;

    await this.initWorkflow({ apiContext: effectiveApiContext });

    // The play lists of the flows file ($play): with any, the build writes the player.
    // (features: play: false in the project file leaves the player out.)
    const playLists = playListsOf(this.#workflow);
    effectiveApiContext.playLists = playLists;
    if (
      Object.keys(playLists).length > 0 &&
      this.#atom.doc.features.play !== false &&
      this.#atom.doc.features.play?.enabled !== false
    ) {
      this.#atom.doc.features.play = { ...(this.#atom.doc.features.play || {}), enabled: true };
    }

    checkMainFlow({ workflow: this.#workflow, buildMode });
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
    });
    await initNodeCallLibs({ root });

    await initNodeForms({ root });
    await initNodeFormLibs({ root });
    initReceives({ root, flowsAsWritten: this.#flowsAsWritten, atom: this.#atom });

    await initEntryFiles({ root, features: this.#atom.doc.features });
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
    initSkills({ root, features: this.#atom.doc.features, runtime: project.runtime.type });
    await initFeaturesFromNodes({ childs: root.childs, features: this.#atom.doc.features });

    await initFeatures(effectiveApiContext);
    checkSecretReads({ flows: this.#flowsAsWritten, names: this.#atom.doc.features.secret_names });
    checkPlaySecrets({ lists: effectiveApiContext.playLists, names: this.#atom.doc.features.secret_names });
    const hostFlows = initHost({ root, features: this.#atom.doc.features, apiContext: effectiveApiContext });
    checkToolSchemas({ features: this.#atom.doc.features });
    checkResourceRuntime({ features: this.#atom.doc.features, runtime: project.runtime.type });

    this.#root = root;

    return {
      atom: this.#atom,
      workflow: this.#workflow,
      flowsAsWritten: this.#flowsAsWritten,
      srcFlowsNotRun: this.#srcFlowsNotRun,
      root: this.#root,
      playLists,
      hostFlows,
    };
  }

  /**
   * Generate BPMN 2.0 XML from the front-end graph.
   * Note (Phase 8a.1): full sequence flows require `next` pointers populated by the builder's
   * `resolveNodeTree()` pass; standalone resolution arrives in Phase 8a.2.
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
   * Produce a cycle-free, JSON-serialisable view of the compiled flow tree using
   * indexKey references instead of object pointers.
   * Note (Phase 8a.1): control-flow `next` links are resolved in Phase 8a.2 (`buildIR()`).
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
