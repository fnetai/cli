/**
 * Putting ~/.fnet/bin on the PATH: the one flow `fbin setup` and `fbin path` share.
 *
 * On Windows the user's PATH itself is changed (utils/fbin/windows-path.js), whatever the shell.
 * Elsewhere the shell's file is chosen (detected, confirmed or picked), backed up, and given one
 * line, as fbin did before.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import chalk from '../utils/color.js';
import fnetPrompt from '@fnet/prompt';
import binSystem from '../utils/bin-system.js';
import { addToWindowsUserPath } from '../utils/fbin/windows-path.js';

const SHELLS = [
  { name: 'bash', message: 'Bash' },
  { name: 'zsh', message: 'Zsh' },
  { name: 'fish', message: 'Fish' },
  { name: 'powershell', message: 'PowerShell' },
  { name: 'powershell-core', message: 'PowerShell Core' },
  { name: 'ksh', message: 'Korn Shell (ksh)' },
  { name: 'csh', message: 'C Shell (csh/tcsh)' }
];

const chooseShell = async (yes) => {
  let shell = binSystem.detectUserShell();
  if (shell === 'unknown') {
    if (yes) {
      shell = 'bash';
      console.log(chalk.yellow(`Auto-selecting ${shell} shell due to --yes flag`));
      return shell;
    }
    return (await fnetPrompt({ type: 'select', name: 'selectedShell', message: 'Select your shell:', choices: SHELLS })).selectedShell;
  }
  if (yes) {
    console.log(chalk.yellow(`Auto-confirming detected shell: ${shell} due to --yes flag`));
    return shell;
  }
  const { confirmShell } = await fnetPrompt({ type: 'confirm', name: 'confirmShell', message: `Detected shell: ${shell}. Is this correct?`, initial: true });
  if (confirmShell) return shell;
  return (await fnetPrompt({ type: 'select', name: 'selectedShell', message: 'Select your shell:', choices: SHELLS })).selectedShell;
};

const chooseConfigFile = async (shell, yes) => {
  const configPaths = binSystem.getAllShellConfigPaths(shell);
  if (configPaths.length === 1) return configPaths[0].path;
  if (configPaths.length === 0) {
    if (yes) return path.join(os.homedir(), '.bashrc');
    return (await fnetPrompt({ type: 'input', name: 'enteredConfigPath', message: 'Enter the path to your shell configuration file:', initial: path.join(os.homedir(), '.bashrc') })).enteredConfigPath;
  }
  const existing = configPaths.filter((config) => fs.existsSync(config.path));
  const candidates = existing.length > 0 ? existing : configPaths;
  if (yes) {
    console.log(chalk.yellow(`Auto-selecting config file: ${candidates[0].path} due to --yes flag`));
    return candidates[0].path;
  }
  const { selectedConfigPath } = await fnetPrompt({
    type: 'select',
    name: 'selectedConfigPath',
    message: existing.length > 0 ? 'Select the configuration file to modify:' : 'Select the configuration file to create:',
    choices: candidates.map((config) => ({ name: config.path, message: `${config.name} (${config.path})` }))
  });
  return selectedConfigPath;
};

/**
 * @param {{ yes?: boolean }} argv
 * @returns {Promise<boolean>} whether the bin directory is on the PATH (or will be in a new terminal)
 */
export const putBinOnPath = async ({ yes = false } = {}) => {
  await binSystem.createBinDirectoryStructure();
  const binDir = binSystem.getBinDirectory();

  if (process.platform === 'win32') {
    const backupDir = binSystem.createBackupDirectory();
    const result = await addToWindowsUserPath(binDir, path.join(backupDir, 'configs'));
    binSystem.createBackupMetadata(backupDir, { type: 'auto', command: 'putBinOnPath', message: "The user's PATH before fbin changed it", files: ['HKCU\\Environment\\Path'] });
    binSystem.updateLatestSymlink(backupDir);
    console.log(result === 'present'
      ? chalk.green(`${binDir} is already on your user PATH.`)
      : chalk.green(`Added ${binDir} to your user PATH (the value before is in ${backupDir}). Open a new terminal to use it.`));
    return true;
  }

  const shell = await chooseShell(yes);
  const configPath = await chooseConfigFile(shell, yes);
  const success = await binSystem.addBinToPath(shell, configPath, binDir);
  if (success) {
    console.log(chalk.green(`Added bin directory to PATH in ${configPath}`));
    console.log(chalk.yellow('Please restart your terminal or run the following command:'));
    console.log(chalk.green(`source ${configPath}`));
  } else {
    console.log(chalk.red(`Failed to add bin directory to PATH in ${configPath}`));
    console.log(chalk.yellow('You can add it manually by adding the following line to your shell configuration:'));
    console.log(chalk.green(binSystem.getExportPathCommand(shell, binDir)));
  }
  return success;
};
