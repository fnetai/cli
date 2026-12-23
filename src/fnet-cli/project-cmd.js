/**
 * Project command for fnet CLI
 */
import os from 'node:os';
import { renderDirWithPartialEnv as fnetRender } from '../builder/common/render-template.js';
import { runSelf } from '../utils/run-process.js';
import resolveTemplatePath from '../utils/resolve-template-path.js';
import { createContext } from './context.js';

/**
 * Command configuration
 */
const command = {
  command: 'project',
  describe: 'Manage fnet project',
  builder: (yargs) => {
    return yargs
      .option('update', {
        type: 'boolean',
        default: false,
        alias: '-u',
        describe: 'Update project files'
      });
  },
  handler: async (argv) => {
    try {
      const templateDir = resolveTemplatePath('./template/fnet/project');
      const outDir = process.cwd();

      const context = await createContext(argv);

      if (argv.update) {
        const templateContext = {
          name: context.project.projectFileParsed.name,
          runtime: context.project.runtime.type
        };

        // The entry flow of the template (src/index.yml) is for a new project. A project
        // that is updated has its flows already, wherever it keeps them.
        await fnetRender({
          dir: templateDir,
          outDir,
          context: templateContext,
          copyUnmatchedAlso: true,
          ignore: ['src/**'],
          platform: os.platform()
        });

        const shellResult = await runSelf(['build'], { cwd: outDir, stdio: 'stream' });
        if (shellResult.code !== 0) throw new Error('Failed to build project.');

        console.log('Updating project succeeded!');
      }
      process.exit(0);
    } catch (error) {
      console.error('Project failed.', error.message);
      process.exit(1);
    }
  }
};

export default command;
