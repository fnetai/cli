/**
 * `fnode install` and `fnet install`: compile the project's program and install it, with the
 * same core as `fbin compile` and `fbin install`, in this process. 0.x compiled with its own
 * `bun build` call and then ran whatever `fbin` was on the PATH (another version of the CLI, or
 * none).
 */
import fs from 'node:fs';
import path from 'node:path';
import chalk from '../color.js';
import { compileBinary } from './compile.js';
import { checkName, installBinary } from './install.js';
import { confirmReplace } from '../../fbin-cli/install-cmd.js';
import binSystem from '../bin-system.js';
import { buildRustBinary } from '../../builder/runtimes/rust/api/run-cargo-build.js';
import { toCrateName } from '../../builder/runtimes/rust/api/init-features.js';
import { compilePythonLauncher } from '../../builder/runtimes/python/api/compile-launcher.js';

/**
 * Resolve the canonical binary name for a Flownet project (#323):
 * explicit --name > features.cli.bin > npm::bin > project name (toCrateName for Rust) > folder name.
 */
export const resolveProjectBinName = (context, explicitName) => {
  const { projectDir } = context;
  const runtimeType = context.project?.runtime?.type;
  const parsed = context.project?.projectFileParsed || {};
  const cliBin = parsed.features?.cli?.bin || parsed['npm::bin'];
  const fallbackFolder = path.basename(path.dirname(projectDir));
  const defaultName = runtimeType === 'rust'
    ? toCrateName(parsed['cargo::name'] || parsed.name || fallbackFolder)
    : (parsed.name || fallbackFolder);
  return {
    binaryName: explicitName || cliBin || defaultName,
    defaultName,
    cliBin,
    runtimeType,
    parsed,
  };
};

/**
 * Resolve the compiled or dev CLI entry file for JS/Bun projects, honoring
 * `features.cli.input.file`, `features.cli.output.file`, `features.cli.folder`,
 * and (for non-Bun runtimes) `features.cli.format` (#330 L-i).
 */
export const resolveCliEntry = (context, { dev = false } = {}) => {
  const { projectDir } = context;
  const parsed = context.project?.projectFileParsed || {};
  const cli = parsed.features?.cli || {};
  const runtimeType = context.project?.runtime?.type;
  if (dev) {
    return path.resolve(projectDir, cli.input?.file || 'src/cli/index.js');
  }
  if (cli.output?.file) {
    return path.resolve(projectDir, cli.output.file);
  }
  const folder = cli.folder || 'esm';
  const ext = (runtimeType !== 'bun' && cli.format === 'cjs') ? 'cjs' : 'js';
  return path.resolve(projectDir, `dist/cli/${folder}/index.${ext}`);
};

/**
 * @param {Object} context - the command's context (projectDir: the project's .workspace/)
 * @param {{ name?: string, force?: boolean, yes?: boolean }} argv
 */
export const installProject = async (context, argv) => {
  const { projectDir } = context;
  const { binaryName, defaultName, cliBin: binName, runtimeType, parsed } = resolveProjectBinName(context, argv.name);
  console.log(chalk.blue(`Using binary name: ${binaryName}`));
  // Checked before anything is written: the name is a path below .bin/ as well.
  checkName(binaryName);

  let compiledFile;
  if (runtimeType === 'rust') {
    const cargoToml = path.join(projectDir, 'Cargo.toml');
    if (!fs.existsSync(cargoToml)) {
      const buildCmd = context.project?.workflowAtom ? 'fnet build' : 'fnode build';
      throw new Error(`Rust workspace not built yet (missing ${cargoToml}). Run '${buildCmd}' first.`);
    }
    const crateBinName = binName || defaultName;
    console.log(chalk.blue('Compiling Rust project (release)...'));
    const staged = await buildRustBinary({
      workspaceDir: projectDir,
      binName: crateBinName,
      profile: 'release',
      projectName: parsed.name || defaultName,
      projectVersion: String(parsed['cargo::version'] || parsed.version || '0.1.0'),
      projectDir: context.project?.projectDir,
      entry: context.project?.entryPath,
      cliEnabled: true,
      inherit: true
    });
    compiledFile = staged.file;
  } else if (runtimeType === 'python') {
    console.log(chalk.blue('Creating Python CLI launcher...'));
    const staged = await compilePythonLauncher({
      workspaceDir: projectDir,
      binName: binaryName,
      projectName: parsed.name || defaultName,
      projectVersion: String(parsed['pypi::version'] || parsed.version || '0.1.0'),
      projectDir: context.project?.projectDir,
      entry: context.project?.entryPath,
      cliEnabled: parsed.features?.cli?.enabled !== false,
    });
    compiledFile = staged.file;
  } else {
    const entry = resolveCliEntry(context);
    if (!fs.existsSync(entry)) throw new Error(`CLI entry point not found: ${entry}`);

    console.log(chalk.blue('Compiling project...'));
    const [compiled] = await compileBinary({
      entry,
      outfile: path.join(projectDir, '.bin', binaryName),
      cwd: projectDir,
      inherit: true,
      ...(runtimeType === 'bun' ? { protocols: ['call/1'], runtime: 'bun' } : {}),
    });
    compiledFile = compiled.file;
  }
  console.log(chalk.green(`Binary compiled successfully: ${compiledFile}`));

  if (!(await confirmReplace(binaryName, argv, compiledFile))) {
    console.log(chalk.yellow('Installation cancelled.'));
    return null;
  }
  console.log(chalk.blue('Installing binary...'));
  const installed = await installBinary({ source: compiledFile, name: binaryName, replace: true });
  console.log(chalk.green(`Binary installed successfully: ${installed.path} (${installed.record.project}@${installed.record.version})`));
  if (installed.previous) {
    console.log(chalk.yellow('A program running the previous copy keeps it until it ends; restart its service to run this one (fservice restart).'));
  }
  if (!binSystem.checkIfInPath(binSystem.getBinDirectory())) {
    console.log(chalk.yellow(`Bin directory is not in PATH. Run 'fbin path' to add it.`));
  } else {
    console.log(chalk.green(`You can now run '${installed.name}' from anywhere.`));
  }
  return installed;
};
