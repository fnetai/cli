import { warn, stepPath } from '../common/report.js';
import { getProcessor } from '../expression/index.js';
import { parseByteSize } from '../common/cli-serves.js';

export const API_TARGET_RE = /^[A-Za-z_][\w.-]*$/;

export function isApiTarget(raw) {
  return typeof raw === 'string' && raw.startsWith('api:');
}

export function parseApiTarget(raw, where = 'step') {
  if (!isApiTarget(raw)) {
    throw new Error(`Step ${where} has invalid api: target ${JSON.stringify(raw)}.`);
  }
  const rest = raw.slice(4);
  if (!rest) {
    throw new Error(`Step ${where} uses 'call: api:' without a flow name. Write call: api:<flow>.`);
  }
  if (getProcessor(rest) !== null || rest.includes('::')) {
    throw new Error(
      `Step ${where} calls '${raw}', which uses a computed expression. ` +
      `call: api:<flow> requires a literal flow name.`
    );
  }
  if (!API_TARGET_RE.test(rest)) {
    throw new Error(
      `Step ${where} calls '${raw}', which is not a valid flow name. ` +
      `Write call: api:<flow> using letters, digits, '_', '.', or '-'.`
    );
  }
  return rest;
}

/**
 * Normalize `features.cli.app` ONLY when the key is explicitly present on `features.cli`.
 * Projects that do not mention `features.cli.app` are left untouched byte for byte.
 */
export function normalizeCliApp(features) {
  if (!features || typeof features !== 'object') return null;
  const cli = features.cli;
  if (!cli || typeof cli !== 'object' || Array.isArray(cli)) return null;
  if (!Object.hasOwn(cli, 'app')) return null;

  const raw = cli.app;
  if (raw === false || raw === null) {
    cli.app = { enabled: false };
    return cli.app;
  }
  if (raw === true) {
    cli.app = { enabled: true, flows: [] };
    return cli.app;
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`features.cli.app must be a boolean or an object (such as { enabled: true }), not ${JSON.stringify(raw)}.`);
  }

  const enabled = raw.enabled === true;
  const out = { ...raw, enabled };

  if (raw.flows !== undefined && raw.flows !== null) {
    if (!Array.isArray(raw.flows)) {
      throw new Error(`features.cli.app.flows must be a list of flow names.`);
    }
    const seen = new Set();
    const list = [];
    for (const item of raw.flows) {
      if (typeof item !== 'string' || !item.trim()) {
        throw new Error(`features.cli.app.flows entries must be non-empty flow names, not ${JSON.stringify(item)}.`);
      }
      const name = item.trim();
      if (getProcessor(name) !== null || !API_TARGET_RE.test(name)) {
        throw new Error(`features.cli.app.flows contains invalid flow name ${JSON.stringify(item)}.`);
      }
      if (!seen.has(name)) {
        seen.add(name);
        list.push(name);
      }
    }
    out.flows = list;
  } else if (enabled) {
    out.flows = [];
  }

  if (raw.origin !== undefined && raw.origin !== null) {
    if (typeof raw.origin === 'string') {
      if (!raw.origin.trim()) {
        throw new Error(`features.cli.app.origin must be a non-empty origin URL or list of origins.`);
      }
      out.origin = raw.origin.trim();
    } else if (Array.isArray(raw.origin)) {
      out.origin = raw.origin.map((o) => {
        if (typeof o !== 'string' || !o.trim()) {
          throw new Error(`features.cli.app.origin entries must be non-empty origin URLs, not ${JSON.stringify(o)}.`);
        }
        return o.trim();
      });
    } else {
      throw new Error(`features.cli.app.origin must be a string or a list of strings.`);
    }
  }

  for (const key of ['max_body', 'max_json']) {
    if (raw[key] === null) {
      delete out[key];
      continue;
    }
    if (raw[key] !== undefined) {
      const parsed = parseByteSize(raw[key]);
      if (parsed === null) {
        throw new Error(
          `features.cli.app.${key} must be a positive byte size (such as 1048576, "1mb", "32mb"), not ${JSON.stringify(raw[key])}.`
        );
      }
      out[key] = parsed;
    }
  }

  if (raw.window !== undefined && raw.window !== null) {
    const rw = raw.window;
    if (rw === false) {
      out.window = { enabled: false };
    } else if (rw === true) {
      out.window = { enabled: true };
    } else if (typeof rw === 'object' && !Array.isArray(rw)) {
      const win = { ...rw, enabled: rw.enabled === true };
      for (const strKey of ['title', 'identifier', 'icon']) {
        if (win[strKey] === null || win[strKey] === undefined) {
          delete win[strKey];
          continue;
        }
        if (typeof win[strKey] !== 'string' || !win[strKey].trim()) {
          throw new Error(`features.cli.app.window.${strKey} must be a non-empty string, not ${JSON.stringify(win[strKey])}.`);
        }
        win[strKey] = win[strKey].trim();
      }
      for (const numKey of ['width', 'height']) {
        if (win[numKey] === null || win[numKey] === undefined) {
          delete win[numKey];
          continue;
        }
        if (typeof win[numKey] !== 'number' || !Number.isFinite(win[numKey]) || win[numKey] <= 0) {
          throw new Error(`features.cli.app.window.${numKey} must be a positive finite number, not ${JSON.stringify(win[numKey])}.`);
        }
      }
      out.window = win;
    } else {
      throw new Error(`features.cli.app.window must be a boolean or an object (such as { enabled: true }), not ${JSON.stringify(rw)}.`);
    }
    if (out.window.enabled === true && !enabled) {
      throw new Error('features.cli.app.window.enabled is true, but features.cli.app.enabled is not true. Enable features.cli.app.enabled: true to use a window.');
    }
  }

  cli.app = out;
  return out;
}

const isPromptTarget = (raw) => typeof raw === 'string' && /^npm:@fnet\/prompt(@[^/]+)?$/.test(raw);
const hasOwn = (obj, k) => obj !== null && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, k);

/**
 * Single shared graph walker for both page and program sides.
 * Follows every edge inside a flow: plain `call:`, `m::` mounts/callbacks, `modules:`,
 * `new:` children, `form:` children, and nested control blocks.
 */
export function collectFlowEdges(flowNode, byName) {
  const flowEdges = [];
  const apiEdges = [];
  const formSteps = [];
  const terminalAskSteps = [];

  const isInsideModule = (node) => {
    let cur = node;
    while (cur && cur !== flowNode) {
      if (cur.module === true) return true;
      cur = cur.parent;
    }
    return false;
  };

  const visit = (node) => {
    for (const child of node.childs || []) {
      if (child.virtual) continue;

      const def = child.definition || {};
      const where = child.indexKey || stepPath(child);

      if (child.type === 'form') {
        formSteps.push(where);
        if (child.target && (child.target.type === 'workflow' || child.target.type === 'subworkflow')) {
          flowEdges.push({
            stepKey: where,
            target: child.target.name,
            via: isInsideModule(child) ? 'mount/module' : 'form',
            node: child,
          });
        }
      }

      if (child.type === 'receive' && def.receive && def.receive.ask !== undefined) {
        terminalAskSteps.push({ stepKey: where, kind: 'receive' });
      }

      if (child.type === 'call') {
        const hasFrom = hasOwn(def, 'from') && Boolean(def.from);
        const hasImport = hasOwn(def, 'import') && Boolean(def.import);
        const called = def.call;

        if (isApiTarget(def.from) || isApiTarget(def.import)) {
          throw new Error(`Step ${where} cannot use api: with from: or import:. Write call: api:<flow> directly.`);
        }

        if (!hasFrom && !hasImport && isApiTarget(called)) {
          if (hasOwn(def, 'new') || hasOwn(def, 'from') || hasOwn(def, 'import') || hasOwn(def, 'context')) {
            throw new Error(
              `Step ${where} cannot combine call: ${called} with new:, from:, import:, or context:. ` +
              `call: api:<flow> invokes a flow in the program.`
            );
          }
          const target = parseApiTarget(called, where);
          apiEdges.push({ stepKey: where, target, raw: called, node: child });
        } else if (!hasFrom && !hasImport && typeof called === 'string') {
          if (child.context?.asks || (!hasOwn(def, 'new') && isPromptTarget(called))) {
            terminalAskSteps.push({ stepKey: where, kind: 'prompt' });
          }
          if (child.target && (child.target.type === 'workflow' || child.target.type === 'subworkflow')) {
            flowEdges.push({
              stepKey: where,
              target: child.target.name,
              via: isInsideModule(child) ? 'mount/module' : 'call',
              node: child,
            });
          } else if (!hasOwn(def, 'new') && byName.has(called)) {
            flowEdges.push({
              stepKey: where,
              target: called,
              via: isInsideModule(child) ? 'mount/module' : 'call',
              node: child,
            });
          }
        }
      }

      if (child.type === 'new') {
        if (isApiTarget(def.new)) {
          throw new Error(`Cannot combine ${def.new} with new:. call: api:<flow> invokes a flow in the program.`);
        }
        if (child.target && (child.target.type === 'workflow' || child.target.type === 'subworkflow')) {
          flowEdges.push({
            stepKey: where,
            target: child.target.name,
            via: isInsideModule(child) ? 'mount/module' : 'new',
            node: child,
          });
        }
      }

      visit(child);
    }
  };

  visit(flowNode);
  return { flowEdges, apiEdges, formSteps, terminalAskSteps };
}

function isTriggerFlow(flow) {
  return Boolean(
    flow.tool ||
    flow.resource ||
    flow.promptTemplate ||
    flow.skill ||
    flow.agentDesk ||
    flow.completer
  );
}

function describeCaller(entry) {
  if (!entry) return 'unknown';
  if (entry.stepKey) {
    return `${entry.stepKey} (${entry.via || 'call'})`;
  }
  return entry.rootReason || entry.fromFlow || 'entry';
}

/**
 * Split a compiled flow graph into page side and program side, enforcing P3, P4, and P5.
 * Returns `null` when `features.cli.app` is not enabled and no `call: api:` steps exist.
 */
export function splitAppGraph({
  root,
  workflow,
  features,
  runtime,
  allowedApiFlows = null,
  srcFlowsNotRun = null,
  hasAppEntry = false,
}) {
  const flows = root.childs || [];
  const byName = new Map(flows.map((f) => [f.name, f]));
  const edgesByFlow = new Map();

  for (const flow of flows) {
    edgesByFlow.set(flow.name, collectFlowEdges(flow, byName));
  }

  const cliApp = features?.cli?.app;
  const cliAppEnabled = cliApp?.enabled === true;
  const isSecondCompile = Array.isArray(allowedApiFlows);

  // Page side: starts at `app` (when present) and follows all non-api edges.
  const pageSet = new Set();
  const pageCallers = new Map(); // flowName -> { fromFlow, stepKey, via }
  if (byName.has('app')) {
    const queue = ['app'];
    pageSet.add('app');
    pageCallers.set('app', { rootReason: "entry flow 'app'" });
    while (queue.length > 0) {
      const cur = queue.shift();
      const info = edgesByFlow.get(cur);
      if (!info) continue;
      for (const edge of info.flowEdges) {
        if (!byName.has(edge.target)) continue;
        if (!pageSet.has(edge.target)) {
          pageSet.add(edge.target);
          pageCallers.set(edge.target, { fromFlow: cur, stepKey: edge.stepKey, via: edge.via });
          queue.push(edge.target);
        }
      }
    }
  }

  const hasAnyApiEdge = flows.some((f) => edgesByFlow.get(f.name).apiEdges.length > 0);
  if (!cliAppEnabled && !isSecondCompile && !hasAnyApiEdge) {
    return null;
  }

  // Build program-side reachability ONCE before P3 so we catch a flow reachable on both sides
  // (allowed on Bun) that itself calls `api:<flow>` (#640), and reuse it for P4.
  const walkProgramSide = (targetMap) => {
    const reached = new Set();
    const callers = new Map();
    const seed = (name, reason) => {
      if (!byName.has(name) || reached.has(name)) return;
      reached.add(name);
      callers.set(name, { rootReason: reason });
    };
    seed('main', "entry flow 'main'");
    seed('cli', "entry flow 'cli'");
    for (const flow of flows) {
      if (isTriggerFlow(flow)) {
        seed(flow.name, `trigger flow '${flow.name}'`);
      }
    }
    for (const [target, caller] of targetMap.entries()) {
      if (target === 'app') continue;
      seed(target, `api:${target} (from ${caller})`);
    }
    const queue = Array.from(reached);
    while (queue.length > 0) {
      const cur = queue.shift();
      const info = edgesByFlow.get(cur);
      if (!info) continue;
      for (const edge of info.flowEdges) {
        if (!byName.has(edge.target)) continue;
        if (!reached.has(edge.target)) {
          reached.add(edge.target);
          callers.set(edge.target, { fromFlow: cur, stepKey: edge.stepKey, via: edge.via });
          queue.push(edge.target);
        }
      }
    }
    return { reached, callers };
  };

  const apiTargets = new Map();
  for (const flow of flows) {
    if (!pageSet.has(flow.name)) continue;
    for (const edge of edgesByFlow.get(flow.name).apiEdges) {
      if (!apiTargets.has(edge.target)) {
        apiTargets.set(edge.target, `step ${edge.stepKey}`);
      }
    }
  }
  for (const name of cliApp?.flows || []) {
    if (!apiTargets.has(name)) {
      apiTargets.set(name, 'features.cli.app.flows');
    }
  }
  const { reached: programReached, callers: programCallers } = walkProgramSide(apiTargets);

  // P3 check: runs even when cli.app is disabled so stray `call: api:` is always refused.
  const allApiEdges = [];
  for (const flow of flows) {
    const info = edgesByFlow.get(flow.name);
    for (const edge of info.apiEdges) {
      if (!pageSet.has(flow.name)) {
        throw new Error(
          `Step ${edge.stepKey} in flow '${flow.name}' uses 'call: ${edge.raw}'. ` +
          `call: api:<flow> can only be used in the 'app' flow or a flow it calls.`
        );
      }
      if (!isSecondCompile && programReached.has(flow.name)) {
        const progFrom = describeCaller(programCallers.get(flow.name));
        throw new Error(
          `Step ${edge.stepKey} in flow '${flow.name}' uses 'call: ${edge.raw}', ` +
          `but '${flow.name}' is also reached from the program (${progFrom}). ` +
          `A flow that runs in the program cannot call api:<flow>.`
        );
      }
      if (!cliAppEnabled && !isSecondCompile) {
        throw new Error(
          `Step ${edge.stepKey} uses 'call: ${edge.raw}', but features.cli.app.enabled is not true.`
        );
      }
      allApiEdges.push({ ...edge, fromFlow: flow.name });
    }
  }

  if (!cliAppEnabled && !isSecondCompile) {
    return null;
  }

  // features.cli.app.enabled: true without any page source refuses clearly (#640).
  const hasAppExtend = features?.app?.extend === true || hasAppEntry;
  if (!isSecondCompile && !byName.has('app') && !hasAppExtend) {
    throw new Error(
      `features.cli.app.enabled is true, but the project has no page: neither an 'app' flow nor features.app.extend: true (with app/index.js).`
    );
  }

  const pageFlows = flows.filter((f) => pageSet.has(f.name)).map((f) => f.name);
  const pageFlowKeys = pageFlows.map((name) => byName.get(name).indexKey);

  // Second compile (`pageOnly`): check against decided API list only; do not resolve targets.
  if (isSecondCompile) {
    const allowed = new Set(allowedApiFlows);
    for (const [target, caller] of apiTargets.entries()) {
      if (!allowed.has(target)) {
        throw new Error(`Page ${caller} calls 'api:${target}', which is not in the allowed API flow list.`);
      }
    }
    return {
      enabled: true,
      pageFlows,
      pageFlowKeys,
      programFlows: [],
      programFlowKeys: [],
      apiFlows: Array.from(apiTargets.keys()),
      warnings: [],
    };
  }

  // P5 checks on every API target.
  const warnings = [];
  for (const [target, caller] of apiTargets.entries()) {
    if (target === 'app') {
      throw new Error(
        `API target 'app' referenced by ${caller} is not allowed: 'app' is the page flow itself and cannot be called via api:.`
      );
    }
    if (!byName.has(target)) {
      const disabled = workflow?.[target]?.enabled === false
        ? ` (flow '${target}' has enabled: false)`
        : srcFlowsNotRun?.has(target)
          ? ` (${srcFlowsNotRun.get(target)})`
          : '';
      throw new Error(
        `API target '${target}' referenced by ${caller} does not exist${disabled}. ` +
        `Define flow '${target}' in the flows file or src/${target}.yml.`
      );
    }

    const visited = new Set([target]);
    const queue = [target];
    while (queue.length > 0) {
      const cur = queue.shift();
      const info = edgesByFlow.get(cur);
      if (!info) continue;
      if (info.formSteps.length > 0) {
        throw new Error(
          `Flow '${target}' is called via api: (by ${caller}) and reaches form step ${info.formSteps[0]}` +
          `${cur !== target ? ` in flow '${cur}'` : ''}. ` +
          `An API flow runs in the program without a browser and cannot show forms.`
        );
      }
      for (const ask of info.terminalAskSteps) {
        const msg =
          `Flow '${target}' is called via api: (by ${caller}) and reaches a terminal ` +
          `${ask.kind === 'prompt' ? 'prompt:' : 'receive: with ask:'} step ${ask.stepKey}` +
          `${cur !== target ? ` in flow '${cur}'` : ''}; it will fail when run from the page.`;
        warn(msg);
        warnings.push(msg);
      }
      for (const edge of info.flowEdges) {
        if (byName.has(edge.target) && !visited.has(edge.target)) {
          visited.add(edge.target);
          queue.push(edge.target);
        }
      }
    }
  }

  // P4 (Rust only): page side and program side must be disjoint (reuses walkProgramSide result).
  if (runtime === 'rust') {
    for (const name of pageFlows) {
      if (programReached.has(name)) {
        const pageFrom = describeCaller(pageCallers.get(name));
        const progFrom = describeCaller(programCallers.get(name));
        throw new Error(
          `Flow '${name}' is reached by both the page (${pageFrom}) and the program (${progFrom}). ` +
          `In a Rust project a flow belongs to one side only; use call: api:${name} from the page or copy the flow.`
        );
      }
    }
  }

  // Point 2: unreachable flows belong to the program in a Rust project (programFlows = all - pageFlows).
  const programFlows = flows
    .filter((f) => !pageSet.has(f.name) || (runtime !== 'rust' && programReached.has(f.name)))
    .map((f) => f.name);
  const programFlowKeys = programFlows.map((name) => byName.get(name).indexKey);

  return {
    enabled: true,
    pageFlows,
    pageFlowKeys,
    programFlows,
    programFlowKeys,
    apiFlows: Array.from(apiTargets.keys()),
    warnings,
  };
}
