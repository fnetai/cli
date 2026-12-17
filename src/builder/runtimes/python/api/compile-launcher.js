import fs from 'node:fs';
import path from 'node:path';
import yaml from 'yaml';
import { sha256 } from '../../../../utils/fbin/compile.js';

function quotePosixSingle(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function escapeCmdDouble(value) {
  return String(value).replace(/%/g, '%%').replace(/"/g, '""');
}

/**
 * Inspect a built `.workspace/` directory and return Python compile metadata if it is a
 * Python fnode workspace, or `null` otherwise.
 */
export function readPythonWorkspaceMeta(workspaceDir) {
  const ymlPath = path.join(workspaceDir, 'fnode.yml');
  const setupPyPath = path.join(workspaceDir, 'setup.py');
  if (!fs.existsSync(ymlPath) && !fs.existsSync(setupPyPath)) return null;

  let doc = {};
  if (fs.existsSync(ymlPath)) {
    try {
      doc = yaml.parse(fs.readFileSync(ymlPath, 'utf8')) || {};
    } catch {
      doc = {};
    }
  }

  const isPython = doc?.features?.runtime?.type === 'python' || fs.existsSync(setupPyPath);
  if (!isPython) return null;

  const projectRoot = path.dirname(workspaceDir);
  const projectName = doc?.name || path.basename(projectRoot);
  const binName = doc?.features?.cli?.bin || doc?.name || path.basename(projectRoot);
  const cliEnabled = doc?.features?.cli?.enabled !== false;
  const projectVersion = String(doc?.['pypi::version'] || doc?.version || '0.1.0');
  const entry = doc?.entry || null;

  return {
    projectName,
    binName,
    cliEnabled,
    projectVersion,
    projectDir: projectRoot,
    entry,
  };
}

/**
 * Stage a Python CLI launcher into `.workspace/.bin/<binName>` (or `.cmd` on Windows)
 * along with its `.fbin.json` sidecar carrying `"protocols": ["call/1"]`,
 * `"runtime": "python"`, and `"relocatable": false`.
 *
 * On Unix the launcher uses `exec` directly into `.workspace/.conda/bin/python` with
 * `PYTHONPATH=.workspace/src` so signals (e.g. SIGTERM to a process group) hit Python
 * directly with no intermediate shell process.
 */
export async function compilePythonLauncher({
  workspaceDir,
  binName,
  projectName,
  projectVersion = '0.1.0',
  projectDir,
  entry = null,
  cliEnabled = true,
  pythonExe = null,
}) {
  if (cliEnabled === false) {
    throw new Error('CLI is disabled for this Python workspace (features.cli: false).');
  }

  const wsAbs = path.resolve(workspaceDir);
  const wsSrc = path.join(wsAbs, 'src');
  const cliIndex = path.join(wsSrc, 'cli', 'index.py');
  if (!fs.existsSync(cliIndex)) {
    throw new Error(`Python CLI not built yet (missing ${cliIndex}). Run 'fnode build' first.`);
  }

  const isWin = process.platform === 'win32';
  const defaultCondaPy = isWin
    ? path.join(wsAbs, '.conda', 'python.exe')
    : path.join(wsAbs, '.conda', 'bin', 'python');
  const resolvedPython = pythonExe ? path.resolve(pythonExe) : defaultCondaPy;
  if (!fs.existsSync(resolvedPython)) {
    throw new Error(
      `Python conda environment not built yet (missing ${resolvedPython}). Run 'fnode build' (without --mode file) first.`,
    );
  }

  const binDir = path.join(wsAbs, '.bin');
  fs.mkdirSync(binDir, { recursive: true });

  const ext = isWin && !binName.toLowerCase().endsWith('.cmd') ? '.cmd' : '';
  const stagedPath = path.join(binDir, `${binName}${ext}`);
  const tmpPath = path.join(binDir, `.${binName}.${Date.now()}.tmp`);

  const script = isWin
    ? [
        '@echo off',
        'setlocal',
        `if not exist "${escapeCmdDouble(resolvedPython)}" (`,
        `  echo Python environment not found at "${escapeCmdDouble(resolvedPython)}"; run \`fnode build\` 1>&2`,
        '  exit /b 126',
        ')',
        `set "PYTHONPATH=${escapeCmdDouble(wsSrc)}"`,
        `"${escapeCmdDouble(resolvedPython)}" "${escapeCmdDouble(cliIndex)}" %*`,
        'exit /b %ERRORLEVEL%',
        '',
      ].join('\r\n')
    : [
        '#!/bin/sh',
        `if [ ! -x ${quotePosixSingle(resolvedPython)} ]; then`,
        `  printf '%s\\n' ${quotePosixSingle(`Python environment not found at ${resolvedPython}; run \`fnode build\``)} >&2`,
        '  exit 126',
        'fi',
        `PYTHONPATH=${quotePosixSingle(wsSrc)} exec ${quotePosixSingle(resolvedPython)} ${quotePosixSingle(cliIndex)} "$@"`,
        '',
      ].join('\n');

  fs.writeFileSync(tmpPath, script, 'utf8');
  if (!isWin) fs.chmodSync(tmpPath, 0o755);
  fs.renameSync(tmpPath, stagedPath);

  const hash = await sha256(stagedPath);
  const stat = fs.statSync(stagedPath);
  const record = {
    written: 'fnode cli:compile (python)',
    name: projectName || binName,
    version: projectVersion,
    project: projectName || binName,
    projectDir: projectDir || path.dirname(wsAbs),
    entry: entry || null,
    runtime: 'python',
    protocols: ['call/1'],
    relocatable: false,
    python: resolvedPython,
    target: `${process.platform}-${process.arch}`,
    host: true,
    cli: process.env.FNET_CLI_VERSION ?? null,
    size: stat.size,
    sha256: hash,
    builtAt: new Date().toISOString(),
  };

  fs.writeFileSync(`${stagedPath}.fbin.json`, `${JSON.stringify(record, null, 2)}\n`);
  return { file: stagedPath, record };
}
