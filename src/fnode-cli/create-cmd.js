/**
 * Create command for fnode CLI
 */
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { renderDirWithPartialEnv as fnetRender } from '../builder/common/render-template.js';
import { runProcess, runSelf } from '../utils/run-process.js';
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
        choices: ['bun', 'rust'],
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
        const shellResult = await runSelf(['build'], { cwd: outDir, stdio: 'stream' });
        if (shellResult.code !== 0) throw new Error('Failed to build project.');
      }

      if (argv.git && which('git')) {
        const shellResult = await runProcess('git', ['init', '--initial-branch=main'], { cwd: outDir, stdio: 'stream' });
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
