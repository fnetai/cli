import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import deployTo, { assertTargetsCanRun } from '../src/builder/deploy/deploy-to/index.js';
import deployToCrates, {
  validateCrateName,
  resolveCrateVersion,
  assertPublishableDependencies,
  resolveCratesCredentials,
  resolveSafeOutDir,
  stageCrate,
} from '../src/builder/deploy/crates/index.js';
import deployToBinary, {
  resolveRustBinaryTargets,
  resolveBinaryVersion,
  formatArchiveFilename,
  renderHomebrewFormula,
  summarizeCargoError,
  createArchive,
} from '../src/builder/deploy/binary/index.js';
import { sha256 } from '../src/utils/fbin/compile.js';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;
const REAL_RUSTUP_HOME = process.env.RUSTUP_HOME || path.join(os.homedir(), '.rustup');

const TMP_DIRS = [];
function makeTempDir(prefix, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_DIRS.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

// Reuse one Cargo target dir across Rust deploy tests so serde/serde_json compile once.
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-p5-cargo-target-');
const SHARED_TARGET_DIR = CARGO_TARGET.dir;
if (CARGO_TARGET.owned) TMP_DIRS.push(SHARED_TARGET_DIR);

afterAll(() => {
  for (const dir of TMP_DIRS) {
    try {
      const creds = path.join(dir, 'credentials.toml');
      if (fs.existsSync(creds)) fs.chmodSync(creds, 0o600);
    } catch {
      // ignore
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const SAMPLE_CORE_RS = `use serde::{Deserialize, Serialize};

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

const SUBMODULE_CORE_RS = `mod helper;

use serde::{Deserialize, Serialize};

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
        message: helper::greet(&input.name),
    })
}
`;

const HELPER_RS = `pub fn greet(name: &str) -> String {
    format!("Hello from helper, {name}!")
}
`;

describe('Phase 5: deploy guards and legacy type: rust -> rust-warp cleanup (#253)', () => {
  test('assertTargetsCanRun enforces runtime compatibility for crates, binary, rust, and rust-warp', () => {
    expect(() => assertTargetsCanRun({ pub: { enabled: true, type: 'crates' } }, { runtime: 'rust' })).not.toThrow();
    expect(() => assertTargetsCanRun({ pub: { enabled: true, type: 'binary' } }, { runtime: 'rust' })).not.toThrow();
    expect(() => assertTargetsCanRun({ pub: { enabled: true, type: 'rust' } }, { runtime: 'rust' }))
      .toThrow(/type: crates.*type: binary/i);
    expect(() => assertTargetsCanRun({ pub: { enabled: true, type: 'rust-warp' } }, { runtime: 'rust' }))
      .toThrow(/type: crates.*type: binary/i);

    for (const rt of ['bun', undefined]) {
      expect(() => assertTargetsCanRun({ pub: { enabled: true, type: 'crates' } }, { runtime: rt }))
        .toThrow(/can only publish a Rust node/i);
      expect(() => assertTargetsCanRun({ pub: { enabled: true, type: 'binary' } }, { runtime: rt })).not.toThrow();
    }

    for (const rt of ['bun', undefined]) {
      expect(() => assertTargetsCanRun({ pub: { enabled: true, type: 'rust-warp' } }, { runtime: rt })).not.toThrow();
      expect(() => assertTargetsCanRun({ pub: { enabled: true, type: 'rust' } }, { runtime: rt })).not.toThrow();
    }

    expect(() => assertTargetsCanRun({ pub: { enabled: false, type: 'crates' } }, { runtime: 'bun' })).not.toThrow();
    expect(() => assertTargetsCanRun({ pub: { enabled: false, type: 'binary' } }, { runtime: 'bun' })).not.toThrow();
    expect(() => assertTargetsCanRun({ pub: { enabled: false, type: 'rust' } }, { runtime: 'rust' })).not.toThrow();
  });

  test('legacy type: rust prints deprecation warning and honours dryRun without bumping version', async () => {
    const dir = makeTempDir('fnet-rust-warp-alias-', {
      'dist/app/esm/index.html': '<!doctype html><title>hi</title>',
    });

    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      const yamlSets = [];
      const deploymentProject = { isDirty: false };
      const target = {
        name: 'legacy_app',
        type: 'rust',
        enabled: true,
        dryRun: true,
        version: '0.1.0',
        params: { name: 'legacy_warp' },
      };

      await deployTo({
        atom: { doc: { name: 'legacy_warp', features: { runtime: { type: 'bun' } } } },
        packageDependencies: [],
        context: { projectDir: dir, tags: [], project: { projectDir: dir } },
        deploymentProjectTarget: target,
        setProgress: () => {},
        deploymentProject,
        yamlTarget: { set: (k, v) => yamlSets.push([k, v]) },
      });

      expect(warnings.some(w => /deprecated type: rust/i.test(w) && /type: rust-warp/i.test(w))).toBe(true);
      expect(target.version).toBe('0.1.0');
      expect(deploymentProject.isDirty).toBe(false);
      expect(yamlSets).toEqual([]);
      expect(fs.existsSync(path.join(dir, '.out', 'legacy_warp', 'Cargo.toml'))).toBe(true);
      expect(fs.existsSync(path.join(dir, '.out', 'legacy_warp', 'dist', 'index.html'))).toBe(true);
    } finally {
      console.warn = origWarn;
    }
  });

  test('canonical type: rust-warp stages without deprecation warning and honours dryRun', async () => {
    const dir = makeTempDir('fnet-rust-warp-canon-', {
      'dist/app/esm/index.html': '<!doctype html><title>hi</title>',
    });

    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      const yamlSets = [];
      const deploymentProject = { isDirty: false };
      const target = {
        name: 'warp_app',
        type: 'rust-warp',
        enabled: true,
        dryRun: true,
        version: '0.2.0',
        params: { name: 'canon_warp' },
      };

      await deployTo({
        atom: { doc: { name: 'canon_warp', features: { runtime: { type: 'bun' } } } },
        packageDependencies: [],
        context: { projectDir: dir, tags: [], project: { projectDir: dir } },
        deploymentProjectTarget: target,
        setProgress: () => {},
        deploymentProject,
        yamlTarget: { set: (k, v) => yamlSets.push([k, v]) },
      });

      expect(warnings).toEqual([]);
      expect(target.version).toBe('0.2.0');
      expect(deploymentProject.isDirty).toBe(false);
      expect(yamlSets).toEqual([]);
      const cargoToml = fs.readFileSync(path.join(dir, '.out', 'canon_warp', 'Cargo.toml'), 'utf8');
      expect(cargoToml).toContain('version = "0.2.1"');
    } finally {
      console.warn = origWarn;
    }
  });
});

describe('Phase 5: crates.io target unit tests (validation, staging, leak guards, credentials)', () => {
  test('validateCrateName checks crates.io naming rules', () => {
    expect(validateCrateName('my-crate_1')).toBe('my-crate_1');
    expect(() => validateCrateName('123bad')).toThrow(/invalid crate name/i);
    expect(() => validateCrateName('@scope/pkg')).toThrow(/invalid crate name/i);
    expect(() => validateCrateName('con')).toThrow(/invalid crate name/i);
    expect(() => validateCrateName('a'.repeat(65))).toThrow(/invalid crate name/i);
  });

  test('resolveCrateVersion matches npm/atom versioning without touching root version', () => {
    expect(resolveCrateVersion({
      target: { name: 'c', version: '0.1.0' },
      atom: { doc: { version: '2.0.0' } },
    })).toEqual({ version: '0.1.1', tracksTargetVersion: true });

    expect(resolveCrateVersion({
      target: { name: 'c' },
      atom: { doc: { version: '2.3.4' } },
    })).toEqual({ version: '2.3.4', tracksTargetVersion: false });

    expect(() => resolveCrateVersion({
      target: { name: 'c', version: 'not-semver' },
      atom: { doc: {} },
    })).toThrow(/not a valid semver/i);
  });

  test('assertPublishableDependencies refuses wildcard (*) and unversioned path/git deps', () => {
    expect(() => assertPublishableDependencies(['foo = "*"'])).toThrow(/wildcard dependency/i);
    expect(() => assertPublishableDependencies(['foo = { version = "*", features = ["a"] }'])).toThrow(/wildcard dependency/i);
    expect(() => assertPublishableDependencies(['foo = { path = "../foo" }'])).toThrow(/path\/git dependencies/i);
    expect(() => assertPublishableDependencies(['bar = { git = "https://example.com/bar.git" }'])).toThrow(/path\/git dependencies/i);
    expect(() => assertPublishableDependencies([
      'serde = { version = "1", features = ["derive"] }',
      'foo = { path = "../foo", version = "0.1.0" }',
    ])).not.toThrow();
  });

  test('resolveSafeOutDir keeps outDir strictly inside .workspace/.out/', () => {
    const ws = makeTempDir('fnet-outdir-ws-');
    expect(resolveSafeOutDir(ws, undefined, 'my-crate', 'pub', 'crates')).toBe(path.join(ws, '.out', 'my-crate'));
    expect(resolveSafeOutDir(ws, '.out/custom', 'my-crate', 'pub', 'crates')).toBe(path.join(ws, '.out', 'custom'));
    expect(() => resolveSafeOutDir(ws, '..', 'my-crate', 'pub', 'crates')).toThrow(/must stay inside \.workspace\/<name>\/\.out/i);
    expect(() => resolveSafeOutDir(ws, '.', 'my-crate', 'pub', 'crates')).toThrow(/must stay inside \.workspace\/<name>\/\.out/i);
    expect(() => resolveSafeOutDir(ws, '.out', 'my-crate', 'pub', 'crates')).toThrow(/must stay inside \.workspace\/<name>\/\.out/i);
    expect(() => resolveSafeOutDir(ws, '/tmp/evil-out', 'my-crate', 'pub', 'crates')).toThrow(/must stay inside \.workspace\/<name>\/\.out/i);
    expect(() => resolveSafeOutDir(ws, '.out/../escape', 'my-crate', 'pub', 'crates')).toThrow(/must stay inside \.workspace\/<name>\/\.out/i);
  });

  test('stageCrate stages Core as src/core/mod.rs with siblings, rewrites cli.rs version & libIdent, and blocks leaks', () => {
    const outsideDir = makeTempDir('fnet-outside-secret-', {
      'outside-secret.txt': 'TOP_SECRET_OUTSIDE_DATA\n',
    });
    const projectDir = makeTempDir('fnet-crates-stage-', {
      'src/index.rs': SUBMODULE_CORE_RS,
      'src/helper.rs': HELPER_RS,
      'README.md': '# Sample\n',
      'assets/data.txt': 'safe-asset\n',
      'assets/.env': 'LEAK=1\n',
      'assets/.npmrc': '//reg/:_authToken=leak\n',
      'assets/.fnet/npm.fnet': 'env:\n  NPM_TOKEN: leak\n',
      'assets/secret.fnet': 'secret: leak\n',
      '.workspace/src/lib.rs': '#[path = "../../src/index.rs"]\npub mod core;\npub use core::default;\n',
      '.workspace/src/bin/cli.rs': 'use orig_node::CallError;\nconst VERSION: &str = "0.0.1";\nfn main() { let _ = orig_node::call; }\n',
      '.workspace/Cargo.toml': '[package]\nname = "orig-node"\nversion = "0.1.0"\n\n[dependencies]\nserde = { version = "1", features = ["derive"] }\n',
    });
    const wsDir = path.join(projectDir, '.workspace');
    const atom = {
      coreFilePath: path.join(projectDir, 'src', 'index.rs'),
      doc: {
        name: 'orig-node',
        description: 'Sample crate',
        features: {
          runtime: { type: 'rust' },
          cli: { enabled: true, bin: 'orig-cli' },
          rust: { crateName: 'orig-node', libIdent: 'orig_node', binName: 'orig-cli', edition: '2021', version: '0.1.0' },
        },
      },
    };

    // No license and no LICENSE file -> refused
    expect(() => stageCrate({
      atom,
      target: { name: 'pub', version: '0.1.0', params: {} },
      workspaceDir: wsDir,
      projectRootDir: projectDir,
    })).toThrow(/without a license/i);

    // licenseFile traversal & absolute path -> refused
    expect(() => stageCrate({
      atom,
      target: { name: 'pub', version: '0.1.0', params: { licenseFile: '../outside-secret.txt' } },
      workspaceDir: wsDir,
      projectRootDir: projectDir,
    })).toThrow(/must stay inside the project root/i);

    expect(() => stageCrate({
      atom,
      target: { name: 'pub', version: '0.1.0', params: { licenseFile: path.join(outsideDir, 'outside-secret.txt') } },
      workspaceDir: wsDir,
      projectRootDir: projectDir,
    })).toThrow(/refuses absolute licenseFile/i);

    // Direct secret paths in params.include -> refused
    expect(() => stageCrate({
      atom,
      target: { name: 'pub', version: '0.1.0', params: { license: 'MIT', include: ['.fnet/crates.fnet'] } },
      workspaceDir: wsDir,
      projectRootDir: projectDir,
    })).toThrow(/refuses to include secret/i);

    expect(() => stageCrate({
      atom,
      target: { name: 'pub', version: '0.1.0', params: { license: 'MIT', include: ['assets/.env'] } },
      workspaceDir: wsDir,
      projectRootDir: projectDir,
    })).toThrow(/refuses to include secret/i);

    // outDir escape -> refused
    expect(() => stageCrate({
      atom,
      target: { name: 'pub', version: '0.1.0', params: { license: 'MIT', outDir: '..' } },
      workspaceDir: wsDir,
      projectRootDir: projectDir,
    })).toThrow(/must stay inside \.workspace\/<name>\/\.out/i);

    // Top-level node_modules / target in params.include -> refused
    fs.mkdirSync(path.join(projectDir, 'node_modules'), { recursive: true });
    fs.mkdirSync(path.join(projectDir, 'target'), { recursive: true });
    expect(() => stageCrate({
      atom,
      target: { name: 'pub', version: '0.1.0', params: { license: 'MIT', include: ['node_modules'] } },
      workspaceDir: wsDir,
      projectRootDir: projectDir,
    })).toThrow(/refuses to include secret, dotfile, or build-artifact/i);

    expect(() => stageCrate({
      atom,
      target: { name: 'pub', version: '0.1.0', params: { license: 'MIT', include: ['target'] } },
      workspaceDir: wsDir,
      projectRootDir: projectDir,
    })).toThrow(/refuses to include secret, dotfile, or build-artifact/i);

    // Symlink inside included directory -> refused
    const symlinkPath = path.join(projectDir, 'assets', 'evil-link.txt');
    fs.symlinkSync(path.join(outsideDir, 'outside-secret.txt'), symlinkPath);
    expect(() => stageCrate({
      atom,
      target: { name: 'pub', version: '0.1.0', params: { license: 'MIT', include: ['assets'] } },
      workspaceDir: wsDir,
      projectRootDir: projectDir,
    })).toThrow(/refuses symlink/i);
    fs.unlinkSync(symlinkPath);

    // Hardlinked file inside included directory & hardlinked licenseFile -> refused
    const hardlinkAsset = path.join(projectDir, 'assets', 'hard-secret.txt');
    fs.linkSync(path.join(outsideDir, 'outside-secret.txt'), hardlinkAsset);
    expect(() => stageCrate({
      atom,
      target: { name: 'pub', version: '0.1.0', params: { license: 'MIT', include: ['assets'] } },
      workspaceDir: wsDir,
      projectRootDir: projectDir,
    })).toThrow(/refuses hardlinked file/i);
    fs.unlinkSync(hardlinkAsset);

    const hardlinkLicense = path.join(projectDir, 'HARD_LICENSE');
    fs.linkSync(path.join(outsideDir, 'outside-secret.txt'), hardlinkLicense);
    expect(() => stageCrate({
      atom,
      target: { name: 'pub', version: '0.1.0', params: { licenseFile: 'HARD_LICENSE' } },
      workspaceDir: wsDir,
      projectRootDir: projectDir,
    })).toThrow(/refuses hardlinked file/i);
    fs.unlinkSync(hardlinkLicense);

    // Symlinked root README.md is refused even when .workspace/README.md already holds a dereferenced copy
    const origReadmePath = path.join(projectDir, 'README.md');
    const origReadmeContent = fs.readFileSync(origReadmePath, 'utf8');
    fs.unlinkSync(origReadmePath);
    fs.symlinkSync(path.join(outsideDir, 'outside-secret.txt'), origReadmePath);
    fs.writeFileSync(path.join(wsDir, 'README.md'), 'TOP_SECRET_OUTSIDE_DATA\n', 'utf8');
    expect(() => stageCrate({
      atom,
      target: { name: 'pub', version: '0.1.0', params: { license: 'MIT' } },
      workspaceDir: wsDir,
      projectRootDir: projectDir,
    })).toThrow(/refuses symlink in readme/i);
    fs.unlinkSync(origReadmePath);
    fs.unlinkSync(path.join(wsDir, 'README.md'));
    fs.writeFileSync(origReadmePath, origReadmeContent, 'utf8');

    // Auto-detect LICENSE file + custom params.name + included assets dir (dotfiles & *.fnet dropped)
    fs.writeFileSync(path.join(projectDir, 'LICENSE'), 'MIT License\n', 'utf8');
    const staged = stageCrate({
      atom,
      target: {
        name: 'pub',
        version: '0.1.0',
        params: {
          name: 'renamed-crate',
          include: ['assets'],
          keywords: ['flownet', 'rust'],
          categories: ['command-line-utilities'],
        },
      },
      workspaceDir: wsDir,
      projectRootDir: projectDir,
    });

    expect(staged.crateName).toBe('renamed-crate');
    expect(staged.version).toBe('0.1.1');
    const stagedLib = fs.readFileSync(path.join(staged.outDir, 'src', 'lib.rs'), 'utf8');
    expect(stagedLib).not.toContain('#[path');
    expect(stagedLib).toContain('pub mod core;');
    expect(fs.existsSync(path.join(staged.outDir, 'src', 'core', 'mod.rs'))).toBe(true);
    expect(fs.existsSync(path.join(staged.outDir, 'src', 'core', 'helper.rs'))).toBe(true);
    expect(fs.existsSync(path.join(staged.outDir, 'LICENSE'))).toBe(true);
    expect(fs.existsSync(path.join(staged.outDir, 'README.md'))).toBe(true);

    // Included directory keeps safe files and drops .env, .npmrc, .fnet, *.fnet
    expect(fs.existsSync(path.join(staged.outDir, 'assets', 'data.txt'))).toBe(true);
    expect(fs.existsSync(path.join(staged.outDir, 'assets', '.env'))).toBe(false);
    expect(fs.existsSync(path.join(staged.outDir, 'assets', '.npmrc'))).toBe(false);
    expect(fs.existsSync(path.join(staged.outDir, 'assets', '.fnet'))).toBe(false);
    expect(fs.existsSync(path.join(staged.outDir, 'assets', 'secret.fnet'))).toBe(false);

    // Staged cli.rs rewrites libIdent; version comes from Cargo.toml via env!("CARGO_PKG_VERSION").
    const stagedCli = fs.readFileSync(path.join(staged.outDir, 'src', 'bin', 'cli.rs'), 'utf8');
    expect(stagedCli).toContain('use renamed_crate::CallError;');
    expect(stagedCli).toContain('renamed_crate::call');
    expect(stagedCli).not.toContain('orig_node::');

    const stagedCargo = fs.readFileSync(path.join(staged.outDir, 'Cargo.toml'), 'utf8');
    expect(stagedCargo).toContain('name = "renamed-crate"');
    expect(stagedCargo).toContain('version = "0.1.1"');
    expect(stagedCargo).toContain('license-file = "LICENSE"');
    expect(stagedCargo).toContain('readme = "README.md"');
    expect(stagedCargo).toContain('include = ["Cargo.toml", "src/**", "README.md", "LICENSE", "assets/**"]');
  });

  test('resolveCratesCredentials checks temp HOME/CARGO_HOME, mode-000 credentials.toml, and params.credentials: cargo', async () => {
    const tempHome = makeTempDir('fnet-creds-home-');
    const tempCargoHome = makeTempDir('fnet-creds-cargo-');
    const projectDir = makeTempDir('fnet-creds-proj-');

    // 1. Nothing configured -> clear error naming all credential locations + params.credentials: cargo
    await expect(resolveCratesCredentials({
      target: { name: 'pub', params: {} },
      projectDir,
      tags: [],
      env: { CARGO_HOME: tempCargoHome },
      homeDir: tempHome,
    })).rejects.toThrow(/CARGO_REGISTRY_TOKEN.*\.fnet\/crates\.fnet.*cargo login.*params\.credentials: cargo/i);

    // 2. Opt-in params.credentials: 'cargo' skips existence check for keychain/credential providers
    const byProvider = await resolveCratesCredentials({
      target: { name: 'pub', params: { credentials: 'cargo' } },
      projectDir,
      tags: [],
      env: { CARGO_HOME: tempCargoHome },
      homeDir: tempHome,
    });
    expect(byProvider).toEqual({
      source: 'cargo-provider',
      tokenEnvVar: 'CARGO_REGISTRY_TOKEN',
      token: null,
      registry: null,
    });

    await expect(resolveCratesCredentials({
      target: { name: 'pub', params: { credentials: 'bogus' } },
      projectDir,
      tags: [],
      env: { CARGO_HOME: tempCargoHome },
      homeDir: tempHome,
    })).rejects.toThrow(/invalid params\.credentials/i);

    // 3. Existence-only check on credentials.toml: chmod 000 proves it is never opened/read
    const credsFile = path.join(tempCargoHome, 'credentials.toml');
    fs.writeFileSync(credsFile, 'do-not-read\n', 'utf8');
    if (process.platform !== 'win32') fs.chmodSync(credsFile, 0o000);
    const byFile = await resolveCratesCredentials({
      target: { name: 'pub', params: {} },
      projectDir,
      tags: [],
      env: { CARGO_HOME: tempCargoHome },
      homeDir: tempHome,
    });
    expect(byFile).toEqual({
      source: 'cargo-credentials',
      tokenEnvVar: 'CARGO_REGISTRY_TOKEN',
      token: null,
      registry: null,
    });

    // 4. Env var takes precedence over credentials.toml
    const byEnv = await resolveCratesCredentials({
      target: { name: 'pub', params: {} },
      projectDir,
      tags: [],
      env: { CARGO_HOME: tempCargoHome, CARGO_REGISTRY_TOKEN: 'fake-env-token' },
      homeDir: tempHome,
    });
    expect(byEnv.source).toBe('env');
    expect(byEnv.token).toBe('fake-env-token');

    // 5. .fnet/crates.fnet takes precedence over env var
    fs.mkdirSync(path.join(projectDir, '.fnet'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, '.fnet', 'crates.fnet'), 'env:\n  CARGO_REGISTRY_TOKEN: fake-file-token\n', 'utf8');
    const byConfig = await resolveCratesCredentials({
      target: { name: 'pub', params: {} },
      projectDir,
      tags: [],
      env: { CARGO_HOME: tempCargoHome, CARGO_REGISTRY_TOKEN: 'fake-env-token' },
      homeDir: tempHome,
    });
    expect(byConfig.source).toBe('config');
    expect(byConfig.token).toBe('fake-file-token');

    // 6. Custom registry uses CARGO_REGISTRIES_<UPPER>_TOKEN
    const byReg = await resolveCratesCredentials({
      target: { name: 'pub', params: { registry: 'my-reg' } },
      projectDir,
      tags: [],
      env: { CARGO_HOME: tempCargoHome, CARGO_REGISTRIES_MY_REG_TOKEN: 'fake-reg-token' },
      homeDir: tempHome,
    });
    expect(byReg.tokenEnvVar).toBe('CARGO_REGISTRIES_MY_REG_TOKEN');
    expect(byReg.token).toBe('fake-reg-token');
    expect(byReg.registry).toBe('my-reg');
  });
});

describe('Phase 5: binary release target unit tests', () => {
  test('resolveRustBinaryTargets maps fbin shorthands and Rust triples', () => {
    const resolved = resolveRustBinaryTargets(
      ['auto', 'darwin-arm64', 'bun-linux-x64-musl', 'windows-x64', 'x86_64-unknown-linux-gnu'],
      'aarch64-apple-darwin'
    );
    expect(resolved.map(t => `${t.label}:${t.rustTarget}:host=${t.host}:exe=${t.exe}`)).toEqual([
      'darwin-arm64:aarch64-apple-darwin:host=true:exe=false',
      'linux-x64-musl:x86_64-unknown-linux-musl:host=false:exe=false',
      'windows-x64:x86_64-pc-windows-msvc:host=false:exe=true',
      'linux-x64:x86_64-unknown-linux-gnu:host=false:exe=false',
    ]);

    expect(() => resolveRustBinaryTargets(['not-a-valid-target'], 'aarch64-apple-darwin'))
      .toThrow(/Invalid binary target/i);
  });

  test('formatArchiveFilename defaults to release-binaries.yml naming with opt-in versionInFilename', () => {
    const mac = { label: 'darwin-arm64', exe: false };
    const win = { label: 'windows-x64', exe: true };
    const musl = { label: 'linux-x64-musl', exe: false };

    expect(formatArchiveFilename({ binName: 'ftool', version: '1.2.3', target: mac })).toBe('ftool-darwin-arm64.tar.gz');
    expect(formatArchiveFilename({ binName: 'ftool', version: '1.2.3', target: win })).toBe('ftool-windows-x64.zip');
    expect(formatArchiveFilename({ binName: 'ftool', version: '1.2.3', target: musl })).toBe('ftool-linux-x64-musl.tar.gz');

    expect(formatArchiveFilename({ binName: 'ftool', version: '1.2.3', target: mac, versionInFilename: true }))
      .toBe('ftool-v1.2.3-darwin-arm64.tar.gz');
    expect(formatArchiveFilename({ binName: 'ftool', version: '1.2.3', target: win, versionInFilename: true }))
      .toBe('ftool-v1.2.3-windows-x64.zip');
  });

  test('resolveBinaryVersion follows npm/atom versioning without touching root version', () => {
    expect(resolveBinaryVersion({
      target: { name: 'b', version: '1.0.0' },
      atom: { doc: { version: '0.5.0' } },
    })).toEqual({ version: '1.0.1', tracksTargetVersion: true });

    expect(resolveBinaryVersion({
      target: { name: 'b' },
      atom: { doc: { version: '0.5.0' } },
    })).toEqual({ version: '0.5.0', tracksTargetVersion: false });
  });

  test('renderHomebrewFormula emits fnetai/homebrew-tap style formula and escapes Ruby #{ interpolation', () => {
    const formula = renderHomebrewFormula({
      binName: 'my-tool',
      version: '0.2.1',
      description: 'Safe #{system("id")} #$global #@ivar',
      homepage: 'https://example.com/my-tool',
      license: 'MIT',
      baseUrl: 'https://github.com/acme/my-tool/releases/download/v0.2.1',
      artifacts: [
        { os: 'darwin', arch: 'arm64', musl: false, archive: 'my-tool-darwin-arm64.tar.gz', sha256: 'aaa111' },
        { os: 'linux', arch: 'x64', musl: false, archive: 'my-tool-linux-x64.tar.gz', sha256: 'bbb222' },
      ],
    });
    expect(formula).toContain('class MyTool < Formula');
    expect(formula).toContain('desc "Safe \\#{system(\\"id\\")} \\#$global \\#@ivar"');
    expect(formula).toContain('url "https://github.com/acme/my-tool/releases/download/v0.2.1/my-tool-darwin-arm64.tar.gz"');
    expect(formula).toContain('sha256 "aaa111"');
    expect(formula).toContain('url "https://github.com/acme/my-tool/releases/download/v0.2.1/my-tool-linux-x64.tar.gz"');
    expect(formula).toContain('sha256 "bbb222"');
    expect(formula).toContain('bin.install "my-tool"');

    // #3003 #4: hidden dotfiles/folders in staged archive use explicit libexec.install names (not Dir["*"]).
    const withHidden = renderHomebrewFormula({
      binName: 'my-tool',
      version: '0.2.1',
      artifacts: [
        { os: 'darwin', arch: 'arm64', musl: false, archive: 'my-tool-darwin-arm64.tar.gz', sha256: 'aaa111' },
      ],
      installEntries: ['my-tool', '.config', 'data'],
    });
    expect(withHidden).toContain('libexec.install "my-tool", ".config", "data"');
    expect(withHidden).not.toContain('Dir["*"]');
    expect(withHidden).toContain('bin.write_exec_script libexec/"my-tool"');
  });

  test('summarizeCargoError surfaces compiler diagnostics without dumping JSON artifact lines', () => {
    const jsonStream = [
      JSON.stringify({ reason: 'compiler-artifact', target: { name: 'serde' } }),
      JSON.stringify({ reason: 'compiler-message', message: { level: 'error', rendered: 'error[E0463]: can\'t find crate for `core`' } }),
    ].join('\n');
    const fromJson = summarizeCargoError('', jsonStream);
    expect(fromJson).toContain("can't find crate for `core`");
    expect(fromJson).not.toContain('compiler-artifact');

    const fromStderr = summarizeCargoError('error: linker `cc` not found\n', jsonStream);
    expect(fromStderr).toBe('error: linker `cc` not found');
  });

  test('deployToBinary refuses cli: false and outDir escapes', async () => {
    await expect(deployToBinary({
      atom: { doc: { name: 'no-cli', features: { runtime: { type: 'rust' }, cli: { enabled: false } } } },
      target: { name: 'rel', type: 'binary', enabled: true, dryRun: true },
      projectDir: '/tmp',
    })).rejects.toThrow(/requires a CLI binary/i);

    const ws = makeTempDir('fnet-bin-outdir-');
    await expect(deployToBinary({
      atom: { doc: { name: 'ok-cli', features: { runtime: { type: 'rust' }, cli: { enabled: true } } } },
      target: { name: 'rel', type: 'binary', enabled: true, dryRun: true, params: { outDir: '..' } },
      projectDir: ws,
    })).rejects.toThrow(/must stay inside \.workspace\/<name>\/\.out/i);
  });

  test('createArchive creates a real .zip archive using zip or bsdtar', async () => {
    const hasZip = spawnSync('zip', ['-v'], { stdio: 'ignore' }).status === 0;
    const hasTar = spawnSync('tar', ['--version'], { encoding: 'utf8' }).stdout?.includes('bsdtar');
    if (!hasZip && !hasTar) return;

    const dir = makeTempDir('fnet-zip-test-', {
      'tool.exe': 'MZ-fake-windows-binary-payload-1234567890',
    });
    const zipPath = path.join(dir, 'tool-windows-x64.zip');
    await createArchive({ stageDir: dir, entryName: 'tool.exe', archivePath: zipPath, isZip: true });
    expect(fs.existsSync(zipPath)).toBe(true);

    const bytes = fs.readFileSync(zipPath);
    expect(bytes.readUInt32LE(0)).toBe(0x04034b50);
    const hasUnzip = spawnSync('unzip', ['-v'], { stdio: 'ignore' }).status === 0;
    if (hasUnzip) {
      const out = spawnSync('unzip', ['-p', zipPath, 'tool.exe'], { encoding: 'utf8' });
      expect(out.status).toBe(0);
      expect(out.stdout).toBe('MZ-fake-windows-binary-payload-1234567890');
    }
  }, 60_000);
});

describe.skipIf(!HAS_CARGO)('Phase 5: end-to-end Rust crates & binary deploy with Cargo', () => {
  test('fnode deploy type: crates dryRun builds Core with submodules, isolates HOME/CARGO_HOME, and blocks .fnet/.env/.npmrc leaks', () => {

    const tempHome = makeTempDir('fnet-e2e-crates-home-');
    const tempCargoHome = makeTempDir('fnet-e2e-crates-cargo-');
    const dir = makeTempDir('fnet-e2e-crates-', {
      '.gitignore': '.workspace/\n.env\n.fnet/\n',
      '.env': 'SUPER_SECRET_KEY=do_not_leak_this_value\n',
      '.fnet/x.fnet': 'env:\n  CARGO_REGISTRY_TOKEN: fake-do-not-package\n',
      'assets/info.txt': 'included-safe-asset\n',
      'assets/.env': 'ASSET_SECRET=do_not_leak\n',
      'assets/.fnet/npm.fnet': 'env:\n  NPM_TOKEN: do_not_leak\n',
      'assets/.npmrc': '//registry.npmjs.org/:_authToken=do_not_leak\n',
      'assets/extra.fnet': 'secret: do_not_leak\n',
      'LICENSE': 'MIT License\n',
      'README.md': '# Sample Crates Node\n',
      'fnode.yml': [
        'name: "@acme/sample-crate"',
        'version: "0.9.0"',
        'description: "End-to-end crates.io dry-run test node with submodules"',
        'license: MIT',
        'features:',
        '  runtime:',
        '    type: rust',
        '  cli:',
        '    enabled: true',
        '    bin: sample-cli',
      ].join('\n') + '\n',
      'src/index.rs': SUBMODULE_CORE_RS,
      'src/helper.rs': HELPER_RS,
      'fnet/targets.yaml': [
        'crates_pub:',
        '  type: crates',
        '  enabled: true',
        '  dryRun: true',
        '  version: "0.1.0"',
        '  params:',
        '    name: "fnet-e2e-sample-crate"',
        '    include: [assets]',
        '    keywords: [flownet, sample]',
      ].join('\n') + '\n',
    });

    spawnSync('git', ['init', '-q'], { cwd: dir });

    const isolatedEnv = {
      ...process.env,
      HOME: tempHome,
      CARGO_HOME: tempCargoHome,
      RUSTUP_HOME: REAL_RUSTUP_HOME,
      CARGO_TARGET_DIR: SHARED_TARGET_DIR,
      RUSTFLAGS: '-Dwarnings',
    };
    delete isolatedEnv.CARGO_REGISTRY_TOKEN;

    const r = spawnSync(process.execPath, [FNODE_CLI, 'deploy'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 240_000,
      env: isolatedEnv,
    });
    if (r.status !== 0) {
      throw new Error(`fnode deploy (crates dryRun) failed (${r.status}):\nSTDOUT:\n${r.stdout}\nSTDERR:\n${r.stderr}`);
    }

    expect(r.stdout).toContain('Dry run: crate fnet-e2e-sample-crate 0.1.1 verified');
    expect(r.stdout).toContain('Packaged files');
    expect(r.stdout).toContain('Cargo.toml');
    const listed = r.stdout.replaceAll('\\', '/'); // cargo names files as the system does
    expect(listed).toContain('src/lib.rs');
    expect(listed).toContain('src/core/mod.rs');
    expect(listed).toContain('src/core/helper.rs');
    expect(listed).toContain('src/bin/cli.rs');
    expect(listed).toContain('assets/info.txt');
    expect(r.stdout).not.toContain('.fnet');
    expect(r.stdout).not.toContain('.env');
    expect(r.stdout).not.toContain('.npmrc');

    const crateFile = path.join(dir, '.workspace', 'rust', '.out', 'fnet-e2e-sample-crate', 'fnet-e2e-sample-crate-0.1.1.crate');
    expect(fs.existsSync(crateFile)).toBe(true);
    const tarList = spawnSync('tar', ['-tzf', crateFile], { encoding: 'utf8' });
    expect(tarList.status).toBe(0);
    const entries = tarList.stdout.split(/\r?\n/).filter(Boolean);
    expect(entries.some(e => e.endsWith('/Cargo.toml'))).toBe(true);
    expect(entries.some(e => e.endsWith('/src/lib.rs'))).toBe(true);
    expect(entries.some(e => e.endsWith('/src/core/mod.rs'))).toBe(true);
    expect(entries.some(e => e.endsWith('/src/core/helper.rs'))).toBe(true);
    expect(entries.some(e => e.endsWith('/src/bin/cli.rs'))).toBe(true);
    expect(entries.some(e => e.endsWith('/README.md'))).toBe(true);
    expect(entries.some(e => e.endsWith('/LICENSE'))).toBe(true);
    expect(entries.some(e => e.endsWith('/assets/info.txt'))).toBe(true);

    // No secret/dotfile from root OR included directory may ever reach the .crate archive
    expect(entries.some(e => e.includes('.fnet'))).toBe(false);
    expect(entries.some(e => e.includes('.env'))).toBe(false);
    expect(entries.some(e => e.includes('.npmrc'))).toBe(false);
    expect(entries.some(e => e.endsWith('.fnet'))).toBe(false);
    expect(entries.some(e => e.includes('package.json'))).toBe(false);

    // dryRun must NOT bump targets.yaml or touch root fnode.yml version
    expect(fs.readFileSync(path.join(dir, 'fnet', 'targets.yaml'), 'utf8')).toContain('version: "0.1.0"');
    expect(fs.readFileSync(path.join(dir, 'fnode.yml'), 'utf8')).toContain('version: "0.9.0"');
  }, 240_000);

  test('fnode deploy type: crates (live) fails cleanly before publish when temp HOME/CARGO_HOME has no credentials', async () => {

    const tempHome = makeTempDir('fnet-live-no-creds-home-');
    const tempCargoHome = makeTempDir('fnet-live-no-creds-cargo-');
    const dir = makeTempDir('fnet-e2e-crates-live-nocreds-', {
      'src/index.rs': SAMPLE_CORE_RS,
      '.workspace/rust/Cargo.toml': '[package]\nname = "live-nocreds"\nversion = "0.1.0"\n',
      '.workspace/rust/src/lib.rs': '#[path = "../../src/index.rs"]\npub mod core;\n',
    });

    const origHome = process.env.HOME;
    const origCargoHome = process.env.CARGO_HOME;
    const origToken = process.env.CARGO_REGISTRY_TOKEN;
    process.env.HOME = tempHome;
    process.env.CARGO_HOME = tempCargoHome;
    delete process.env.CARGO_REGISTRY_TOKEN;
    try {
      await expect(deployToCrates({
        atom: {
          coreFilePath: path.join(dir, 'src', 'index.rs'),
          doc: {
            name: 'live-nocreds',
            description: 'No creds test',
            license: 'MIT',
            features: { runtime: { type: 'rust' }, cli: { enabled: false }, rust: { crateName: 'live-nocreds', libIdent: 'live_nocreds', edition: '2021', version: '0.1.0' } },
          },
        },
        target: { name: 'crates_pub', type: 'crates', enabled: true, dryRun: false, version: '0.1.0', params: {} },
        projectDir: path.join(dir, '.workspace', 'rust'),
        context: { tags: [], project: { projectDir: dir } },
      })).rejects.toThrow(/has no credentials.*CARGO_REGISTRY_TOKEN/i);
    } finally {
      if (origHome === undefined) delete process.env.HOME; else process.env.HOME = origHome;
      if (origCargoHome === undefined) delete process.env.CARGO_HOME; else process.env.CARGO_HOME = origCargoHome;
      if (origToken === undefined) delete process.env.CARGO_REGISTRY_TOKEN; else process.env.CARGO_REGISTRY_TOKEN = origToken;
    }
  });

  test('fnode deploy type: binary stages archive whose --version matches bumped target version, and leaves no partial outDir on cross-target failure', async () => {

    const dir = makeTempDir('fnet-e2e-binary-', {
      'fnode.yml': [
        'name: hello-bin-node',
        'version: "0.7.0"',
        'description: "End-to-end binary release test"',
        'license: MIT',
        'features:',
        '  runtime:',
        '    type: rust',
        '  cli:',
        '    enabled: true',
        '    bin: hello-tool',
      ].join('\n') + '\n',
      'src/index.rs': SUBMODULE_CORE_RS,
      'src/helper.rs': HELPER_RS,
      'fnet/targets.yaml': [
        'bin_rel:',
        '  type: binary',
        '  enabled: true',
        '  dryRun: true',
        '  version: "0.1.0"',
        '  params:',
        '    targets: [auto]',
        '    homebrew:',
        '      baseUrl: "https://github.com/acme/hello-tool/releases/download/v0.1.1"',
      ].join('\n') + '\n',
    });

    const r = spawnSync(process.execPath, [FNODE_CLI, 'deploy'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 240_000,
      env: {
        ...process.env,
        CARGO_TARGET_DIR: SHARED_TARGET_DIR,
        RUSTFLAGS: '-Dwarnings',
      },
    });
    if (r.status !== 0) {
      throw new Error(`fnode deploy (binary dryRun) failed (${r.status}):\nSTDOUT:\n${r.stdout}\nSTDERR:\n${r.stderr}`);
    }

    expect(r.stdout).toContain('Dry run: staged 1 release binary archive(s) for hello-tool 0.1.1');

    const outDir = path.join(dir, '.workspace', 'rust', '.out', 'hello-tool-binary');
    const manifestPath = path.join(outDir, 'manifest.json');
    const checksumsPath = path.join(outDir, 'checksums.txt');
    const formulaPath = path.join(outDir, 'Formula', 'hello-tool.rb');

    expect(fs.existsSync(manifestPath)).toBe(true);
    expect(fs.existsSync(checksumsPath)).toBe(true);
    expect(fs.existsSync(formulaPath)).toBe(true);

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    expect(manifest.bin).toBe('hello-tool');
    expect(manifest.version).toBe('0.1.1');
    expect(manifest.artifacts).toHaveLength(1);

    const art = manifest.artifacts[0];
    expect(art.archive).toBe(`hello-tool-${art.target}${process.platform === 'win32' ? '.zip' : '.tar.gz'}`);
    const archivePath = path.join(outDir, art.archive);
    expect(fs.existsSync(archivePath)).toBe(true);

    const realHash = await sha256(archivePath);
    expect(art.sha256).toBe(realHash);
    expect(fs.readFileSync(checksumsPath, 'utf8').trim()).toBe(`${realHash}  ${art.archive}`);
    if (process.platform !== 'win32') {
      const formula = fs.readFileSync(formulaPath, 'utf8');
      expect(formula).toContain(`sha256 "${realHash}"`);
      expect(formula).toContain(`url "https://github.com/acme/hello-tool/releases/download/v0.1.1/${art.archive}"`);

      const extractDir = makeTempDir('fnet-bin-extract-');
      const untar = spawnSync('tar', ['-xzf', archivePath, '-C', extractDir], { encoding: 'utf8' });
      expect(untar.status).toBe(0);
      const binExec = path.join(extractDir, 'hello-tool');
      expect(fs.existsSync(binExec)).toBe(true);

      // Packaged binary runs AND its --version agrees with archive/manifest/formula (0.1.1, not root 0.7.0)
      const verRes = spawnSync(binExec, ['--version'], { encoding: 'utf8' });
      expect(verRes.status).toBe(0);
      expect(verRes.stdout.trim()).toContain('0.1.1');
      expect(verRes.stdout.trim()).not.toContain('0.7.0');

      const runBin = spawnSync(binExec, ['--name', 'Ada', '--stdout-format', 'json'], { encoding: 'utf8' });
      expect(runBin.status).toBe(0);
      expect(JSON.parse(runBin.stdout.trim())).toEqual({ message: 'Hello from helper, Ada!' });
    }

    // dryRun must NOT bump targets.yaml or root fnode.yml version
    expect(fs.readFileSync(path.join(dir, 'fnet', 'targets.yaml'), 'utf8')).toContain('version: "0.1.0"');
    expect(fs.readFileSync(path.join(dir, 'fnode.yml'), 'utf8')).toContain('version: "0.7.0"');

    // Cross-target failure: concise error (no raw JSON dump), includes rustup hint, and does NOT create partial outDir
    const failOutDir = path.join(dir, '.workspace', 'rust', '.out', 'cross-fail');
    fs.writeFileSync(
      path.join(dir, 'fnet', 'targets.yaml'),
      [
        'bin_rel:',
        '  type: binary',
        '  enabled: true',
        '  dryRun: true',
        '  version: "0.1.0"',
        '  params:',
        '    outDir: ".out/cross-fail"',
        '    targets: [auto, sparc64-unknown-linux-gnu]',
      ].join('\n') + '\n',
      'utf8'
    );
    const failRes = spawnSync(process.execPath, [FNODE_CLI, 'deploy'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 240_000,
      env: { ...process.env, CARGO_TARGET_DIR: SHARED_TARGET_DIR },
    });
    expect(failRes.status).not.toBe(0);
    const failCombined = failRes.stderr + failRes.stdout;
    expect(failCombined).toContain('rustup target add sparc64-unknown-linux-gnu');
    expect(failCombined).not.toContain('"reason":"compiler-artifact"');
    expect(fs.existsSync(failOutDir)).toBe(false);

    // Live binary deploy with versionInFilename: true -> bumps targets.yaml to 0.1.1, leaves fnode.yml at 0.7.0
    fs.writeFileSync(
      path.join(dir, 'fnet', 'targets.yaml'),
      [
        'bin_rel:',
        '  type: binary',
        '  enabled: true',
        '  dryRun: false',
        '  version: "0.1.0"',
        '  params:',
        '    targets: [auto]',
        '    versionInFilename: true',
      ].join('\n') + '\n',
      'utf8'
    );
    const liveRes = spawnSync(process.execPath, [FNODE_CLI, 'deploy'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 240_000,
      env: {
        ...process.env,
        CARGO_TARGET_DIR: SHARED_TARGET_DIR,
        RUSTFLAGS: '-Dwarnings',
      },
    });
    expect(liveRes.status).toBe(0);
    const liveManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    expect(liveManifest.artifacts[0].archive).toBe(
      `hello-tool-v0.1.1-${liveManifest.artifacts[0].target}${process.platform === 'win32' ? '.zip' : '.tar.gz'}`
    );
    expect(fs.readFileSync(path.join(dir, 'fnet', 'targets.yaml'), 'utf8')).toContain('version: "0.1.1"');
    expect(fs.readFileSync(path.join(dir, 'fnode.yml'), 'utf8')).toContain('version: "0.7.0"');
  }, 240_000);

  test('fnode deploy type: binary inherits monorepo parent .cargo/config.toml custom profile and cleans stage dir', () => {

    const monoRoot = makeTempDir('fnet-e2e-monorepo-', {
      '.cargo/config.toml': [
        '[profile.dist]',
        'inherits = "release"',
        'opt-level = "s"',
      ].join('\n') + '\n',
      'pkg/fnode.yml': [
        'name: mono-bin',
        'version: "0.2.0"',
        'description: "Monorepo custom profile test"',
        'license: MIT',
        'features:',
        '  runtime:',
        '    type: rust',
        '    profile: dist',
        '  cli:',
        '    enabled: true',
        '    bin: mono-bin',
      ].join('\n') + '\n',
      'pkg/src/index.rs': SAMPLE_CORE_RS,
      'pkg/fnet/targets.yaml': [
        'bin_rel:',
        '  type: binary',
        '  enabled: true',
        '  dryRun: true',
        '  version: "0.4.0"',
        '  params:',
        '    profile: dist',
        '    targets: [auto]',
      ].join('\n') + '\n',
    });

    const pkgDir = path.join(monoRoot, 'pkg');
    const r = spawnSync(process.execPath, [FNODE_CLI, 'deploy'], {
      cwd: pkgDir,
      encoding: 'utf8',
      timeout: 240_000,
      env: {
        ...process.env,
        CARGO_TARGET_DIR: SHARED_TARGET_DIR,
        RUSTFLAGS: '-Dwarnings',
      },
    });
    if (r.status !== 0) {
      throw new Error(`fnode deploy (monorepo binary profile) failed (${r.status}):\nSTDOUT:\n${r.stdout}\nSTDERR:\n${r.stderr}`);
    }

    const outRoot = path.join(pkgDir, '.workspace', 'rust', '.out');
    const outDir = path.join(outRoot, 'mono-bin-binary');
    const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
    expect(manifest.profile).toBe('dist');
    expect(manifest.version).toBe('0.4.1');
    expect(manifest.artifacts).toHaveLength(1);

    // No stray .bin-stage-* temp directory left behind in .workspace/.out/
    const outEntries = fs.readdirSync(outRoot);
    expect(outEntries.some(e => e.startsWith('.bin-stage-'))).toBe(false);
  }, 240_000);
});
