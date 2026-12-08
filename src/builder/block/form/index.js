import cloneDeep from 'lodash.clonedeep';
import initModules from '../common/init-modules.js';
import initCommonResolve from '../common/init-common-resolve.js';
import { isExportName } from '../../../utils/export-name.js';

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

// HOW FAR: with features: progress on the flow, each form step gets its place among the
// form steps of the flow: `index` screens come before it, of `of`.
//
//   progress: true     the form is given index / of as its progress: a line that fills.
//   progress: <kind>   the form is given { step, of, kind }: its place among the steps, and
//                      the way to show it (bar, steps, dots, count, ring: what the frame of
//                      the form knows; the flow hands the word on as it is).
//
// A form step that says how far itself is not counted and gets no place. With a kind on
// the flow it is told the kind and the number of steps, so that a share it says (1 on the
// last screen) is shown the same way as the places around it.
function screenOf(node) {
  let said = node.workflow?.definition?.features?.progress;
  // The words true and false, written as text, are what they say, not kinds.
  if (typeof said === 'string' && ['true', 'false', ''].includes(said.trim().toLowerCase())) said = said.trim().toLowerCase() === 'true';

  const kind = typeof said === 'string' ? said.trim() : undefined;
  if (said !== true && !kind) return;

  const counted = formStepsOf(node.workflow).filter(step => !saysHowFar(step));

  // Without a counted step there are no steps to show a share among: it stays a share.
  if (saysHowFar(node)) return kind && counted.length > 0 ? { own: true, of: counted.length, kind } : undefined;

  const index = counted.indexOf(node);
  if (index === -1) return;

  return { index, of: counted.length, ...(kind ? { kind } : {}) };
}

// HOW THE SCREENS CHANGE: with features: transition on the flow, each form step whose
// props do not say one is given it (a name, or false for none). The app the forms are
// shown in reads it from the props of the form that comes.
function transitionOf(node) {
  const said = node.workflow?.definition?.features?.transition;
  if (said === false) return { value: false };
  if (typeof said === 'string' && said.trim() !== '') return { value: said.trim() };
}

async function resolve({ node, resolveTypeCommon, resolveNextBlock, transformExpression }) {

  node.context.transform = node.context.transform || cloneDeep(node.definition);
  const transform = node.context.transform;

  if (transform.props)
    transform.props = await transformExpression(transform.props);


  // transform.wait = 'next';

  const root = node.workflow.parent;

  // form: is the name of the form. With from: or import: it is a name in that module, as a
  // call: is (form: Login, from: forms/all); without them the module is the form itself.
  const module = transform.from || transform.import;
  node.context.lib = node.target || root.context.libs.find(w => w.name === (module || transform.form));
  if (module && node.context.lib?.type === 'atom') {
    if (transform.form === 'default' || isExportName(transform.form)) {
      // What the header of a block reads as from + import: the name taken out of the module
      transform.from = module;
      transform.import = transform.form;
    }
    else {
      // Not a name a module exports: said at build; the step finds no form when it runs
      console.warn(
        `Warning: step ${node.indexKey} has form: ${JSON.stringify(transform.form)} with from:/import: ${module}. ` +
        `With from: or import:, form: is the name of an export of the module (a name such as Login). The step will not find a form.`
      );
      node.context.lib = undefined;
    }
  }

  const screen = screenOf(node);
  if (screen) node.context.screen = screen;

  const transition = transitionOf(node);
  if (transition) node.context.transition = transition;

  await initCommonResolve({ node, transformExpression });

  await resolveTypeCommon({ node });

  resolveNextBlock({ node });
}

export default {
  hits,
  init,
  resolve
};