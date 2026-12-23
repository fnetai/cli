/**
 * The migrate command of fnode and fnet: moves a project to what this CLI expects.
 * - From the removed node runtime to bun (fnetai/cli#196, #470): utils/migrate-runtime.js.
 * - Paths that count from the workspace folder to paths from the project root (#484): utils/migrate-paths.js.
 */
import path from 'node:path';
import { migrateToBun } from './migrate-runtime.js';
import { migratePaths, scanMigrationHints } from './migrate-paths.js';
import { resolveWorkspaceFromCwd } from './workspace.js';

export function migrateCommand(kind) {
  return {
    command: 'migrate',
    describe: 'Move the project to bun (and verify that build), and write its paths from the project root',
    builder: (yargs) => yargs
      .option('dry-run', { type: 'boolean', default: false, describe: 'Test-build on bun and say what would change; leave the project file as it is' })
      .option('cjs', { type: 'boolean', describe: 'Emit a CommonJS library (kept by default unless cjs: false; pass --no-cjs to omit)' })
      .option('yes', { type: 'boolean', alias: 'y', default: false, hidden: true }),
    handler: async (argv) => {
      try {
        const cwd = process.cwd();
        const fromWs = resolveWorkspaceFromCwd(cwd, kind);
        const projectDir = fromWs ? fromWs.projectDir : cwd;
        const dryRun = argv.dryRun === true;
        let result;
        let otherRuntime;
        try {
          result = await migrateToBun({ projectDir, kind, cjs: argv.cjs, dryRun });
        } catch (error) {
          // A Rust project has nothing to move to bun, but it has paths.
          if (!error.otherRuntime) throw error;
          otherRuntime = error;
        }
        const paths = migratePaths({ projectDir, kind, dryRun });
        for (const { line, from, to } of paths.changed) {
          console.log(`${path.basename(paths.file)}:${line} ${dryRun ? 'would say' : 'says'} ${to} (from the project root) instead of ${from}`);
        }
        for (const { line, from, reason } of paths.left) {
          if (reason === 'both') {
            console.log(`${path.basename(paths.file)}:${line} keeps ${from}: exists both beside and inside the project; change it by hand.`);
          } else {
            console.log(`${path.basename(paths.file)}:${line} keeps ${from}: change it by hand; the build says why.`);
          }
        }
        const hints = scanMigrationHints(projectDir, { defaultRuntime: otherRuntime ? 'rust' : 'bun' });
        for (const h of hints.workspaceRefs) {
          console.log(`${h.file}:${h.line} references flat workspace path ${h.from} -> ${h.to}`);
        }
        for (const h of hints.sourcePaths) {
          console.log(`${h.file}:${h.line} source path ${h.from} may count from the old flat workspace -> ${h.to} (not edited)`);
        }
        for (const h of hints.commandPaths) {
          console.log(`${h.file}:${h.line} command uses ${h.from} -> ${h.note}`);
        }
        if (otherRuntime) {
          if (paths.changed.length + paths.left.length === 0) throw otherRuntime;
          return;
        }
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
