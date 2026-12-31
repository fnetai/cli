/**
 * Closed, pure, non-mutating build view for Bun `build.js.njk` and `build/<part>.njk`.
 */
import { buildProjectView } from './project.js';
import { splitCopyTargetsForApp } from '../copy-targets.js';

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
  const appDir = features.app?.dir || './dist/app/esm';
  const appEnabled = features.app?.enabled === true;
  const cliAppEnabled = opts.pageOnly !== true && project.isFlow && features.cli?.app?.enabled === true;
  const rawCopyTargets = Array.isArray(features.copy_targets) ? features.copy_targets : [];
  const split = cliAppEnabled && features.app?.enabled !== false && project.copyEnabled
    ? splitCopyTargetsForApp(rawCopyTargets, appDir)
    : { pageTargets: [], otherTargets: rawCopyTargets };
  return {
    isFlow: project.isFlow,
    target: features.runtime?.target ?? '',
    esmEnabled: project.esmEnabled,
    cjsLibrary: project.cjsLibrary,
    dtsEnabled: project.dtsEnabled,
    cssEnabled: project.cssEnabled,
    sourcemapBun: features.sourcemap_bun ?? 'external',
    copyEnabled: project.copyEnabled,
    // Guaranteed arrays by init-features/copy.js:32 and splitCopyTargetsForApp.
    copyTargets: split.otherTargets,
    pageCopyTargets: split.pageTargets,
    hostEnabled: project.hostEnabled,
    // Guaranteed array by runtimes/bun/js-frontend-hooks.js:235.
    hostFlows: Array.isArray(features.host_flows) ? features.host_flows : [],
    appEnabled,
    cliAppEnabled,
    appDir,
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
