/**
 * Play command for fnet CLI
 *
 * A flow with forms is checked by playing it: `fnet play` builds the project and goes through
 * the play lists of its flows file ($play) in a DOM, without a browser. The player is a layer
 * the build writes into the workspace; this command runs it there.
 */
import fs from 'node:fs';
import path from 'node:path';

import needBun from '../builder/common/need-bun.js';
import RuntimeFactory from '../builder/runtime-factory.js';
import { runInPlace } from '../utils/cli-utils.js';
import { assertWorkspaceBuilt } from '../utils/workspace.js';
import { getCliProcessManager } from '../utils/run-process.js';
import { createContext } from './context.js';

const command = {
  command: 'play [lists..]',
  describe: 'Build the project and play its play lists ($play in the flows file)',
  builder: (yargs) => {
    return yargs
      .positional('lists', {
        type: 'string',
        describe: 'The lists to play, by name. Without one, every list is played'
      })
      // One tag for each --ftag, so that what follows it is the name of a list and not
      // another tag: `fnet play --ftag dev short` plays the list short.
      .option('ftag', {
        type: 'array',
        nargs: 1,
        describe: 'Tags for conditional configuration (one for each --ftag)'
      })
      .option('fworkspace', {
        type: 'string',
        nargs: 1,
        describe: 'Workspace name under .workspace/'
      })
      .option('flows', {
        type: 'string',
        alias: 'flow',
        describe: 'Path to flows file'
      })
      .option('build', {
        type: 'boolean',
        default: true,
        describe: 'Build before playing (--no-build plays what was built last)'
      });
  },
  handler: async (argv) => {
    let exitCode = 1;
    try {
      const context = await createContext({ ...argv, mode: 'build' }, { build: argv.build });

      const isRust = context.project?.runtime?.type === 'rust';
      const rawCliApp = context.project?.projectFileParsed?.features?.cli?.app;
      const rustAppEnabled = rawCliApp === true || (rawCliApp !== null && typeof rawCliApp === 'object' && rawCliApp.enabled === true);
      if (isRust && !rustAppEnabled) {
        console.error('fnet play on the Rust runtime requires features.cli.app.enabled: true.');
        process.exit(1);
      }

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

      const playDir = isRust ? path.join(context.projectDir, '.page') : context.projectDir;
      if (!fs.existsSync(path.join(playDir, 'play', 'index.js'))) {
        const said = context.project?.projectFileParsed?.features?.play;
        const off = said === false || said?.enabled === false;
        console.error(off
          ? 'The player is left out of this project: features: play: false in its project file.'
          : argv.build
            ? 'The flows file has no play list. Write one under $play: steps: with screen, type, click ...'
            : 'Nothing to play: the project was not built with a play list. Run fnet play without --no-build.');
        process.exit(1);
      }

      await runInPlace(needBun('to play the project'), ['run', 'play', '--', ...(argv.lists || [])], {
        cwd: playDir,
        processManager: getCliProcessManager(),
      });
      exitCode = process.exitCode ?? 0;
    } catch (error) {
      console.error('Play failed!', error.message);
    }
    process.exit(exitCode);
  }
};

export default command;
