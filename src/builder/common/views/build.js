/**
 * Closed, pure, non-mutating build view for Bun `build.js.njk` and `build/<part>.njk`.
 */
import { buildProjectView } from './project.js';

export function buildBuildView(atom, opts = {}) {
  const project = opts.projectView || buildProjectView(atom, opts);
  const features = atom?.doc?.features || {};
  return {
    isFlow: project.isFlow,
    target: features.runtime?.target ?? '',
    esmEnabled: project.esmEnabled,
    cjsLibrary: project.cjsLibrary,
    dtsEnabled: project.dtsEnabled,
    cssEnabled: project.cssEnabled,
    sourcemapBun: features.sourcemap_bun ?? 'external',
    copyEnabled: project.copyEnabled,
    // Guaranteed array by init-features/copy.js:32.
    copyTargets: Array.isArray(features.copy_targets) ? features.copy_targets : [],
    hostEnabled: project.hostEnabled,
    // Guaranteed array by runtimes/bun/js-frontend-hooks.js:235.
    hostFlows: Array.isArray(features.host_flows) ? features.host_flows : [],
    appEnabled: features.app?.enabled === true,
    appFormat: features.app?.format ?? 'esm',
    appDir: features.app?.dir || './dist/app/esm',
    appAsked: features.app?.asked === true,
    appIconFrom: features.app_icon?.from ?? null,
    appIconName: features.app_icon?.name ?? null,
    cliEnabled: project.cliEnabled,
    cliDir: features.cli?.dir || './dist/cli/esm',
    cliOutputFile: features.cli?.output?.file ?? '',
    projectFormat: project.format,
  };
}
