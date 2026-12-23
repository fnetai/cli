/**
 * Closed, pure, non-mutating app view for Bun `src/app/<file>`.
 */
import { buildProjectView } from './project.js';

export function buildAppView(atom, opts = {}) {
  const project = opts.projectView || buildProjectView(atom, opts);
  const features = atom?.doc?.features || {};
  const app = features.app || {};
  // Guaranteed plain object when app.enabled === true (init-features/app-icon.js:77,83,93,105,112,132).
  const icon = features.app_icon && typeof features.app_icon === 'object'
    ? {
        href: features.app_icon.href ?? null,
        from: features.app_icon.from ?? null,
        name: features.app_icon.name ?? null,
        type: features.app_icon.type ?? null,
      }
    : null;
  return {
    isFlow: project.isFlow,
    enabled: app.enabled === true,
    react: app.react === true,
    reactVersion: features.react_version ?? null,
    reactAppStateEnabled: features.react_app_state_enabled === true,
    multiple: features.multiple === true,
    export: app.export === true,
    extend: app.extend === true,
    format: app.format ?? 'esm',
    dir: app.dir ?? 'dist/app/esm',
    props: app.props ?? null,
    cssExtract: features.css?.options?.extract === true,
    icon,
    defaultEntryFile: project.appDefaultEntryFile,
    mainDefaultEntryFile: project.mainDefaultEntryFile,
    entryFile: features.app_default_entry_file || features.main_default_entry_file || project.mainDefaultEntryFile,
  };
}
