/**
 * Build command for fnet CLI
 */

import RuntimeFactory from '../builder/runtime-factory.js';
import { createContext } from './context.js';

/**
 * Command configuration
 */
const command = {
  command: 'build:dev',
  describe: 'Build flownet project',
  builder: (yargs) => {
    return yargs
      .option('buildId', {
        type: 'string',
        alias: 'bid',
        describe: 'Build ID'
      })
      .option('mode', {
        type: 'string',
        default: "build",
        choices: ['all', 'file', 'build', 'deploy', 'bpmn'],
        describe: 'Build mode'
      })
      .option('ftag', {
        type: 'array',
        describe: 'Tags for conditional configuration'
      })
      .option('fworkspace', {
        type: 'string',
        nargs: 1,
        describe: 'Workspace name under .workspace/'
      })
      .option('dev', {
        type: 'boolean',
        default: false,
        describe: 'Development mode'
      })
      .option('flows', {
        type: 'string',
        describe: 'Path to flows file'
      });
  },
  handler: async (argv) => {
    try {

      argv.dev = true;

      const context = await createContext(argv, { build: true });

      const builder = await RuntimeFactory.createBuilder(context, { kind: 'fnet' });
      await builder.init();
      await builder.build();

      console.log('Building workflow succeeded!');
      process.exit(0);
    } catch (error) {
      console.error('Building workflow failed!', error.message);
      process.exit(1);
    }
  }
};

export default command;
