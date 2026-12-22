/**
 * Main entry point for the fbin command
 * This file provides a standalone CLI for managing the bin system
 */
import chalk from '../utils/color.js';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';

// Import commands
import setupCommand from './setup-cmd.js';
import pathCommand from './path-cmd.js';
import compileCommand from './compile-cmd.js';
import installCommand from './install-cmd.js';
import uninstallCommand from './uninstall-cmd.js';
import listCommand from './list-cmd.js';
import backupCommand from './backup-cmd.js';
import restoreCommand from './restore-cmd.js';
import cleanupCommand from './cleanup-cmd.js';
import { ProcessManager } from '@fnet/shell-flow';
import { setCliProcessManager } from '../utils/run-process.js';
import { setupEnvironment } from './utils.js';

// Own all subprocesses started by fbin and guard unhandled errors via @fnet/end-tree.
const processManager = new ProcessManager({ leaves: true });
setCliProcessManager(processManager);

// Set up environment
setupEnvironment();

// Main function
async function main() {
  try {
    // Create the yargs instance
    yargs(hideBin(process.argv))
      .scriptName('fbin')
      .usage('Usage: $0 <command> [options]')
      .command(setupCommand)
      .command(pathCommand)
      .command(compileCommand)
      .command(installCommand)
      .command(uninstallCommand)
      .command(listCommand)
      .command(backupCommand)
      .command(restoreCommand)
      .command(cleanupCommand)
      .demandCommand(1, 'You need to specify a command')
      .strictCommands()
      .help()
      .version(process.env.FNET_CLI_VERSION || 'unknown')
      .parse();
  } catch (error) {
    console.error(chalk.red(`Fatal error: ${error.message}`));
    process.exit(1);
  }
}

// Run main function
main().catch(error => {
  console.error(chalk.red(`Fatal error: ${error.message}`));
  process.exit(1);
});
