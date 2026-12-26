import initCommonResolve from '../common/init-common-resolve.js';
import stepEnabled from '../common/step-enabled.js';
import hasEndModifiers from '../common/end-modifiers.js';
import { describeValueShape, readStepItem, stepPath } from '../../common/report.js';

async function hits({ node }) {
  return node.definition.hasOwnProperty('steps');
}

async function init({ node, initNode }) {
  if (!node.type) node.type = 'steps';

  // The group has modifiers of its own: they run when its steps are done.
  // (A flow is built here too; its own keys are not modifiers of a step.)
  node.hasEndModifiers = node.type === 'steps' && hasEndModifiers(node.definition);

  const raw = node.definition.steps;
  if (raw && !Array.isArray(raw)) {
    throw new Error(
      `steps: in step ${stepPath(node)} must be a list of steps (start each step with "- "), but found ${describeValueShape(raw)}.`
    );
  }
  const steps = raw || [];
  
  for await (const step of steps) {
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
      context: {
      }
    }

    node.childs.push(childNode);

    await initNode({ node: childNode });
  }

  node.resolve = resolve;
}

async function resolve({ node, transformExpression, resolveTypeCommon }) {
  node.context.next = node.childs[0];

  node.context.transform = node.context.transform || structuredClone(node.definition);

  await initCommonResolve({ node, transformExpression });

  // print, sleep and assert are expressions here too, as on every other step.
  await resolveTypeCommon({ node });

  // resolveNextBlock({ node });
}

export default {
  hits,
  init,
  resolve
};