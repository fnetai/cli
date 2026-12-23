/**
 * Install command for fnet CLI
 */
import path from 'node:path';
import fs from 'node:fs';
import chalk from '../utils/color.js';
import { createContext } from './context.js';
import { installProject } from '../utils/fbin/install-project.js';

/**
 * Command configuration
 */
const command = {
  command: 'install [options]',
  describe: 'Install the project as a binary',
  builder: (yargs) => {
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
      .option('fworkspace', {
        type: 'string',
        nargs: 1,
        describe: 'Workspace name under .workspace/'
      });
  },
  handler: async (argv) => {
    try {
      const context = await createContext(argv);
      // Compiled and installed with the core of fbin, in this process (utils/fbin/install-project.js).
      await installProject(context, argv);
    } catch (error) {
      console.error(chalk.red(`Failed to install binary: ${error.message}`));
      process.exit(1);
    }
  }
};

export default command;
