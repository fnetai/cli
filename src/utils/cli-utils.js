/**
 * Common CLI utilities for Flownet CLI tools
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import chalk from './color.js';
import fnetConfig from '@fnet/config';


/**
 * Hand the exit code of the program that a command ran back to the shell: a failed run is a
 * failed command. A program ended by a signal has no code; that counts as a failure. The code
 * is set, not forced, so the process ends on its own and nothing is cut short.
 *
 * @param {number|null} code - The exit code of the child process
 */
function passExitCode(code) {
  if (code !== 0) process.exitCode = code ?? 1;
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
        .help(false)
        .version(false);
    },
    async (argv) => {
      try {
        const context = await createContext(argv);
        const { projectDir } = context;

        // The arguments go to the program as they were typed. The program is started without a
        // shell, so an argument with a space needs no quoting: quotes added here would reach
        // the program as part of the value.
        const rawArgs = process.argv.slice(3);

        // Prepare environment variables to isolate node_modules to projectDir
        const env = { ...process.env };

        // Set NODE_PATH to projectDir's node_modules to prevent parent node_modules lookup
        const projectNodeModules = path.join(projectDir, 'node_modules');
        env.NODE_PATH = projectNodeModules;
        env.NODE_PRESERVE_SYMLINKS =1;
        // env.NODE_OPTIONS = `${env.NODE_OPTIONS || ''} --preserve-symlinks`.trim();
        


        const subprocess = spawn(bin, [...preArgs, ...rawArgs], {
          cwd: projectDir,
          stdio: 'inherit',
          shell: false,
          env
        });

        // Track subprocess with centralized ProcessManager
        if (processManager) {
          processManager.track(subprocess);
        }

        // Wait for subprocess to complete
        const exitCode = await new Promise((resolve) => {
          subprocess.on('close', (code) => {
            resolve(code);
          });
        });
        passExitCode(exitCode);
      } catch (error) {
        console.error(error.message);
        process.exit(1);
      }
    }
  );
}

/**
 * Bind a conda context command to a yargs builder
 *
 * @param {Object} builder - Yargs builder
 * @param {Object} options - Command options
 * @param {string} options.name - Command name
 * @param {string} [options.bin] - Binary to execute (defaults to name)
 * @param {Array} [options.preArgs=[]] - Arguments to prepend to the command
 * @param {Function} options.createContext - Function to create context
 * @returns {Object} Updated yargs builder
 */
export function bindCondaContextCommand(builder, { name, bin, preArgs = [], createContext, processManager }) {
  return builder.command(
    `${name || bin} [commands..]`, `${bin} ${preArgs.join(' ')}`,
    (yargs) => {
      return yargs
        .help(false)
        .version(false);
    },
    async (argv) => {
      try {
        const context = await createContext(argv);
        const { projectDir } = context;

        // The arguments go to the program as they were typed. The program is started without a
        // shell, so an argument with a space needs no quoting: quotes added here would reach
        // the program as part of the value.
        const rawArgs = process.argv.slice(3);

        bin = path.join(projectDir, '.conda', 'bin', bin || name);

        const subprocess = spawn(bin, [...preArgs, ...rawArgs], {
          cwd: projectDir,
          stdio: 'inherit',
          shell: false,
          env: {
            "PYTHONPATH": projectDir
          }
        });

        // Track subprocess with centralized ProcessManager
        if (processManager) {
          processManager.track(subprocess);
        }

        // Wait for subprocess to complete
        const exitCode = await new Promise((resolve) => {
          subprocess.on('close', (code) => {
            resolve(code);
          });
        });
        passExitCode(exitCode);
      } catch (error) {
        console.error(error.message);
        process.exit(1);
      }
    }
  );
}

/**
 * Bind a conda bin command to a yargs builder
 * This allows running any binary from the conda environment
 *
 * @param {Object} builder - Yargs builder
 * @param {Object} options - Command options
 * @param {string} options.name - Command name (e.g., 'bin')
 * @param {Function} options.createContext - Function to create context
 * @returns {Object} Updated yargs builder
 */
export function bindCondaBinCommand(builder, { name, createContext, processManager }) {
  return builder.command(
    `${name} <binary> [commands..]`,
    `Run a binary from conda environment`,
    (yargs) => {
      return yargs
        .positional('binary', {
          type: 'string',
          describe: 'Binary name to run from .conda/bin'
        })
        .help(false)
        .version(false);
    },
    async (argv) => {
      try {
        const context = await createContext(argv);
        const { projectDir } = context;

        const binaryName = argv.binary;
        const rawArgs = process.argv.slice(4); // Skip 'fnode', 'bin', and binary name; as typed, see above

        const bin = path.join(projectDir, '.conda', 'bin', binaryName);

        const subprocess = spawn(bin, rawArgs, {
          cwd: projectDir,
          stdio: 'inherit',
          shell: false,
          env: {
            "PYTHONPATH": projectDir
          }
        });

        // Track subprocess with centralized ProcessManager
        if (processManager) {
          processManager.track(subprocess);
        }

        // Wait for subprocess to complete
        const exitCode = await new Promise((resolve) => {
          subprocess.on('close', (code) => {
            resolve(code);
          });
        });
        passExitCode(exitCode);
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
        .help(false)
        .version(false);
    },
    async (argv) => {
      try {
        const context = await createContext(argv);
        const { projectDir } = context;

        // config name
        const configName = argv.config;
        const config = await fnetConfig({ name: configName, dir: projectDir, transferEnv: false, optional: true, tags: context.tags });
        const env = config?.data?.env || undefined;

        // command name
        const commandName = argv.command;

        const rawArgs = process.argv.slice(5);

        const subprocess = spawn(commandName, [...preArgs, ...rawArgs], {
          cwd: fs.existsSync(projectDir) ? projectDir : process.cwd(),
          stdio: 'inherit',
          shell: false,
          env: {
            ...process.env,
            ...env
          }
        });

        // Track subprocess with centralized ProcessManager
        if (processManager) {
          processManager.track(subprocess);
        }

        // Wait for subprocess to complete
        const exitCode = await new Promise((resolve) => {
          subprocess.on('close', (code) => {
            resolve(code);
          });
        });
        passExitCode(exitCode);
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
    `${name} group [options..]`, `Run a command group.`,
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
 * For a built Rust workspace (`.workspace/package.json` with `flownet.runtime === 'rust'`),
 * compiles with Cargo and stages the binary + `.fbin.json` sidecar into `.workspace/.bin/`
 * via `buildRustBinary`. For all other runtimes, delegates to `bun run <name> --` as before.
 */
export function bindCompileCommand(builder, { name, dev = false, createContext, processManager }) {
  const preArgs = ['run', name, '--'];
  return builder.command(
    `${name} [commands..]`, `bun ${preArgs.join(' ')}`,
    (yargs) => {
      return yargs
        .help(false)
        .version(false);
    },
    async (argv) => {
      try {
        const context = await createContext(argv);
        const { projectDir } = context;

        const rawArgs = process.argv.slice(3);

        const { readRustWorkspaceMeta, buildRustBinary } = await import('../builder/runtimes/rust/api/run-cargo-build.js');
        const rustMeta = readRustWorkspaceMeta(projectDir);
        if (rustMeta) {
          if (!rustMeta.cliEnabled) {
            throw new Error('CLI is disabled for this Rust workspace (features.cli: false).');
          }
          const profile = dev ? 'debug' : 'release';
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
            extraArgs
          });
          if (staged) {
            console.log(chalk.green(`Rust binary ready: ${path.relative(projectDir, staged.file)}`));
          }
          return;
        }

        const { readPythonWorkspaceMeta, compilePythonLauncher } = await import('../builder/runtimes/python/api/compile-launcher.js');
        const pyMeta = readPythonWorkspaceMeta(projectDir);
        if (pyMeta) {
          console.log(chalk.blue('Creating Python CLI launcher...'));
          const staged = await compilePythonLauncher({
            workspaceDir: projectDir,
            binName: pyMeta.binName,
            projectName: pyMeta.projectName,
            projectVersion: pyMeta.projectVersion,
            projectDir: pyMeta.projectDir,
            entry: pyMeta.entry || context.project?.entryPath,
            cliEnabled: pyMeta.cliEnabled,
          });
          console.log(chalk.green(`Python launcher ready: ${path.relative(projectDir, staged.file)}`));
          return;
        }

        // Bun (and JS) projects: compile in-process with this CLI's own fbin so the sidecar
        // always gets protocols: ["call/1"] and runtime: "bun" regardless of what fbin is on PATH (#317 L6).
        const { resolveProjectBinName } = await import('./fbin/install-project.js');
        const { compileBinary } = await import('./fbin/compile.js');
        const { checkName } = await import('./fbin/install.js');
        const { binaryName, runtimeType, parsed } = resolveProjectBinName(context);
        const isBun = runtimeType === 'bun';
        const relEntry = dev
          ? (parsed?.features?.cli?.input?.file || 'src/cli/index.js')
          : (parsed?.features?.cli?.output?.file || 'dist/cli/esm/index.js');
        const entry = path.resolve(projectDir, relEntry);
        if (!fs.existsSync(entry)) {
          throw new Error(`CLI entry point not found: ${entry}`);
        }
        checkName(binaryName);
        console.log(chalk.blue(`Compiling CLI (${binaryName})...`));
        const [compiled] = await compileBinary({
          entry,
          outfile: path.join(projectDir, '.bin', binaryName),
          cwd: projectDir,
          inherit: true,
          ...(isBun ? { protocols: ['call/1'], runtime: 'bun' } : {}),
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
 * Bind `cli:install` to a yargs builder. Installs the already-staged `.workspace/.bin/<name>`
 * binary using this CLI's own in-process `fbin` (works for Bun, Rust, and Python, and ensures
 * `protocols`/`runtime`/`relocatable` metadata is always propagated regardless of PATH fbin).
 */
export function bindCliInstallCommand(builder, { name = 'cli:install', createContext }) {
  return builder.command(
    `${name} [options]`, `Install the compiled CLI binary from .workspace/.bin/`,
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
        });
    },
    async (argv) => {
      try {
        const context = await createContext(argv);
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
        });
    },
    async (argv) => {
      try {
        const context = await createContext(argv);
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
 * Bind an input command to a yargs builder
 *
 * @param {Object} builder - Yargs builder
 * @returns {Object} Updated yargs builder
 */
export function bindInputCommand(builder) {
  return builder.command(
    `input [name]`, `Create or modify an input config file`,
    (yargs) => {
      return yargs
        .positional('name', { type: 'string', demandOption: false })
        .help(false)
        .version(false);
    },
    async (argv) => {
      try {
        const context = await createContext(argv);
        const { project } = context;
        const { projectDir, projectFileParsed } = project;
        const schema = projectFileParsed.input;
        if (!schema) throw new Error('Config schema not found in project file.');

        if (!Reflect.has(argv, 'name')) {
          const fnetPrompt = await import('@fnet/prompt').then(m => m.default);
          const { inputName } = await fnetPrompt({ type: 'input', name: 'inputName', message: 'Input name:', initial: 'dev' });
          argv.name = inputName;
        }

        const dotFnetDir = path.resolve(projectDir, '.fnet');
        if (!fs.existsSync(dotFnetDir)) fs.mkdirSync(dotFnetDir);

        const configFilePath = path.resolve(dotFnetDir, `${argv.name}.fnet`);
        const exists = fs.existsSync(configFilePath);

        const fnetObjectFromSchema = (await import('@fnet/object-from-schema')).default;
        const result = await fnetObjectFromSchema({ schema, format: "yaml", ref: exists ? configFilePath : undefined });
        fs.writeFileSync(configFilePath, result);
      } catch (error) {
        console.error(error.message);
        process.exit(1);
      }
    }
  );
}
