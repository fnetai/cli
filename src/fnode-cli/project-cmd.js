/**
 * Project command for fnode CLI
 */
import os from 'node:os';
import { renderTemplatesDir } from '../builder/common/render-template.js';
import { runSelf } from '../utils/run-process.js';
import resolveTemplatePath from '../utils/resolve-template-path.js';
import { createContext } from './context.js';

/**
 * Command configuration
 */
const command = {
  command: 'project',
  describe: 'Manage fnode project',
  builder: (yargs) => {
    return yargs
      .option('update', {
        type: 'boolean',
        default: false,
        alias: '-u',
        describe: 'Add missing project template files (not build --update, which re-resolves cached npm package versions)'
      })
      .option('fworkspace', {
        type: 'string',
        nargs: 1,
        describe: 'Workspace name under .workspace/'
      });
  },
  handler: async (argv) => {
    try {
      const templateDir = resolveTemplatePath('./template/fnode/project');
      const context = await createContext(argv);
      if (!context.project?.projectDir) {
        throw new Error(context.projectError || 'Could not resolve fnode project directory.');
      }
      const outDir = context.project.projectDir;

      if (argv.update) {
        const templateContext = {
          name: context.project.projectFileParsed.name,
          runtime: context.project.runtime.type,
          platform: os.platform(),
        };

        await renderTemplatesDir({
          dir: templateDir,
          outDir,
          context: templateContext,
          copyUnmatchedAlso: true
        });

        const buildArgs = ['build'];
        if (argv.fworkspace !== undefined) buildArgs.push('--fworkspace', String(argv.fworkspace));
        const shellResult = await runSelf(buildArgs, { cwd: outDir, stdio: 'stream' });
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
