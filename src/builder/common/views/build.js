/**
 * Closed, pure, non-mutating build view for Bun `build.js.njk` and `build/<part>.njk`.
 */
export function buildBuildView(atom, { kind = 'node' } = {}) {
  const features = atom?.doc?.features || {};
  const format = features.project?.format || features.project_format || 'esm';
  return {
    isFlow: kind === 'flow',
    target: features.runtime?.target ?? '',
    esmEnabled: features.esm_enabled !== false,
    cjsLibrary: features.library_cjs === true,
    dtsEnabled: features.dts_enabled === true,
    cssEnabled: features.css_enabled === true,
    sourcemapBun: features.sourcemap_bun ?? 'external',
    copyEnabled: features.copy_enabled === true,
    copyTargets: Array.isArray(features.copy_targets) ? features.copy_targets : [],
    hostEnabled: features.host_enabled === true,
    hostFlows: Array.isArray(features.host_flows) ? features.host_flows : [],
    appEnabled: features.app?.enabled === true,
    appFormat: features.app?.format ?? 'esm',
    appIconFrom: features.app_icon?.from ?? null,
    appIconName: features.app_icon?.name ?? null,
    cliEnabled: features.cli?.enabled === true,
    cliOutputFile: features.cli?.output?.file ?? '',
    projectFormat: format,
  };
}
