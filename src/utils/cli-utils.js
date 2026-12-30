/**
 * Common CLI utilities for Flownet CLI tools
 */
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import chalk from './color.js';
import fnetConfig from '@fnet/config';
import { runProcess } from './run-process.js';
import { assertWorkspaceBuilt, cargoTargetDirOf, readWorkspaceMarker } from './workspace.js';
import needBun from '../builder/common/need-bun.js';
import {
  assertBunCheckVersion,
  buildBunCheckArgs,
  ensureBunTypesInstalled,
  writeCheckTsConfig,
} from '../builder/api/run-bun-check/index.js';

function rustCargoTargetEnv({ context, projectDir, baseEnv = process.env }) {
  const raw = typeof baseEnv?.CARGO_TARGET_DIR === 'string' ? baseEnv.CARGO_TARGET_DIR.trim() : '';
  if (!raw) return {};
  const isRust = context?.project?.runtime?.type === 'rust' || readWorkspaceMarker(projectDir)?.marker?.runtime === 'rust';
  if (!isRust) return {};
  return { CARGO_TARGET_DIR: cargoTargetDirOf({ workspaceDir: projectDir, env: baseEnv }) };
}

/**
 * Runs a program in the place of this one: its terminal, its arguments, and it ends as the program ends.
 * At Ctrl+C or SIGTERM the process manager ends it, with everything below it, before this program leaves.
 *
 * @param {string} command - The program
 * @param {string[]} args - Its arguments
 * @param {Object} options - Options
 * @param {string} options.cwd - Where it runs
 * @param {Object} [options.env] - Environment variables beside those of this program
 * @param {import('@fnet/shell-flow').ProcessManager} options.processManager - Follows it
 */
export async function runInPlace(command, args, { cwd, env, processManager }) {
  // Without its folder a program cannot start, and the system says the same as for a program that is not there.
  if (!fs.existsSync(cwd)) throw new Error(`${cwd} does not exist. Build the project first.`);
  let code;
  let signal;
  try {
    ({ code, signal } = await runProcess(command, args, {
      cwd,
      env,
      stdio: 'inherit',
      shell: false,
      rejectOnSpawnError: true,
      processManager,
    }));
  } catch (error) {
    throw error.code === 'ENOENT' ? new Error(`${command} was not found. Is it installed, and on the PATH?`) : error;
  }
  // Ended by Ctrl+C or SIGTERM, we end by the same: the shell above sees it, and what the program left ends, too.
  if (code !== 0) process.exitCode = code ?? (os.constants.signals[signal] ? 128 + os.constants.signals[signal] : 1);
  if ((signal === 'SIGINT' || signal === 'SIGTERM') && process.platform !== 'win32') {
    process.kill(process.pid, signal);
    await new Promise((resolve) => setTimeout(resolve, 500)); // we are there until it has arrived
  }
}

/**
 * Reject or warn on single-dash spellings of Flownet's own multi-letter flags (`-ftag`, `-fargs`,
 * `-fworkspace`) before `--`. On pass-through commands (or `alwaysPassthrough` such as `frun`),
 * prints one warning line and leaves the argument untouched for the child command.
 *
 * @param {string[]} rawArgv - `process.argv.slice(2)`
 * @param {{ passthroughCommands?: Set<string>, alwaysPassthrough?: boolean, warn?: (msg: string) => void }} [options]
 */
export function checkSingleDashCliFlags(rawArgv, { passthroughCommands = new Set(), alwaysPassthrough = false, warn = console.error } = {}) {
  const args = Array.isArray(rawArgv) ? rawArgv : [];
  const endIdx = args.indexOf('--');
  const before = endIdx === -1 ? args : args.slice(0, endIdx);
  const firstToken = before.find((a) => !a.startsWith('-'));
  const isPassthrough = alwaysPassthrough || (firstToken !== undefined && passthroughCommands.has(firstToken));

  const seenWarn = new Set();
  for (const arg of before) {
    const m = /^-(ftag|fargs|fworkspace)(?:=.*)?$/.exec(arg);
    if (!m) continue;
    const name = m[1];
    const flag = `-${name}`;
    if (isPassthrough) {
      if (!seenWarn.has(flag)) {
        seenWarn.add(flag);
        warn(`Warning: '${flag}' has a single dash and is passed to the command as-is; Flownet's own flag is '--${name}' (two dashes).`);
      }
      continue;
    }
    warn(`Error: Unknown flag '${flag}'. Use '--${name}' (two dashes).`);
    process.exit(1);
  }
}

export const PASSTHROUGH_COMMANDS = new Set([
  'bun', 'cargo', 'check', 'serve', 'watch', 'app', 'cli', 'cli:dev',
  'cli:compile', 'cli:compile:dev', 'compile', 'cdk', 'aws', 'with', 'run',
]);

/**
 * Take the CLI's own `--ftag` out of the arguments a pass-through command forwards (#482).
 * The tag is the CLI's (it picks the project's tagged values); the program, npm, bun or Cargo
 * would get an option it does not know. Only before a `--`: what follows it is the program's,
 * as typed.
 *
 * @param {string[]} args - The arguments as typed after the command
 * @returns {string[]} The arguments without `--ftag <tag>` and `--ftag=<tag>`
 */
export function withoutFtag(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      out.push(...args.slice(i));
      break;
    }
    if (arg === '--ftag') {
      i++;
      continue;
    }
    if (arg.startsWith('--ftag=')) continue;
    out.push(arg);
  }
  return out;
}

/**
 * Take the CLI's own `--fworkspace` out of the arguments a pass-through command forwards.
 * Follows the exact same rule as `--ftag`: only before a `--`, leaving everything after `--`
 * as typed.
 *
 * @param {string[]} args - The arguments as typed after the command
 * @returns {string[]} The arguments without `--fworkspace <name>` and `--fworkspace=<name>`
 */
export function withoutFworkspace(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      out.push(...args.slice(i));
      break;
    }
    if (arg === '--fworkspace') {
      i++;
      continue;
    }
    if (arg.startsWith('--fworkspace=')) continue;
    out.push(arg);
  }
  return out;
}

function assertContextWorkspaceBuilt(context) {
  if (!context?.project) return;
  assertWorkspaceBuilt({
    projectRoot: context.project.projectDir,
    workspaceDir: context.projectDir,
    workspaceName: context.workspaceName,
    runtime: context.project.runtime.type,
    kind: context.kind === 'flow' ? 'fnet' : 'fnode',
    userFtags: context.userFtags,
    cliWorkspace: context.cliWorkspace,
  });
}

/**
 * Bind a simple context command to a yargs builder
 *
 * @param {Object} builder - Yargs builder
 * @param {Object} options - Command options
 * @param {string} [options.name] - Command name (defaults to bin)
 * @param {string} options.bin - Binary to execute
 * @param {Array} [options.preArgs=[]] - Arguments to prepend to the command
 * @param {Function} options.createContext - Function to create context
 * @returns {Object} Updated yargs builder
 */
export function bindSimpleContextCommand(builder, { name, bin, preArgs = [], createContext, processManager }) {
  if (typeof bin === 'function') bin = bin();

  return builder.command(
    `${name || bin} [commands..]`, `${bin} ${preArgs.join(' ')}`,
    (yargs) => {
      return yargs
        .option('fworkspace', { type: 'string', nargs: 1, describe: 'Workspace name under .workspace/' })
        .help(false)
        .version(false);
    },
    async (argv) => {
      try {
        const context = await createContext(argv);
        assertContextWorkspaceBuilt(context);
        const { projectDir } = context;

        // The arguments go to the program as they were typed. The program is started without a
        // shell, so an argument with a space needs no quoting: quotes added here would reach
        // the program as part of the value.
        const rawArgs = withoutFworkspace(withoutFtag(process.argv.slice(3)));
        const forwardedArgs =
          preArgs[preArgs.length - 1] === '--' && rawArgs[0] === '--'
            ? rawArgs.slice(1)
            : rawArgs;

        // Modules are looked up in the project's own node_modules, not in those of a folder above
        const env = {
          NODE_PATH: path.join(projectDir, 'node_modules'),
          NODE_PRESERVE_SYMLINKS: 1,
          ...rustCargoTargetEnv({ context, projectDir }),
        };

        await runInPlace(bin, [...preArgs, ...forwardedArgs], { cwd: projectDir, env, processManager });
      } catch (error) {
        console.error(error.message);
        process.exit(1);
      }
    }
  );
}

/**
 * Bind a with context command to a yargs builder
 *
 * @param {Object} builder - Yargs builder
 * @param {Object} options - Command options
 * @param {string} options.name - Command name
 * @param {Array} [options.preArgs=[]] - Arguments to prepend to the command
 * @param {Function} options.createContext - Function to create context
 * @returns {Object} Updated yargs builder
 */
export function bindWithContextCommand(builder, { name, preArgs = [], createContext, processManager }) {
  return builder.command(
    `${name} <config> <command> [options..]`, `Run a command with a config context`,
    (yargs) => {
      return yargs
        .positional('config', { type: 'string' })
        .positional('command', { type: 'string' })
        .option('fworkspace', { type: 'string', nargs: 1, describe: 'Workspace name under .workspace/' })
        .help(false)
        .version(false);
    },
    async (argv) => {
      try {
        const context = await createContext(argv);
        if (argv.fworkspace !== undefined) assertContextWorkspaceBuilt(context);
        const { projectDir } = context;

        // config name
        const configName = argv.config;
        const config = await fnetConfig({ name: configName, dir: projectDir, transferEnv: false, optional: true, tags: context.tags });
        const configEnv = config?.data?.env || undefined;
        const targetEnv = rustCargoTargetEnv({
          context,
          projectDir,
          baseEnv: configEnv?.CARGO_TARGET_DIR !== undefined ? configEnv : process.env,
        });
        const env = configEnv || Object.keys(targetEnv).length > 0
          ? { ...(configEnv || {}), ...targetEnv }
          : undefined;

        // command name
        const commandName = argv.command;

        const rawArgs = withoutFworkspace(withoutFtag(process.argv.slice(3))).slice(2);

        const cwd = fs.existsSync(projectDir) ? projectDir : process.cwd();
        await runInPlace(commandName, [...preArgs, ...rawArgs], { cwd, env, processManager });
      } catch (error) {
        console.error(error.message);
        process.exit(1);
      }
    }
  );
}

/**
 * Bind a run context command to a yargs builder
 *
 * @param {Object} builder - Yargs builder
 * @param {Object} options - Command options
 * @param {string} options.name - Command name
 * @param {string} [options.projectType='auto'] - Project type ('fnode', 'fnet', or 'auto')
 * @param {Object} [options.processManager] - External ProcessManager for centralized process lifecycle management
 * @returns {Object} Updated yargs builder
 */
export function bindRunContextCommand(builder, { name, projectType = 'auto', processManager }) {
  return builder.command(
    `${name} <group> [options..]`, `Run a command group.`,
    (yargs) => {
      return yargs
        .positional('group', { type: 'string' })
        .option('ftag', { type: 'array' })
        .help(false)
        .version(false);
    },
    async (argv) => {
      try {
        // Import the common run utility
        const { runCommandGroup } = await import('./common-run.js');

        // Run command group with centralized process management
        await runCommandGroup({
          projectType: projectType,
          group: argv.group,
          tags: argv.ftag,
          args: argv,
          argv: process.argv,
          processManager
        });
      } catch (error) {
        console.error(error.message);
        process.exit(1);
      }
    }
  );
}

/**
 * Bind `cli:compile` / `cli:compile:dev` to a yargs builder.
 * For a built Rust workspace (`.workspace/<name>/package.json` with `flownet.runtime === 'rust'`),
 * compiles with Cargo and stages the binary + `.fbin.json` sidecar into `.workspace/<name>/.bin/`
 * via `buildRustBinary`. For all other runtimes, delegates to `bun run <name> --` as before.
 */
export function bindCompileCommand(builder, { name, dev = false, createContext, processManager }) {
  const preArgs = ['run', name, '--'];
  return builder.command(
    `${name} [commands..]`, `bun ${preArgs.join(' ')}`,
    (yargs) => {
      return yargs
        .option('fworkspace', { type: 'string', nargs: 1, describe: 'Workspace name under .workspace/' })
        .help(false)
        .version(false);
    },
    async (argv) => {
      try {
        const context = await createContext(argv);
        assertContextWorkspaceBuilt(context);
        const { projectDir } = context;

        const rawArgs = withoutFworkspace(withoutFtag(process.argv.slice(3)));

        const { readRustWorkspaceMeta, buildRustBinary } = await import('../builder/runtimes/rust/api/run-cargo-build.js');
        const rustMeta = readRustWorkspaceMeta(projectDir);
        if (rustMeta) {
          if (!rustMeta.cliEnabled) {
            throw new Error('CLI is disabled for this Rust workspace (features.cli: false).');
          }
          const cfgRustTrim = context.project?.projectFileParsed?.features?.cli?.trim;
          const rustTrim = cfgRustTrim !== undefined ? cfgRustTrim !== false : rustMeta.cliTrim !== false;
          const profile = dev ? 'debug' : (rustTrim ? 'dist' : 'release');
          const extraArgs = rawArgs[0] === '--' ? rawArgs.slice(1) : rawArgs;
          console.log(chalk.blue(`Compiling Rust CLI (${profile})...`));
          const staged = await buildRustBinary({
            workspaceDir: projectDir,
            binName: rustMeta.binName,
            profile,
            projectName: rustMeta.projectName,
            projectVersion: rustMeta.projectVersion,
            projectDir: context.project?.projectDir,
            entry: rustMeta.entry || context.project?.entryPath,
            cliEnabled: true,
            inherit: true,
            extraArgs,
            processManager
          });
          if (staged) {
            console.log(chalk.green(`Rust binary ready: ${path.relative(projectDir, staged.file)}`));
          }
          return;
        }

        // Bun projects: compile in-process with this CLI's own fbin so the sidecar
        // always gets protocols: ["call/1"] and runtime: "bun" regardless of what fbin is on PATH (#317 L6).
        const seenUnknown = new Set();
        for (const arg of rawArgs) {
          if (arg === '--') break;
          if (typeof arg !== 'string' || !arg.startsWith('-') || arg === '-') continue;
          const eq = arg.indexOf('=');
          const flag = eq > 0 ? arg.slice(0, eq) : arg;
          if (!seenUnknown.has(flag)) {
            seenUnknown.add(flag);
            console.error(`Warning: ${name} does not recognize flag '${flag}' (ignored).`);
          }
        }
        const { resolveProjectBinName, resolveCliEntry } = await import('./fbin/install-project.js');
        const { compileBinary } = await import('./fbin/compile.js');
        const { checkName } = await import('./fbin/install.js');
        const { binaryName } = resolveProjectBinName(context);
        const entry = resolveCliEntry(context, { dev });
        if (!fs.existsSync(entry)) {
          throw new Error(`CLI entry point not found: ${entry}`);
        }
        checkName(binaryName);
        console.log(chalk.blue(`Compiling CLI (${binaryName})...`));
        const cfgTrim = context.project?.projectFileParsed?.features?.cli?.trim;
        const cfgAot = context.project?.projectFileParsed?.features?.cli?.aot === true;
        const [compiled] = await compileBinary({
          entry,
          outfile: path.join(projectDir, '.bin', binaryName),
          cwd: projectDir,
          inherit: true,
          protocols: ['call/1'],
          runtime: 'bun',
          // features.cli.trim: true/omitted (default on), false (off), or { locales: [...] }: Bun's --trim.
          // cli:compile:dev stays untrimmed and non-AOT unless trim is explicitly set.
          trim: dev ? (cfgTrim !== undefined ? cfgTrim : false) : cfgTrim,
          aot: dev ? false : cfgAot,
          processManager,
        });
        console.log(chalk.green(`Binary compiled successfully: ${path.relative(projectDir, compiled.file)}`));
      } catch (error) {
        console.error(error.message);
        process.exit(1);
      }
    }
  );
}

/**
 * Bind `cli:install` to a yargs builder. Installs the already-staged `.workspace/<name>/.bin/<name>`
 * binary using this CLI's own in-process `fbin` (works for Bun and Rust, and ensures
 * `protocols`/`runtime`/`relocatable` metadata is always propagated regardless of PATH fbin).
 */
export function bindCliInstallCommand(builder, { name = 'cli:install', createContext }) {
  return builder.command(
    `${name} [options]`, `Install the compiled CLI binary from .workspace/<name>/.bin/`,
    (yargs) => {
      return yargs
        .option('name', {
          alias: 'n',
          describe: 'Name to use for the installed binary',
          type: 'string'
        })
        .option('symlink', {
          alias: 's',
          describe: 'Install as a symlink instead of copying',
          type: 'boolean',
          default: false
        })
        .option('force', {
          alias: 'f',
          describe: 'Force overwrite if binary already exists',
          type: 'boolean',
          default: false
        })
        .option('yes', {
          alias: 'y',
          describe: 'Automatically answer yes to all prompts',
          type: 'boolean',
          default: true
        })
        .option('ftag', {
          type: 'array',
          describe: 'Tags for conditional configuration'
        })
        .option('fworkspace', {
          type: 'string',
          nargs: 1,
          describe: 'Workspace name under .workspace/'
        });
    },
    async (argv) => {
      try {
        const context = await createContext(argv);
        assertContextWorkspaceBuilt(context);
        const { projectDir } = context;
        const { resolveProjectBinName } = await import('./fbin/install-project.js');
        const { checkName, installBinary } = await import('./fbin/install.js');
        const { confirmReplace } = await import('../fbin-cli/install-cmd.js');
        const { binaryName } = resolveProjectBinName(context, argv.name);
        const { binaryName: stagedBase } = resolveProjectBinName(context);
        checkName(binaryName);

        const binDir = path.join(projectDir, '.bin');
        const candidates = process.platform === 'win32'
          ? [path.join(binDir, `${stagedBase}.exe`), path.join(binDir, `${stagedBase}.cmd`), path.join(binDir, stagedBase)]
          : [path.join(binDir, stagedBase)];
        const source = candidates.find((p) => fs.existsSync(p));
        if (!source) {
          throw new Error(`Compiled binary not found in ${binDir} (expected ${path.basename(candidates[0])}). Run 'cli:compile' first.`);
        }

        if (!(await confirmReplace(binaryName, argv, source))) {
          console.log(chalk.yellow('Installation cancelled.'));
          return;
        }
        const installed = await installBinary({
          source,
          name: binaryName,
          symlink: Boolean(argv.symlink),
          replace: true,
        });
        console.log(chalk.green(`Binary installed successfully: ${installed.path} (${installed.record.project}@${installed.record.version})`));
      } catch (error) {
        console.error(chalk.red(`Failed to install binary: ${error.message}`));
        process.exit(1);
      }
    }
  );
}

/**
 * Bind an install command to a yargs builder
 *
 * @param {Object} builder - Yargs builder
 * @param {Object} options - Command options
 * @param {string} options.name - Command name
 * @param {Function} options.createContext - Function to create context
 * @returns {Object} Updated yargs builder
 */
export function bindInstallCommand(builder, { name, createContext }) {
  return builder.command(
    `${name} [options]`, `Install the project as a binary`,
    (yargs) => {
      return yargs
        .option('name', {
          alias: 'n',
          describe: 'Name to use for the installed binary',
          type: 'string'
        })
        .option('force', {
          alias: 'f',
          describe: 'Force overwrite if binary already exists',
          type: 'boolean',
          default: false
        })
        .option('yes', {
          alias: 'y',
          describe: 'Automatically answer yes to all prompts',
          type: 'boolean',
          default: false
        })
        .option('ftag', {
          type: 'array',
          describe: 'Tags for conditional configuration'
        })
        .option('fworkspace', {
          type: 'string',
          nargs: 1,
          describe: 'Workspace name under .workspace/'
        });
    },
    async (argv) => {
      try {
        const context = await createContext(argv);
        assertContextWorkspaceBuilt(context);
        const { installProject } = await import('./fbin/install-project.js');
        await installProject(context, argv);
      } catch (error) {
        console.error(chalk.red(`Failed to install binary: ${error.message}`));
        process.exit(1);
      }
    }
  );
}

/**
 * Bind `check` (`fnode check` / `fnet check`):
 * - Bun workspace: verifies Bun >= 1.5.0, installs `@types/bun` into the workspace if missing
 *   (unless `--help`/`-h` is passed), then runs `bun check ...` with exit code and output passed through.
 * - Rust workspace: runs `cargo check ...` in the workspace honoring `CARGO_TARGET_DIR`.
 */
export function bindCheckCommand(builder, { createContext, processManager }) {
  return builder.command(
    'check [options..]', 'Type check the built workspace (bun check / cargo check)',
    (yargs) => {
      return yargs
        .option('fworkspace', { type: 'string', nargs: 1, describe: 'Workspace name under .workspace/' })
        .help(false)
        .version(false);
    },
    async (argv) => {
      try {
        const context = await createContext(argv);
        assertContextWorkspaceBuilt(context);
        const { projectDir } = context;
        const rawArgs = withoutFworkspace(withoutFtag(process.argv.slice(3)));
        const isRust = context?.project?.runtime?.type === 'rust' || readWorkspaceMarker(projectDir)?.marker?.runtime === 'rust';

        if (isRust) {
          await runInPlace('cargo', ['check', ...rawArgs], {
            cwd: projectDir,
            env: { ...rustCargoTargetEnv({ context, projectDir }) },
            processManager,
          });
          return;
        }

        const bun = needBun('to type check the project');
        await assertBunCheckVersion(bun, { processManager });
        const wantsHelp = rawArgs.includes('--help') || rawArgs.includes('-h');
        if (!wantsHelp) {
          const displayDir = path.relative(context.project?.projectDir || process.cwd(), projectDir) || projectDir;
          await ensureBunTypesInstalled({ bunBin: bun, projectDir, displayDir, processManager });
        }
        const { useCheckConfig, args: checkArgs } = buildBunCheckArgs(rawArgs, { projectDir });
        if (useCheckConfig) {
          writeCheckTsConfig(projectDir);
        }
        await runInPlace(bun, checkArgs, {
          cwd: projectDir,
          env: {
            NODE_PATH: path.join(projectDir, 'node_modules'),
            NODE_PRESERVE_SYMLINKS: 1,
          },
          processManager,
        });
      } catch (error) {
        console.error(error.message);
        process.exit(1);
      }
    }
  );
}
