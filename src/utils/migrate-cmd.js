/**
 * The migrate command of fnode and fnet: moves a project from the removed node runtime to bun
 * (fnetai/cli#196, #470). See utils/migrate-runtime.js for what it verifies and writes.
 */
import path from 'node:path';
import { migrateToBun } from './migrate-runtime.js';

export function migrateCommand(kind) {
  return {
    command: 'migrate',
    describe: 'Move the project from the removed node runtime to bun and verify the bun build',
    builder: (yargs) => yargs
      .option('dry-run', { type: 'boolean', default: false, describe: 'Test-build on bun only; leave the project file as it is' })
      .option('cjs', { type: 'boolean', describe: 'Emit a CommonJS library (kept by default unless cjs: false; pass --no-cjs to omit)' })
      .option('yes', { type: 'boolean', alias: 'y', default: false, hidden: true }),
    handler: async (argv) => {
      try {
        const result = await migrateToBun({
          projectDir: process.cwd(),
          kind,
          cjs: argv.cjs,
          dryRun: argv.dryRun === true,
        });
        const file = result.file ? path.basename(result.file) : 'the project file';
        if (result.status === 'already') console.log(`${file} already says runtime.type: bun.`);
        else if (result.status === 'shown') console.log(`Dry run: ${file} is not changed.`);
        else if (result.status === 'moved') console.log(`${file} now builds with bun. Build it (${kind} build) and publish it as a new version.`);
      } catch (error) {
        console.error(error.message);
        process.exit(1);
      }
    }
  };
}
