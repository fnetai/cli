/**
 * Render `template/window/` into `.workspace/<ws>/.window/` using the sealed `buildWindowView`.
 * Preserves mtimes of unchanged files so Cargo does not rebuild untouched crates.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderTemplatesDir } from '../render-template.js';
import resolveTemplatePath from '../../../utils/resolve-template-path.js';
import { buildWindowView } from '../views/window.js';
import { loadValidatedWindowIcon, validateWindowIdentifier, validateWindowVersion } from './validate.js';

function writeBufferIfChanged(destPath, nextBuf) {
  if (fs.existsSync(destPath)) {
    const prevBuf = fs.readFileSync(destPath);
    if (prevBuf.equals(nextBuf)) return false;
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, nextBuf);
  return true;
}

function syncDirIfChanged(srcDir, dstDir) {
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(dstPath, { recursive: true });
      syncDirIfChanged(srcPath, dstPath);
    } else if (entry.isFile()) {
      writeBufferIfChanged(dstPath, fs.readFileSync(srcPath));
    }
  }
}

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
  const windowView = buildWindowView(atom, {
    bundleActive,
    sidecarExternalBin,
    programCmd,
    programEntry,
    programBundled,
  });

  // Fail fast before writing anything or invoking Cargo.
  validateWindowVersion(windowView.version);
  validateWindowIdentifier(windowView.identifier);
  const customIcon = loadValidatedWindowIcon(atom?.doc, projectRoot);

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-window-stage-'));
  try {
    await renderTemplatesDir({
      dir: resolveTemplatePath('./template/window'),
      outDir: stageDir,
      context: { windowView },
      copyUnmatchedAlso: true,
      overwriteExisting: true,
    });

    if (customIcon) {
      const iconDestDir = path.join(stageDir, 'icons');
      fs.mkdirSync(iconDestDir, { recursive: true });
      fs.writeFileSync(path.join(iconDestDir, 'icon.png'), customIcon.pngBuf);
      fs.writeFileSync(path.join(iconDestDir, 'icon.ico'), customIcon.icoBuf);
    }

    fs.mkdirSync(outDir, { recursive: true });
    syncDirIfChanged(stageDir, outDir);
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }

  return { windowView, outDir };
}
