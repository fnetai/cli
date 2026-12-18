
import initModules from '../common/init-modules.js';
import initCommonResolve from '../common/init-common-resolve.js';
import stepEnabled from '../common/step-enabled.js';
import { readStepItem, stepPath } from '../../common/report.js';

async function hits({ node }) {
  return node.definition.hasOwnProperty('for');
}

async function init({ node, initNode }) {

  node.type = "for";

  // The loop variable is written into the code as a JavaScript name. Without one the build used to
  // write `for await (const  of ...)` and fail later with an unrelated syntax error.
  const loopAs = node.definition.for?.as;
  if (typeof loopAs !== 'string' || !/^[\p{ID_Start}_$][\p{ID_Continue}$]*$/u.test(loopAs)) {
    const hint = node.definition.for && 'value' in node.definition.for ? ' (`value` is not a key of for)' : '';
    throw new Error(`For step ${stepPath(node)} requires 'as' with a name for the loop variable, such as 'as: item'${hint}`);
  }

  await initModules({ node, initNode, extra: false });

  node.block_child_auto_jump_to_parent = true;
  node.block_child_auto_jump_to_sibling = false;

  // No steps property
  if (!node.definition.for.hasOwnProperty('steps')) {
    // Extract reserved properties using destructuring
    const { as, in: inValue, ...child } = node.definition.for;
    if (Object.keys(child).length === 0)
      throw new Error(`For step ${stepPath(node)} has nothing to run: write its steps under for, next to in and as.`);
    // Create self object with only the reserved properties, preserving source key order
    const self = {};
    for (const key of Object.keys(node.definition.for)) {
      if ((key === 'as' || key === 'in') && node.definition.for[key] !== undefined) {
        self[key] = node.definition.for[key];
      }
    }

    node.definition.for = self;
    node.definition.for.steps = [
      {
        [`${node.name}_step`]: child
      }
    ];
  }

  if (!Array.isArray(node.definition.for.steps)) {
    node.definition.for.steps = [
      {
        [`${node.name}_step`]: node.definition.for.steps
      }
    ];
  }

  for (let i = 0; i < node.definition.for.steps.length; i++) {

    const temp = node.definition.for.steps[i];
    const item = readStepItem({ item: temp, where: stepPath(node) });
    if (!item) continue;
    const key = item.name;
    if (!stepEnabled(temp[key])) continue;

    const childNode = {
      name: key,
      childs: [],
      parent: node,
      definition: temp[key],
      index: node.childs.length,
      context: {}
    }

    node.childs.push(childNode);

    await initNode({ node: childNode });
  }

  node.resolve = resolve;
}

async function resolve({ node, resolveTypeCommon, resolveNextBlock, transformExpression }) {
  node.context.transform = node.context.transform || structuredClone(node.definition);
  const transform = node.context.transform;

  transform.for.in = await transformExpression(node.definition.for.in);

  await initCommonResolve({ node, transformExpression });

  await resolveTypeCommon({ node });

  resolveNextBlock({ node });
}

export default {
  hits,
  init,
  resolve
};