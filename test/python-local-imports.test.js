import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  isLocalPythonModule,
  filterDetectedPythonImports,
} from '../src/builder/common/python-requirements.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const TMP_DIRS = [];

const HAS_CONDA =
  spawnSync('conda', ['--version'], { stdio: 'ignore' }).status === 0 ||
  fs.existsSync(path.join(os.homedir(), 'miniconda3', 'bin', 'conda')) ||
  fs.existsSync(path.join(os.homedir(), 'anaconda3', 'bin', 'conda'));

function makeTempDir(prefix, files = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

function runFnode(cwd, args) {
  return spawnSync(process.execPath, [FNODE_CLI, ...args], {
    cwd,
    env: { ...process.env },
    encoding: 'utf8',
    timeout: 240_000,
  });
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('isLocalPythonModule & filterDetectedPythonImports (fnetai/cli#310)', () => {
  test('classifies local siblings, packages, PEP 420 namespaces, C extensions, and workspace modules accurately while keeping genuine third-party names', () => {
    const proj = makeTempDir('fnet-310-unit-', {
      'src/main.py': 'import helper\n',
      'src/helper.py': 'X = 1\n',
      'src/lazy_helper.py': 'Y = 2\n',
      'src/yaml.py': 'LOCAL_YAML = True\n',
      'src/pil.py': 'LOWERCASE_PIL = True\n',
      'src/fast_ext.cpython-312-darwin.so': '',
      'src/pkg/__init__.py': 'A = 1\n',
      'src/pkg/sub.py': 'B = 2\n',
      'src/ns_pkg/mod.py': 'C = 3\n',
      'src/ns_deep/a/b/leaf.py': 'D = 4\n',
      'src/google/my_tool.py': 'G = 5\n',
      'src/requests/data.json': '{"not_python": true}\n',
      'src/vendor/requests.py': 'NESTED = True\n',
      'src/sub/entry.py': 'import sib\n',
      'src/sub/sib.py': 'S = 6\n',
      '.workspace/src/cli/_flownet.py': 'class FlowError(Exception): pass\n',
      '.workspace/src/_flownet.py': 'SECRETS = ()\n',
    });

    const srcDir = path.join(proj, 'src');
    const wsSrcDir = path.join(proj, '.workspace', 'src');
    const roots = [srcDir, wsSrcDir];

    // Local modules/packages MUST be detected as local
    expect(isLocalPythonModule('helper', roots)).toBe(true);
    expect(isLocalPythonModule('lazy_helper', roots)).toBe(true);
    expect(isLocalPythonModule('yaml', roots)).toBe(true);
    expect(isLocalPythonModule('fast_ext', roots)).toBe(true);
    expect(isLocalPythonModule('pkg', roots)).toBe(true);
    expect(isLocalPythonModule('pkg.sub', roots)).toBe(true);
    expect(isLocalPythonModule('pkg.anything_inside_regular_pkg', roots)).toBe(true);
    expect(isLocalPythonModule('ns_pkg', roots)).toBe(true);
    expect(isLocalPythonModule('ns_pkg.mod', roots)).toBe(true);
    expect(isLocalPythonModule('ns_deep', roots)).toBe(true);
    expect(isLocalPythonModule('ns_deep.a.b.leaf', roots)).toBe(true);
    expect(isLocalPythonModule('cli._flownet', roots)).toBe(true);
    expect(isLocalPythonModule('_flownet', roots)).toBe(true);

    // Genuine third-party & edge cases MUST NOT be suppressed
    expect(isLocalPythonModule('httpx', roots)).toBe(false);
    expect(isLocalPythonModule('idna', roots)).toBe(false);
    // Case-sensitive even on macOS APFS: src/pil.py must NOT suppress `import PIL`
    expect(isLocalPythonModule('PIL', roots)).toBe(false);
    // Data-only directory (no .py files inside src/requests/) must NOT suppress `import requests`
    expect(isLocalPythonModule('requests', roots)).toBe(false);
    // PEP 420 namespace package without __init__.py does NOT own unrelated third-party subpackages
    expect(isLocalPythonModule('google.cloud', roots)).toBe(false);
    expect(isLocalPythonModule('google.my_tool', roots)).toBe(true);
    // Path traversal / malformed module names are safely rejected
    expect(isLocalPythonModule('../helper', roots)).toBe(false);
    expect(isLocalPythonModule('..', roots)).toBe(false);
    expect(isLocalPythonModule('', roots)).toBe(false);

    // filterDetectedPythonImports checks raw `pkg.path` BEFORE `pkg.metadata.package`,
    // and also resolves siblings relative to nested importers inside the project.
    const rawThirdParty = [
      { path: 'helper', metadata: null, imported_by: [{ path: path.join(srcDir, 'main.py') }] },
      { path: 'lazy_helper', metadata: null, imported_by: [{ path: path.join(srcDir, 'main.py') }] },
      { path: 'yaml', metadata: { package: 'pyyaml', version: '6.0.3' }, imported_by: [{ path: path.join(srcDir, 'main.py') }] },
      { path: 'pkg.sub', metadata: null, imported_by: [{ path: path.join(srcDir, 'main.py') }] },
      { path: 'ns_pkg', metadata: null, imported_by: [{ path: path.join(srcDir, 'main.py') }] },
      { path: 'sib', metadata: null, imported_by: [{ path: path.join(srcDir, 'sub', 'entry.py') }] },
      { path: 'requests', metadata: null, imported_by: [{ path: path.join(srcDir, 'main.py') }] },
      { path: 'PIL', metadata: { package: 'Pillow' }, imported_by: [{ path: path.join(srcDir, 'main.py') }] },
      { path: 'idna', metadata: null, imported_by: [{ path: path.join(srcDir, 'main.py') }] },
    ];

    const filtered = filterDetectedPythonImports(rawThirdParty, {
      entryFile: path.join(srcDir, 'main.py'),
      projectSrcDir: srcDir,
      workspaceSrcDir: wsSrcDir,
    });

    expect(filtered.map((d) => d.package)).toEqual(['requests', 'Pillow', 'idna']);
  });
});

describe.skipIf(!HAS_CONDA)('Python builder local-import isolation end-to-end (fnetai/cli#310)', () => {
  test('custom-entry node never installs or lists local siblings (top-level, lazy, regular pkg, namespace pkg) while running them locally', () => {
    const dir = makeTempDir('fnet-310-custom-', {
      'fnode.yml': `name: local-sib-custom
entry: src/main.py
features:
  s::runtime.type: python
`,
      // `helper` exists on PyPI (dependency confusion target!); `fnet_local_only_310` does NOT exist on PyPI
      // (so pip install would fail the build if local filtering broke).
      'src/helper.py': `VALUE = "local-helper-ok"\n`,
      'src/fnet_local_only_310.py': `VALUE = "local-only-ok"\n`,
      'src/lazy_helper.py': `VALUE = "local-lazy-ok"\n`,
      'src/local_pkg/__init__.py': `PKG_VAL = "local-pkg-ok"\n`,
      'src/local_pkg/sub.py': `SUB_VAL = "local-sub-ok"\n`,
      'src/ns_local/mod.py': `NS_VAL = "local-ns-ok"\n`,
      'src/main.py': `import helper
import fnet_local_only_310
import local_pkg
from local_pkg import sub
from ns_local import mod

def default():
    import lazy_helper
    return {
        "helper": helper.VALUE,
        "local_only": fnet_local_only_310.VALUE,
        "lazy": lazy_helper.VALUE,
        "pkg": local_pkg.PKG_VAL,
        "sub": sub.SUB_VAL,
        "ns": mod.NS_VAL,
    }
`,
    });

    const build = runFnode(dir, ['build', '--dev']);
    if (build.status !== 0) {
      throw new Error(`Build failed:\n${build.stdout}\n${build.stderr}`);
    }

    const setupPy = fs.readFileSync(path.join(dir, '.workspace', 'setup.py'), 'utf8');
    const installReqs = setupPy.match(/install_requires=\[([\s\S]*?)\]/)?.[1] || '';
    expect(installReqs.trim()).toBe('');

    // Verify neither `helper` nor any local sibling was installed into `.conda` site-packages
    const condaSite = path.join(dir, '.workspace', '.conda', 'lib', 'python3.12', 'site-packages');
    if (fs.existsSync(condaSite)) {
      const installed = fs.readdirSync(condaSite);
      for (const localName of ['helper', 'fnet_local_only_310', 'lazy_helper', 'local_pkg', 'ns_local']) {
        expect(installed.some((e) => e === localName || e.startsWith(`${localName}-`))).toBe(false);
      }
    }

    const run = runFnode(dir, ['cli', '--stdout-format', 'json']);
    if (run.status !== 0) {
      throw new Error(`CLI run failed:\n${run.stdout}\n${run.stderr}`);
    }
    expect(JSON.parse(run.stdout)).toEqual({
      helper: 'local-helper-ok',
      local_only: 'local-only-ok',
      lazy: 'local-lazy-ok',
      pkg: 'local-pkg-ok',
      sub: 'local-sub-ok',
      ns: 'local-ns-ok',
    });
  }, 180_000);

  test('default-entry node with local siblings + genuine third-party dep excludes locals from .workspace/setup.py and to-pyip setup.py while keeping genuine dep', () => {
    const dir = makeTempDir('fnet-310-pypi-', {
      'fnode.yml': `name: local-sib-pypi
features:
  s::runtime.type: python
targets:
  pypi:
    type: pypi
    enabled: true
    dryRun: true
    params:
      name: local_sib_pypi_pkg
`,
      'src/helper.py': `VALUE = "from-local"\n`,
      'src/fnet_local_only_310.py': `VALUE = "never-on-pypi"\n`,
      'src/index.py': `import idna
from default import helper
from default import fnet_local_only_310

def default(host="example.com"):
    return {
        "encoded": idna.encode(host).decode("ascii"),
        "helper": helper.VALUE,
        "local_only": fnet_local_only_310.VALUE,
    }
`,
    });

    const dep = runFnode(dir, ['deploy']);
    if (dep.status !== 0) {
      throw new Error(`Deploy dryRun failed:\n${dep.stdout}\n${dep.stderr}`);
    }

    const wsSetup = fs.readFileSync(path.join(dir, '.workspace', 'setup.py'), 'utf8');
    const pypiSetup = fs.readFileSync(
      path.join(dir, '.workspace', '.out', 'local_sib_pypi_pkg', 'setup.py'),
      'utf8'
    );

    for (const text of [wsSetup, pypiSetup]) {
      const installReqs = text.match(/install_requires=\[([\s\S]*?)\]/)?.[1] || '';
      expect(installReqs).toContain('"idna"');
      expect(installReqs).not.toContain('helper');
      expect(installReqs).not.toContain('fnet_local_only_310');
      expect(installReqs).not.toContain('default');
    }

    const run = runFnode(dir, ['cli', '--stdout-format', 'json']);
    if (run.status !== 0) {
      throw new Error(`CLI run failed:\n${run.stdout}\n${run.stderr}`);
    }
    expect(JSON.parse(run.stdout)).toEqual({
      encoded: 'example.com',
      helper: 'from-local',
      local_only: 'never-on-pypi',
    });
  }, 180_000);
});
