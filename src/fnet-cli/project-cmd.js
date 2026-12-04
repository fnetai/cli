/**
 * Project command for fnet CLI
 */
import os from 'node:os';
import fnetRender from '@flownet/lib-render-templates-dir';
import fnetShellJs from '@fnet/shelljs';
import resolveTemplatePath from '../utils/resolve-template-path.js';
import { renderVscodeFiles } from '../utils/project-files.js';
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
      })
      .option('vscode-files', {
        type: 'boolean',
        default: false,
        describe: 'With --update, also write the .vscode folder (launch.json, tasks.json)'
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
          runtime: 'node'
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

        if (argv.vscodeFiles) await renderVscodeFiles({ kind: 'fnet', outDir, context: templateContext });

        let shellResult = await fnetShellJs(`fnet build`, { cwd: outDir });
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
