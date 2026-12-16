import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { assertTargetsCanRun } from '../src/builder/deploy/deploy-to/index.js';
import deployToRust from '../src/builder/deploy/rust/deployer.js';
import deployToPypi from '../src/builder/deploy/pypi/index.js';
import deployToNpm from '../src/builder/deploy/npm/index.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');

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

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('deploy runtime guards and pypi dryRun (fnetai/cli#253 Phase 1.2)', () => {
  test('assertTargetsCanRun refuses enabled type: npm for rust and python up front', () => {
    expect(() => assertTargetsCanRun({ pub: { enabled: true, type: 'npm' } }, { runtime: 'rust' }))
      .toThrow(/cannot publish a rust node.*type: npm/i);

    expect(() => assertTargetsCanRun({ pub: { enabled: true, type: 'npm' } }, { runtime: 'python' }))
      .toThrow(/cannot publish a python node.*type: pypi/i);

    // Disabled npm targets are skipped; bun/node/unspecified runtimes still pass.
    expect(() => assertTargetsCanRun({ pub: { enabled: false, type: 'npm' } }, { runtime: 'rust' })).not.toThrow();
    expect(() => assertTargetsCanRun({ pub: { enabled: false, type: 'npm' } }, { runtime: 'python' })).not.toThrow();
    expect(() => assertTargetsCanRun({ pub: { enabled: true, type: 'npm' } }, { runtime: 'bun' })).not.toThrow();
    expect(() => assertTargetsCanRun({ pub: { enabled: true, type: 'npm' } }, { runtime: 'node' })).not.toThrow();
    expect(() => assertTargetsCanRun({ pub: { enabled: true, type: 'npm' } })).not.toThrow();
  });

  test('pypi deployer honours dryRun: true without uploading or bumping version', async () => {
    const dir = makeTempDir('fnet-pypi-dry-', {
      'src/default/index.py': 'def default(name="world"):\n    return {"message": f"Hello, {name}!"}\n',
    });

    const yamlSets = [];
    const target = {
      name: 'py_pkg',
      type: 'pypi',
      enabled: true,
      dryRun: true,
      version: '0.1.0',
      params: { name: 'sample_pkg' },
    };

    const res = await deployToPypi({
      atom: { doc: { name: 'sample_pkg', features: { runtime: { type: 'python' } } } },
      target,
      onProgress: () => {},
      projectDir: dir,
      dependencies: [],
      context: { tags: [], project: { projectDir: dir } },
      yamlTarget: { set: (k, v) => yamlSets.push([k, v]) },
    });

    expect(res.deployer.dryRun).toBe(true);
    expect(target.version).toBe('0.1.0');
    expect(yamlSets).toEqual([]);

    const setupPy = path.join(dir, '.out', 'sample_pkg', 'setup.py');
    expect(fs.existsSync(setupPy)).toBe(true);
    const setupContent = fs.readFileSync(setupPy, 'utf8');
    expect(setupContent).toContain('name="sample_pkg"');
    expect(setupContent).toContain('version="0.1.1"');
    expect(fs.existsSync(path.join(dir, '.out', 'sample_pkg', 'sample_pkg', 'lib', 'index.py'))).toBe(true);
  });

  test('fnet flow project with runtime.type: python + npm target still passes assertTargetsCanRun and deployToNpm dryRun', async () => {
    // flow-builder calls assertTargetsCanRun without a runtime guard so python-tagged JS flows keep deploying.
    expect(() => assertTargetsCanRun({ pub: { enabled: true, type: 'npm' } })).not.toThrow();

    const dir = makeTempDir('fnet-py-flow-npm-', {
      'package.json': JSON.stringify({ name: 'py-flow', version: '0.1.0', main: 'dist/default/esm/index.js' }),
      '.fnet/npm.fnet': 'env:\n  NPM_TOKEN: dry-token\n',
    });

    await deployToNpm({
      atom: { type: 'workflow', doc: { name: 'py-flow', features: { runtime: { type: 'python' } } } },
      setProgress: () => {},
      context: { projectDir: dir, tags: [], project: { projectDir: dir } },
      deploymentProject: { isDirty: false },
      deploymentProjectTarget: {
        name: 'pub',
        type: 'npm',
        enabled: true,
        dryRun: true,
        version: '0.1.0',
        params: { name: '@fnet/py-flow' },
      },
      yamlTarget: { set: () => {} },
    });

    const stagedPkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    expect(stagedPkg.name).toBe('@fnet/py-flow');
    expect(stagedPkg.version).toBe('0.1.1');
  });

  test('legacy type: rust missing-dist error clarifies it is a JS warp wrapper unrelated to Rust runtime', async () => {
    const dir = makeTempDir('fnet-legacy-rust-');
    await expect(
      deployToRust({
        atom: { doc: { name: 'my-rust-node' } },
        params: { name: 'my-rust-node' },
        config: {},
        src: dir,
        dest: dir,
      })
    ).rejects.toThrow(/legacy JS web-app wrapper.*unrelated to the Rust fnode runtime/i);
  });

  test('fnode deploy refuses type: npm on a rust project before mutating package.json', () => {
    const hasCargo = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;
    if (!hasCargo) return;

    const dir = makeTempDir('fnet-rust-npm-refuse-', {
      'fnode.yml': 'name: rust-npm-test\nfeatures:\n  runtime:\n    type: rust\n  cli: false\n',
      'src/index.rs': 'use serde::{Deserialize, Serialize};\n#[derive(Deserialize)] pub struct Input {}\n#[derive(Serialize)] pub struct Output { pub ok: bool }\npub fn default(_: Input) -> Result<Output, Box<dyn std::error::Error>> { Ok(Output { ok: true }) }\n',
      'fnet/targets.yaml': 'pub:\n  type: npm\n  enabled: true\n  dryRun: true\n  version: "0.1.0"\n  params:\n    name: "@fnet/rust-npm-test"\n',
    });

    const r = spawnSync(process.execPath, [FNODE_CLI, 'deploy'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 180_000,
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr + r.stdout).toMatch(/cannot publish a rust node.*type: npm/i);

    const pkg = JSON.parse(fs.readFileSync(path.join(dir, '.workspace', 'package.json'), 'utf8'));
    expect(pkg.name).toBe('rust-npm-test');
    expect(pkg.version).toBe('0.1.0');
  }, 180_000);
});
