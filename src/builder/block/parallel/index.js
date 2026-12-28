import initCommonResolve from '../common/init-common-resolve.js';
import stepEnabled from '../common/step-enabled.js';
import { describeValueShape, readStepItem, stepPath, warn } from '../../common/report.js';

async function hits({ node }) {
  return node.definition.hasOwnProperty('parallel');
}

async function init({ node, initNode }) {
  node.type = 'parallel';

  // Parallel children should not auto-jump to siblings or parent
  // They execute concurrently and independently
  node.block_child_auto_jump_to_parent = true; 
  node.block_child_auto_jump_to_sibling = true;

  const raw = node.definition.parallel;
  if (raw && !Array.isArray(raw)) {
    throw new Error(
      `parallel: in step ${stepPath(node)} must be a list of steps (start each branch with "- "), but found ${describeValueShape(raw)}.`
    );
  }
  const parallel = raw || [];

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

const VALID_PARALLEL_STRATEGIES = ['all', 'race', 'any', 'allsettled'];
const STRATEGY_EXPR_RE = /^(v|e|m|for|f|raw-e)::/i;

async function resolve({ node, transformExpression, resolveNextBlock, resolveTypeCommon }) {
  // Parallel steps don't have a single "next" child
  // They all execute concurrently

  node.context.transform = node.context.transform || structuredClone(node.definition);
  const rawStrategy = node.definition.strategy;
  node.context.transform.strategy = node.context.transform.strategy || 'all';
  const strategy = node.context.transform.strategy;

  if (Object.prototype.hasOwnProperty.call(node.definition, 'unordered')) {
    if (typeof node.definition.unordered !== 'boolean') {
      throw new Error(
        `Parallel step ${stepPath(node)} has invalid unordered value ${JSON.stringify(node.definition.unordered)}; expected true or false.`
      );
    }
    node.context.transform.unordered = node.definition.unordered;
  }

  const cancelTrue = Object.prototype.hasOwnProperty.call(node.definition, 'cancel') && node.definition.cancel === true;
  if (!cancelTrue && !VALID_PARALLEL_STRATEGIES.includes(strategy) && !node.context._warnedUnknownStrategy) {
    node.context._warnedUnknownStrategy = true;
    const isExpr = typeof rawStrategy === 'string' && STRATEGY_EXPR_RE.test(rawStrategy.trim());
    if (isExpr) {
      warn(
        `Parallel step ${stepPath(node)} uses expression strategy ${JSON.stringify(rawStrategy)}; ` +
        `Flownet runs it as 'all' today (valid static names: ${VALID_PARALLEL_STRATEGIES.join(', ')}).`
      );
    } else if (strategy === 'allSettled' || strategy === 'all-settled') {
      warn(
        `Parallel step ${stepPath(node)} has unknown strategy ${JSON.stringify(strategy)}: ` +
        `use 'allsettled' (all lower-case, no hyphen). Today it runs as 'all' ` +
        `(valid names: ${VALID_PARALLEL_STRATEGIES.join(', ')}).`
      );
    } else {
      warn(
        `Parallel step ${stepPath(node)} has unknown strategy ${JSON.stringify(strategy)}; ` +
        `today it runs as 'all' (valid names: ${VALID_PARALLEL_STRATEGIES.join(', ')}).`
      );
    }
  }

  if (Object.prototype.hasOwnProperty.call(node.definition, 'cancel')) {
    if (typeof node.definition.cancel !== 'boolean') {
      throw new Error(
        `Parallel step ${stepPath(node)} has invalid cancel value ${JSON.stringify(node.definition.cancel)}; expected true or false.`
      );
    }
    node.context.transform.cancel = node.definition.cancel;
    if (node.definition.cancel === true) {
      if (!VALID_PARALLEL_STRATEGIES.includes(strategy)) {
        throw new Error(
          `Parallel step ${stepPath(node)} has invalid strategy ${JSON.stringify(strategy)} with cancel: true; expected all, race, any, or allsettled.`
        );
      }
      if (strategy === 'allsettled') {
        warn(
          `Parallel step ${stepPath(node)} has cancel: true with strategy: ${strategy}, ` +
          `which waits for every branch to settle; cancel: true has no effect.`
        );
      }
      if (node.childs.length > 0) {
        const atom = node.workflow?.parent?.context?.atom;
        if (atom?.doc) {
          atom.doc.features = atom.doc.features || {};
          atom.doc.features.parallel_cancel_enabled = true;
        }
      }
    }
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