import cloneDeep from 'lodash.clonedeep';
import initCommonResolve from '../common/init-common-resolve.js';
import stepEnabled from '../common/step-enabled.js';
import hasEndModifiers from '../common/end-modifiers.js';
import { readStepItem, stepPath } from '../../common/report.js';

async function hits({ node }) {
  return node.definition.hasOwnProperty('steps');
}

async function init({ node, initNode }) {
  if (!node.type) node.type = 'steps';

  // The group has modifiers of its own: they run when its steps are done.
  // (A flow is built here too; its own keys are not modifiers of a step.)
  node.hasEndModifiers = node.type === 'steps' && hasEndModifiers(node.definition);

  const steps = node.definition.steps || [];
  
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

  node.context.transform = node.context.transform || cloneDeep(node.definition);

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