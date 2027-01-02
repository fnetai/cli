import { warn as reportWarn } from '../common/report.js';

export function isPromptStepCall(p) {
  if (!p || typeof p !== 'object') return false;
  if (p.shorthand === 'prompt') return true;
  if (p.callKind !== 'atom') return false;
  if (p.new || p.from || p.import || (p.libMember && p.libMember !== 'default')) return false;
  const libName = String(p.lib?.name || p.call || '');
  if (/^npm:@fnet\/prompt(@[^/]+)?$/.test(libName)) return true;
  return p.lib?.protocol === 'npm:' && /^@fnet\/prompt(@[^/]+)?$/.test(String(p.lib?.name || ''));
}

export function getExprObjectEntries(expr) {
  if (expr && typeof expr === 'object' && !Array.isArray(expr)) {
    if (expr.$expr === 'object' && Array.isArray(expr.entries)) {
      return expr.entries;
    }
    if (!Object.prototype.hasOwnProperty.call(expr, '$expr')) {
      return Object.entries(expr).map(([key, value]) => ({ key, value }));
    }
  }
  return null;
}

export function getPromptArrayItems(expr) {
  if (Array.isArray(expr)) return expr;
  if (expr && typeof expr === 'object' && expr.$expr === 'array' && Array.isArray(expr.items)) {
    return expr.items;
  }
  return null;
}

export function formatMultiItemPromptMessage(stepKey, count) {
  return (
    `Step ${stepKey}: prompt: received ${count} top-level list items ([q1, q2, ...]). ` +
    `A list under 'prompt:' is the call argument list — to ask more than one question, write the list inside a list ('prompt: [[q1, q2, ...]]').`
  );
}

function isPromptOptionsObject(expr) {
  const entries = getExprObjectEntries(expr);
  if (entries === null) return false;
  const keys = new Set(entries.map((entry) => entry?.key).filter(Boolean));
  if (keys.has('message')) return false;
  if (keys.has('type') && keys.has('name')) return false;
  return true;
}

export function unwrapPromptArgList(stepKey, args, { validate = false, onMultiItem = null } = {}) {
  if (args === undefined || args === null) {
    return { kind: 'dynamic', expr: args };
  }
  if (getExprObjectEntries(args) !== null) {
    return { kind: 'single', item: args };
  }
  const topItems = getPromptArrayItems(args);
  if (topItems !== null) {
    if (topItems.length === 0) {
      return { kind: 'array', items: [] };
    }
    if (topItems.length >= 2) {
      const isCallWithOptions = !validate && topItems.length === 2 && isPromptOptionsObject(topItems[1]);
      if (!isCallWithOptions) {
        const msg = formatMultiItemPromptMessage(stepKey, topItems.length);
        if (onMultiItem) onMultiItem(msg);
        if (validate) throw new Error(msg);
      }
      return { kind: 'array', items: topItems };
    }
    const first = topItems[0];
    const innerItems = getPromptArrayItems(first);
    if (innerItems !== null) {
      return { kind: 'array', items: innerItems };
    }
    if (getExprObjectEntries(first) !== null) {
      return { kind: 'single', item: first };
    }
    return { kind: 'dynamic', expr: first };
  }
  return { kind: 'dynamic', expr: args };
}

export function warnMultiItemPromptSteps(ir, warn = reportWarn) {
  const nodes = ir?.nodes || {};
  for (const [key, node] of Object.entries(nodes)) {
    if (!node || node.kind !== 'call') continue;
    const p = node.payload || {};
    if (!isPromptStepCall(p)) continue;
    const stepKey = node.indexKey || key;
    unwrapPromptArgList(stepKey, p.args, {
      validate: false,
      onMultiItem: (msg) => warn(`${msg} Only the first question is asked.`),
    });
  }
}
