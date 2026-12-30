/**
 * Render `template/window/` into `.workspace/<ws>/.window/` using the sealed `buildWindowView`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { renderTemplatesDir } from '../render-template.js';
import resolveTemplatePath from '../../../utils/resolve-template-path.js';
import { buildWindowView } from '../views/window.js';

export async function renderWindowProject({
  atom,
  projectRoot,
  outDir,
  bundleActive = false,
  sidecarExternalBin = '',
  programCmd = '',
  programEntry = '',
  programBundled = false,
}) {
  fs.mkdirSync(outDir, { recursive: true });
  const windowView = buildWindowView(atom, {
    bundleActive,
    sidecarExternalBin,
    programCmd,
    programEntry,
    programBundled,
  });

  await renderTemplatesDir({
    dir: resolveTemplatePath('./template/window'),
    outDir,
    context: { windowView },
    copyUnmatchedAlso: true,
    overwriteExisting: true,
  });

  const cliApp = atom?.doc?.features?.cli?.app;
  const iconRel = cliApp && typeof cliApp === 'object' && cliApp.window && typeof cliApp.window === 'object'
    ? cliApp.window.icon
    : null;
  if (iconRel) {
    const iconSrc = path.resolve(projectRoot, iconRel);
    if (!fs.existsSync(iconSrc) || !fs.statSync(iconSrc).isFile()) {
      throw new Error(`Window icon not found: ${iconRel} (resolved to ${iconSrc}).`);
    }
    const iconDestDir = path.join(outDir, 'icons');
    fs.mkdirSync(iconDestDir, { recursive: true });
    fs.copyFileSync(iconSrc, path.join(iconDestDir, 'icon.png'));
  }

  return { windowView, outDir };
}
