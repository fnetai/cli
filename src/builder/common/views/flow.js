/**
 * Closed, pure, non-mutating flow view for Bun `src/default/{engine,workflow,blocks,macros}`.
 */
import { buildProjectView } from './project.js';

export function buildFlowView(atom, { flow = null, tool = false } = {}) {
  if (!flow || typeof flow !== 'object') {
    throw new Error('buildFlowView requires a flow object.');
  }
  const features = atom?.doc?.features || {};
  const project = buildProjectView(atom, { kind: 'flow', runtime: 'bun' });
  const ps = features.print_steps;
  return {
    formEnabled: Boolean(
      !tool &&
      flow.name !== 'cli' &&
      flow.definition?.features?.server !== true &&
      features.form_enabled
    ),
    backEnabled: flow.definition?.features?.back === true,
    historyEnabled: flow.definition?.features?.history === true,
    secretsEnabled: project.secretsEnabled,
    needsRedaction: project.needsRedaction,
    receiveAskEnabled: features.receive_ask_enabled === true,
    printSteps: Boolean(ps === true || (ps && ps.enabled !== false)),
    printStepsTimestamp: Boolean(ps && ps.timestamp === true),
    printRunners: Boolean(features.print_runners),
    printFormMounts: Boolean(features.print_form_mounts),
    printModuleFinalNext: Boolean(features.print_module_final_next),
    cjsCompat: features.project?.format === 'cjs' || Boolean(features.library_cjs),
    parallelEnabled: features.parallel_enabled === true,
    parallelCancelEnabled: features.parallel_cancel_enabled === true,
  };
}
