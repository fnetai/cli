/**
 * Context utilities for fnode CLI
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

/**
 * Create a context object for CLI commands
 *
 * @param {Object} argv - Command line arguments
 * @returns {Promise<Object>} Context object
 */
export async function createContext(argv, { allowEntry = false, build = false } = {}) {
  const userFtags = Array.isArray(argv.ftag)
    ? argv.ftag.map(String)
    : (argv.ftag !== undefined && argv.ftag !== null && argv.ftag !== '' ? [String(argv.ftag)] : []);
  const tags = withSystemTags(argv.ftag);
  try {
    const { project, fromWs } = await loadProject({ tags, allowEntry, entryPath: allowEntry ? argv.entry : undefined });
    const { workspaceName, runtime, workspaceDir } = resolveWorkspaceContext({
      argv,
      project,
      fromWs,
      kind: 'fnode',
      build,
    });
    project.runtime.type = runtime;
    project.runtime.template = runtime;
    const templateDir = resolveTemplatePath(`./template/fnode/${runtime}`);
    return {
      buildId: argv.buildId,
      mode: argv.mode,
      protocol: argv.protocol || 'src:',
      kind: 'node',
      workspaceName,
      userFtags,
      cliWorkspace: argv.fworkspace,
      templateDir,
      templateDirs: [templateDir],
      runtimeTemplateDir: templateDir,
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
      update: argv.update === true,
      updatedNpmCacheKeys: new Set()
    };
  } catch (error) {
    if (build || error?.isEntryError || error?.isRuntimeError || error?.isWorkspaceError) {
      throw error;
    }
    // If project loading fails, return a minimal context
    console.warn(`Warning: Could not load project: ${error.message}`);
    return {
      projectDir: process.cwd(),
      projectError: error.message,
      tags
    };
  }
}

/**
 * Load project information
 *
 * @param {Object} options - Options
 * @param {Array} options.tags - Tags for conditional configuration
 * @returns {Promise<Object>} Project information
 */
async function loadProject({ tags, allowEntry = false, entryPath }) {
  const cwd = process.cwd();
  const fromWs = resolveWorkspaceFromCwd(cwd, 'fnode');
  const projectFile = resolveProjectFile(fromWs ? fromWs.projectDir : cwd, 'fnode');
  if (!projectFile) {
    throw new Error(`${getProjectFileName('fnode')} file not found in current directory.`);
  }
  const projectFilePath = projectFile.path;

  const { raw, parsed } = await fnetYaml({
    file: projectFilePath,
    tags
  });

  const projectDir = path.dirname(projectFilePath);

  // Set up features
  parsed.features = parsed.features || {};
  const features = parsed.features;
  features.runtime = features.runtime || {};
  features.runtime.type = features.runtime.type || 'bun';
  RuntimeFactory.assertSupportedRuntime(features.runtime.type, 'fnode');

  // Set up runtime template
  features.runtime.template = features.runtime.template || features.runtime.type;

  // Optional entry override (build commands only): --entry takes precedence over entry: in fnode.yml.
  // CLI --entry resolves from where the user stands (cwd); project-file entry: resolves from projectDir.
  const entrySpec = allowEntry ? (entryPath || parsed.entry) : undefined;
  let resolvedEntryPath;
  if (entrySpec) {
    const entryBase = entryPath ? cwd : projectDir;
    resolvedEntryPath = path.resolve(entryBase, entrySpec);
    let stat;
    try {
      stat = fs.statSync(resolvedEntryPath);
    } catch {
      const err = new Error(`Entry file not found: ${resolvedEntryPath}`);
      err.isEntryError = true;
      throw err;
    }
    if (!stat.isFile()) {
      const err = new Error(`Entry path is not a file: ${resolvedEntryPath}`);
      err.isEntryError = true;
      throw err;
    }
  }

  // Create project object
  const project = {
    libraryAtom: {
      doc: {
        ...parsed,
        ...(parsed.features && typeof parsed.features === 'object' ? { features: structuredClone(parsed.features) } : {}),
      },
      fileName: 'index',
      ...(resolvedEntryPath ? { entryPath: resolvedEntryPath } : {})
    },
    ...(resolvedEntryPath ? { entryPath: resolvedEntryPath } : {}),
    projectDir,
    projectFilePath,
    projectFileContent: raw,
    projectFileParsed: parsed,
    runtime: features.runtime
  };

  // Check for targets file
  let targetsPath = path.resolve(projectDir, 'fnet/targets.yaml');
  if (!fs.existsSync(targetsPath)) {
    targetsPath = path.resolve(projectDir, 'node.devops.yaml');
    if (fs.existsSync(targetsPath)) {
      // Migrate old targets file
      const fnetDir = path.resolve(projectDir, 'fnet');
      if (!fs.existsSync(fnetDir)) {
        fs.mkdirSync(fnetDir);
      }
      fs.copyFileSync(targetsPath, path.resolve(projectDir, 'fnet/targets.yaml'));
      fs.unlinkSync(targetsPath);
    }
  }

  // The deploy targets: targets: in fnode.yml, or fnet/targets.yaml
  const devops = await loadTargets({
    projectDir,
    projectFilePath,
    projectFileContent: raw,
    projectFileParsed: parsed,
    tags,
    type: 'library.deploy'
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
