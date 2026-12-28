import fs from 'node:fs';
import path from 'node:path';
import yaml from 'yaml';
import which from '../../../common/which.js';
import { sha256 } from '../../../../utils/fbin/compile.js';
import { runProcess as sharedRunProcess } from '../../../../utils/run-process.js';
import { toCrateName } from './init-features.js';
import { resolveRustSchemaDecision, rustViewFlags } from './template-context.js';
import { cargoTargetDirOf, projectRootOf } from '../../../../utils/workspace.js';

const runProcess = (cmd, args, { cwd, env, inherit = false, streamStderr = false, processManager } = {}) =>
  sharedRunProcess(cmd, args, {
    cwd,
    ...(env !== undefined ? { env } : {}),
    stdio: inherit ? 'inherit' : streamStderr ? 'pipe-out-inherit-err' : 'capture',
    ...(processManager !== undefined ? { processManager } : {}),
  });

async function getRustcVersion(cwd) {
  const res = await runProcess('rustc', ['--version'], { cwd });
  return res.code === 0 ? res.stdout.trim() : null;
}

export function parseRustcVersion(versionOutput) {
  if (typeof versionOutput !== 'string') return null;
  const m = /\brustc\s+(\d+)\.(\d+)\.(\d+)/.exec(versionOutput);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

export function assertRustcMsrv(versionOutput, { validateInput = false } = {}) {
  if (!validateInput) return;
  const parsed = parseRustcVersion(versionOutput);
  if (!parsed) return;
  if (parsed.major < 1 || (parsed.major === 1 && parsed.minor < 88)) {
    throw new Error(
      `Rust input validation requires rustc 1.88.0 or newer (found ${parsed.major}.${parsed.minor}.${parsed.patch}). ` +
      `Upgrade Rust with 'rustup update', or disable input validation with 'features.runtime.validate_input: false'.`
    );
  }
}

export async function getHostTarget(cwd) {
  const res = await runProcess('rustc', ['-vV'], { cwd });
  if (res.code !== 0) return `${process.platform}-${process.arch}`;
  const hostLine = res.stdout.split('\n').find(line => line.startsWith('host:'));
  return hostLine ? hostLine.slice('host:'.length).trim() : `${process.platform}-${process.arch}`;
}

/**
 * Extract the compiled binary path for `binName` from Cargo's JSON message stream.
 * Works regardless of `CARGO_TARGET_DIR`, `.cargo/config.toml` `target-dir`, or custom profiles,
 * ensuring a stale binary in `.workspace/<name>/target/` is never staged.
 */
export function findBuiltExecutable(cargoJsonStdout, binName) {
  let executable = null;
  for (const line of cargoJsonStdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const msg = JSON.parse(trimmed);
      if (
        msg.reason === 'compiler-artifact' &&
        Array.isArray(msg.target?.kind) &&
        msg.target.kind.includes('bin') &&
        msg.target.name === binName &&
        typeof msg.executable === 'string' &&
        msg.executable.length > 0
      ) {
        executable = msg.executable;
      }
    } catch {
      // Ignore non-JSON lines if any.
    }
  }
  return executable;
}

/**
 * Compile a Rust workspace with Cargo and stage the CLI executable (plus its `.fbin.json`
 * sidecar record) into `<workspaceDir>/.bin/`.
 */
export async function buildRustBinary({
  workspaceDir,
  binName,
  profile = 'release',
  projectName,
  projectVersion = '0.1.0',
  projectDir,
  entry,
  cliEnabled = true,
  validateInput = false,
  inherit = true,
  extraArgs = [],
  processManager
}) {
  if (!which('cargo')) {
    throw new Error('cargo was not found on the PATH. Install Rust from https://rustup.rs');
  }

  if (validateInput) {
    assertRustcMsrv(await getRustcVersion(workspaceDir), { validateInput: true });
  }

  const cargoArgs = ['build', '--message-format=json-render-diagnostics'];
  if (profile === 'release') {
    cargoArgs.push('--release');
  } else if (profile && profile !== 'debug' && profile !== 'dev') {
    cargoArgs.push('--profile', profile);
  }
  if (Array.isArray(extraArgs) && extraArgs.length > 0) {
    cargoArgs.push(...extraArgs);
  }

  const cargoEnv = typeof process.env.CARGO_TARGET_DIR === 'string' && process.env.CARGO_TARGET_DIR.trim()
    ? { CARGO_TARGET_DIR: cargoTargetDirOf({ workspaceDir }) }
    : undefined;

  const res = await runProcess('cargo', cargoArgs, {
    cwd: workspaceDir,
    env: cargoEnv,
    inherit: false,
    streamStderr: inherit
  });
  if (res.code !== 0) {
    const detail = res.stderr ? `\n${res.stderr.trim()}` : '';
    throw new Error(`cargo build failed with exit code ${res.code}.${detail}`);
  }

  if (!cliEnabled || !binName) return null;

  const builtPath = findBuiltExecutable(res.stdout, binName);
  if (!builtPath || !fs.existsSync(builtPath)) {
    throw new Error(`Cargo succeeded but produced no binary named '${binName}'.`);
  }

  const binDir = path.join(workspaceDir, '.bin');
  fs.mkdirSync(binDir, { recursive: true });

  const exeExt = process.platform === 'win32' ? '.exe' : '';
  const stagedPath = path.join(binDir, `${binName}${exeExt}`);
  // Write to temp file and rename so a previously running binary is never overwritten in place.
  const tmpPath = path.join(binDir, `.${binName}.${Date.now()}.tmp`);
  fs.copyFileSync(builtPath, tmpPath);
  if (process.platform !== 'win32') fs.chmodSync(tmpPath, 0o755);
  fs.renameSync(tmpPath, stagedPath);

  const [hash, rustcVersion, hostTarget] = await Promise.all([
    sha256(stagedPath),
    getRustcVersion(workspaceDir),
    getHostTarget(workspaceDir)
  ]);

  const stat = fs.statSync(stagedPath);
  const record = {
    written: 'fnode build (rust)',
    name: projectName || binName,
    version: projectVersion,
    project: projectName || binName,
    projectDir: projectDir || projectRootOf(workspaceDir),
    entry: entry || null,
    target: hostTarget,
    host: true,
    runtime: 'rust',
    protocols: ['call/1'],
    rustc: rustcVersion,
    cli: process.env.FNET_CLI_VERSION ?? null,
    size: stat.size,
    sha256: hash,
    builtAt: new Date().toISOString()
  };

  fs.writeFileSync(`${stagedPath}.fbin.json`, `${JSON.stringify(record, null, 2)}\n`);
  return { file: stagedPath, record };
}

/**
 * Inspect a built `.workspace/` directory and return Rust compile metadata if it is a
 * Rust fnode workspace (based on `.workspace/<name>/package.json` `flownet.runtime === 'rust'`),
 * or `null` otherwise. Works even when the root `fnode.yml` defaults to another runtime
 * (e.g. multi-runtime `--ftag` projects like `fnode-reference`).
 */
export function readRustWorkspaceMeta(workspaceDir) {
  const pkgPath = path.join(workspaceDir, 'package.json');
  const cargoTomlPath = path.join(workspaceDir, 'Cargo.toml');
  if (!fs.existsSync(pkgPath) || !fs.existsSync(cargoTomlPath)) return null;
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch {
    return null;
  }
  if (pkg?.flownet?.runtime !== 'rust') return null;

  let doc = {};
  const ymlPath = path.join(workspaceDir, 'fnode.yml');
  if (fs.existsSync(ymlPath)) {
    try {
      doc = yaml.parse(fs.readFileSync(ymlPath, 'utf8')) || {};
    } catch {
      doc = {};
    }
  }

  const crateName = doc?.features?.rust?.crateName || toCrateName(doc?.['cargo::name'] || doc?.name || pkg?.name);
  const binName = doc?.features?.rust?.binName || doc?.features?.cli?.bin || crateName;
  const cliEnabled = doc?.features?.cli?.enabled !== false;
  const cliTrim = doc?.features?.cli?.trim !== false;
  const projectName = doc?.name || pkg?.name || crateName;
  const projectVersion = String(doc?.features?.rust?.version || pkg?.version || '0.1.0');

  let entry = null;
  const libRsPath = path.join(workspaceDir, 'src', 'lib.rs');
  if (fs.existsSync(libRsPath)) {
    const match = /#\[path\s*=\s*("(?:[^"\\]|\\.)*")\]/.exec(fs.readFileSync(libRsPath, 'utf8'));
    if (match) {
      try {
        entry = path.resolve(path.join(workspaceDir, 'src'), JSON.parse(match[1]));
      } catch {
        entry = null;
      }
    }
  }

  return { crateName, binName, cliEnabled, cliTrim, projectName, projectVersion, entry };
}

export async function runCargoUpdate({ workspaceDir, inherit = true, env, extraArgs = [], cargoBin = 'cargo' }) {
  if (cargoBin === 'cargo' && !which('cargo')) {
    throw new Error('cargo was not found on the PATH. Install Rust from https://rustup.rs');
  }
  const lockPath = path.join(workspaceDir, 'Cargo.lock');
  const hadLock = fs.existsSync(lockPath);
  const prevLock = hadLock ? fs.readFileSync(lockPath) : null;

  const res = await runProcess(cargoBin, ['update', ...extraArgs], {
    cwd: workspaceDir,
    ...(env !== undefined ? { env } : {}),
    inherit,
  });
  if (res.code !== 0) {
    // Restore Cargo.lock verbatim if cargo update failed mid-way.
    if (hadLock && prevLock !== null) {
      fs.writeFileSync(lockPath, prevLock);
    } else if (!hadLock && fs.existsSync(lockPath)) {
      fs.rmSync(lockPath, { force: true });
    }
    const detail = res.stderr ? `\n${res.stderr.trim()}` : '';
    throw new Error(`cargo update failed with exit code ${res.code}.${detail}`);
  }
  return res;
}

export default async function runCargoBuild({ atom, context, setProgress }) {
  const rust = atom.doc.features.rust;
  const cliEnabled = atom.doc.features?.cli?.enabled === true;

  if (context.update === true) {
    await setProgress({ message: 'Updating Rust crate dependencies (cargo update)...' });
    await runCargoUpdate({ workspaceDir: context.projectDir, inherit: true });
  }

  await setProgress({ message: `Building Rust crate (${rust.profile})...` });

  const schemaDecision = resolveRustSchemaDecision(atom);
  const flags = rustViewFlags(rust, atom.doc.features?.mcp_project_resources, { schemaMode: schemaDecision.mode });
  const staged = await buildRustBinary({
    workspaceDir: context.projectDir,
    binName: rust.binName,
    profile: rust.profile,
    projectName: atom.doc.name || rust.crateName,
    projectVersion: rust.version,
    projectDir: context.project?.projectDir,
    entry: atom.coreFilePath,
    cliEnabled,
    validateInput: false, // own Rust validator needs no rustc 1.88 MSRV gate
    inherit: true
  });

  if (staged) {
    await setProgress({ message: `Rust binary ready: ${path.relative(context.projectDir, staged.file)}` });
  }
}
