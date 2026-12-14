import cloneDeep from 'lodash.clonedeep';
import initModules from '../common/init-modules.js';
import initCommonResolve from '../common/init-common-resolve.js';
import { warn, stepPath } from '../../common/report.js';

async function hits({ node }) {
  return node.definition.hasOwnProperty('call');
}

async function init({ node, initNode }) {
  node.type = "call"

  await initModules({ node, initNode });

  node.resolve = resolve;
}

async function resolve({ node, resolveTypeCommon, resolveNextBlock, transformExpression }) {

  node.context.transform = node.context.transform || cloneDeep(node.definition);
  const transform = node.context.transform;

  // new: next to call: makes an object from the class that import: names, and call: names a
  // method of it. A call: that names a package or an expression there is no method: the step
  // cannot run. With a package it could not even be written (fnetai/cli#160), so the build
  // stops and says which form is meant; with use: it builds as before, and the build warns.
  const called = node.definition.call;
  if (Reflect.has(node.definition, 'new') && typeof called === 'string' && /^[a-z]+:/.test(called)
    && !Reflect.has(node.definition, 'from') && !Reflect.has(node.definition, 'import')) {
    const said = `tep ${stepPath(node)} has new: next to call: ${called}. With new:, import: names the class and call: names a method of the new object: `
      + `write import: ${called} (a package gives its class by default; from: <package> with import: <name> takes a named one), and call: <method> to call a method of it.`;
    if (called.startsWith('use:')) warn(`s${said} As it is, the step fails when it runs (Cannot instantiate: unsupported lib type).`);
    else throw new Error(`S${said}`);
  }

  let targetLib = transform.from || transform.import || transform.call;

  if (node.target?.atom?.doc?.type === 'function') {
    if (Reflect.has(transform, 'from')) {
      // origin is 'from'
      targetLib = transform.from;
      transform.from = await transformExpression(node.target.atom.name);
    }
    else if (Reflect.has(transform, 'import')) {
      // origin is 'import'
      targetLib = transform.import;
      transform.import = await transformExpression(node.target.atom.name);
      // transform.call = await transformExpression(transform.call);
    }
    else if (Reflect.has(transform, 'call')) {
      // origin is 'call'
      transform.call = await transformExpression(node.target.atom.name);
      targetLib = transform.call;
    }
  }
  else {
    if (Reflect.has(transform, 'from') || Reflect.has(transform, 'import')) {
      if (transform.call.startsWith('use:e::')) {
        const substr = transform.call.substring(7);
        transform.libExp = await transformExpression(`e::LIBRARY.${substr}`);
        // The member that is read first (use:e::format.bind(...) reads format): the step looks
        // for it where the package has it, its default or its named exports.
        transform.libMember = /^[\p{ID_Start}_$][\p{ID_Continue}$]*/u.exec(substr)?.[0];
      }
    };
  }

  if (transform.args)
    transform.args = await transformExpression(transform.args);

  if (transform.new)
    transform.new = await transformExpression(transform.new);

  if (transform.context)
    transform.context = await transformExpression(transform.context);

  const root = node.workflow.parent;

  node.context.lib = root.context.libs.find(w => w.name === targetLib);

  // A question (prompt:, which is call: npm:@fnet/prompt) is asked where the flow runs: by the
  // engine when the one who runs the flow answers its questions (a tool of an MCP server asks
  // its client), else in the terminal, as always.
  node.context.asks = typeof targetLib === 'string' && /^npm:@fnet\/prompt(@[^/]+)?$/.test(targetLib)
    && !Reflect.has(transform, 'new') && !Reflect.has(transform, 'from') && !Reflect.has(transform, 'import');

  await initCommonResolve({ node, transformExpression });

  await resolveTypeCommon({ node });

  resolveNextBlock({ node });
}

export default {
  hits,
  init,
  resolve
};