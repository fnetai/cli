/**
 * Install command for the bin system: a binary into ~/.fnet/bin, and its record
 * (utils/fbin/install.js).
 */
import path from 'node:path';
import fs from 'node:fs';
import chalk from '../utils/color.js';
import fnetPrompt from '@fnet/prompt';
import binSystem from '../utils/bin-system.js';
import { installBinary } from '../utils/fbin/install.js';

export const command = 'install [source] [options]';
export const describe = 'Install a binary to the bin directory';

export const builder = {
  source: {
    describe: 'Source binary to install',
    type: 'string',
    demandOption: true
  },
  name: {
    describe: 'Name to use for the installed binary',
    type: 'string',
    alias: 'n'
  },
  force: {
    describe: 'Force overwrite if binary already exists',
    type: 'boolean',
    default: false,
    alias: 'f'
  },
  yes: {
    describe: 'Automatically answer yes to all prompts',
    type: 'boolean',
    default: false,
    alias: 'y'
  },
  symlink: {
    describe: 'Create a symlink instead of copying the binary',
    type: 'boolean',
    default: false,
    alias: 's'
  }
};

/** Asks before replacing an installed binary, unless told not to. */
export const confirmReplace = async (name, { force, yes }, sourcePath = '') => {
  let binaryName = name;
  if (process.platform === 'win32') {
    const lower = binaryName.toLowerCase();
    const srcIsCmd = typeof sourcePath === 'string' && sourcePath.toLowerCase().endsWith('.cmd');
    if (srcIsCmd) {
      if (!lower.endsWith('.cmd')) binaryName += '.cmd';
    } else if (!lower.endsWith('.exe') && !lower.endsWith('.cmd')) {
      binaryName += '.exe';
    }
  }
  const target = path.join(binSystem.getBinDirectory(), binaryName);
  if (!fs.existsSync(target) || force || yes) return true;
  const { confirmOverwrite } = await fnetPrompt({
    type: 'confirm',
    name: 'confirmOverwrite',
    message: `Binary already exists at ${target}. Overwrite?`,
    initial: false
  });
  return confirmOverwrite;
};

export const handler = async (argv) => {
  try {
    const sourcePath = path.resolve(process.cwd(), argv.source);
    const name = argv.name || path.basename(sourcePath);
    if (!(await confirmReplace(name, argv, sourcePath))) {
      console.log(chalk.yellow('Installation cancelled.'));
      return;
    }

    console.log(chalk.blue(`Installing ${sourcePath}...`));
    const result = await installBinary({ source: sourcePath, name: argv.name, symlink: argv.symlink, replace: true });
    const { record } = result;
    console.log(chalk.green(`Binary installed successfully: ${result.path}`));
    console.log(chalk.blue(`  ${record.project}@${record.version}${record.target ? `, ${record.target}` : ''}${record.versionSource ? ' (version unknown: compiled without fbin compile)' : ''}`));
    if (result.previous && !record.isSymlink) {
      console.log(chalk.yellow('  A program running the previous copy keeps it until it ends; restart its service to run this one (fservice restart).'));
    }

    if (!binSystem.checkIfInPath(binSystem.getBinDirectory())) {
      console.log(chalk.yellow(`Bin directory is not in PATH. Run 'fbin path' to add it.`));
    } else {
      console.log(chalk.green(`You can now run '${result.name}' from anywhere.`));
    }
  } catch (error) {
    console.error(chalk.red(`Failed to install binary: ${error.message}`));
    process.exit(1);
  }
};

export default {
  command,
  describe,
  builder,
  handler
};
