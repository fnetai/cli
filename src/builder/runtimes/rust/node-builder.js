import fs from 'node:fs';
import path from 'node:path';

import { prepareWorkspace } from '../../../utils/workspace.js';
import BuilderBase from '../../common/lib-builder-base.js';
import createGitIgnore from '../../common/create-git-ignore.js';
import createProjectReadme from '../../common/create-project-readme.js';
import copyTargets from '../../common/copy-targets.js';
import { createPartialEnv } from '../../common/render-template.js';
import { checkRustSecretReads } from '../../common/secrets.js';
import { fillProjectResources } from '../../api/project-resources/index.js';

import initFeaturesRust, { stripRustToTopLevel, toRustStringLiteral } from './api/init-features.js';
import initDependenciesRust from './api/init-dependencies.js';
import createCargoToml from './api/create-cargo-toml.js';
import createLibRs from './api/create-lib-rs.js';
import createCliRs from './api/create-cli-rs.js';
import createPackageJsonRust from './api/create-package-json.js';
import runCargoBuild from './api/run-cargo-build.js';

const STARTER_CORE_RS = `use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
pub struct Input {
    #[serde(default = "default_name")]
    pub name: String,
}

fn default_name() -> String {
    "world".to_string()
}

#[derive(Serialize)]
pub struct Output {
    pub message: String,
}

pub fn default(input: Input) -> Result<Output, Box<dyn std::error::Error>> {
    Ok(Output {
        message: format!("Hello, {}!", input.name),
    })
}
`;

/**
 * Best-effort diagnostic hint appended only when `cargo build` fails, so valid Cores
 * (type aliases, `impl` blocks with `pub fn default()`, macros, etc.) are never refused upfront.
 */
function rustCoreSignatureHint(coreFilePath) {
  if (!coreFilePath || !fs.existsSync(coreFilePath)) return null;
  const source = fs.readFileSync(coreFilePath, 'utf8');
  const topLevel = stripRustToTopLevel(source);
  const match = /\bpub\s+(?:async\s+)?fn\s+default\s*(?:<[^>]*>)?\s*\(([^)]*)\)\s*(?:->\s*([^{]+))?\{/.exec(topLevel);

  if (!match) {
    return (
      `Hint: Rust Core (${coreFilePath}) must expose a top-level \`pub fn default(input: I) -> Result<O, E>\` ` +
      `(or \`pub async fn default(input: I) -> Result<O, E>\`, with optional second \`ctx: &crate::Context\` when \`secrets:\` is declared), where \`I: DeserializeOwned\` and \`O: Serialize\`.`
    );
  }

  const params = match[1].trim();
  if (!params) {
    return (
      `Hint: Rust Core (${coreFilePath}) declares \`pub fn default()\` with no argument. ` +
      `Accept one input parameter (e.g. \`input: Input\` or \`input: serde_json::Value\`).`
    );
  }

  return null;
}

/**
 * Rust-specific builder for `fnode --runtime rust` projects.
 * Keeps all Rust runtime logic isolated under `src/builder/runtimes/rust/`.
 */
class RustNodeBuilder extends BuilderBase {
  async initRuntime() {
    await this.initCoreFile();
    await initFeaturesRust(this.apiContext);
    if (this.atom.coreFilePath && fs.existsSync(this.atom.coreFilePath)) {
      checkRustSecretReads({
        source: fs.readFileSync(this.atom.coreFilePath, 'utf8'),
        filePath: path.relative(this.context.project?.projectDir || '', this.atom.coreFilePath) || this.atom.coreFilePath,
        names: this.atom.doc.features?.secret_names,
      });
    }
    await initDependenciesRust(this.apiContext);
    await this.initLibraryDirRust();
    await this.initNunjucks();
    await this.initLibsRust();
  }

  async initNunjucks() {
    this.setProgress({ message: 'Initializing nunjucks.' });
    this.apiContext.njEnv = createPartialEnv(this.context.templateDir);
  }

  /**
   * Locate (or scaffold on first build) the Rust Core source file and compute its
   * relative path from `.workspace/<name>/src/` for `#[path = "..."] pub mod core;`.
   */
  async initCoreFile() {
    const coreFilePath = this.atom.entryPath || path.resolve(this.context.projectSrcDir, `${this.atom.fileName || 'index'}.rs`);

    if (!fs.existsSync(coreFilePath)) {
      if (this.atom.entryPath) {
        throw new Error(`Entry file not found: ${coreFilePath}`);
      }
      fs.mkdirSync(path.dirname(coreFilePath), { recursive: true });
      fs.writeFileSync(coreFilePath, STARTER_CORE_RS, 'utf8');
    }

    const relFromWorkspaceSrc = path.relative(path.join(this.context.projectDir, 'src'), coreFilePath);
    this.atom.coreFilePath = coreFilePath;
    this.atom.coreRelativePath = relFromWorkspaceSrc.split(path.sep).join('/');
  }

  /**
   * Prepare `.workspace/` while preserving build caches (`target`, `Cargo.lock`,
   * plus other runtimes' caches so runtime switching in shared repos stays fast).
   */
  async initLibraryDirRust() {
    this.setProgress({ message: 'Initializing Rust workspace directory.' });

    const projectDir = this.context.projectDir;
    prepareWorkspace(projectDir, {
      keep: ['.cache', 'node_modules', 'target', 'Cargo.lock', '.bin', '.dev'],
      marker: {
        name: this.context.workspaceName,
        kind: 'fnode',
        runtime: 'rust',
        projectRoot: this.context.project.projectDir,
      },
      mkdir: ['src', path.join('src', 'bin'), '.dev'],
    });
  }

  async initLibsRust() {
    this.atom.protocol = 'src:';
    this.atom.name = this.atom.doc.name;
    this.libs = [{
      name: this.atom.doc.name,
      type: 'atom',
      parent_id: this.atom.parent_id,
      atom: this.atom
    }];
  }

  async build() {
    try {
      if (this.fileMode) {
        await this.createProjectYaml();
        await createProjectReadme(this.apiContext);
        if (this.atom.doc.features?.mcp_project_resources?.length > 0) {
          await fillProjectResources({
            features: this.atom.doc.features,
            projectDir: this.apiContext.context.projectDir,
          });
          for (const resource of this.atom.doc.features.mcp_project_resources) {
            if (resource.kind !== 'input' && typeof resource.text === 'string') {
              resource.rustTextLiteral = toRustStringLiteral(resource.text);
            }
          }
        }
        await createGitIgnore(this.apiContext);
        await createCargoToml(this.apiContext);
        await createLibRs(this.apiContext);
        await createCliRs(this.apiContext);
        await createPackageJsonRust(this.apiContext);

        if (this.buildMode) {
          try {
            await runCargoBuild(this.apiContext);
          } catch (cargoErr) {
            const hint = rustCoreSignatureHint(this.atom.coreFilePath);
            if (hint) {
              throw new Error(`${cargoErr.message}\n${hint}`);
            }
            throw cargoErr;
          }

          if (this.atom.doc.features?.copy_enabled === true) {
            await copyTargets(this.atom.doc.features.copy_targets, { cwd: this.context.projectDir });
          }

          if (this.deployMode) {
            await this.deploy();
          }
        }
      }
    } catch (error) {
      throw error;
    }
  }
}

export default RustNodeBuilder;
