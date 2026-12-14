import fs from 'node:fs';
import path from 'node:path';

import fnetListFiles from '@fnet/list-files';
import BuilderBase from '../../common/lib-builder-base.js';
import createGitIgnore from '../../common/create-git-ignore.js';
import createProjectReadme from '../../common/create-project-readme.js';

import initFeaturesRust, { stripRustCommentsAndStrings } from './api/init-features.js';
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
 * Validate the Core's `default` entry point before running Cargo so common contract mistakes
 * (missing `pub fn default`, zero parameters, or a non-Result return type) produce a clear
 * Flownet diagnostic instead of an opaque Rust trait-bound error.
 */
function validateRustCoreSignature(coreFilePath) {
  const source = fs.readFileSync(coreFilePath, 'utf8');
  const stripped = stripRustCommentsAndStrings(source);
  const match = /\bpub\s+(?:async\s+)?fn\s+default\s*(?:<[^>]*>)?\s*\(([^)]*)\)\s*(?:->\s*([^{]+))?\{/.exec(stripped);

  if (!match) {
    throw new Error(
      `Rust Core (${coreFilePath}) must expose \`pub fn default(input: I) -> Result<O, E>\` ` +
      `(or \`pub async fn default(input: I) -> Result<O, E>\`), where \`I: DeserializeOwned\` and \`O: Serialize\`.`
    );
  }

  const params = match[1].trim();
  const returnType = (match[2] || '').trim();

  if (!params) {
    throw new Error(
      `Rust Core (${coreFilePath}) declares \`pub fn default()\` with no argument. ` +
      `Accept one input parameter (e.g. \`input: Input\` or \`input: serde_json::Value\`).`
    );
  }

  if (!returnType || !/\bResult\b/.test(returnType)) {
    throw new Error(
      `Rust Core (${coreFilePath}) must return a \`Result<Output, Error>\` from \`pub fn default\`` +
      `${returnType ? ` (found \`-> ${returnType}\`)` : ' (no return type declared)'}.`
    );
  }
}

/**
 * Rust-specific builder for `fnode --runtime rust` projects.
 * Keeps all Rust runtime logic isolated under `src/builder/runtimes/rust/`.
 */
class RustNodeBuilder extends BuilderBase {
  async initRuntime() {
    await this.initCoreFile();
    await initFeaturesRust(this.apiContext);
    await initDependenciesRust(this.apiContext);
    await this.initLibraryDirRust();
    await this.initNunjucks();
    await this.initLibsRust();
  }

  /**
   * Locate (or scaffold on first build) the Rust Core source file and compute its
   * relative path from `.workspace/src/` for `#[path = "..."] pub mod core;`.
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

    validateRustCoreSignature(coreFilePath);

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
    fs.mkdirSync(projectDir, { recursive: true });

    const assets = fnetListFiles({
      dir: projectDir,
      ignore: ['.cache', 'node_modules', '.conda', 'target', 'Cargo.lock', '.bin', '.dev'],
      absolute: true
    });
    for (const asset of assets) {
      fs.rmSync(asset, { recursive: true, force: true });
    }

    fs.mkdirSync(path.join(projectDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(projectDir, 'src', 'bin'), { recursive: true });
    fs.mkdirSync(path.join(projectDir, '.dev'), { recursive: true });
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
        await createGitIgnore(this.apiContext);
        await createCargoToml(this.apiContext);
        await createLibRs(this.apiContext);
        await createCliRs(this.apiContext);
        await createPackageJsonRust(this.apiContext);

        if (this.buildMode) {
          await runCargoBuild(this.apiContext);

          if (this.deployMode) {
            await this.deploy();
          }
        }
      }

      await this._cache_set(this.buildKey, { status: 'COMPLETED' });
    } catch (error) {
      await this._cache_set(this.buildKey, { status: 'FAILED', message: error.message || error });
      console.log(error);
      throw error;
    }
  }
}

export default RustNodeBuilder;
