/**
 * Closed, pure, non-mutating flow view for Bun `src/default/{engine,workflow,blocks,macros}`.
 */
export function buildFlowView(atom, { flow = null, tool = false } = {}) {
  if (!flow || typeof flow !== 'object') {
    throw new Error('buildFlowView requires a flow object.');
  }
  const features = atom?.doc?.features || {};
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
    secretsEnabled: features.secrets_enabled === true,
    receiveAskEnabled: features.receive_ask_enabled === true,
    printSteps: Boolean(ps === true || (ps && ps.enabled !== false)),
    printStepsTimestamp: Boolean(ps && ps.timestamp === true),
    printRunners: Boolean(features.print_runners),
    printFormMounts: Boolean(features.print_form_mounts),
    printModuleFinalNext: Boolean(features.print_module_final_next),
    cjsCompat: features.project?.format === 'cjs' || Boolean(features.library_cjs),
    parallelEnabled: features.parallel_enabled === true,
  };
}
