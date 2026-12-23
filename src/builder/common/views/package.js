/**
 * Closed, pure, non-mutating package view for Bun `package.json.njk`.
 */
import { buildProjectView } from './project.js';

export function buildPackageView(atom, opts = {}) {
  const project = opts.projectView || buildProjectView(atom, opts);
  const doc = atom?.doc || {};
  const features = doc.features || {};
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
    mcpEnabled: features.cli?.mcp?.enabled === true,
    appDir: features.app?.dir ?? '',
    playEnabled: project.isFlow && features.play?.enabled === true,
    typeLabel: project.kind,
    npmAuthor: doc['npm::author'] ?? null,
    npmDescription: doc['npm::description'] ?? null,
    npmBin: doc['npm::bin'] ?? null,
  };
}
