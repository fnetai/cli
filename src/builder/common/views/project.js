/**
 * Closed, pure, non-mutating project view shared by Bun and Rust templates.
 */
import { resolvePrintSteps } from '../print-steps.js';

export function buildProjectView(atom, { kind = 'node', runtime = 'bun' } = {}) {
  const features = atom?.doc?.features || {};
  const ps = resolvePrintSteps(features.print_steps);
  const format = features.project?.format || features.project_format || 'esm';
  return {
    kind: kind === 'flow' ? 'flow' : 'node',
    isFlow: kind === 'flow',
    runtime: runtime === 'rust' ? 'rust' : 'bun',
    format,
    cliEnabled: features.cli?.enabled === true,
    secretsEnabled: features.secrets_enabled === true,
    esmEnabled: features.esm_enabled !== false,
    cjsLibrary: features.library_cjs === true,
    dtsEnabled: features.dts_enabled === true,
    cssEnabled: features.css_enabled === true,
    copyEnabled: features.copy_enabled === true,
    hostEnabled: features.host_enabled === true,
    printSteps: ps.enabled === true,
    printStepsTimestamp: ps.timestamp === true,
  };
}
