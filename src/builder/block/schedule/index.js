import initCommonResolve from '../common/init-common-resolve.js';
import { stepPath } from '../../common/report.js';
import { assertValidScheduleCron, assertValidScheduleTimezone } from '../../common/schedule-validate.js';

async function hits({ node }) {
  return node.definition.hasOwnProperty('schedule');
}

async function init({ node, initNode }) {
  node.type = 'schedule';

  // Support shorthand (string) and full object syntax
  const scheduleConfig = node.definition.schedule;

  let scheduleSettings;

  if (typeof scheduleConfig === 'string') {
    // Shorthand: schedule: "*/5 * * * *"
    scheduleSettings = {
      cron: scheduleConfig,
      timezone: null,
      enabled: true
    };
  } else if (typeof scheduleConfig === 'object' && scheduleConfig !== null) {
    // Full object: schedule: { cron: "...", timezone: "...", enabled: true }
    const rawTz = scheduleConfig.timezone;
    if (rawTz !== undefined && rawTz !== null && typeof rawTz !== 'string') {
      throw new Error(`Schedule step ${stepPath(node)} timezone must be a string or null`);
    }
    const rawEnabled = scheduleConfig.enabled;
    if (rawEnabled !== undefined && rawEnabled !== null && typeof rawEnabled !== 'boolean' && typeof rawEnabled !== 'string') {
      throw new Error(`Schedule step ${stepPath(node)} enabled must be a boolean or expression string`);
    }
    scheduleSettings = {
      cron: scheduleConfig.cron,
      timezone: rawTz === '' ? null : (rawTz ?? null),
      enabled: rawEnabled === undefined || rawEnabled === null ? true : rawEnabled
    };
  } else {
    throw new Error(`Schedule step ${stepPath(node)} requires a cron expression string or object`);
  }

  // Validate cron expression
  if (!scheduleSettings.cron || typeof scheduleSettings.cron !== 'string') {
    throw new Error(`Schedule step ${stepPath(node)} requires a valid cron expression`);
  }

  // Store schedule configuration back to definition (normalized)
  node.definition.schedule = scheduleSettings;

  // Extract child definition (everything except 'schedule')
  const { schedule, ...childDef } = node.definition;

  // print: and assert: of the step are the task's, as the rest of the step is: the child has
  // them and says them each time the task runs. Left on the step too, they were written into
  // it as they stand, not read as expressions: with e:: the build failed, a plain text failed
  // the run when the task was set, and only a value that is JavaScript as it stands ran, once
  // more than the task did (fnetai/cli#153).
  delete node.definition.print;
  delete node.definition.assert;

  // Create child node from remaining properties
  const childNode = {
    name: `${node.name}_scheduled`,
    childs: [],
    parent: node,
    definition: childDef,
    index: 0,
    context: {}
  };

  node.childs.push(childNode);
  await initNode({ node: childNode });

  node.resolve = resolve;
}

async function resolve({ node, transformExpression, resolveNextBlock }) {
  node.context.transform = node.context.transform || structuredClone(node.definition);
  const transform = node.context.transform;

  // Transform schedule properties (in case they contain expressions)
  if (transform.schedule) {
    if (transform.schedule.cron && typeof transform.schedule.cron === 'string') {
      transform.schedule.cron = await transformExpression(transform.schedule.cron);
    }
    if (typeof transform.schedule.timezone === 'string') {
      transform.schedule.timezone = await transformExpression(transform.schedule.timezone);
    }
    if (typeof transform.schedule.enabled === 'string') {
      transform.schedule.enabled = await transformExpression(transform.schedule.enabled);
    }
    // Validate literal cron and timezone at build time (expressions are ExprIR objects, not strings)
    if (typeof transform.schedule.cron === 'string') {
      assertValidScheduleCron(transform.schedule.cron, stepPath(node));
    }
    if (typeof transform.schedule.timezone === 'string') {
      assertValidScheduleTimezone(transform.schedule.timezone, stepPath(node));
    }
  }

  await initCommonResolve({ node, transformExpression });

  resolveNextBlock({ node });
}

export default {
  hits,
  init,
  resolve
};

