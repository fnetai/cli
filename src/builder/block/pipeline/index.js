import initCommonResolve from '../common/init-common-resolve.js';
import { warn, stepPath } from '../../common/report.js';
import { getProcessor } from '../../expression/index.js';
import { parseDurationMs } from '../../common/call-bin.js';

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function resolvePipelineStepLabel(node) {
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
    if (cur.parent.type === 'switch' && (cur.name === 'then' || cur.name === 'else')) {
      cur = cur.parent;
      continue;
    }
    break;
  }
  return cur?.name || node.indexKey;
}

async function hits({ node }) {
  return node.definition.hasOwnProperty('pipeline');
}

async function init({ node }) {
  node.type = 'pipeline';

  const where = stepPath(node);
  const binaryName = node.definition.pipeline;

  if (!binaryName || typeof binaryName !== 'string' || !binaryName.trim()) {
    throw new Error(`Pipeline step '${node.indexKey}' requires a binary name`);
  }

  // Backward compatibility (#335 B4): warn at build time and fail clearly at runtime if reached,
  // so existing flows that keep a dynamic `pipeline: e::...` / `v::...` in a dead branch still build.
  if (getProcessor(binaryName) !== null) {
    const msg =
      `Step ${where} has a dynamic pipeline binary (${JSON.stringify(binaryName)}). ` +
      `pipeline: requires a static literal binary name or path (expressions such as e:: or v:: are not allowed).`;
    warn(msg);
    node.context.pipelineDynamicError = msg;
  } else if (CONTROL_CHAR_RE.test(binaryName)) {
    const msg = `Step ${where} has an invalid pipeline binary name (${JSON.stringify(binaryName)}): control characters are not allowed.`;
    warn(msg);
    node.context.pipelineDynamicError = msg;
  }

  // Backward compatibility (#335 B4): anything other than 'text' stays JSON (warn on unknown literals).
  const rawFormat = node.definition.format;
  if (rawFormat !== undefined && rawFormat !== 'json' && rawFormat !== 'text') {
    warn(`Step ${where} has unknown pipeline format (${JSON.stringify(rawFormat)}); defaulting to "json".`);
  }

  // Opt-in live stderr forwarding (#335 B5): default discards stderr on success (exact prior behavior).
  const rawStderr = node.definition.stderr;
  if (rawStderr !== undefined && rawStderr !== 'forward') {
    warn(`Step ${where} has unknown pipeline stderr mode (${JSON.stringify(rawStderr)}); expected "forward" (ignoring).`);
  }

  node.definition.binaryName = binaryName;
  node.context.binaryName = binaryName;
  node.context.pipelineFormat = rawFormat === 'text' ? 'text' : 'json';
  node.context.pipelineStderr = rawStderr === 'forward' ? 'forward' : undefined;

  node.resolve = resolve;
}

async function resolve({ node, transformExpression, resolveNextBlock, resolveTypeCommon }) {
  node.context.transform = node.context.transform || structuredClone(node.definition);
  const transform = node.context.transform;
  const where = stepPath(node);

  // Mark project as needing src/default/call-bin.js (shared process control & runPipeline).
  const atom = node.workflow?.parent?.context?.atom;
  if (atom?.doc) {
    atom.doc.features = atom.doc.features || {};
    atom.doc.features.pipeline_enabled = true;
  }

  // Transform input expression (preserve falsy values such as 0, false, "")
  if (Reflect.has(node.definition, 'input') && node.definition.input !== undefined) {
    node.context.pipelineHasInput = true;
    transform.input = await transformExpression(transform.input);
  } else {
    node.context.pipelineHasInput = false;
  }

  // Transform args if provided
  if (Reflect.has(node.definition, 'args') && node.definition.args !== undefined) {
    node.context.pipelineHasArgs = true;
    transform.args = await transformExpression(transform.args);
  } else {
    node.context.pipelineHasArgs = false;
  }

  // Optional timeout: positive ms number, duration string ("500ms", "30s", "2m", "1h"), or expression.
  // Backward compatibility (#335 B4): invalid literal warns and is ignored (never breaks build).
  if (Reflect.has(node.definition, 'timeout') && node.definition.timeout !== undefined) {
    const rawTimeout = node.definition.timeout;
    const isComputed = typeof rawTimeout === 'string' && getProcessor(rawTimeout) !== null;
    if (isComputed) {
      transform.timeout = await transformExpression(transform.timeout);
    } else {
      const ms = parseDurationMs(rawTimeout);
      if (ms === null) {
        warn(
          `Step ${where} has invalid pipeline timeout (${JSON.stringify(rawTimeout)}); ` +
          `expected a positive ms number or duration string such as "30s", "500ms", or "2m" (ignoring).`
        );
        delete transform.timeout;
      } else {
        transform.timeout = String(ms);
      }
    }
  }

  // Optional isolate: true for process-group isolation (setsid / detached: true) (#335 B1).
  if (Reflect.has(node.definition, 'isolate') && node.definition.isolate !== undefined) {
    transform.isolate = await transformExpression(transform.isolate);
  }

  // Transform env if provided
  if (Reflect.has(node.definition, 'env') && node.definition.env !== undefined) {
    transform.env = await transformExpression(transform.env);
  }

  // Transform cwd if provided
  if (Reflect.has(node.definition, 'cwd') && node.definition.cwd !== undefined) {
    transform.cwd = await transformExpression(transform.cwd);
  }

  node.context.pipelineStepLabel = resolvePipelineStepLabel(node);

  await initCommonResolve({ node, transformExpression });

  // print, sleep and assert are expressions here too, as on every other step.
  await resolveTypeCommon({ node });

  resolveNextBlock({ node });
}

export default {
  hits,
  init,
  resolve
};
