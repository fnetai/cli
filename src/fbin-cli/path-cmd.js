/**
 * Path command for the bin system: puts ~/.fnet/bin on the PATH (path-flow.js).
 */
import chalk from '../utils/color.js';
import binSystem from '../utils/bin-system.js';
import { putBinOnPath } from './path-flow.js';

export const command = 'path';
export const describe = 'Add bin directory to PATH';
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
    const binDir = binSystem.getBinDirectory();
    console.log(chalk.blue(`Adding ${binDir} to PATH...`));
    if (binSystem.checkIfInPath(binDir)) {
      console.log(chalk.green(`Bin directory is already in PATH.`));
      return;
    }
    await putBinOnPath({ yes: argv.yes });
  } catch (error) {
    console.error(chalk.red(`Failed to add bin directory to PATH: ${error.message}`));
    process.exit(1);
  }
};

export default { command, describe, builder, handler };
