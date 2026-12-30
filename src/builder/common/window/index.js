/**
 * Orchestrates `fnet window` and `fnet window:compile`.
 */
import fs from 'node:fs';
import path from 'node:path';
import needBun from '../need-bun.js';
import { buildWindowView, defaultWindowIdentifier } from '../views/window.js';
import { checkWindowPrereqs } from './prereqs.js';
import { renderWindowProject } from './render.js';
import {
  buildAndRunWindow,
  compileWindowBundle,
  getHostTargetTriple,
  prepareBundledProgram,
} from './run.js';
import { loadValidatedWindowIcon, validateWindowIdentifier, validateWindowVersion } from './validate.js';

export function getWindowConfig(project) {
  const parsed = project?.projectFileParsed || {};
  const cliApp = parsed?.features?.cli?.app;
  const appEnabled = cliApp === true || (cliApp !== null && typeof cliApp === 'object' && cliApp.enabled === true);
  if (!appEnabled) {
    throw new Error('fnet window requires features.cli.app.enabled: true in the project file.');
  }
  const rawWindow = cliApp && typeof cliApp === 'object' ? cliApp.window : undefined;
  const windowEnabled = rawWindow === true || (rawWindow !== null && typeof rawWindow === 'object' && rawWindow.enabled === true);
  if (!windowEnabled) {
    throw new Error('fnet window requires features.cli.app.window.enabled: true in the project file.');
  }
  return rawWindow && typeof rawWindow === 'object' ? rawWindow : { enabled: true };
}

function findRustProgramBinary(workspaceDir, binName) {
  const exe = process.platform === 'win32' ? `${binName}.exe` : binName;
  const binDir = path.join(workspaceDir, '.bin');
  const direct = path.join(binDir, exe);
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) return direct;
  if (fs.existsSync(binDir)) {
    for (const entry of fs.readdirSync(binDir, { withFileTypes: true })) {
      if (entry.isFile() && !entry.name.endsWith('.fbin.json')) return path.join(binDir, entry.name);
    }
  }
  const targetRoot = process.env.CARGO_TARGET_DIR
    ? path.resolve(workspaceDir, process.env.CARGO_TARGET_DIR)
    : path.join(workspaceDir, 'target');
  for (const profile of ['release', 'debug']) {
    const candidate = path.join(targetRoot, profile, exe);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  throw new Error(`Compiled Rust program binary not found under ${workspaceDir}. Run fnet build first.`);
}

export async function runWindowCommand({ context, compile = false }) {
  const project = context.project;
  const parsed = project?.projectFileParsed || {};
  const windowCfg = getWindowConfig(project);
  const isRust = project?.runtime?.type === 'rust';
  const atom = { doc: parsed };
  const workspaceDir = context.projectDir;
  const windowDir = path.join(workspaceDir, '.window');

  // Validate version, identifier, and icon before compiling either the program sidecar or Cargo crate.
  const previewView = buildWindowView(atom);
  validateWindowVersion(previewView.version);
  validateWindowIdentifier(previewView.identifier);
  loadValidatedWindowIcon(parsed, project.projectDir);

  const { bunPath } = await checkWindowPrereqs({ needTauriCli: compile });

  const binName = parsed.name || 'app';
  const rustBinPath = isRust ? findRustProgramBinary(workspaceDir, binName) : '';
  const bunEntryPath = isRust ? '' : path.join(workspaceDir, 'dist', 'cli', 'esm', 'index.js');

  if (!compile) {
    const programCmd = isRust ? rustBinPath : needBun('to run the project inside the window');
    const programEntry = isRust ? '' : bunEntryPath;
    if (!isRust && !fs.existsSync(bunEntryPath)) {
      throw new Error(`Built Bun CLI entry not found at ${bunEntryPath}. Run fnet build first.`);
    }
    await renderWindowProject({
      atom,
      projectRoot: project.projectDir,
      outDir: windowDir,
      bundleActive: false,
      sidecarExternalBin: '',
      programCmd,
      programEntry,
      programBundled: false,
    });
    await buildAndRunWindow({ windowDir, cwd: workspaceDir });
    return;
  }

  const defaultId = defaultWindowIdentifier(parsed.name || 'fnet-window');
  if (!windowCfg.identifier || windowCfg.identifier === defaultId) {
    console.warn(
      `Warning: using default window identifier "${defaultId}". ` +
      'Set features.cli.app.window.identifier to your own reverse-DNS ID before distributing this app.'
    );
  }

  const triple = await getHostTargetTriple();
  const aot = parsed?.features?.cli?.aot === true;
  const { sidecarExternalBin, bundledName } = await prepareBundledProgram({
    windowDir,
    workspaceDir,
    isRust,
    rustBinPath,
    bunEntryPath,
    triple,
    aot,
  });

  await renderWindowProject({
    atom,
    projectRoot: project.projectDir,
    outDir: windowDir,
    bundleActive: true,
    sidecarExternalBin,
    programCmd: bundledName,
    programEntry: '',
    programBundled: true,
  });
  await compileWindowBundle({ windowDir, bunPath, isRust });
}
