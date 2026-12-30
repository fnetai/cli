import initModules from '../common/init-modules.js';
import initCommonResolve from '../common/init-common-resolve.js';
import { warn, stepPath } from '../../common/report.js';
import { getProcessor } from '../../expression/index.js';
import { isBinTarget, parseBinTarget, parseDurationMs } from '../../common/call-bin.js';
import { isApiTarget, parseApiTarget } from '../../flow-frontend/app-split.js';

async function hits({ node }) {
  return node.definition.hasOwnProperty('call');
}

async function init({ node, initNode }) {
  node.type = "call"

  await initModules({ node, initNode });

  node.resolve = resolve;
}

function resolveBinStepLabel(node) {
  let cur = node;
  while (cur && cur.parent) {
    if (cur.parent.type === 'retry' && cur.name === `${cur.parent.name}_retryable`) {
      cur = cur.parent;
      continue;
    }
    if (cur.parent.type === 'tryexcept' && (cur.name === 'try' || cur.name === 'except')) {
      cur = cur.parent;
      continue;
    }
    break;
  }
  return cur?.name || node.indexKey;
}

async function resolve({ node, resolveTypeCommon, resolveNextBlock, transformExpression }) {

  node.context.transform = node.context.transform || structuredClone(node.definition);
  const transform = node.context.transform;

  const called = node.definition.call;
  const where = stepPath(node);

  // api:<flow> (fnetai/cli#640): page-side call to a program flow over POST api/<flow>.
  if (isApiTarget(node.definition.from) || isApiTarget(node.definition.import)) {
    throw new Error(`Step ${where} cannot use api: with from: or import:. Write call: api:<flow> directly.`);
  }
  if (isApiTarget(called)) {
    if (
      Reflect.has(node.definition, 'new') ||
      Reflect.has(node.definition, 'from') ||
      Reflect.has(node.definition, 'import') ||
      Reflect.has(node.definition, 'context')
    ) {
      throw new Error(`Step ${where} cannot combine call: ${called} with new:, from:, import:, or context:. call: api:<flow> invokes a flow in the program.`);
    }
    const apiFlow = parseApiTarget(called, where);
    if (Reflect.has(node.definition, 'args') && node.definition.args !== undefined) {
      transform.args = await transformExpression(transform.args);
    }
    if (Reflect.has(node.definition, 'timeout') && node.definition.timeout !== undefined) {
      const rawTimeout = node.definition.timeout;
      const isComputed = typeof rawTimeout === 'string' && getProcessor(rawTimeout) !== null;
      if (isComputed) {
        transform.timeout = await transformExpression(transform.timeout);
      } else {
        const ms = parseDurationMs(rawTimeout);
        if (ms === null) {
          throw new Error(`Step ${where} calls ${called} with invalid timeout (${JSON.stringify(rawTimeout)}). Expected a positive ms number or duration string such as "30s", "500ms", or "2m".`);
        }
        transform.timeout = ms;
      }
    }
    const root = node.workflow.parent;
    node.context.lib = root.context.libs.find(w => w.name === called);
    node.context.isApiCall = true;
    node.context.apiFlow = apiFlow;
    node.context.apiStepLabel = resolveBinStepLabel(node);

    await initCommonResolve({ node, transformExpression });
    await resolveTypeCommon({ node });
    resolveNextBlock({ node });
    return;
  }

  // bin:<name> (fnetai/cli#317, Phase 7.2): static call to an fbin-installed binary via call/1.
  if (isBinTarget(node.definition.from) || isBinTarget(node.definition.import)) {
    throw new Error(`Step ${where} cannot use bin: with from: or import:. Write call: bin:<name> directly.`);
  }
  if (isBinTarget(called)) {
    if (
      Reflect.has(node.definition, 'new') ||
      Reflect.has(node.definition, 'from') ||
      Reflect.has(node.definition, 'import') ||
      Reflect.has(node.definition, 'context')
    ) {
      throw new Error(`Step ${where} cannot combine call: ${called} with new:, from:, import:, or context:. call: bin:<name> invokes an fbin-installed binary directly.`);
    }
    const binName = parseBinTarget(called, where);

    // Validate args: omitted sends {}; literal non-object is refused at build time;
    // computed expressions (e::, v::, etc.) are validated at runtime before spawning.
    if (Reflect.has(node.definition, 'args') && node.definition.args !== undefined) {
      const rawArgs = node.definition.args;
      const isComputed = typeof rawArgs === 'string' && getProcessor(rawArgs) !== null;
      if (!isComputed && (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
        throw new Error(`Step ${where} calls ${called} with non-object args (${JSON.stringify(rawArgs)}). call: bin: requires an object (or omitted args, which sends {}).`);
      }
      node.context.binHasArgs = true;
      transform.args = await transformExpression(transform.args);
    } else {
      node.context.binHasArgs = false;
    }

    // Optional timeout: positive ms number, duration string (e.g. "30s", "500ms", "2m"), or expression.
    if (Reflect.has(node.definition, 'timeout') && node.definition.timeout !== undefined) {
      const rawTimeout = node.definition.timeout;
      const isComputed = typeof rawTimeout === 'string' && getProcessor(rawTimeout) !== null;
      if (isComputed) {
        transform.timeout = await transformExpression(transform.timeout);
      } else {
        const ms = parseDurationMs(rawTimeout);
        if (ms === null) {
          throw new Error(`Step ${where} calls ${called} with invalid timeout (${JSON.stringify(rawTimeout)}). Expected a positive ms number or duration string such as "30s", "500ms", or "2m".`);
        }
        transform.timeout = ms;
      }
    }

    // Optional maxBytes: positive safe integer or expression.
    if (Reflect.has(node.definition, 'maxBytes') && node.definition.maxBytes !== undefined) {
      const rawMaxBytes = node.definition.maxBytes;
      const isComputed = typeof rawMaxBytes === 'string' && getProcessor(rawMaxBytes) !== null;
      if (isComputed) {
        transform.maxBytes = await transformExpression(transform.maxBytes);
      } else if (typeof rawMaxBytes === 'number' && Number.isSafeInteger(rawMaxBytes) && rawMaxBytes > 0) {
        transform.maxBytes = rawMaxBytes;
      } else {
        throw new Error(`Step ${where} calls ${called} with invalid maxBytes (${JSON.stringify(rawMaxBytes)}). Expected a positive integer.`);
      }
    }

    // Optional env and cwd
    if (Reflect.has(node.definition, 'env') && node.definition.env !== undefined) {
      transform.env = await transformExpression(transform.env);
    }
    if (Reflect.has(node.definition, 'cwd') && node.definition.cwd !== undefined) {
      transform.cwd = await transformExpression(transform.cwd);
    }

    const root = node.workflow.parent;
    node.context.lib = root.context.libs.find(w => w.name === called);
    node.context.isBinCall = true;
    node.context.binName = binName;
    node.context.binStepLabel = resolveBinStepLabel(node);

    await initCommonResolve({ node, transformExpression });
    await resolveTypeCommon({ node });
    resolveNextBlock({ node });
    return;
  }

  // new: next to call: makes an object from the class that import: names, and call: names a
  // method of it. A call: that names a package or an expression there is no method: the step
  // cannot run. With a package it could not even be written (fnetai/cli#160), so the build
  // stops and says which form is meant; with use: it builds as before, and the build warns.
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
        transform.libExp = await transformExpression(`e::${substr}`);
        // The member that is read first (use:e::format.bind(...) reads format): the step looks
        // for it where the package has it, its default or its named exports.
        transform.libMember = /^[\p{ID_Start}_$][\p{ID_Continue}$]*/u.exec(substr)?.[0];
      }
    };
  }

  // new: next to call: makes an object from the class that import: names, and call: names a
  // method (or member path like ns.inc, ns?.inc, list[0]) of it. Validate at build time so
  // generated code never interpolates arbitrary text into `instance.<method>.bind(instance)`
  // (fnetai/cli#380), while keeping the legacy #160 `call: use:...` warning path intact.
  if (Reflect.has(node.definition, 'new') && transform.call !== undefined && transform.call !== null && transform.call !== '') {
    const isLegacyUseWarn = typeof called === 'string' && called.startsWith('use:')
      && !Reflect.has(node.definition, 'from') && !Reflect.has(node.definition, 'import');
    if (
      !isLegacyUseWarn &&
      (typeof transform.call !== 'string' ||
        !/^[\p{ID_Start}_$][\p{ID_Continue}$]*(?:\??\.[\p{ID_Start}_$][\p{ID_Continue}$]*|\[\d+\])*$/u.test(transform.call))
    ) {
      throw new Error(
        `Step ${stepPath(node)} has invalid method name ${JSON.stringify(called)} next to new:. `
        + `Expected a JavaScript identifier or member path (e.g. "add", "ns.inc", "ns?.inc", "list[0]").`
      );
    }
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

  // A shell: step (or call: npm:@fnet/shell-flow) receives engine?.signal beside what the author
  // wrote so cancelling a run stops its process tree without mutating the author's object or
  // overriding an explicit signal.
  node.context.isShell = typeof targetLib === 'string' && /^npm:@fnet\/shell-flow(@[^/]+)?$/.test(targetLib)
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