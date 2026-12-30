/**
 * Context utilities for fnet CLI
 */
import path from 'node:path';
import fs from 'node:fs';
import fnetYaml from '@fnet/yaml';
import resolveTemplatePath from '../utils/resolve-template-path.js';
import { withSystemTags } from '../utils/auto-tags.js';
import { resolveProjectFile, getProjectFileName } from '../utils/project-file.js';
import { findProjectReadme } from '../utils/readme-file.js';
import { loadTargets } from '../utils/project-targets.js';
import { resolveWorkspaceContext, resolveWorkspaceFromCwd } from '../utils/workspace.js';
import RuntimeFactory from '../builder/runtime-factory.js';
import { describeValueShape } from '../builder/common/report.js';

// Where the flows are when fnet.yml names no place (no flows:, no main:), in this order.
// The first two are the older layouts and keep their rank; src/ is where a new project has
// its flows.
const DEFAULT_FLOWS_FILES = [
  path.join('fnet', 'flows.yaml'),
  'flow.main.yaml',
  path.join('src', 'index.yml'),
  path.join('src', 'index.yaml')
];

/**
 * Create a context object for CLI commands
 *
 * A command that builds (build, build:dev, file, deploy) passes `build: true`: it cannot go on
 * without the project, so a project that does not load is its error, and it is told what the
 * loader fell back to. The other commands (cli, npm, bun ...) run inside a project that was
 * built before, and keep working with a warning.
 *
 * @param {Object} argv - Command line arguments
 * @param {Object} [options]
 * @param {boolean} [options.build] - The command builds the project
 * @returns {Promise<Object>} Context object
 */
export async function createContext(argv, { build = false } = {}) {
  const userFtags = Array.isArray(argv.ftag)
    ? argv.ftag.map(String)
    : (argv.ftag !== undefined && argv.ftag !== null && argv.ftag !== '' ? [String(argv.ftag)] : []);
  const tags = withSystemTags(argv.ftag);
  try {
    const { project, fromWs } = await loadProject({ tags, flowsPath: argv.flows, report: build });
    const { workspaceName, runtime, workspaceDir } = resolveWorkspaceContext({
      argv,
      project,
      fromWs,
      kind: 'fnet',
      build,
    });
    project.runtime.type = runtime;
    const templateDir = resolveTemplatePath(`./template/fnet/${runtime}`);
    const nodeTemplateDir = resolveTemplatePath(`./template/fnode/${runtime}`);
    return {
      buildId: argv.buildId,
      mode: argv.mode,
      protocol: argv.protocol || 'src:',
      kind: 'flow',
      workspaceName,
      userFtags,
      cliWorkspace: argv.fworkspace,
      templateDir,
      templateDirs: [templateDir, nodeTemplateDir],
      runtimeTemplateDir: templateDir,
      coreDir: resolveTemplatePath('./template/fnet/core'),
      projectDir: workspaceDir,

      projectSrcDir: path.resolve(project.projectDir, './src'),
      projectSrcDirSymlink: path.join(workspaceDir, 'src-core'),

      projectAppDir: path.resolve(project.projectDir, './app'),
      projectAppDirSymlink: path.join(workspaceDir, 'app'),

      projectCliDir: path.resolve(project.projectDir, './cli'),
      projectCliDirSymlink: path.join(workspaceDir, 'cli'),

      project,
      tags,
      dev: argv.dev,
      bpmn: argv.bpmn === true,
      emitIr: argv.emitIr === true || argv['emit-ir'] === true,
      update: argv.update === true,
      updatedNpmCacheKeys: new Set()
    };
  } catch (error) {
    // A build has nothing to build: the reason the project did not load is its error.
    // It used to go on, and fail later with "fetch() URL is invalid".
    if (build || error?.isRuntimeError || error?.isWorkspaceError) throw error;

    // If project loading fails, return a minimal context
    console.warn(`Warning: Could not load project: ${error.message}`);
    return {
      projectDir: process.cwd(),
      tags
    };
  }
  // }
}

/**
 * Read a YAML file of the project. An error names the file: the message of the parser gives
 * the line and the column, not the file they are in.
 */
async function readYaml({ file, tags }) {
  try {
    return await fnetYaml({ file, tags });
  } catch (error) {
    const name = path.relative(process.cwd(), file) || file;
    // "\d" in a regular expression is the usual case: YAML reads the backslash first
    const escape = error.message.match(/Invalid escape sequence (\\\S+)/)?.[1];
    const hint = escape
      ? `\nIn a double-quoted YAML value a backslash starts an escape. Write it twice (\\${escape}), or use single quotes or no quotes: they keep the backslash as it is.`
      : '';
    throw new Error(`${name}: ${error.message}${hint}`, { cause: error });
  }
}

/**
 * Load project information
 *
 * @param {Object} options - Options
 * @param {Array} options.tags - Tags for conditional configuration
 * @param {string} options.flowsPath - Optional path to flows file
 * @param {boolean} options.report - Say what the loader fell back to (for a build)
 * @returns {Promise<Object>} Project information
 */
async function loadProject({ tags, flowsPath, report }) {
  const cwd = process.cwd();
  const fromWs = resolveWorkspaceFromCwd(cwd, 'fnet');
  const projectFile = resolveProjectFile(fromWs ? fromWs.projectDir : cwd, 'fnet');
  if (!projectFile) {
    throw new Error(`${getProjectFileName('fnet')} file not found in current directory.`);
  }
  const projectFilePath = projectFile.path;

  const { raw: projectFileContent, parsed: projectFileParsed } = await readYaml({
    file: projectFilePath,
    tags
  });

  const projectDir = path.dirname(projectFilePath);

  // Set up features
  projectFileParsed.features = projectFileParsed.features || {};
  const features = projectFileParsed.features;
  features.runtime = features.runtime || {};
  features.runtime.type = features.runtime.type || 'bun';
  RuntimeFactory.assertSupportedRuntime(features.runtime.type, 'fnet');

  // Process flows content
  let flowsContent;

  if (flowsPath) {
    // Use explicitly provided flows path (CLI argument counts from where the user stands).
    const resolvedFlowsPath = path.resolve(cwd, flowsPath);
    if (!fs.existsSync(resolvedFlowsPath)) {
      throw new Error(`Flows file not found: ${resolvedFlowsPath}`);
    }
    const { parsed: flowsParsed } = await readYaml({
      file: resolvedFlowsPath,
      tags
    });
    flowsContent = flowsParsed;
  } else if (typeof projectFileParsed.flows === 'object') {
    flowsContent = projectFileParsed.flows;
  } else {
    const defaultFlowsFile =
      DEFAULT_FLOWS_FILES.find(file => fs.existsSync(path.join(projectDir, file))) || 'flow.main.yaml';

    if (projectFileParsed.main && typeof projectFileParsed.main !== 'string') {
      throw new Error(
        `main: in ${path.basename(projectFilePath)} must be a flows file path (such as "flow.main.yaml"), but found ${describeValueShape(projectFileParsed.main)}. Inline flows belong under flows: in ${path.basename(projectFilePath)} or in a separate flows file.`
      );
    }
    const mainFileName = projectFileParsed.main || defaultFlowsFile;
    let projectMainFilePath = path.resolve(projectDir, mainFileName);
    const found = fs.existsSync(projectMainFilePath);

    // `flows: src/app.yml` is not read: only an object is, such as the one that
    // `flows: g::file://./src/app.yml` loads.
    if (report && typeof projectFileParsed.flows === 'string') {
      const value = projectFileParsed.flows;
      const file = value.replace(/^file:\/\//, '').replace(/^\.\//, '');
      const asFile = `g::file://${file.startsWith('/') ? '' : './'}${file}`;
      console.warn(
        `Warning: flows: in ${path.basename(projectFilePath)} is the text "${value}", which is not read as a file. ` +
        `To load the flows from a file, write "flows: ${asFile}".` +
        (found ? ` The flows are read from ${mainFileName}.` : '')
      );
    }

    if (!found) {
      if (report) {
        const looked = projectFileParsed.main
          ? `${mainFileName}, named by main: in ${path.basename(projectFilePath)}`
          : DEFAULT_FLOWS_FILES.join(', ');
        console.warn(`Warning: no flows file found (looked at: ${looked}); building an empty main flow.`);
      }
      flowsContent = { main: { steps: [] } };
    } else {
      const { parsed: projectMainFileParsed } = await readYaml({
        file: projectMainFilePath,
        tags
      });
      flowsContent = projectMainFileParsed;
    }
  }

  // Create workflow atom
  const workflowAtom = {
    doc: {
      ...projectFileParsed,
      ...(projectFileParsed.features && typeof projectFileParsed.features === 'object' ? { features: structuredClone(projectFileParsed.features) } : {}),
      content: flowsContent
    }
  };

  // Create project object
  const project = {
    workflowAtom,
    projectDir,
    projectFilePath,
    projectFileContent,
    projectFileParsed,
    runtime: features.runtime
  };

  // The deploy targets: targets: in fnet.yml, or fnet/targets.yaml
  const devops = await loadTargets({
    projectDir,
    projectFilePath,
    projectFileContent,
    projectFileParsed,
    tags,
    type: 'workflow.deploy'
  });
  if (devops) project.devops = devops;

  // The readme of the project: readme.md, in any letter case
  const readmePath = findProjectReadme(projectDir);
  if (readmePath) {
    const readmeContent = fs.readFileSync(readmePath, 'utf8');
    project.readme = {
      filePath: readmePath,
      fileContent: readmeContent,
      doc: {
        content: readmeContent,
        'content-type': 'markdown'
      },
      type: 'wiki'
    };
  }

  return { project, fromWs };
}
