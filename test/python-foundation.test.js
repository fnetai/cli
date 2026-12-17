import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import yaml from 'yaml';

import initFeaturesPython from '../src/builder/api/init-features/python.js';
import {
  formatPythonRequirement,
  normalizePythonDependencies,
  mergePythonDependencies,
} from '../src/builder/common/python-requirements.js';
import deployToPypi from '../src/builder/deploy/pypi/index.js';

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

describe('Phase 6.0: Python features.cli preservation & setup.py version pinning (#253)', () => {
  test('initFeaturesPython preserves nested cli.* config instead of overwriting it', async () => {
    const atom = {
      doc: {
        name: 'py-srv',
        features: {
          runtime: { type: 'python' },
          cli: {
            port: 8080,
            host: '127.0.0.1',
            bin: 'py-srv-bin',
            http: { enabled: true, path: '/run' },
            webhook: { enabled: true },
            websocket: { enabled: true },
            mcp: { enabled: true, resources: true },
          },
        },
      },
    };
    await initFeaturesPython({ atom, context: {}, setProgress: () => {} });
    expect(atom.doc.features.cli).toEqual({
      enabled: true,
      port: 8080,
      host: '127.0.0.1',
      bin: 'py-srv-bin',
      http: { enabled: true, path: '/run' },
      webhook: { enabled: true },
      websocket: { enabled: true },
      mcp: { enabled: true, resources: true },
    });

    // cli: false disables CLI
    const disabled = { doc: { name: 'py-lib', features: { runtime: { type: 'python' }, cli: false } } };
    await initFeaturesPython({ atom: disabled, context: {}, setProgress: () => {} });
    expect(disabled.doc.features.cli).toEqual({ enabled: false });

    // cli: { enabled: false, port: 3000 } preserves disabled state + keys
    const explicitOff = { doc: { name: 'py-off', features: { runtime: { type: 'python' }, cli: { enabled: false, port: 3000 } } } };
    await initFeaturesPython({ atom: explicitOff, context: {}, setProgress: () => {} });
    expect(explicitOff.doc.features.cli).toEqual({ enabled: false, port: 3000 });

    // Omitted cli defaults to { enabled: true }
    const omitted = { doc: { name: 'py-def', features: { runtime: { type: 'python' } } } };
    await initFeaturesPython({ atom: omitted, context: {}, setProgress: () => {} });
    expect(omitted.doc.features.cli).toEqual({ enabled: true });
  });

  test('formatPythonRequirement and normalizePythonDependencies format PEP 508 pins cleanly', () => {
    expect(formatPythonRequirement({ package: 'requests' })).toBe('requests');
    expect(formatPythonRequirement({ package: 'h11', version: '0.16.0' })).toBe('h11==0.16.0');
    expect(formatPythonRequirement({ package: 'h11', version: '==0.16.0' })).toBe('h11==0.16.0');
    expect(formatPythonRequirement({ package: 'h11', version: '>=0.16.0,<0.17' })).toBe('h11>=0.16.0,<0.17');
    expect(formatPythonRequirement({ package: 'jsonschema', version: '~=4.23.0' })).toBe('jsonschema~=4.23.0');
    expect(formatPythonRequirement({ package: 'requests>=2.31', version: '2.32.0' })).toBe('requests>=2.31');
    expect(formatPythonRequirement('PyYAML==6.0.2')).toBe('PyYAML==6.0.2');
    expect(formatPythonRequirement('')).toBeNull();
    expect(formatPythonRequirement({})).toBeNull();

    expect(normalizePythonDependencies([
      { package: 'h11', version: '0.16.0' },
      { package: 'websockets', version: '>=15.0,<16' },
      { package: 'click' },
      'PyYAML==6.0.2',
    ]).map(d => d.requirement)).toEqual([
      'h11==0.16.0',
      'websockets>=15.0,<16',
      'click',
      'PyYAML==6.0.2',
    ]);

    expect(normalizePythonDependencies({
      jsonschema: '4.23.0',
      h11: '>=0.16.0',
      requests: '',
    }).map(d => d.requirement)).toEqual([
      'jsonschema==4.23.0',
      'h11>=0.16.0',
      'requests',
    ]);
  });

  test('mergePythonDependencies keeps auto-detected deps unpinned in setup.py while pinning user deps (and keeps detected metadata for conda)', async () => {
    const { condaPackages, setupDependencies } = mergePythonDependencies(
      [{ package: 'h11', version: '0.16.0' }],
      [
        { package: 'numpy', version: '1.26.4', channel: 'conda-forge' },
        { package: 'h11', version: '0.14.0' }, // user pin wins over detected version
      ]
    );

    // Conda keeps detected version/channel metadata as before
    expect(condaPackages).toEqual([
      { package: 'h11', version: '0.16.0' },
      { package: 'numpy', version: '1.26.4', channel: 'conda-forge' },
    ]);

    // setup.py pins only user-declared deps; auto-detected deps stay unpinned
    expect(setupDependencies.map(d => d.requirement)).toEqual([
      'h11==0.16.0',
      'numpy',
    ]);

    // Verify through deployToPypi (dryRun) that staged setup.py matches
    const dir = makeTempDir('fnet-pypi-detected-vs-user-', {
      'src/default/index.py': 'def default(name="world"):\n    return {"message": f"Hello, {name}!"}\n',
    });
    const res = await deployToPypi({
      atom: { doc: { name: 'mixed_pkg', features: { runtime: { type: 'python' } } } },
      target: { name: 'py_pkg', type: 'pypi', enabled: true, dryRun: true, version: '0.1.0', params: { name: 'mixed_pkg' } },
      onProgress: () => {},
      projectDir: dir,
      dependencies: setupDependencies,
      context: { tags: [], project: { projectDir: dir } },
      yamlTarget: { set: () => {} },
    });
    expect(res.deployer.dryRun).toBe(true);
    const setupPy = fs.readFileSync(path.join(dir, '.out', 'mixed_pkg', 'setup.py'), 'utf8');
    expect(setupPy).toContain('"h11==0.16.0"');
    expect(setupPy).toContain('"numpy"');
    expect(setupPy).not.toContain('numpy==1.26.4');
  });

  test('deployToPypi (dryRun) writes pinned dependency specifiers into staged setup.py install_requires', async () => {
    const dir = makeTempDir('fnet-pypi-pins-', {
      'src/default/index.py': 'def default(name="world"):\n    return {"message": f"Hello, {name}!"}\n',
    });

    const yamlSets = [];
    const target = {
      name: 'py_pkg',
      type: 'pypi',
      enabled: true,
      dryRun: true,
      version: '0.1.0',
      params: { name: 'pinned_pkg' },
    };

    const res = await deployToPypi({
      atom: { doc: { name: 'pinned_pkg', features: { runtime: { type: 'python' } } } },
      target,
      onProgress: () => {},
      projectDir: dir,
      dependencies: [
        { package: 'h11', version: '0.16.0' },
        { package: 'jsonschema', version: '4.23.0' },
        { package: 'requests', version: '>=2.31,<3' },
        { package: 'click' },
      ],
      context: { tags: [], project: { projectDir: dir } },
      yamlTarget: { set: (k, v) => yamlSets.push([k, v]) },
    });

    expect(res.deployer.dryRun).toBe(true);
    expect(target.version).toBe('0.1.0');
    expect(yamlSets).toEqual([]);

    const setupPy = fs.readFileSync(path.join(dir, '.out', 'pinned_pkg', 'setup.py'), 'utf8');
    expect(setupPy).toContain('"h11==0.16.0"');
    expect(setupPy).toContain('"jsonschema==4.23.0"');
    expect(setupPy).toContain('"requests>=2.31,<3"');
    expect(setupPy).toContain('"click"');
  });

  test('fnode build --mode file preserves features.cli.* in generated .workspace/fnode.yml', () => {
    const dir = makeTempDir('fnet-py-cli-preserve-', {
      'fnode.yml': [
        'name: py-cli-preserve',
        'features:',
        '  runtime:',
        '    type: python',
        '  cli:',
        '    port: 4123',
        '    host: 127.0.0.1',
        '    bin: py-custom',
      ].join('\n') + '\n',
      'src/index.py': 'def default(name="world"):\n    return {"name": name}\n',
    });

    const r = spawnSync(process.execPath, [FNODE_CLI, 'build', '--mode', 'file'], {
      cwd: dir,
      encoding: 'utf8',
    });
    expect(r.status).toBe(0);

    const wsYml = yaml.parse(fs.readFileSync(path.join(dir, '.workspace', 'fnode.yml'), 'utf8'));
    expect(wsYml.features.cli.enabled).toBe(true);
    expect(wsYml.features.cli.port).toBe(4123);
    expect(wsYml.features.cli.host).toBe('127.0.0.1');
    expect(wsYml.features.cli.bin).toBe('py-custom');
  });
});
