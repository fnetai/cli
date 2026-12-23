/**
 * Closed, pure, non-mutating project view shared by Bun and Rust templates.
 *
 * Single owner of shared project facts (`format`, `esmEnabled`, `cjsLibrary`, `dtsEnabled`,
 * `cssEnabled`, `copyEnabled`, `hostEnabled`, `cliEnabled`, `secretsEnabled`, default entry
 * files, `fargs`, and `printSteps`) so sibling view modules derive from here instead of
 * recomputing rules independently.
 */
import { resolvePrintSteps } from '../print-steps.js';

export function buildProjectView(atom, { kind = 'node', runtime = 'bun' } = {}) {
  const features = atom?.doc?.features || {};
  const ps = resolvePrintSteps(features.print_steps);
  const format = features.project?.format || features.project_format || 'esm';
  const fargsRaw = features.cli?.fargs && typeof features.cli.fargs === 'object' ? features.cli.fargs : null;
  const fargsEnabled = Boolean(fargsRaw && fargsRaw.enabled !== false);
  return {
    kind: kind === 'flow' ? 'flow' : 'node',
    isFlow: kind === 'flow',
    runtime: runtime === 'rust' ? 'rust' : 'bun',
    format,
    cliEnabled: features.cli?.enabled === true,
    secretsEnabled: features.secrets_enabled === true,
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
      default: fargsEnabled ? (fargsRaw.default ?? null) : null,
      tags: fargsEnabled && Array.isArray(fargsRaw.tags) ? [...fargsRaw.tags] : [],
    },
    printSteps: ps.enabled === true,
    printStepsTimestamp: ps.timestamp === true,
  };
}
