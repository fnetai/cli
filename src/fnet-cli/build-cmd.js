/**
 * Build command for fnet CLI
 */

import RuntimeFactory from '../builder/runtime-factory.js';
import { createContext } from './context.js';

/**
 * Command configuration
 */
const command = {
  command: 'build',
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
        alias: 'flow',
        describe: 'Path to flows file'
      })
      .option('bpmn', {
        type: 'boolean',
        default: false,
        describe: 'Generate BPMN diagram'
      })
      .option('emit-ir', {
        type: 'boolean',
        default: false,
        describe: 'Write serialisable flow IR to .workspace/<name>/flow.ir.json'
      })
      .option('update', {
        type: 'boolean',
        default: false,
        describe: 'Re-resolve unpinned npm package versions and update .workspace/<name>/.cache (not project --update, which adds missing project files)'
      });
  },
  handler: async (argv) => {
    try {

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
