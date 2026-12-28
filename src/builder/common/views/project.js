/**
 * Closed, pure, non-mutating project view shared by Bun and Rust templates.
 *
 * Single owner of shared project facts (`format`, `esmEnabled`, `cjsLibrary`, `dtsEnabled`,
 * `cssEnabled`, `copyEnabled`, `hostEnabled`, `cliEnabled`, `secretsEnabled`, default entry
 * files, and `fargs`) so sibling view modules derive from here instead of recomputing rules
 * independently.
 */
export function buildProjectView(atom, { kind = 'node', runtime = 'bun' } = {}) {
  const features = atom?.doc?.features || {};
  const format = features.project?.format || features.project_format || 'esm';
  const cliEnabled = features.cli?.enabled === true;
  const secretsEnabled = features.secrets_enabled === true;
  const mcpSdk2 = cliEnabled && features.cli?.mcp?.enabled === true && features.cli?.mcp?.sdk === 2;
  const needsRedaction = Boolean(secretsEnabled || mcpSdk2);
  const fargsRaw = features.cli?.fargs ?? null;
  const fargsObj = fargsRaw && typeof fargsRaw === 'object' ? fargsRaw : null;
  const fargsEnabled = fargsRaw === true || Boolean(fargsObj && fargsObj.enabled !== false);
  return {
    kind: kind === 'flow' ? 'flow' : 'node',
    isFlow: kind === 'flow',
    runtime: runtime === 'rust' ? 'rust' : 'bun',
    format,
    cliEnabled,
    secretsEnabled,
    mcpSdk2,
    needsRedaction,
    // Match exact template truthiness (`{% if ...esm_enabled === true %}` / truthy check)
    esmEnabled: features.esm_enabled === true,
    cjsLibrary: features.library_cjs === true,
    dtsEnabled: features.dts_enabled === true,
    cssEnabled: features.css_enabled === true,
    copyEnabled: features.copy_enabled === true,
    hostEnabled: features.host_enabled === true,
    mainDefaultEntryFile: features.main_default_entry_file ?? 'index.js',
    cliDefaultEntryFile: features.cli_default_entry_file ?? 'index.js',
    appDefaultEntryFile: features.app_default_entry_file ?? 'index.js',
    fargs: {
      enabled: fargsEnabled,
      default: fargsEnabled ? (fargsObj?.default ?? null) : null,
      tags: fargsEnabled ? (fargsObj?.tags ?? null) : null,
    },
  };
}
