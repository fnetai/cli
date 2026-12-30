/**
 * Compile command for the bin system: a program into one executable file, with Bun
 * (utils/fbin/compile.js says what each option does and why).
 */
import path from 'node:path';
import fs from 'node:fs';
import chalk from '../utils/color.js';
import fnetPrompt from '@fnet/prompt';
import { compileBinary } from '../utils/fbin/compile.js';
import { resolveTargets } from '../utils/fbin/targets.js';
import { checkName } from '../utils/fbin/install.js';
import { projectRootOf } from '../utils/workspace.js';

export const command = 'compile [source] [options]';
export const describe = 'Compile a CLI project to a binary';

export const builder = {
  source: {
    describe: 'Source file to compile',
    type: 'string',
    default: './dist/cli/esm/index.js'
  },
  output: {
    describe: 'Output file name',
    type: 'string',
    alias: 'o'
  },
  name: {
    describe: 'Binary name',
    type: 'string',
    alias: 'n'
  },
  force: {
    describe: 'Force overwrite if binary already exists',
    type: 'boolean',
    default: false,
    alias: 'f'
  },
  yes: {
    describe: 'Automatically answer yes to all prompts',
    type: 'boolean',
    default: false,
    alias: 'y'
  },
  target: {
    describe: 'Where it runs: auto (this machine), or <os>-<arch>[-musl] (bun-linux-x64, darwin-arm64, windows-x64, linux-arm64-musl); several with commas. linux, macos and windows mean that system on this architecture.',
    type: 'string',
    default: 'auto'
  },
  sourcemap: {
    describe: 'Embed a source map, so an error points at the source (--no-sourcemap to leave it out)',
    type: 'boolean',
    default: true
  },
  bytecode: {
    describe: 'Compile to bytecode at build time: a faster start',
    type: 'boolean',
    default: false
  },
  aot: {
    describe: "Compile JavaScript and TypeScript to machine code for this machine (Bun's --aot, experimental; off by default)",
    type: 'boolean',
    default: false
  },
  trim: {
    describe: "Leave out the Bun and Node.js APIs the program never calls: about half the size (Bun's --trim, experimental; on by default, --no-trim to turn off)",
    type: 'boolean',
    default: true
  },
  'trim-locales': {
    describe: 'With trim: keep only these locales, with commas (en,de-AT); implies --trim',
    type: 'string'
  },
  'autoload-dotenv': {
    describe: "Whether the binary loads .env from the folder it runs in (Bun's default: yes)",
    type: 'boolean'
  },
  'autoload-bunfig': {
    describe: "Whether the binary loads bunfig.toml from the folder it runs in (Bun's default: yes)",
    type: 'boolean'
  },
  asset: {
    describe: 'A file or folder to embed in the binary (repeatable)',
    type: 'array'
  },
  'exec-argv': {
    describe: 'Runtime arguments the binary starts with',
    type: 'string'
  },
  'windows-icon': { describe: 'Windows: the icon (.ico)', type: 'string' },
  'windows-title': { describe: 'Windows: the product name', type: 'string' },
  'windows-publisher': { describe: 'Windows: the company name', type: 'string' },
  'windows-version': { describe: 'Windows: the version (1.2.3.4)', type: 'string' },
  'windows-description': { describe: 'Windows: the description', type: 'string' },
  'windows-copyright': { describe: 'Windows: the copyright', type: 'string' },
  'windows-hide-console': { describe: 'Windows: open no console window', type: 'boolean' },
  minify: {
    describe: 'Kept for compatibility: Bun always minifies a compiled program',
    type: 'boolean',
    default: true
  },
  external: {
    describe: 'External packages to exclude from the bundle (comma-separated)',
    type: 'string'
  },
  protocol: {
    describe: 'Internal: record supported call protocols in .fbin.json (repeatable)',
    type: 'array',
    hidden: true
  },
  runtime: {
    describe: 'Internal: record source runtime name in .fbin.json',
    type: 'string',
    hidden: true
  }
};

export const handler = async (argv) => {
  try {
    const currentDir = process.cwd();
    // In a project's .workspace/ (where fnode cli:compile runs), the project's folder names it.
    const binaryName = argv.name || path.basename(projectRootOf(currentDir) ?? currentDir);
    if (!argv.output) checkName(binaryName);
    const outputPath = argv.output ? path.resolve(currentDir, argv.output) : path.join(currentDir, '.bin', binaryName);
    const targets = resolveTargets(argv.target);

    const outputs = targets.map((target) => {
      let file = outputPath;
      if (targets.length > 1) {
        const base = outputPath.toLowerCase().endsWith('.exe') ? outputPath.slice(0, -4) : outputPath;
        file = `${base}-${target.os}-${target.arch}${target.musl ? '-musl' : ''}${target.cpu ? `-${target.cpu}` : ''}`;
      }
      return target.exe && !file.toLowerCase().endsWith('.exe') ? `${file}.exe` : file;
    });
    const existing = outputs.find((file) => fs.existsSync(file));
    if (existing && !argv.force && !argv.yes) {
      const { confirmOverwrite } = await fnetPrompt({
        type: 'confirm',
        name: 'confirmOverwrite',
        message: `Binary already exists at ${existing}. Overwrite?`,
        initial: false
      });
      if (!confirmOverwrite) {
        console.log(chalk.yellow('Compilation cancelled.'));
        return;
      }
    }

    if (argv.minify === false) console.log(chalk.yellow('Note: Bun minifies every compiled program; --no-minify changes nothing.'));
    console.log(chalk.blue(`Compiling ${argv.source} for ${targets.map((target) => (target.host ? `${target.name} (this machine)` : target.name)).join(', ')}...`));

    const results = await compileBinary({
      entry: argv.source,
      outfile: outputPath,
      targets: targets.map((target) => target.name),
      ...(Array.isArray(argv.protocol) && argv.protocol.length > 0 ? { protocols: argv.protocol.map(String) } : {}),
      ...(argv.runtime ? { runtime: String(argv.runtime) } : {}),
      sourcemap: argv.sourcemap,
      bytecode: argv.bytecode,
      aot: argv.aot === true,
      trim: argv.trimLocales ? { locales: String(argv.trimLocales).split(',').map((locale) => locale.trim()).filter(Boolean) } : argv.trim,
      autoloadDotenv: argv.autoloadDotenv,
      autoloadBunfig: argv.autoloadBunfig,
      assets: (argv.asset ?? []).map(String),
      execArgv: argv.execArgv,
      external: argv.external ? argv.external.split(',').map((pkg) => pkg.trim()).filter(Boolean) : [],
      windows: {
        icon: argv.windowsIcon,
        title: argv.windowsTitle,
        publisher: argv.windowsPublisher,
        version: argv.windowsVersion,
        description: argv.windowsDescription,
        copyright: argv.windowsCopyright,
        hideConsole: argv.windowsHideConsole
      },
      inherit: true
    });

    for (const result of results) {
      const megabytes = (result.record.size / 1048576).toFixed(1);
      console.log(chalk.green(`Binary compiled successfully: ${result.file} (${result.target}, ${megabytes} MB, ${result.record.name}@${result.record.version ?? '?'})`));
      if (result.record.signature === 'signed-again') console.log(chalk.yellow('  Its macOS signature did not match it, and it was signed again (ad hoc).'));
      if (result.note) console.log(chalk.yellow(`  Note: ${result.note}`));
    }
  } catch (error) {
    console.error(chalk.red(`Failed to compile binary: ${error.message}`));
    process.exit(1);
  }
};

export default {
  command,
  describe,
  builder,
  handler
};
