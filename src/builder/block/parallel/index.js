import initCommonResolve from '../common/init-common-resolve.js';
import stepEnabled from '../common/step-enabled.js';
import { readStepItem, stepPath } from '../../common/report.js';

async function hits({ node }) {
  return node.definition.hasOwnProperty('parallel');
}

async function init({ node, initNode }) {
  node.type = 'parallel';

  // Parallel children should not auto-jump to siblings or parent
  // They execute concurrently and independently
  node.block_child_auto_jump_to_parent = true; 
  node.block_child_auto_jump_to_sibling = true;

  const parallel = node.definition.parallel || [];

  for await (const step of parallel) {
    const item = readStepItem({ item: step, where: stepPath(node) });
    if (!item) continue;
    const key = item.name;
    if (!stepEnabled(step[key])) continue;
    const childNode = {
      name: key,
      childs: [],
      parent: node,
      definition: step[key],
      index: node.childs.length,
      context: {}
    }

    node.childs.push(childNode);

    await initNode({ node: childNode });
  }

  node.resolve = resolve;
}

async function resolve({ node, transformExpression, resolveNextBlock, resolveTypeCommon }) {
  // Parallel steps don't have a single "next" child
  // They all execute concurrently

  node.context.transform = node.context.transform || structuredClone(node.definition);
  node.context.transform.strategy = node.context.transform.strategy || 'all';

  if (Object.prototype.hasOwnProperty.call(node.definition, 'unordered')) {
    if (typeof node.definition.unordered !== 'boolean') {
      throw new Error(
        `Parallel step ${stepPath(node)} has invalid unordered value ${JSON.stringify(node.definition.unordered)}; expected true or false.`
      );
    }
    node.context.transform.unordered = node.definition.unordered;
  }

  if (node.childs.length > 0) {
    const atom = node.workflow?.parent?.context?.atom;
    if (atom?.doc) {
      atom.doc.features = atom.doc.features || {};
      atom.doc.features.parallel_enabled = true;
    }
  }

  await initCommonResolve({ node, transformExpression });

  // print, sleep and assert are expressions here too, as on every other step.
  await resolveTypeCommon({ node });

  // Resolve next block after parallel execution completes
  resolveNextBlock({ node });
}

export default {
  hits,
  init,
  resolve
};