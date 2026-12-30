import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import yaml from "yaml";
import { createPartialEnv } from "./render-template.js";
import chalk from '../../utils/color.js';

import deployTo, { assertTargetsCanRun } from '../deploy/deploy-to/index.js';
import { resolveAllTargetSecrets } from './deploy-secret.js';
import { getProjectFileName } from '../../utils/project-file.js';
import { resolveProjectPaths } from '../../utils/project-paths.js';
import { prepareWorkspace, workspaceUmbrellaOf } from '../../utils/workspace.js';

/**
 * Base Builder class with common functionality for all runtimes
 * This class should be extended by runtime-specific builder classes
 */
class BuilderBase {
  #context;
  #atom;
  #njEnv;
  #libs;
  #packageDependencies;
  #packageDevDependencies;
  #buildId;
  #protocol;

  #mode;
  #fileMode;
  #buildMode;
  #deployMode;
  #apiContext;
  #resolvedTargetSecrets;

  constructor(context) {
    this.#context = context;
    this.#packageDependencies = [];
    this.#packageDevDependencies = [];
    this.#resolvedTargetSecrets = null;

    this.#apiContext = {
      packageDependencies: this.#packageDependencies,
      packageDevDependencies: this.#packageDevDependencies,
      setProgress: this.setProgress.bind(this),
      context: this.#context
    }
  }

  /**
   * Get the API context that can be passed to API modules
   * @returns {Object} API context
   */
  get apiContext() {
    return this.#apiContext;
  }

  /**
   * Get the project context
   * @returns {Object} Project context
   */
  get context() {
    return this.#context;
  }

  /**
   * Get the atom object
   * @returns {Object} Atom object
   */
  get atom() {
    return this.#atom;
  }

  /**
   * Get the libs array
   * @returns {Array} Libs array
   */
  get libs() {
    return this.#libs;
  }

  /**
   * Set the libs array
   * @param {Array} value - Libs array
   */
  set libs(value) {
    this.#libs = value;
  }

  /**
   * Get the file mode flag
   * @returns {boolean} File mode flag
   */
  get fileMode() {
    return this.#fileMode;
  }

  /**
   * Get the build mode flag
   * @returns {boolean} Build mode flag
   */
  get buildMode() {
    return this.#buildMode;
  }

  /**
   * Get the deploy mode flag
   * @returns {boolean} Deploy mode flag
   */
  get deployMode() {
    return this.#deployMode;
  }

  /**
   * Initialize the library
   * @returns {Promise<void>}
   */
  async initLibrary() {
    // The project as the builders and the templates read it (atom.doc), made from the project file.
    this.#atom = this.#context.project?.libraryAtom;
    if (!this.#atom) throw new Error(this.#context.projectError || `No project here: ${getProjectFileName('fnode')} file not found in current directory.`);
    let bundleName = this.#atom.doc.bundleName;
    bundleName = bundleName || (this.#atom.doc.name || "").toUpperCase().replace(/[^A-Z0-9]/g, "_");
    this.#atom.doc.bundleName = bundleName;
    this.#atom.type = this.#atom.type || "workflow.lib";
    const { project, projectDir: workspaceDir } = this.#context;
    resolveProjectPaths(this.#atom.doc, {
      projectRoot: project.projectDir,
      workspaceDir,
      legacyWorkspaceDir: workspaceUmbrellaOf(project.projectDir),
      kind: 'fnode',
    });
    this.#apiContext.atom = this.#atom;
  }

  /**
   * Initialize the library directory
   * @returns {Promise<void>}
   */
  async initLibraryDir() {
    this.setProgress({ message: "Initializing library directory." });

    const projectDir = this.#context.projectDir;

    this.setProgress({ message: "Cleaning project directory." });
    this.setProgress({ message: "Creating project directory." });

    prepareWorkspace(projectDir, {
      keep: ['.cache', 'node_modules', 'target', 'Cargo.lock', '.bin', '.dev'],
      marker: {
        name: this.#context.workspaceName,
        kind: 'fnode',
        runtime: 'bun',
        projectRoot: this.#context.project.projectDir,
      },
      mkdir: ['src', path.join('src', 'default'), '.dev'],
    });
  }

  /**
   * Initialize Nunjucks
   * @returns {Promise<void>}
   */
  async initNunjucks() {
    this.setProgress({ message: "Initializing nunjucks." });

    const templateDir = this.#context.templateDir;
    this.#njEnv = createPartialEnv(templateDir, { dev: true });
    this.#apiContext.njEnv = this.#njEnv;
  }

  /**
   * Create the project YAML file
   * @returns {Promise<void>}
   */
  async createProjectYaml() {
    const fileBase = getProjectFileName('fnode');
    const message = `Creating ${fileBase}`;

    await this.setProgress({ message: message });

    const { content: main, ...content } = this.#atom.doc;

    const projectDir = this.#context.projectDir;
    const filePath = path.resolve(projectDir, `${fileBase}`);
    fs.writeFileSync(filePath, yaml.stringify(content), 'utf8');
  }

  /**
   * Deploy the project
   * @returns {Promise<void>}
   */
  async deploy() {
    await this.setProgress({ message: "Deploying." });

    if (this.#context.project?.devops) {
      const devopsProjects = [this.#context.project?.devops];
      for (let i = 0; i < devopsProjects.length; i++) {
        let deploymentProject = devopsProjects[i];
        // What a target published is written down also when a later target fails: the version
        // it raised is taken, and the next deploy must begin after it.
        try {
          await this.deployProject({ deploymentProject });
        }
        finally {
          if (deploymentProject.isDirty === true) {
            await deploymentProject.save();
          }
        }
      }
    }
  }

  /**
   * Deploy a project
   * @param {Object} context - Deployment context
   * @returns {Promise<void>}
   */
  async deployProject(context) {
    const { deploymentProject } = context;
    const { yamlDocument } = deploymentProject;

    if (deploymentProject.doc.targets && Array.isArray(deploymentProject.doc.targets))
      throw new Error("Deployment project targets are deprecated. Please update targets in the yaml file.");

    const targetKeys = Object.keys(deploymentProject.doc || {});
    const yamlTargets = yamlDocument || {};
    // Before any target runs: one that cannot run stops the deploy with nothing published.
    assertTargetsCanRun(deploymentProject.doc, { runtime: this.#atom?.doc?.features?.runtime?.type, kind: 'node' });
    if (!this.#resolvedTargetSecrets) {
      this.#resolvedTargetSecrets = await resolveAllTargetSecrets(deploymentProject.doc, {
        projectDir: this.#context.project?.projectDir || this.#context.projectDir,
        hostSecret: this.#context.secret,
      });
    }
    for (let i = 0; i < targetKeys.length; i++) {
      const targetName = targetKeys[i];
      const deploymentProjectTarget = deploymentProject.doc[targetName];
      deploymentProjectTarget.name = targetName;
      const yamlTarget = yamlTargets.get(targetName);
      const resolvedSecret = this.#resolvedTargetSecrets.get(targetName);
      await deployTo({ ...this.#apiContext, deploymentProject, deploymentProjectTarget, yamlTarget, resolvedSecret });
    }
  }

  /**
   * Set progress
   * @param {Object|string} args - Progress arguments
   * @returns {Promise<void>}
   */
  async setProgress(args) {
    const message = typeof args === 'string' ? args : args?.message;

    console.log(chalk.blue(message));
  }

  /**
   * Initialize the builder
   * This method should be called before build
   * @returns {Promise<void>}
   */
  async init() {
    this.#buildId = this.#context.buildId || randomUUID();
    this.#apiContext.buildId = this.#buildId;

    this.#mode = this.#context.mode;
    this.#fileMode = ['all', 'deploy', 'build', 'file'].includes(this.#mode);
    this.#buildMode = ['all', 'deploy', 'build'].includes(this.#mode);
    this.#deployMode = ['all', 'deploy'].includes(this.#mode);

    this.#protocol = this.#context.protocol;

    await this.setProgress({ message: "Initialization started." });

    await this.initLibrary();

    // Call the runtime-specific initialization method
    await this.initRuntime();

    if (this.#deployMode && this.#context.project?.devops?.doc) {
      assertTargetsCanRun(this.#context.project.devops.doc, {
        runtime: this.#atom?.doc?.features?.runtime?.type,
        kind: 'node',
      });
      this.#resolvedTargetSecrets = await resolveAllTargetSecrets(this.#context.project.devops.doc, {
        projectDir: this.#context.project?.projectDir || this.#context.projectDir,
        hostSecret: this.#context.secret,
      });
    }
  }

  /**
   * Initialize the runtime
   * This method should be implemented by runtime-specific builders
   * @returns {Promise<void>}
   */
  async initRuntime() {
    throw new Error('initRuntime method must be implemented by runtime-specific builder');
  }

  /**
   * Build the project
   * This method should be implemented by runtime-specific builders
   * @returns {Promise<void>}
   */
  async build() {
    throw new Error('build method must be implemented by runtime-specific builder');
  }
}

export default BuilderBase;
