import { isExprIR, substituteMarkers } from '../../flow-frontend/expr-ir.js';
import { restoreControlChars } from '../../expression/restore.js';
import { stepPath } from '../../common/report.js';
import { validateScheduleStep } from '../../common/schedule-validate.js';

export const BUN_MARKER_MAP = {
  v: 'v.{stmt}',
  for: 'c.for.{stmt}',
  // In parentheses: m::double(21) calls whichever of the two is there. Without them the
  // call bound to the second one only, and `await` or `typeof` to the first one only.
  m: '(c.module?.{stmt}||flow.module?.{stmt})',
  f: 'c.form.{stmt}',
};

/**
 * Lower a runtime-independent ExprIR descriptor back into the exact JS expression string
 * expected by the Bun Nunjucks block templates (byte-identical to legacy transformExpression).
 */
export function emitJsExpr(expr) {
  if (expr === undefined) return undefined;
  if (expr === null || typeof expr !== 'object') {
    return JSON.stringify(expr);
  }
  if (Array.isArray(expr)) {
    const items = expr.map((item) => {
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') return 'null';
      return emitJsExpr(item);
    });
    return `[${items.join(',')}]`;
  }
  if (isExprIR(expr)) {
    switch (expr.$expr) {
      case 'v':
        return restoreControlChars(`v.${expr.path}`);
      case 'for':
        return restoreControlChars(`c.for.${expr.path}`);
      case 'm':
        return restoreControlChars(`(c.module?.${expr.path}||flow.module?.${expr.path})`);
      case 'f':
        return restoreControlChars(`c.form.${expr.path}`);
      case 'e':
        return restoreControlChars(substituteMarkers(expr.source, BUN_MARKER_MAP));
      case 'raw-e':
        return restoreControlChars(expr.source);
      case 'object': {
        const pairs = [];
        for (const [k, v] of expr.entries) {
          if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
          pairs.push(`${JSON.stringify(k)}:${emitJsExpr(v)}`);
        }
        return `{${pairs.join(',')}}`;
      }
    }
  }

  const pairs = [];
  for (const key of Object.keys(expr)) {
    const v = expr[key];
    if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
    pairs.push(`${JSON.stringify(key)}:${emitJsExpr(v)}`);
  }
  return `{${pairs.join(',')}}`;
}

function lowerCommonFields(t, { includeTypeCommon = true } = {}) {
  const keys = includeTypeCommon
    ? ['export', 'return', 'output', 'page', 'print', 'sleep', 'assert']
    : ['export', 'return', 'output'];
  for (const key of keys) {
    if (Reflect.has(t, key)) {
      t[key] = emitJsExpr(t[key]);
    }
  }
  if (Array.isArray(t.assign)) {
    for (const item of t.assign) {
      item.key = emitJsExpr(item.key);
      item.value = emitJsExpr(item.value);
    }
  }
  if (Array.isArray(t.result)) {
    for (const item of t.result) {
      item.key = emitJsExpr(item.key);
      item.value = emitJsExpr(item.value);
    }
  }
}

function lowerNodeToBun(node) {
  const t = node.context?.transform;
  if (!t) return;

  if (node.type === 'workflow' || node.type === 'subworkflow') {
    return;
  }

  // Branch condition on switch/if child nodes
  if (Reflect.has(t, 'condition') && node.parent?.type === 'switch') {
    t.condition = emitJsExpr(t.condition);
  }

  switch (node.type) {
    case 'call':
      if (node.context?.isBinCall) {
        if (node.context.binHasArgs) t.args = emitJsExpr(t.args);
        if (t.timeout !== undefined) t.timeout = emitJsExpr(t.timeout);
        if (t.maxBytes !== undefined) t.maxBytes = emitJsExpr(t.maxBytes);
        if (Reflect.has(node.definition, 'env') && node.definition.env !== undefined) t.env = emitJsExpr(t.env);
        if (Reflect.has(node.definition, 'cwd') && node.definition.cwd !== undefined) t.cwd = emitJsExpr(t.cwd);
      } else {
        if (node.target?.atom?.doc?.type === 'function') {
          if (Reflect.has(t, 'from')) t.from = emitJsExpr(t.from);
          else if (Reflect.has(t, 'import')) t.import = emitJsExpr(t.import);
          else if (Reflect.has(t, 'call')) t.call = emitJsExpr(t.call);
        } else if (Reflect.has(t, 'libExp')) {
          t.libExp = isExprIR(t.libExp) && t.libExp.$expr === 'e'
            ? emitJsExpr({ $expr: 'e', source: `LIBRARY.${t.libExp.source}` })
            : emitJsExpr(t.libExp);
        }
        if (node.context?.shorthand === 'shell' && t.args && typeof t.args === 'object' && !Array.isArray(t.args)) {
          const shellKeys = isExprIR(t.args)
            ? (t.args.$expr === 'object' && Array.isArray(t.args.entries) ? t.args.entries.map(([k]) => k) : null)
            : Object.keys(t.args);
          if (shellKeys && !shellKeys.some((k) => k === 'commands' || k === 'parallel' || k === 'fork')) {
            const got = shellKeys.length > 0 ? shellKeys.join(', ') : 'empty object';
            const hint = shellKeys.includes('steps')
              ? " 'steps:' is only valid inside a command group under 'commands:' — write 'commands:' at the top level of 'shell:'."
              : " Write 'commands:', 'parallel:', or 'fork:' at the top level of 'shell:'.";
            console.warn(
              `Warning: Step ${node.indexKey} has a 'shell:' object with nothing to run (got ${got}).${hint}`
            );
          }
        }
        if (t.args) t.args = emitJsExpr(t.args);
        if (t.new) t.new = emitJsExpr(t.new);
        if (t.context) t.context = emitJsExpr(t.context);
      }
      lowerCommonFields(t);
      break;

    case 'new':
      if (node.target?.atom?.doc?.type === 'function') {
        if (Reflect.has(t, 'from')) t.from = emitJsExpr(t.from);
        else if (Reflect.has(t, 'import')) t.import = emitJsExpr(t.import);
      }
      if (t.args) t.args = emitJsExpr(t.args);
      if (t.new) t.new = emitJsExpr(t.new);
      lowerCommonFields(t);
      break;

    case 'pipeline':
      if (node.context?.pipelineHasInput) t.input = emitJsExpr(t.input);
      if (node.context?.pipelineHasArgs) t.args = emitJsExpr(t.args);
      if (t.timeout !== undefined) t.timeout = emitJsExpr(t.timeout);
      if (Reflect.has(node.definition, 'isolate') && node.definition.isolate !== undefined) t.isolate = emitJsExpr(t.isolate);
      if (Reflect.has(node.definition, 'env') && node.definition.env !== undefined) t.env = emitJsExpr(t.env);
      if (Reflect.has(node.definition, 'cwd') && node.definition.cwd !== undefined) t.cwd = emitJsExpr(t.cwd);
      lowerCommonFields(t);
      break;

    case 'http':
      if (t.http) {
        if (t.http.url) t.http.url = emitJsExpr(t.http.url);
        if (t.http.headers) t.http.headers = emitJsExpr(t.http.headers);
        if (t.http.body !== undefined) t.http.body = emitJsExpr(t.http.body);
        if (t.http.params) t.http.params = emitJsExpr(t.http.params);
        if (t.http.timeout) t.http.timeout = emitJsExpr(t.http.timeout);
      }
      lowerCommonFields(t);
      break;

    case 'form':
      if (t.props) t.props = emitJsExpr(t.props);
      lowerCommonFields(t);
      break;

    case 'for':
      if (t.for) t.for.in = emitJsExpr(t.for.in);
      lowerCommonFields(t);
      break;

    case 'next':
      t.next = emitJsExpr(t.next);
      lowerCommonFields(t);
      break;

    case 'raise':
      t.raise = emitJsExpr(t.raise);
      if (Reflect.has(t, 'page')) t.page = emitJsExpr(t.page);
      if (Reflect.has(t, 'print')) t.print = emitJsExpr(t.print);
      if (Reflect.has(t, 'sleep')) t.sleep = emitJsExpr(t.sleep);
      if (Reflect.has(t, 'assert')) t.assert = emitJsExpr(t.assert);
      break;

    case 'receive':
      if (t.receiveFor !== undefined) t.receiveFor = emitJsExpr(t.receiveFor);
      if (t.receiveUntil !== undefined) t.receiveUntil = emitJsExpr(t.receiveUntil);
      if (t.receiveTell !== undefined) t.receiveTell = emitJsExpr(t.receiveTell);
      if (t.receiveAsk !== undefined) t.receiveAsk = emitJsExpr(t.receiveAsk);
      break;

    case 'retry':
      if (t.retry) {
        if (t.retry.attempts && typeof node.definition?.retry?.attempts === 'string') {
          t.retry.attempts = emitJsExpr(t.retry.attempts);
        }
        if (t.retry.delay && typeof node.definition?.retry?.delay === 'string') {
          t.retry.delay = emitJsExpr(t.retry.delay);
        }
        if (t.retry.maxDelay && typeof node.definition?.retry?.maxDelay === 'string') {
          t.retry.maxDelay = emitJsExpr(t.retry.maxDelay);
        }
        if (t.retry.onRetry) {
          t.retry.onRetry = emitJsExpr(t.retry.onRetry);
        }
      }
      lowerCommonFields(t, { includeTypeCommon: false });
      break;

    case 'schedule':
      if (t.schedule) {
        const { normalizedEnabled, normalizedTimezone } = validateScheduleStep({
          runtime: 'bun',
          stepLabel: stepPath(node),
          cron: t.schedule.cron,
          timezone: t.schedule.timezone,
          enabled: t.schedule.enabled,
        });
        t.schedule.enabled = normalizedEnabled;
        t.schedule.timezone = normalizedTimezone;
        if (t.schedule.cron && typeof node.definition?.schedule?.cron === 'string') {
          t.schedule.cron = emitJsExpr(t.schedule.cron);
        }
        if (typeof t.schedule.timezone === 'string' || isExprIR(t.schedule.timezone)) {
          t.schedule.timezone = emitJsExpr(t.schedule.timezone);
        }
        if (typeof t.schedule.enabled === 'string' || isExprIR(t.schedule.enabled)) {
          t.schedule.enabled = emitJsExpr(t.schedule.enabled);
        }
      }
      lowerCommonFields(t, { includeTypeCommon: false });
      break;

    default:
      lowerCommonFields(t);
      break;
  }
}

/**
 * Walk every resolved node in `root` and lower its `ExprIR` transform fields into JS source
 * strings for the Bun Nunjucks templates.
 */
export function lowerTreeToBun(root) {
  const walk = (node) => {
    lowerNodeToBun(node);
    for (const child of node.childs || []) {
      walk(child);
    }
  };
  for (const flow of root.childs || []) {
    walk(flow);
  }
}
