import initModules from '../common/init-modules.js';
import initCommonResolve from '../common/init-common-resolve.js';
import hasEndModifiers from '../common/end-modifiers.js';
import { stepPath } from '../../common/report.js';

async function hits({ node }) {
  return node.definition.hasOwnProperty('try') && node.definition.hasOwnProperty('except');
}

async function init({ node, initNode }) {
  node.type = "tryexcept";

  // The step has modifiers of its own: they run after try, or after except.
  node.hasEndModifiers = hasEndModifiers(node.definition);

  await initModules({ node, initNode ,extra: false });

  node.block_child_auto_jump_to_sibling = true;

  // try
  if (node.definition.try) {
    const key = "try";
    const childNode = {
      name: key,
      childs: [],
      parent: node,
      definition: node.definition[key],
      index: node.childs.length,
      context: {}
    }
    node.childs.push(childNode);
    await initNode({ node: childNode });
  }

  // except
  if (node.definition.except) {
    const key = "except";
    const childNode = {
      name: key,
      childs: [],
      parent: node,
      definition: node.definition[key],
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

  // The step's own try and except: a module of the step may have one of the two names.
  node.context.try = node.childs.find(w => w.name === 'try' && w.module !== true);
  node.context.except = node.childs.find(w => w.name === 'except' && w.module !== true);

  if (node.context.except) {
    const child = node.context.except;
    child.context.transform = child.context.transform || structuredClone(child.definition);
    if (child.definition && (Object.hasOwn(child.definition, 'as') || Object.hasOwn(child.definition, 'catchAs'))) {
      const deadKeys = ['as', 'catchAs'].filter((k) => Object.hasOwn(child.definition, k));
      console.warn(`Warning: except.${deadKeys.join('/')} at ${stepPath(node)} is ignored (the caught error is always bound to 'error').`);
    }
    if (!child.context.transform.hasOwnProperty('as')) child.context.transform.as = 'error';
  }

  await initCommonResolve({ node, transformExpression });

  await resolveTypeCommon({ node });

  // resolveNextBlock({ node });
}

export default {
  hits,
  init,
  resolve
};
