/**
 * Setup command for the bin system: makes ~/.fnet/bin and its record, and offers to put it on
 * the PATH (path-flow.js).
 */
import chalk from '../utils/color.js';
import fnetPrompt from '@fnet/prompt';
import binSystem from '../utils/bin-system.js';
import { putBinOnPath } from './path-flow.js';

export const command = 'setup';
export const describe = 'Initialize the bin system';
export const builder = {
  yes: {
    describe: 'Automatically answer yes to all prompts',
    type: 'boolean',
    default: false,
    alias: 'y'
  }
};

export const handler = async (argv) => {
  try {
    console.log(chalk.blue('Setting up the bin system...'));
    await binSystem.createBinDirectoryStructure();
    const binDir = binSystem.getBinDirectory();
    console.log(chalk.green(`Bin directory: ${binDir}`));

    if (binSystem.checkIfInPath(binDir)) {
      console.log(chalk.green(`Bin directory is already in PATH.`));
    } else {
      console.log(chalk.yellow(`Bin directory is not in PATH.`));
      let confirmAddToPath = argv.yes;
      if (!argv.yes) {
        ({ confirmAddToPath } = await fnetPrompt({
          type: 'confirm',
          name: 'confirmAddToPath',
          message: `Would you like to add ${binDir} to your PATH?`,
          initial: true
        }));
      } else {
        console.log(chalk.yellow(`Auto-confirming to add bin directory to PATH due to --yes flag`));
      }
      if (confirmAddToPath) {
        await putBinOnPath({ yes: argv.yes });
      } else {
        console.log(chalk.yellow('You can add it later with:'));
        console.log(chalk.green('fbin path'));
      }
    }

    console.log(chalk.green('Bin system setup completed successfully.'));
  } catch (error) {
    console.error(chalk.red(`Failed to set up bin system: ${error.message}`));
    process.exit(1);
  }
};

export default { command, describe, builder, handler };
