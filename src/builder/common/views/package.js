/**
 * Closed, pure, non-mutating package view for Bun `package.json.njk`.
 */
export function buildPackageView(atom, { kind = 'node' } = {}) {
  const doc = atom?.doc || {};
  const features = doc.features || {};
  const format = features.project?.format || features.project_format || 'esm';
  return {
    isFlow: kind === 'flow',
    projectFormat: format,
    esmEnabled: features.esm_enabled !== false,
    cjsLibrary: features.library_cjs === true,
    dtsEnabled: features.dts_enabled === true,
    appEnabled: features.app?.enabled === true,
    appFormat: features.app?.format ?? 'esm',
    cliEnabled: features.cli?.enabled === true,
    cliOutputFile: features.cli?.output?.file ?? '',
    cliBin: features.cli?.bin ?? null,
    mcpEnabled: features.cli?.mcp?.enabled === true,
    secretsEnabled: features.secrets_enabled === true,
    playEnabled: features.play?.enabled === true,
    typeLabel: kind === 'flow' ? 'flow' : 'node',
    npmAuthor: doc['npm::author'] ?? null,
    npmDescription: doc['npm::description'] ?? null,
    npmBin: doc['npm::bin'] ?? null,
  };
}
