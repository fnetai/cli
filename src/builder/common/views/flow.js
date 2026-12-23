/**
 * Closed, pure, non-mutating flow view for Bun `engine.js`, `workflow/`, `blocks/`, and `macros/`.
 */
import { resolvePrintSteps } from '../print-steps.js';

export function buildFlowView(atom) {
  const features = atom?.doc?.features || {};
  const ps = resolvePrintSteps(features.print_steps);
  return {
    formEnabled: features.form_enabled === true,
    backEnabled: features.back === true,
    parallelEnabled: features.parallel_enabled === true,
    receiveAskEnabled: features.receive_ask_enabled === true,
    secretsEnabled: features.secrets_enabled === true,
    printSteps: ps.enabled === true,
    printStepsTimestamp: ps.timestamp === true,
    printRunners: features.print_runners === true,
    printFormMounts: features.print_form_mounts === true,
    printModuleFinalNext: features.print_module_final_next === true,
    scheduleEnabled: features.schedule_enabled === true,
    httpEnabled: features.http_enabled === true,
    callBinEnabled: features.call_bin_enabled === true,
    shellEnabled: features.shell_enabled === true,
    pipelineEnabled: features.pipeline_enabled === true,
  };
}
