/**
 * Closed, pure, non-mutating app view for Bun `src/app/<file>`.
 */
export function buildAppView(atom, { kind = 'node' } = {}) {
  const features = atom?.doc?.features || {};
  const app = features.app || {};
  const icon = features.app_icon && typeof features.app_icon === 'object'
    ? {
        from: features.app_icon.from ?? null,
        name: features.app_icon.name ?? null,
        type: features.app_icon.type ?? null,
      }
    : null;
  return {
    isFlow: kind === 'flow',
    enabled: app.enabled === true,
    react: app.react === true,
    reactVersion: typeof features.react_version === 'number' ? features.react_version : null,
    reactAppStateEnabled: features.react_app_state_enabled === true,
    multiple: features.multiple === true,
    export: app.export === true,
    extend: app.extend === true,
    format: app.format ?? 'esm',
    dir: app.dir ?? 'dist/app/esm',
    props: app.props ?? null,
    cssExtract: features.css?.options?.extract === true,
    icon,
    defaultEntryFile: features.app_default_entry_file ?? 'index.js',
    mainDefaultEntryFile: features.main_default_entry_file ?? 'index.js',
  };
}
