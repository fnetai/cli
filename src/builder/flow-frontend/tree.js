import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import fnetYaml from '@fnet/yaml';
import { treeLogger, isLogEnabled } from '../common/logger.js';
import rewriteOnError from '../block/common/onerror.js';
import { warn, stepPath, checkStepItem, describeValueShape } from '../common/report.js';
import { isApiTarget, API_TARGET_RE } from './app-split.js';

// The top-level keys of a flows file that describe the file; every other key is a flow.
export const RESERVED_FLOW_KEYS = ['$meta', '$play', '$project', '$features', '$input', '$output', '$commands'];

// The flows that are entries of the built package (see runtime backend entry-file assignment).
export const ENTRY_FLOWS = ['main', 'cli', 'app', 'api'];

export function checkMainFlow({ workflow, buildMode = false }) {
  if (workflow === null || typeof workflow !== 'object' || Array.isArray(workflow)) {
    throw new Error(`The flows file is empty or does not hold flows; it needs a 'main' flow with steps.`);
  }

  if (Reflect.has(workflow, 'main')) return;

  const flows = Object.keys(workflow).filter((name) => !RESERVED_FLOW_KEYS.includes(name));
  const has = flows.length > 0 ? ` It has: ${flows.join(', ')}.` : '';
  const message = `The flows file has no 'main' flow; main is required (cli and app are optional).${has}`;

  if (buildMode) throw new Error(message);
  warn(message);
}

/**
 * Checks the shape of a step and of the steps of its `steps` group.
 */
export function transformStep({ step, where }) {
  const stepName = Object.keys(step)[0];
  const definition = step[stepName];

  // 'onerror' becomes try/except in initNode, for every node of the tree: a step in a for
  // body or in a branch never passes through here.

  // Recursively check child steps if they exist.
  if (definition !== null && typeof definition === 'object' && Object.prototype.hasOwnProperty.call(definition, 'steps')) {
    const childSteps = definition.steps;
    const inner = `${where}/${stepName}`;
    if (!Array.isArray(childSteps)) throw new Error(`The steps of step ${inner} must be a list: start each step with "- ", but found ${describeValueShape(childSteps)}.`);
    definition.steps = childSteps
      .filter((item) => checkStepItem({ item, where: inner }))
      .map((childStep) => transformStep({ step: childStep, where: inner }));
  }

  return step;
}

/**
 * Checks the shape of the flows file before the tree is built: every flow holds a list of
 * steps, and no step is left empty by its indentation.
 */
export function transformWorkflow({ workflow }) {
  for (const [flowName, flow] of Object.entries(workflow)) {
    if (RESERVED_FLOW_KEYS.includes(flowName)) continue;

    if (flow === null || typeof flow !== 'object') {
      throw new Error(`Flow '${flowName}' must have keys under it, such as steps; check its indentation.`);
    }

    if (Array.isArray(flow) && !RESERVED_FLOW_KEYS.includes(flowName)) {
      warn(
        flowName === 'modules'
          ? `modules: at the top of the flows file is read as a flow named 'modules', and as a list it is built as an empty flow. Modules are defined in a step: a step with modules: under it.`
          : `flow '${flowName}' is a list, so it is built as an empty flow. Write its steps under "steps:".`
      );
    }

    const where = `/${flowName}`;

    // Ensure steps exist as an array.
    flow.steps = flow.steps || [];
    if (!Array.isArray(flow.steps)) throw new Error(`The steps of flow '${flowName}' must be a list: start each step with "- ", but found ${describeValueShape(flow.steps)}.`);

    flow.steps = flow.steps
      .filter((item) => checkStepItem({ item, where }))
      .map((step) => transformStep({ step, where }));
  }
}

function noActionMessage(node) {
  const keys = Object.keys(node.definition);
  const has = keys.length > 0 ? ` (it has: ${keys.join(', ')})` : '';
  let hint = '';
  if (keys.includes('try') !== keys.includes('except')) hint = ' try and except are written together in one step.';
  else if (keys.some((key) => ['print', 'assert', 'sleep', 'result', 'args'].includes(key))) {
    hint = ' print, assert, sleep, args and result are added to an action; they are not steps of their own.';
  }
  return `Step ${stepPath(node)} has no action${has}. Give it one, such as call, assign, steps, if, for or return.${hint}`;
}

function reportIgnoredKeys({ node, chosen, hits }) {
  const hasTry = Reflect.has(node.definition, 'try');
  const hasExcept = Reflect.has(node.definition, 'except');
  if (hasExcept && !hasTry) {
    warn(
      `step ${stepPath(node)} has 'except' without 'try': it is ignored. ` +
      `Write 'try' and 'except' together in one step, or use 'onerror' on this step.`
    );
  } else if (hasTry && !hasExcept) {
    warn(
      `step ${stepPath(node)} has 'try' without 'except': it is ignored. ` +
      `Write 'try' and 'except' together in one step, or use 'onerror' on this step.`
    );
  }

  if (chosen.wraps) return;
  if (chosen.alone) return;

  const ignored = hits.filter((entry) => entry !== chosen && (entry.action || entry.wraps) && !chosen.takes?.includes(entry.key));
  if (ignored.length > 0) {
    const keys = [chosen, ...ignored].map((entry) => entry.key).join(', ');
    const dropped = ignored.map((entry) => `'${entry.key}'`).join(', ');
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

export async function initNode({ node, blockTypes, blockBuilderContext }) {
  const api = { ...blockBuilderContext, node };

  node.workflow = node.parent.workflow || node;
  node.depth = node.parent.depth + 1;

  const isFlow = node.type === 'workflow' || node.type === 'subworkflow';

  if (!isFlow && (node.definition === null || typeof node.definition !== 'object' || Array.isArray(node.definition))) {
    throw new Error(`Step ${stepPath(node)} is empty or has no keys under it; check its indentation.`);
  }

  // The short form of try/except, before the block type is chosen
  if (!isFlow) {
    const onErrorIsString = typeof node.definition?.onerror === 'string';
    if (rewriteOnError(node.definition)) {
      node.context._rewroteOnError = onErrorIsString ? 'onerror-next' : 'onerror';
    }
  }

  const hits = [];
  for (const entry of blockTypes) {
    if (await entry.block.hits(api)) hits.push(entry);
  }

  const chosen = hits[0];
  if (!chosen) throw new Error(noActionMessage(node));

  if (!isFlow) reportIgnoredKeys({ node, chosen, hits });

  const blockType = chosen.type;
  await chosen.block.init(api);

  if (isLogEnabled('tree')) {
    const childInfo = node.childs?.length > 0 ? ` (${node.childs.length} childs)` : '';
    treeLogger.info(`[NODE] ${blockType}: ${node.name}${childInfo}`);
  }

  return true;
}

export async function initNodeTree({ workflow, atom, blockTypes, blockBuilderContext }) {
  const workflowKeys = Object.keys(workflow).filter((w) => !RESERVED_FLOW_KEYS.includes(w));

  if (isLogEnabled('tree')) treeLogger.info('[TREE] Creating root node');

  const root = {
    definition: workflow,
    name: undefined,
    type: 'root',
    parent: undefined,
    childs: [],
    block_child_auto_jump_to_parent: true,
    block_child_auto_jump_to_sibling: true,
    index: 0,
    depth: 0,
    context: {
      libs: [],
      atom,
    },
  };

  workflowKeys.forEach((key, index) => {
    if (isLogEnabled('tree')) treeLogger.info(`[TREE] Creating ${key === 'main' ? 'workflow' : 'subworkflow'}: ${key}`);

    const node = {
      name: key,
      type: key === 'main' ? 'workflow' : 'subworkflow',
      enabled: true,
      childs: [],
      parent: root,
      definition: workflow[key],
      index,
      depth: root.depth + 1,
      context: {},
      block_child_auto_jump_to_parent: true,
    };

    root.childs.push(node);
  });

  for (let i = 0; i < root.childs.length; i++) {
    const node = root.childs[i];
    if (isLogEnabled('tree')) treeLogger.info(`[INIT] node: ${node.name}`);
    if (node.definition.enabled === false) {
      root.childs.splice(i, 1);
      i--;
      continue;
    } else {
      await initNode({ node, blockTypes, blockBuilderContext });
    }
  }

  if (isLogEnabled('tree')) treeLogger.info(`[TREE] Root node tree created (${root.childs.length} flows)`);

  return root;
}

/**
 * Deterministic UUID-formatted step/flow id derived from project name and codeKey (fnetai/cli#150).
 */
export function typeIdOf({ atomName = '', codeKey, typeIdsMet }) {
  const met = typeIdsMet.get(codeKey) || 0;
  typeIdsMet.set(codeKey, met + 1);
  const hex = createHash('sha256').update(`${atomName}\n${codeKey}${met ? `\n${met}` : ''}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export async function initNodeIndex({ node, index, atomName, typeIdsMet }) {
  const indexKey = path.posix.join(node.parent.indexKey, node.name);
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
  node.typeId = typeIdOf({ atomName, codeKey: node.codeKey, typeIdsMet });

  for await (const child of node.childs) {
    await initNodeIndex({ node: child, index, atomName, typeIdsMet });
  }
}

export async function initNodeTreeIndex({ root, atomName, typeIdsMet }) {
  const index = {};
  typeIdsMet.clear();

  root.indexKey = '/';
  for await (const child of root.childs) {
    await initNodeIndex({ node: child, index, atomName, typeIdsMet });
  }

  root.context.index = index;

  return index;
}

export async function findNodeCallTarget({ refNode, curNode }) {
  if (!curNode) return;
  // With from: or import:, call: names an export or method of that module, never a subworkflow.
  // Match callName/targetLib truthiness so an empty `from:` (null) or `import: ''` still calls the flow.
  const { from, import: imported } = refNode.definition;
  if (from || imported) return;

  const callName = refNode.definition.call;
  const found = curNode.childs.find((w) => w.name === callName && w.type === 'subworkflow');

  if (found) return found;
  return await findNodeCallTarget({ refNode, curNode: curNode.parent });
}

export async function initNodeCalls({ root }) {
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

export async function addFlowsFromSrc({
  root,
  workflow,
  protocol,
  projectSrcDir,
  tags,
  srcFlowsNotRun,
  flowsAsWritten,
  blockTypes,
  blockBuilderContext,
  atomName,
  typeIdsMet,
  srcFileConflict,
  extraFlowNames = [],
  skipApiSrcLookup = false,
  runtime = 'bun',
}) {
  if (protocol !== 'src:') return;

  const srcDir = projectSrcDir;
  if (!srcDir || !fs.existsSync(srcDir)) return;

  const calls = root.context.calls;
  const queue = [
    ...calls.map((node) => ({ node })),
    ...extraFlowNames.map((name) => ({ explicitName: name })),
  ];
  const lookedPlain = new Set();
  const lookedApi = new Set();

  // queue grows while flows are added
  for (let i = 0; i < queue.length; i++) {
    const item = queue[i];
    let name;
    let isApi = false;
    let fromNode = item.node;

    if (item.explicitName) {
      name = item.explicitName;
      isApi = true;
    } else {
      const { call: rawCall } = item.node.definition;
      if (item.node.type !== 'call' || typeof rawCall !== 'string') continue;
      if (Reflect.has(item.node.definition, 'from') || Reflect.has(item.node.definition, 'import')) continue;
      if (isApiTarget(rawCall)) {
        if (skipApiSrcLookup) continue;
        const target = rawCall.slice(4);
        if (!API_TARGET_RE.test(target)) continue;
        name = target;
        isApi = true;
      } else {
        if (!/^[\w.-]+$/.test(rawCall)) continue;
        name = rawCall;
      }
    }

    const fileOf = () => [`${name}.yml`, `${name}.yaml`].map((w) => path.resolve(srcDir, w)).find((w) => fs.existsSync(w));

    if (ENTRY_FLOWS.includes(name)) {
      const entryFile = name !== 'main' && fileOf();
      if (entryFile) {
        srcFlowsNotRun.set(
          name,
          `src/${path.basename(entryFile)} is not run: '${name}' is the name of an entry of the package ` +
          `(${ENTRY_FLOWS.join(', ')}). Give the file another name.`
        );
      }
      continue;
    }

    if (Reflect.has(workflow, name)) continue;
    if (!isApi && fromNode && await findNodeCallTarget({ refNode: fromNode, curNode: fromNode.parent })) continue;

    const lookedSet = isApi ? lookedApi : lookedPlain;
    if (lookedSet.has(name)) continue;
    lookedSet.add(name);

    const file = fileOf();
    if (!file) continue;

    const shown = path.join('src', path.basename(file));
    const isFlowOf = (w) => w !== null && typeof w === 'object' && Array.isArray(w.steps);

    // When an api:<name> target exists as src/<name>.yml AND a program-runtime
    // function file (src/<name>.js on Bun, src/<name>.rs on Rust) also exists, refuse naming
    // both files instead of hiding the API flow or changing plain `call: <name>` semantics.
    if (isApi) {
      const fnExt = runtime === 'rust' ? '.rs' : '.js';
      const fnFile = path.resolve(srcDir, `${name}${fnExt}`);
      if (fs.existsSync(fnFile)) {
        throw new Error(
          `One name, two things: 'api:${name}' points to ${shown}, which collides with src/${name}${fnExt}. ` +
          `Rename one of them so 'call: api:${name}' and plain 'call: ${name}' do not share a name.`
        );
      }
    }

    if (typeof srcFileConflict === 'function') {
      const handled = await srcFileConflict({ name, projectSrcDir: srcDir, file, shown, tags, isFlowOf, node: fromNode, isApi });
      if (handled) continue;
    }

    let flow;
    try {
      flow = (await fnetYaml({ file, tags })).parsed;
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

    if (flow.enabled === false) {
      srcFlowsNotRun.set(name, `The flow in ${shown} has enabled: false, so it is not built and cannot be called.`);
      continue;
    }

    workflow[name] = flow;
    flowsAsWritten[name] = structuredClone(flow);
    transformWorkflow({ workflow: { [name]: flow } });

    const flowNode = {
      name,
      type: 'subworkflow',
      enabled: true,
      childs: [],
      parent: root,
      definition: flow,
      index: root.childs.reduce((last, w) => Math.max(last, w.index), -1) + 1,
      depth: root.depth + 1,
      context: { fromSrc: shown },
      block_child_auto_jump_to_parent: true,
    };
    root.childs.push(flowNode);

    await initNode({ node: flowNode, blockTypes, blockBuilderContext });
    await initNodeIndex({ node: flowNode, index: root.context.index, atomName, typeIdsMet });

    const collect = (w) => {
      if (w.type === 'call' || w.type === 'new') {
        calls.push(w);
        queue.push({ node: w });
      }
      w.childs.forEach(collect);
    };
    collect(flowNode);
  }
}

export async function initNodeCallLibs({ root }) {
  const libs = [];
  const calls = root.context.calls;

  for await (const node of calls) {
    const callName = node.definition.from || node.definition.import || node.definition.call;

    const targetNode =
      await findNodeCallTarget({ refNode: node, curNode: node.parent }) ||
      {
        name: callName,
        type: 'atom',
        definition: node.definition,
      };

    const foundTargetNode = libs.find((w) => w.name === targetNode.name && w.type === targetNode.type);
    if (!foundTargetNode) libs.push(targetNode);

    node.target = foundTargetNode || targetNode;
  }

  root.context.callLibs = libs;
  root.context.libs = [...root.context.libs, ...libs];
  return libs;
}

export async function initNodeForms({ root }) {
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

export async function initNodeFormLibs({ root }) {
  const libs = [];
  const forms = root.context.forms;

  for await (const node of forms) {
    const formName = node.definition.from || node.definition.import || node.definition.form;

    const targetNode = {
      name: formName,
      type: 'atom',
    };

    const foundTargetNode = libs.find((w) => w.name === targetNode.name && w.type === targetNode.type);
    if (!foundTargetNode) libs.push(targetNode);

    node.target = foundTargetNode || targetNode;
  }

  root.context.formLibs = libs;
  root.context.libs = [...root.context.libs, ...libs];

  return libs;
}
