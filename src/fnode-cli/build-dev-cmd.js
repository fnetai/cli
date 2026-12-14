/**
 * Build command for fnode CLI
 */
import RuntimeFactory from '../builder/runtime-factory.js';
import { createContext } from './context.js';

/**
 * Command configuration
 */
const command = {
  command: 'build:dev',
  describe: 'Build fnode project',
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
      .option('dev', {
        type: 'boolean',
        default: false,
        describe: 'Development mode'
      })
      .option('entry', {
        type: 'string',
        describe: 'Path to entry source file'
      })
      .option('bpmn', {
        type: 'boolean',
        default: false,
        describe: 'Generate BPMN diagram'
      });
  },
  handler: async (argv) => {
    try {

      argv.dev = true;

      const context = await createContext(argv, { allowEntry: true });
      const builder = await RuntimeFactory.createBuilder(context);
      await builder.init();
      await builder.build();

      console.log('Building library succeeded!');
      process.exit(0);
    } catch (error) {
      console.error('Building library failed!', error.message);
      process.exit(1);
    }
  }
};

export default command;
