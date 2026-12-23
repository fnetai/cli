/**
 * Build command for fnode CLI
 */
import RuntimeFactory from '../builder/runtime-factory.js';
import { reportBuildError } from '../builder/common/report.js';
import { createContext } from './context.js';

/**
 * Command configuration
 */
const command = {
  command: 'build',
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
      .option('entry', {
        type: 'string',
        describe: 'Path to entry source file'
      })
      .option('bpmn', {
        type: 'boolean',
        default: false,
        describe: 'Generate BPMN diagram'
      })
      .option('verbose', {
        type: 'boolean',
        default: false,
        describe: 'Include stack trace on failure'
      })
      .option('update', {
        type: 'boolean',
        default: false,
        describe: 'Re-resolve unpinned npm package versions and update .workspace/<name>/.cache (not project --update, which adds missing project files)'
      });
  },
  handler: async (argv) => {
    try {

      const context = await createContext(argv, { allowEntry: true, build: true });
      const builder = await RuntimeFactory.createBuilder(context);
      await builder.init();
      await builder.build();

      console.log('Building library succeeded!');
      process.exit(0);
    } catch (error) {
      reportBuildError('Building library failed!', error, { verbose: argv.verbose === true });
      process.exit(1);
    }
  }
};

export default command;
