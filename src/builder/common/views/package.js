/**
 * Closed, pure, non-mutating package view for Bun `package.json.njk`.
 */
import { buildProjectView } from './project.js';

function trimFlagOf(trim, { dev = false } = {}) {
  if (trim === false) return ' --no-trim';
  if (trim && typeof trim === 'object' && !Array.isArray(trim) && Array.isArray(trim.locales) && trim.locales.length > 0) {
    return ` --trim-locales=${trim.locales.map(String).join(',')}`;
  }
  if (trim === true || (trim && typeof trim === 'object')) return '';
  return dev ? ' --no-trim' : '';
}

export function buildPackageView(atom, opts = {}) {
  const project = opts.projectView || buildProjectView(atom, opts);
  const doc = atom?.doc || {};
  const features = doc.features || {};
  const trim = features.cli?.trim;
  return {
    projectFormat: project.format,
    esmEnabled: project.esmEnabled,
    cjsLibrary: project.cjsLibrary,
    dtsEnabled: project.dtsEnabled,
    appEnabled: features.app?.enabled === true,
    cliEnabled: project.cliEnabled,
    cliNodeOptions: features.cli?.node_options ?? '',
    cliInputFile: features.cli?.input?.file ?? '',
    cliOutputFile: features.cli?.output?.file ?? '',
    cliBinResolved: features.cli?.bin || doc['npm::bin'] || doc['name'] || atom?.id || '',
    cliCompileTrimFlag: trimFlagOf(trim, { dev: false }),
    cliCompileDevTrimFlag: trimFlagOf(trim, { dev: true }),
    mcpEnabled: features.cli?.mcp?.enabled === true,
    mcpShim: Boolean(
      features.cli?.mcp?.enabled === true &&
      features.cli?.mcp?.sdk === 2 &&
      !features.cli?.mcp?._core_uses_server_sdk
    ),
    appDir: features.app?.dir ?? '',
    playEnabled: project.isFlow && features.play?.enabled === true,
    typeLabel: project.kind,
    npmAuthor: doc['npm::author'] ?? null,
    npmDescription: doc['npm::description'] ?? null,
    npmBin: doc['npm::bin'] ?? null,
  };
}
