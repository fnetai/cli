/**
 * Create command for fnode CLI
 */
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import fnetRender from '@fnet/render-templates-dir';
import fnetShellJs from '@fnet/shelljs';
import which from '../builder/common/which.js';
import resolveTemplatePath from '../utils/resolve-template-path.js';

/**
 * Command configuration
 */
const command = {
  command: 'create',
  describe: 'Create a new fnode project',
  builder: (yargs) => {
    return yargs
      .option('name', {
        type: 'string',
        describe: 'Project name',
        demandOption: true
      })
      .option('runtime', {
        type: 'string',
        default: 'bun',
        choices: ['bun', 'rust', 'node'],
        describe: 'Runtime environment'
      })
      .option('build', {
        type: 'boolean',
        default: true,
        describe: 'Build the project after creation'
      })
      .option('git', {
        type: 'boolean',
        default: true,
        describe: 'Initialize a git repository'
      })
      ;
  },
  handler: async (argv) => {
    try {
      const cwd = process.cwd();
      const templateDir = resolveTemplatePath('./template/fnode/project');
      const outDir = path.resolve(cwd, argv.name);

      if (!fs.existsSync(outDir)) fs.mkdirSync(outDir);

      const context = {
        name: argv.name,
        runtime: argv.runtime,
        platform: os.platform(),
      };

      await fnetRender({
        dir: templateDir,
        outDir,
        context,
        copyUnmatchedAlso: true
      });

      if (argv.build) {
        let shellResult = await fnetShellJs(`fnode build`, { cwd: outDir });
        if (shellResult.code !== 0) throw new Error('Failed to build project.');
      }

      if (argv.git && which('git')) {
        let shellResult = await fnetShellJs(`git init --initial-branch=main`, { cwd: outDir });
        if (shellResult.code !== 0) throw new Error('Failed to initialize git.');
      }

      console.log('Creating project succeeded!');
      process.exit(0);
    } catch (error) {
      console.error('Initialization failed!', error.message);
      process.exit(1);
    }
  }
};

export default command;
