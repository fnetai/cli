import fs from 'node:fs';
import path from 'node:path';
import { runProcess } from '../../../utils/run-process.js';
import needBun from '../../common/need-bun.js';

export const MIN_BUN_CHECK_VERSION = '1.5.0';
export const BUN_TYPES_SPEC = '@types/bun@^1.5.0';
export const CHECK_TSCONFIG_NAME = 'tsconfig.check.json';

const SCRIPT_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;

/**
 * Write `tsconfig.check.json` inside the generated workspace so `bun check` resolves
 * `@types/bun` and packages installed in `.workspace/<name>/node_modules` from root `src/`
 * without modifying `tsconfig.json`. `@types/*` must precede `*` so packages such as `react`
 * pick up their `@types/*` declarations.
 */
export function writeCheckTsConfig(projectDir) {
  const cfg = {
    extends: './tsconfig.json',
    compilerOptions: {
      types: ['bun'],
      paths: {
        '*': ['./node_modules/@types/*', './node_modules/*'],
      },
    },
  };
  const outPath = path.join(projectDir, CHECK_TSCONFIG_NAME);
  fs.writeFileSync(outPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  return outPath;
}

/**
 * Build the `bun check` argv list, stepping aside from `-p tsconfig.check.json` when the caller
 * supplies `-p`/`--project` or positional file/directory arguments.
 * Non-dash tokens are treated as positional files only when they appear after `--`, end in a
 * JS/TS script extension, or exist under `projectDir`, so option values like `--strict false`
 * keep `tsconfig.check.json` active.
 */
export function buildBunCheckArgs(rawArgs = [], { projectDir } = {}) {
  const wantsHelp = rawArgs.includes('--help') || rawArgs.includes('-h');
  if (wantsHelp) {
    return { useCheckConfig: false, args: ['check', ...rawArgs] };
  }
  let hasProjectFlag = false;
  let hasTypesFlag = false;
  let hasPositional = false;
  let afterSep = false;
  for (let i = 0; i < rawArgs.length; i += 1) {
    const a = rawArgs[i];
    if (afterSep) {
      hasPositional = true;
      continue;
    }
    if (a === '--') {
      afterSep = true;
      continue;
    }
    if (a === '-p' || a === '--project') {
      hasProjectFlag = true;
      i += 1;
      continue;
    }
    if (a.startsWith('-p=') || a.startsWith('--project=')) {
      hasProjectFlag = true;
      continue;
    }
    if (a === '--types' || a.startsWith('--types=')) {
      hasTypesFlag = true;
      continue;
    }
    if (a.startsWith('-')) {
      continue;
    }
    if (SCRIPT_EXT_RE.test(a) || (projectDir && fs.existsSync(path.resolve(projectDir, a)))) {
      hasPositional = true;
    }
  }
  if (hasProjectFlag) {
    return { useCheckConfig: false, args: ['check', ...rawArgs] };
  }
  if (hasPositional) {
    return {
      useCheckConfig: false,
      args: hasTypesFlag ? ['check', ...rawArgs] : ['check', '--types', 'bun', ...rawArgs],
    };
  }
  return { useCheckConfig: true, args: ['check', '-p', CHECK_TSCONFIG_NAME, ...rawArgs] };
}

function parseSemverTuple(raw) {
  const match = /^\s*v?(\d+)\.(\d+)\.(\d+)/.exec(String(raw ?? ''));
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * Return true iff `versionStr` parses to a `major.minor.patch` tuple >= `minStr`.
 */
export function isBunVersionAtLeast(versionStr, minStr = MIN_BUN_CHECK_VERSION) {
  const cur = parseSemverTuple(versionStr);
  const min = parseSemverTuple(minStr);
  if (!cur || !min) return false;
  for (let i = 0; i < 3; i += 1) {
    if (cur[i] !== min[i]) return cur[i] > min[i];
  }
  return true;
}

/**
 * Ensure the active Bun binary supports `bun check` (>= 1.5.0).
 */
export async function assertBunCheckVersion(bunBin, { versionOverride, processManager } = {}) {
  let ver = versionOverride;
  if (ver === undefined) {
    const res = await runProcess(bunBin, ['--version'], { stdio: 'capture', processManager });
    ver = String(res.stdout || '').trim();
  } else {
    ver = String(ver ?? '').trim();
  }
  if (!isBunVersionAtLeast(ver, MIN_BUN_CHECK_VERSION)) {
    throw new Error(
      `Type checking requires Bun ${MIN_BUN_CHECK_VERSION} or newer (found ${ver || 'unknown'}). Upgrade with: bun upgrade`
    );
  }
}

/**
 * Return true if `@types/bun` is installed in `projectDir`.
 * Checking `bun-types` alone is insufficient because `bun check --types bun` resolves `@types/bun`.
 */
export function hasBunTypes(projectDir) {
  return fs.existsSync(path.join(projectDir, 'node_modules', '@types', 'bun'));
}

/**
 * Install `@types/bun` into the generated workspace when absent so `bun check`
 * resolves `node:*` and `process` / `Bun` globals on correct TypeScript nodes.
 */
export async function ensureBunTypesInstalled({ bunBin, projectDir, displayDir, processManager }) {
  if (hasBunTypes(projectDir)) return;
  console.error(`Installing @types/bun into ${displayDir} for type checking...`);
  const result = await runProcess(bunBin, ['add', '-d', '--no-save', BUN_TYPES_SPEC], {
    cwd: projectDir,
    stdio: 'inherit',
    processManager,
  });
  if (result.code !== 0) {
    throw new Error(`Failed to install ${BUN_TYPES_SPEC} into ${displayDir} for type checking.`);
  }
}

/**
 * Run `bun check` on the generated Bun workspace when `features.check: true`.
 * Runs after package installation and before bundling so a failed check never
 * leaves a fresh `dist/`.
 */
export default async function runBunCheck({ atom, setProgress, context }) {
  if (!atom.doc.features.check_enabled) return;

  const bun = needBun('to type check the project');
  await assertBunCheckVersion(bun);

  await setProgress({ message: 'Running bun check.' });
  writeCheckTsConfig(context.projectDir);
  const result = await runProcess(bun, ['check', '-p', CHECK_TSCONFIG_NAME], {
    cwd: context.projectDir,
    stdio: 'inherit',
  });
  if (result.code !== 0) {
    throw new Error('Type check failed (bun check).');
  }
}
