import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { assertTargetsCanRun } from '../src/builder/deploy/deploy-to/index.js';
import RuntimeFactory from '../src/builder/runtime-factory.js';
import deployToRust from '../src/builder/deploy/rust/deployer.js';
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

describe('deploy runtime guards and unsupported runtime rejection (fnetai/cli#253)', () => {
  test('assertTargetsCanRun refuses enabled type: npm for rust up front and refuses unsupported target types generically', () => {
    expect(() => assertTargetsCanRun({ pub: { enabled: true, type: 'npm' } }, { runtime: 'rust' }))
      .toThrow(/cannot publish a rust node.*type: npm/i);

    expect(() => assertTargetsCanRun({ pub: { enabled: true, type: 'pypi' } }))
      .toThrow(/Unsupported deploy target type 'pypi'.*Supported: atom, npm, crates, binary, docker, gcs, gitlab, rust-warp/);

    // Disabled targets are skipped; bun/node/unspecified runtimes still pass.
    expect(() => assertTargetsCanRun({ pub: { enabled: false, type: 'npm' } }, { runtime: 'rust' })).not.toThrow();
    expect(() => assertTargetsCanRun({ pub: { enabled: false, type: 'pypi' } })).not.toThrow();
    expect(() => assertTargetsCanRun({ pub: { enabled: true, type: 'npm' } }, { runtime: 'bun' })).not.toThrow();
    expect(() => assertTargetsCanRun({ pub: { enabled: true, type: 'npm' } }, { runtime: 'node' })).not.toThrow();
    expect(() => assertTargetsCanRun({ pub: { enabled: true, type: 'npm' } })).not.toThrow();
  });

  test('RuntimeFactory and real fnode/fnet CLI paths refuse unsupported runtimes (including python) with supported list', async () => {
    await expect(RuntimeFactory.loadBuilderClass('python', 'fnode'))
      .rejects.toThrow('Unsupported runtime type: python. Supported: bun, rust, node (deprecated)');
    await expect(RuntimeFactory.loadBuilderClass('python', 'fnet'))
      .rejects.toThrow('Unsupported runtime type: python. Supported: bun, rust, node (deprecated)');
    await expect(RuntimeFactory.loadBuilderClass('unknown-rt', 'fnode'))
      .rejects.toThrow('Unsupported runtime type: unknown-rt. Supported: bun, rust, node (deprecated)');

    const res = spawnSync('bun', [FNODE_CLI, 'create', '--name', 'bad-rt', '--runtime', 'python', '--no-build', '--no-git'], {
      encoding: 'utf8',
    });
    expect(res.status).not.toBe(0);
    expect(`${res.stderr}\n${res.stdout}`).toMatch(/Choices:|Invalid values/i);

    const nodeDir = makeTempDir('fnode-unsupported-rt-', {
      'fnode.yml': 'name: legacy-py\nfeatures:\n  runtime:\n    type: python\n',
      'src/index.py': 'def default():\n    return {"ok": True}\n',
    });
    for (const subcmd of [['build'], ['deploy'], ['cli'], ['install']]) {
      const r = spawnSync(process.execPath, [FNODE_CLI, ...subcmd], {
        cwd: nodeDir,
        encoding: 'utf8',
      });
      const out = `${r.stderr}\n${r.stdout}`;
      expect(r.status).not.toBe(0);
      expect(out).toContain('Unsupported runtime type: python. Supported: bun, rust, node (deprecated)');
      expect(out).not.toContain('Template path not found');
      expect(out).not.toContain('defaulting to node runtime');
    }

    const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
    const flowDir = makeTempDir('fnet-unsupported-rt-', {
      'fnet.yml': 'name: legacy-py-flow\nfeatures:\n  runtime:\n    type: python\n',
      'src/index.yml': 'main:\n  steps:\n    - done:\n        return: ok\n',
    });
    const flowRes = spawnSync(process.execPath, [FNET_CLI, 'build'], {
      cwd: flowDir,
      encoding: 'utf8',
    });
    expect(flowRes.status).not.toBe(0);
    expect(`${flowRes.stderr}\n${flowRes.stdout}`).toContain(
      'Unsupported runtime type: python. Supported: bun, rust, node (deprecated)'
    );
  }, 60_000);

  test('fnet flow project with npm target passes assertTargetsCanRun and deployToNpm dryRun', async () => {
    expect(() => assertTargetsCanRun({ pub: { enabled: true, type: 'npm' } })).not.toThrow();

    const dir = makeTempDir('fnet-bun-flow-npm-', {
      'package.json': JSON.stringify({ name: 'bun-flow', version: '0.1.0', main: 'dist/default/esm/index.js' }),
      '.fnet/npm.fnet': 'env:\n  NPM_TOKEN: dry-token\n',
    });

    await deployToNpm({
      atom: { type: 'workflow', doc: { name: 'bun-flow', features: { runtime: { type: 'bun' } } } },
      setProgress: () => {},
      context: { projectDir: dir, tags: [], project: { projectDir: dir } },
      deploymentProject: { isDirty: false },
      deploymentProjectTarget: {
        name: 'pub',
        type: 'npm',
        enabled: true,
        dryRun: true,
        version: '0.1.0',
        params: { name: '@fnet/bun-flow' },
      },
      yamlTarget: { set: () => {} },
    });

    const stagedPkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    expect(stagedPkg.name).toBe('@fnet/bun-flow');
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
