/**
 * Closed, pure, non-mutating build view for Bun `build.js.njk` and `build/<part>.njk`.
 */
import { buildProjectView } from './project.js';

export function buildBuildView(atom, opts = {}) {
  const wsPaths = opts.workspacePaths;
  if (
    !wsPaths ||
    typeof wsPaths.workspaceFromRoot !== 'string' ||
    !wsPaths.workspaceFromRoot.trim() ||
    typeof wsPaths.rootFromWorkspace !== 'string' ||
    !wsPaths.rootFromWorkspace.trim()
  ) {
    throw new Error(
      'buildBuildView requires opts.workspacePaths with non-empty workspaceFromRoot and rootFromWorkspace strings.'
    );
  }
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
    cliAppEnabled: project.isFlow && features.cli?.app?.enabled === true,
    appDir: features.app?.dir || './dist/app/esm',
    appAsked: features.app?.asked === true,
    appIconFrom: features.app_icon?.from ?? null,
    appIconName: features.app_icon?.name ?? null,
    pageOnly: opts.pageOnly === true,
    cliEnabled: project.cliEnabled,
    cliDir: features.cli?.dir || './dist/cli/esm',
    projectFormat: project.format,
    workspaceFromRoot: wsPaths.workspaceFromRoot,
    rootFromWorkspace: wsPaths.rootFromWorkspace,
  };
}
