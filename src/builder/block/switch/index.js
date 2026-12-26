import initModules from '../common/init-modules.js';
import initCommonResolve from '../common/init-common-resolve.js';
import hasEndModifiers from '../common/end-modifiers.js';
import { describeValueShape, stepPath } from '../../common/report.js';

async function hits({ node }) {
  const hit = node.definition.hasOwnProperty('switch');
  if (!hit) return false;

  return true;
}

async function init({ node, initNode }) {
  node.type = "switch";

  const raw = node.definition.switch;
  if (raw !== undefined && raw !== null && !Array.isArray(raw)) {
    throw new Error(
      `switch: in step ${stepPath(node)} must be a list of cases (start each case with "- condition:" or "- default:"), but found ${describeValueShape(raw)}.`
    );
  }
  const switchChilds = raw || [];

  const check = switchChilds.every(
    w => w !== null && typeof w === 'object' && !Array.isArray(w) && (Object.hasOwn(w, 'condition') || Object.hasOwn(w, 'default'))
  );
  if (!check) throw new Error(`Switch must have condition or default`);

  const conditionChilds = switchChilds.filter(w => w.hasOwnProperty('condition'));
  if (conditionChilds.length === 0) throw new Error(`Switch must have at least one condition`);

  const defaultChilds = switchChilds.filter(w => w.hasOwnProperty('default'));
  if (defaultChilds.length > 1) throw new Error(`Switch must have only one default`);

  if (defaultChilds.length === 1 && !switchChilds[switchChilds.length - 1].hasOwnProperty('default'))
    throw new Error(`Switch default must be the last child`);

  node.hasDefaultCondition = defaultChilds.length === 1;

  // The step has modifiers of its own: they run after the branch that ran.
  node.hasEndModifiers = hasEndModifiers(node.definition);

  await initModules({ node, initNode, extra: false });

  node.block_child_auto_jump_to_sibling = true;

  for (let i = 0; i < node.definition.switch.length; i++) {
    let temp = node.definition.switch[i];
    let key = `${i}`;

    if (temp.hasOwnProperty('default')) {
      key = 'default';
      temp = temp.default;
      if (temp === null || typeof temp !== 'object' || Array.isArray(temp))
        throw new Error(`The default (or else) branch of step ${stepPath(node)} has no keys under it; write what it does there, or leave the branch out.`);
    }

    // A branch is named, in the path of a step (/flow/step/then), by where it stands: then and
    // elseif-1 under if::, case-1 under switch, default for the last one. Its condition is the
    // label of its task in BPMN. A branch is not a step that next: can name.
    const named = key !== 'default';
    const childNode = {
      name: named ? (node.branchNames?.[i] || `case-${i + 1}`) : key,
      label: temp.condition || key,
      branch: true,
      childs: [],
      parent: node,
      definition: temp,
      index: node.childs.length,
      context: {},
    }

    node.childs.push(childNode);

    await initNode({ node: childNode });
  }

  node.resolve = resolve;
}

async function resolve({ node, resolveTypeCommon, resolveNextBlock, transformExpression }) {
  node.context.transform = node.context.transform || structuredClone(node.definition);

  const transform = node.context.transform;

  for (const child of node.childs) {
    child.context.transform = child.context.transform || structuredClone(child.definition);

    if (child.definition.hasOwnProperty('condition'))
      child.context.transform.condition = await transformExpression(child.definition.condition);
  }

  await initCommonResolve({ node, transformExpression });

  await resolveTypeCommon({ node });

  if (!node.hasDefaultCondition)
    resolveNextBlock({ node });
}

export default {
  hits,
  init,
  resolve
};