/**
 * Window commands for fnet CLI: `fnet window` and `fnet window:compile`.
 */
import RuntimeFactory from '../builder/runtime-factory.js';
import { getWindowConfig, runWindowCommand } from '../builder/common/window/index.js';
import { assertWorkspaceBuilt } from '../utils/workspace.js';
import { createContext } from './context.js';

function addCommonWindowOptions(yargs) {
  return yargs
    .option('ftag', {
      type: 'array',
      nargs: 1,
      describe: 'Tags for conditional configuration (one for each --ftag)',
    })
    .option('fworkspace', {
      type: 'string',
      nargs: 1,
      describe: 'Workspace name under .workspace/',
    })
    .option('flows', {
      type: 'string',
      alias: 'flow',
      describe: 'Path to flows file',
    })
    .option('build', {
      type: 'boolean',
      default: true,
      describe: 'Build the project program first (--no-build reuses the last build)',
    });
}

function makeWindowCommand({ command, describe, compile }) {
  return {
    command,
    describe,
    builder: addCommonWindowOptions,
    handler: async (argv) => {
      let exitCode = 1;
      try {
        const context = await createContext({ ...argv, mode: 'build' }, { build: argv.build });
        getWindowConfig(context.project);
        if (argv.build) {
          const builder = await RuntimeFactory.createBuilder(context, { kind: 'fnet' });
          await builder.init();
          await builder.build();
        } else if (context.project) {
          assertWorkspaceBuilt({
            projectRoot: context.project.projectDir,
            workspaceDir: context.projectDir,
            workspaceName: context.workspaceName,
            runtime: context.project.runtime.type,
            kind: 'fnet',
            userFtags: context.userFtags,
            cliWorkspace: context.cliWorkspace,
          });
        }
        await runWindowCommand({ context, compile });
        exitCode = process.exitCode ?? 0;
      } catch (error) {
        console.error(compile ? 'Window compile failed!' : 'Window failed!', error.message);
      }
      process.exit(exitCode);
    },
  };
}

export const windowCmd = makeWindowCommand({
  command: 'window',
  describe: 'Build the Tauri window and open the project page inside it',
  compile: false,
});

export const windowCompileCmd = makeWindowCommand({
  command: 'window:compile',
  describe: 'Build a distributable unsigned desktop bundle (.app, .exe, .deb, AppImage)',
  compile: true,
});
