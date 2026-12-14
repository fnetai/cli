/**
 * The migrate command of fnode and fnet: moves a project from the node runtime to bun
 * (fnetai/cli#196). See utils/migrate-runtime.js for what it compares and writes.
 */
import path from 'node:path';
import { migrateToBun } from './migrate-runtime.js';

export function migrateCommand(kind) {
  return {
    command: 'migrate',
    describe: 'Move the project from the deprecated node runtime to bun, showing what changes in the package',
    builder: (yargs) => yargs
      .option('dry-run', { type: 'boolean', default: false, describe: 'Build and compare only; leave the project file as it is' })
      .option('cjs', { type: 'boolean', describe: 'Keep a CommonJS library (cjs: true); by default kept when the package gave one' })
      .option('yes', { type: 'boolean', alias: 'y', default: false, describe: 'Write the project file even when the package changes' }),
    handler: async (argv) => {
      try {
        const ask = async (message) => {
          if (!process.stdin.isTTY) {
            console.log(`${message} A prompt needs a terminal: run again with --yes to write it.`);
            return false;
          }
          const fnetPrompt = (await import('@fnet/prompt')).default;
          const { answer } = await fnetPrompt({ type: 'confirm', name: 'answer', message, initial: false });
          return answer === true;
        };
        const result = await migrateToBun({
          projectDir: process.cwd(),
          kind,
          cjs: argv.cjs,
          dryRun: argv.dryRun === true,
          yes: argv.yes === true,
          ask,
        });
        const file = result.file ? path.basename(result.file) : 'the project file';
        if (result.status === 'already') console.log(`${file} already says runtime.type: bun.`);
        else if (result.status === 'shown') console.log(`Dry run: ${file} is not changed.`);
        else if (result.status === 'declined') { console.log(`${file} is not changed.`); process.exitCode = 1; }
        else if (result.status === 'moved') console.log(`${file} now builds with bun. Build it (${kind} build) and publish it as a new version${result.differences.length ? ' (a minor one: what it publishes changed)' : ''}.`);
      } catch (error) {
        console.error(error.message);
        process.exit(1);
      }
    }
  };
}
