/**
 * Closed, pure, non-mutating host view for Bun `src/host/index.js.njk`.
 */
export function buildHostView(atom) {
  const features = atom?.doc?.features || {};
  return {
    enabled: features.host_enabled === true,
    defaultEntryFile: features.main_default_entry_file ?? 'index.js',
    secretsEnabled: features.secrets_enabled === true,
  };
}
