import fs from 'node:fs';
import path from 'node:path';

import fnetParseImports from '@fnet/parse-imports-js';
import fnetParseNodeUrl from '@fnet/parse-node-url';

import BuilderBase from '../../common/lib-builder-base.js';
import initFeatures from "../../api/init-features/index.js";
import initDependenciesBun from "../../api/init-dependencies/bun.js";
import createApp from "../../api/create-app/index.js";
import createPackageJson from "../../api/create-package-json/index.js";
import createCli from "../../api/create-cli/index.js";
import createHost from "../../api/create-host/index.js";
import createBuildJs from "../../api/create-build-js/index.js";
import createInputArgs from "../../api/create-input-args/index.js";
import createGitIgnore from "../../common/create-git-ignore.js";
import createTsConfig from "../../api/create-ts-config/index.js";
import createProjectReadme from "../../common/create-project-readme.js";
import { readProjectResources, fillProjectResources, warnProjectResourcesOnSdk1 } from "../../api/project-resources/index.js";
import formatFiles from '../../api/format-files/index.js';
import createDts from '../../api/create-dts/index.js';
import installNpmPackages from '../../api/install-npm-packages/index.js';
import runBunCheck from '../../api/run-bun-check/index.js';
import runNpmBuild from '../../api/run-npm-build/index.js';
import pickNpmVersions from '../../api/common/pick-npm-versions.js';
import { compilePartialFile, renderTemplate } from '../../common/render-template.js';
import { createSecrets } from '../../common/secrets.js';
import { buildProjectView } from '../../common/views/project.js';
import { workspacePaths } from '../../../utils/workspace.js';

/**
 * Bun-specific node builder class
 */
class NodeBuilder extends BuilderBase {
  /**
   * Initialize the Bun runtime
   * @returns {Promise<void>}
   */
  async initRuntime() {
    // The resources of the project itself (cli.mcp.resources): read before the features are
    // worked out, as they switch the MCP mode on.
    readProjectResources({ features: this.atom.doc.features || {}, name: this.atom.doc.name, kind: 'node' });
    await initFeatures(this.apiContext);

    const project = this.apiContext.context.project;
    warnProjectResourcesOnSdk1({ features: this.atom.doc.features || {}, runtime: project.runtime.type });
    await initDependenciesBun(this.apiContext);

    await this.initLibraryDir();
    await this.initNunjucks();
    await this.initLibs();
  }

  /**
   * Initialize external libraries
   * @returns {Promise<void>}
   */
  async initLibs() {
    this.setProgress({ message: "Initializing external libs." });

    const libs = [{
      name: this.atom.doc.name,
      type: "atom",
      parent_id: this.atom.parent_id
    }];

    this.libs = libs;

    await this.initAtomLibsAndDeps({ libs, packageDependencies: this.apiContext.packageDependencies });
  }

  /**
   * Initialize atom libraries and dependencies
   * @param {Object} params - Parameters
   * @param {Array} params.libs - Libraries
   * @param {Array} params.packageDependencies - Package dependencies
   * @returns {Promise<void>}
   */
  async initAtomLibsAndDeps({ libs, packageDependencies }) {
    const atomLibRefs = libs.filter(w => w.type === 'atom');
    for (let i = 0; i < atomLibRefs.length; i++) {
      const atomLibRef = atomLibRefs[i];

      const atomLib = await this.findAtomLibrary({ url: atomLibRef.name });
      atomLibRef.atom = atomLib;

      const packageDeps = atomLib.doc.dependencies?.filter(w => typeof w.repo === 'undefined' || w.repo === 'npm');
      packageDeps?.forEach(npmDep => {
        if (npmDep.package === '@modelcontextprotocol/server' && this.atom?.doc?.features?.cli?.mcp?.enabled === true) {
          this.atom.doc.features.cli.mcp._core_uses_server_sdk = true;
        }
        const found = packageDependencies.find(w => w.package === npmDep.package);
        if (found) {
          if (typeof npmDep.path === 'string') {
            if (!(found.path || []).some(w => w === npmDep.path)) {
              found.path = found.path || [];
              found.path.push(npmDep.path);
            }
          }
          else if (Array.isArray(npmDep.path)) {
            npmDep.path.forEach(item => {
              if (!(found.path || []).some(w => w === item)) {
                found.path = found.path || [];
                found.path.push(item);
              }
            });
          }
        }
        else packageDependencies.push(npmDep);
      });
    }
    packageDependencies.sort((a, b) => a.package?.localeCompare(b.package));
  }

  /**
   * Find an atom library
   * @param {Object} params - Parameters
   * @param {string} params.url - Library URL
   * @returns {Promise<Object>} Atom library
   */
  async findAtomLibrary({ url }) {
    const parsedUrl = fnetParseNodeUrl({ url: url });
    if (!parsedUrl) throw new Error(`Invalid package name: ${url}`);

    if (!parsedUrl.protocol) parsedUrl.protocol = this.context.protocol;

    if (parsedUrl.protocol === 'ac:') {
      throw new Error(`'${url}' names a library kept in the earlier Atom (ac:), which the Flownet CLI no longer reads (since 1.36.0).`);
    }
    else if (parsedUrl.protocol === 'src:') {
      const atom = this.atom;
      atom.protocol = "src:";
      atom.doc.dependencies = atom.doc.dependencies || [];
      atom.name = atom.doc.name;

      const srcFilePath = atom.entryPath || path.resolve(this.context.projectSrcDir, `${'index'}.js`);
      const parsedImports = await fnetParseImports({ file: srcFilePath, recursive: true });
      const dependencies = atom.doc.dependencies;
      const targetImports = parsedImports.all;

      for await (const parsedImport of targetImports) {
        if (parsedImport.type !== 'npm') continue;

        if (dependencies.find(w => w.package === parsedImport.package)) continue;

        const npmVersions = await pickNpmVersions({
          name: parsedImport.package,
          projectDir: this.context.projectDir,
          setProgress: this.apiContext.setProgress,
          update: this.context.update === true,
          updatedKeys: this.context.updatedNpmCacheKeys
        });

        dependencies.push({
          package: parsedImport.package,
          subpath: parsedImport.subpath,
          version: npmVersions.minorRange,
          type: "npm"
        })
      }

      return atom;
    }
  }

  /**
   * Create atom library files
   * @param {Object} params - Parameters
   * @param {Array} params.libs - Libraries
   * @returns {Promise<void>}
   */
  async createAtomLibFiles({ libs }) {
    await this.setProgress({ message: "Creating external lib files." });

    // Where tsc writes the declarations of the entry, and the folder it counts paths from
    // (rootDir). With functions in the project's src/, the sources are in two places, the
    // project and the generated folder, so paths are counted from the project folder.
    this.atom.typesDir = './types';
    this.atom.typesRootDir = './src';

    // What generated files need to reach the project: src/utils/workspace.js knows the way.
    const paths = workspacePaths({ workspaceDir: this.context.projectDir, projectRoot: this.context.project.projectDir });
    this.atom.rootFromEntry = paths.rootFromEntry;

    const atomLibRefs = libs.filter(w => w.type === 'atom');
    for (let i = 0; i < atomLibRefs.length; i++) {
      const atomLibRef = atomLibRefs[i];

      const atomLib = atomLibRef.atom;
      const projectDir = this.context.projectDir;
      if (atomLib.protocol === 'src:') {
        const srcFilePath = atomLib.entryPath || path.resolve(this.context.projectSrcDir, `${atomLib.fileName || atomLib.name}.js`);
        const relativePath = path.relative(path.join(this.context.projectDir, 'src', 'default'), srcFilePath);

        if (!fs.existsSync(srcFilePath)) {
          fs.mkdirSync(path.dirname(srcFilePath), { recursive: true });
          let template = 'export default async (input)=>{\n';
          template += '}';
          fs.writeFileSync(srcFilePath, template, 'utf8');
        }

        atomLib.relativePath = relativePath.split(path.sep).join('/');

        this.atom.typesDir = `./types/${paths.workspaceFromRoot}/src`;
        this.atom.typesRootDir = paths.rootFromWorkspace;
      }
      else {
        const atomLibPath = path.join(projectDir, 'src', 'libs', `${atomLib.id}.js`);
        const content = atomLib.doc.contents?.find(w => w.format === 'esm') || atomLib.doc;
        fs.writeFileSync(atomLibPath, content.content, 'utf8');
      }
    }
  }

  /**
   * Create the engine file
   * @returns {Promise<void>}
   */
  async createEngine() {
    await this.setProgress({ message: "Creating engine file." });

    const libs = this.libs.filter(w => w.type === 'atom');

    const templateContext = {
      libs,
      libraryAtom: this.atom,
      atom: this.atom,
      projectFormat: buildProjectView(this.atom, { kind: 'node', runtime: 'bun' }).format,
    };

    const templateDir = this.context.templateDir;
    const templateRender = await renderTemplate(
      compilePartialFile(path.resolve(templateDir, path.join('src', 'default', 'engine.js.njk')), this.apiContext.njEnv),
      templateContext,
      "src/default/engine.js.njk"
    );

    const projectDir = this.context.projectDir;
    const filePath = path.resolve(projectDir, path.join('src', 'default', 'index.js'));
    fs.writeFileSync(filePath, templateRender, 'utf8');
  }

  /**
   * Build the Bun node project
   * @returns {Promise<void>}
   */
  async build() {
    try {
      if (this.fileMode) {
        await this.createAtomLibFiles({ libs: this.libs });
        await this.createEngine();
        await this.createProjectYaml();

        await createProjectReadme(this.apiContext);
        await fillProjectResources({ features: this.atom.doc.features || {}, projectDir: this.apiContext.context.projectDir });
        await createTsConfig(this.apiContext);
        await createGitIgnore(this.apiContext);
        await createInputArgs(this.apiContext);
        // The reader of the secrets the node declares, for its program and its host file.
        await createSecrets({ atom: this.atom, projectDir: this.apiContext.context.projectDir });
        await createCli(this.apiContext);
        await createApp(this.apiContext);
        await createHost(this.apiContext);

        await createBuildJs(this.apiContext);

        await createPackageJson(this.apiContext);

        await formatFiles(this.apiContext);

        await createDts(this.apiContext);

        if (this.buildMode) {
          await installNpmPackages(this.apiContext);

          await runBunCheck(this.apiContext);

          await runNpmBuild(this.apiContext);

          if (this.deployMode)
            await this.deploy();
        }
      }
    }
    catch (error) {
      throw error;
    }
  }
}

export default NodeBuilder;
