import cloneDeep from 'lodash.clonedeep';
import initModules from '../common/init-modules.js';
import initCommonResolve from '../common/init-common-resolve.js';

async function hits({ node }) {
  return node.definition.hasOwnProperty('form');
}

async function init({ node, initNode }) {
  node.type = "form";

  await initModules({ node, initNode });

  node.resolve = resolve;
}

// THE FORM STEPS OF A FLOW, in the order they are written, whatever they are inside of
// (an if, a try, a function of another step).
function formStepsOf(node, found = []) {
  for (const child of node.childs || []) {
    if (child.type === 'form') found.push(child);
    formStepsOf(child, found);
  }
  return found;
}

// A form step that says how far itself (progress: in its props, also progress: false for
// none) is left as it is, and is not counted.
function saysHowFar(node) {
  const props = node.definition?.props;
  return props !== null && typeof props === 'object' && Reflect.has(props, 'progress');
}

// HOW FAR: with features: progress: true on the flow, each form step gets its place among
// the form steps of the flow: `index` screens come before it, of `of`. The form is given
// index / of as its progress.
function screenOf(node) {
  if (node.workflow?.definition?.features?.progress !== true) return;
  if (saysHowFar(node)) return;

  const counted = formStepsOf(node.workflow).filter(step => !saysHowFar(step));
  const index = counted.indexOf(node);
  if (index === -1) return;

  return { index, of: counted.length };
}

async function resolve({ node, resolveTypeCommon, resolveNextBlock, transformExpression }) {

  node.context.transform = node.context.transform || cloneDeep(node.definition);
  const transform = node.context.transform;

  if (transform.props)
    transform.props = await transformExpression(transform.props);


  // transform.wait = 'next';

  const root = node.workflow.parent;

  node.context.lib = root.context.libs.find(w => w.name === transform.form);

  const screen = screenOf(node);
  if (screen) node.context.screen = screen;

  await initCommonResolve({ node, transformExpression });

  await resolveTypeCommon({ node });

  resolveNextBlock({ node });
}

export default {
  hits,
  init,
  resolve
};