import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  WORKSPACE,
  WORKSPACE_MARKER,
  WORKSPACE_MARKER_VERSION,
  cleanFlatWorkspace,
  listWorkspaces,
  prepareWorkspace,
  projectRootOf,
  readWorkspaceMarker,
  resolveWorkspaceFromCwd,
  workspaceOf,
  workspacePaths,
  workspaceUmbrellaOf,
  writeWorkspaceMarker,
} from '../src/utils/workspace.js';
import { readProject } from '../src/utils/fbin/project.js';
import { resolveProjectBinName } from '../src/utils/fbin/install-project.js';
import { buildBuildView } from '../src/builder/common/views/build.js';
import createBuildJs from '../src/builder/api/create-build-js/index.js';
import { renderFromOverlay } from '../src/builder/common/render-template.js';
import { pack as atomPack } from '../src/builder/deploy/atom/index.js';
import { isBlockedSecretName } from '../src/builder/deploy/crates/index.js';

const CLI_ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(CLI_ROOT, 'src', 'fnode-cli', 'index.js');
const FNET_CLI = path.join(CLI_ROOT, 'src', 'fnet-cli', 'index.js');

const NODE_JS = `export default function main(input) { return { ok: true, input }; }\n`;
const NODE_RS = `use serde_json::{json, Value};\npub fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> { Ok(json!({ "ok": true, "input": input })) }\n`;
const SIMPLE_FLOW = `main:\n  steps:\n    - ok:\n        return: { ok: true }\n`;

function withTempDir(prefix, fn) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

function runCli(cliEntry, args, cwd, extraEnv = {}) {
  return spawnSync(process.execPath, [cliEntry, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 180_000,
    env: { ...process.env, NO_COLOR: '1', ...extraEnv },
  });
}

function runCliAsync(cliEntry, args, cwd, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliEntry, ...args], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NO_COLOR: '1', ...extraEnv },
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`runCliAsync timed out after 180s: ${args.join(' ')}`));
    }, 180_000);
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

function listArchivePaths(archivePath) {
  const args = archivePath.toLowerCase().endsWith('.zip')
    ? ['-tf', archivePath]
    : ['-tzf', archivePath];
  const out = execFileSync('tar', args, { encoding: 'utf8' });
  return out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

function walkFilesRel(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const walk = (cur) => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(path.relative(dir, full).split(path.sep).join('/'));
    }
  };
  walk(dir);
  return out;
}

function pickFreeWindowsDrive() {
  for (const code of ['Z', 'Y', 'X', 'W', 'V', 'U', 'T']) {
    if (!fs.existsSync(`${code}:\\`)) return `${code}:`;
  }
  throw new Error('No free Windows drive letter available among Z:..T: for subst test.');
}

describe('workspace marker & Step 3b (fnetai/cli#484)', () => {
  test('write/read/validate marker: atomic, relative POSIX projectRoot, rejects symlinks, non-files, bad fields, and copied workspace', async () => {
    await withTempDir('fnet-ws-marker-', (root) => {
      const proj = path.join(root, 'proj');
      const ws = workspaceOf(proj, 'bun');
      fs.mkdirSync(ws, { recursive: true });
      fs.writeFileSync(path.join(proj, 'fnode.yml'), 'name: demo\n', 'utf8');

      // Write and read back valid marker
      const written = writeWorkspaceMarker(ws, { name: 'bun', kind: 'fnode', runtime: 'bun', projectRoot: proj });
      expect(written).toEqual({
        version: WORKSPACE_MARKER_VERSION,
        name: 'bun',
        kind: 'fnode',
        runtime: 'bun',
        projectRoot: '../..',
      });
      const markerPath = path.join(ws, WORKSPACE_MARKER);
      const rawText = fs.readFileSync(markerPath, 'utf8');
      expect(rawText).not.toContain(proj);
      expect(rawText).not.toContain('\\');

      const read = readWorkspaceMarker(ws);
      expect(read.status).toBe('valid');
      expect(read.projectRoot).toBe(proj);
      expect(projectRootOf(ws)).toBe(proj);

      // Atomic overwrite leaves no .tmp file behind (matching folder name `bun`)
      writeWorkspaceMarker(ws, { name: 'bun', kind: 'fnode', runtime: 'rust', projectRoot: proj });
      expect(fs.readdirSync(ws).filter((f) => f.endsWith('.tmp'))).toEqual([]);
      expect(readWorkspaceMarker(ws).marker.runtime).toBe('rust');

      // Copied workspace (marker points to original project whose workspace is NOT the copy) -> invalid, NO fallback
      const copyParent = path.join(root, 'copied-holder');
      const copiedWs = path.join(copyParent, WORKSPACE, 'bun');
      fs.mkdirSync(copiedWs, { recursive: true });
      fs.writeFileSync(path.join(copyParent, 'fnode.yml'), 'name: stranger\n', 'utf8');
      fs.writeFileSync(
        path.join(copiedWs, WORKSPACE_MARKER),
        JSON.stringify({ version: 1, name: 'bun', kind: 'fnode', runtime: 'bun', projectRoot: '../../../proj' }),
        'utf8'
      );
      expect(readWorkspaceMarker(copiedWs).status).toBe('invalid');
      expect(projectRootOf(copiedWs)).toBeNull();
      expect(() => projectRootOf(copiedWs, { strict: true })).toThrow(/copied or moved/);
      expect(() => resolveWorkspaceFromCwd(copiedWs, 'fnode')).toThrow(/Invalid workspace marker/);

      // Unknown version, missing fields, absolute projectRoot (POSIX & Windows) -> invalid
      const badPayloads = [
        { version: 99, name: 'bun', kind: 'fnode', runtime: 'bun', projectRoot: '..' },
        { version: 1, name: '', kind: 'fnode', runtime: 'bun', projectRoot: '..' },
        { version: 1, name: 'bun', kind: 'other', runtime: 'bun', projectRoot: '..' },
        { version: 1, name: 'bun', kind: 'fnode', runtime: '', projectRoot: '..' },
        { version: 1, name: 'bun', kind: 'fnode', runtime: 'bun', projectRoot: proj },
        { version: 1, name: 'bun', kind: 'fnode', runtime: 'bun', projectRoot: 'C:\\proj' },
        { version: 1, name: 'bun', kind: 'fnode', runtime: 'bun', projectRoot: '' },
      ];
      for (const bad of badPayloads) {
        fs.writeFileSync(markerPath, JSON.stringify(bad), 'utf8');
        expect(readWorkspaceMarker(ws).status).toBe('invalid');
        expect(projectRootOf(ws)).toBeNull();
      }

      // Directory masquerading as marker -> invalid on read and write
      fs.rmSync(markerPath, { force: true });
      fs.mkdirSync(markerPath);
      expect(readWorkspaceMarker(ws).status).toBe('invalid');
      expect(() => writeWorkspaceMarker(ws, { name: 'bun', kind: 'fnode', runtime: 'bun', projectRoot: proj })).toThrow(/not a regular file/);
      fs.rmSync(markerPath, { recursive: true, force: true });

      // Symlinked marker -> refused on read and write
      const decoy = path.join(root, 'decoy.json');
      fs.writeFileSync(decoy, JSON.stringify(written), 'utf8');
      fs.symlinkSync(decoy, markerPath);
      expect(readWorkspaceMarker(ws).status).toBe('invalid');
      expect(projectRootOf(ws)).toBeNull();
      expect(() => writeWorkspaceMarker(ws, { name: 'bun', kind: 'fnode', runtime: 'bun', projectRoot: proj })).toThrow(/symlink/);
    });
  });

  test('legacy 1.72.0 flat .workspace without marker stays supported across callers', async () => {
    await withTempDir('fnet-ws-legacy-', (root) => {
      const proj = path.join(root, 'my-legacy-tool');
      const ws = workspaceUmbrellaOf(proj);
      fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'fnode.yml'), 'name: my-legacy-tool\n', 'utf8');
      fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ name: 'my-legacy-tool', version: '1.2.3' }), 'utf8');

      expect(readWorkspaceMarker(ws).status).toBe('missing');
      expect(projectRootOf(ws)).toBe(proj);

      const info = readProject(ws);
      expect(info.name).toBe('my-legacy-tool');
      expect(info.version).toBe('1.2.3');
      expect(info.dir).toBe(proj);

      const binInfo = resolveProjectBinName({ projectDir: ws, project: { runtime: { type: 'bun' }, projectFileParsed: {} } });
      expect(binInfo.binaryName).toBe('my-legacy-tool');

      expect(path.basename(projectRootOf(ws) ?? ws)).toBe('my-legacy-tool');

      expect(resolveWorkspaceFromCwd(ws, 'fnode')?.projectDir).toBe(proj);
      expect(() => resolveWorkspaceFromCwd(ws, 'fnet')).toThrow(/belongs to an fnode project/);

      fs.writeFileSync(path.join(ws, 'stale.txt'), 'bye', 'utf8');
      fs.mkdirSync(path.join(ws, '.bin'), { recursive: true });
      fs.writeFileSync(path.join(ws, '.bin', 'tool'), 'keep', 'utf8');
      prepareWorkspace(ws, {
        keep: ['.bin'],
        marker: { name: 'bun', kind: 'fnode', runtime: 'bun', projectRoot: proj },
        mkdir: ['src'],
      });
      expect(fs.existsSync(path.join(ws, 'stale.txt'))).toBe(false);
      expect(fs.existsSync(path.join(ws, '.bin', 'tool'))).toBe(true);
      expect(fs.existsSync(path.join(ws, WORKSPACE_MARKER))).toBe(true);
    });
  });

  test('C1: buildBuildView and createBuildJs fail loudly when workspace paths are omitted', async () => {
    expect(() => buildBuildView({}, { kind: 'node', runtime: 'bun' })).toThrow(/workspacePaths/);
    expect(() => buildBuildView({}, { kind: 'node', runtime: 'bun', workspacePaths: { workspaceFromRoot: '.workspace' } })).toThrow(/workspacePaths/);
    expect(() => buildBuildView({}, { kind: 'node', runtime: 'bun', workspacePaths: { rootFromWorkspace: '..' } })).toThrow(/workspacePaths/);
    await expect(
      createBuildJs({ atom: {}, setProgress: async () => {}, context: { kind: 'node', projectDir: os.tmpdir() }, packageDependencies: [] })
    ).rejects.toThrow(/context\.project\.projectDir/);
  });

  test('A1: Bun flow with features.symlinks: true builds and creates src-core symlink', async () => {
    await withTempDir('fnet-ws-symlinks-', (root) => {
      const proj = path.join(root, 'sym-flow');
      fs.mkdirSync(path.join(proj, 'fnet'), { recursive: true });
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'fnet', 'flows.yaml'), SIMPLE_FLOW, 'utf8');
      fs.writeFileSync(path.join(proj, 'src', 'helper.js'), 'export const helper = true;\n', 'utf8');
      fs.writeFileSync(
        path.join(proj, 'fnet.yml'),
        'name: sym-flow\nfeatures:\n  runtime:\n    type: bun\n  symlinks: true\n  app: false\n  cli: false\n',
        'utf8'
      );

      const res = runCli(FNET_CLI, ['build', '--mode', 'file'], proj);
      expect(res.status).toBe(0);
      const srcCore = path.join(proj, WORKSPACE, 'bun', 'src-core');
      expect(fs.lstatSync(srcCore).isSymbolicLink()).toBe(true);
    });
  }, 60_000);

  test('failed first build leaves marker, runtime switch rewrites marker, both project files work, and symlinked .workspace works', async () => {
    await withTempDir('fnet-ws-builds-', (root) => {
      // 1. Failed first build leaves marker behind
      const failProj = path.join(root, 'fail-first');
      fs.mkdirSync(path.join(failProj, 'src'), { recursive: true });
      fs.mkdirSync(path.join(failProj, 'fnet', 'how-to.md'), { recursive: true });
      fs.writeFileSync(path.join(failProj, 'readme.md'), '# fail-first\n', 'utf8');
      fs.writeFileSync(
        path.join(failProj, 'fnode.yml'),
        'name: fail-first\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: false\n',
        'utf8'
      );
      fs.writeFileSync(path.join(failProj, 'src', 'index.js'), NODE_JS, 'utf8');
      const rFail = runCli(FNODE_CLI, ['build', '--mode', 'file'], failProj);
      expect(rFail.status).not.toBe(0);
      expect(fs.existsSync(path.join(failProj, WORKSPACE, 'bun', WORKSPACE_MARKER))).toBe(true);
      expect(fs.existsSync(path.join(failProj, WORKSPACE, 'bun', 'package.json'))).toBe(false);
      expect(readWorkspaceMarker(path.join(failProj, WORKSPACE, 'bun')).status).toBe('valid');

      fs.rmSync(path.join(failProj, 'fnet'), { recursive: true, force: true });
      expect(runCli(FNODE_CLI, ['build', '--mode', 'file'], failProj).status).toBe(0);
      expect(fs.existsSync(path.join(failProj, WORKSPACE, 'bun', 'package.json'))).toBe(true);
      expect(readWorkspaceMarker(path.join(failProj, WORKSPACE, 'bun')).marker.runtime).toBe('bun');

      // 2. Two runtimes (bun + rust) coexist side by side inside .workspace/{bun,rust}/
      const swProj = path.join(root, 'rt-switch');
      fs.mkdirSync(path.join(swProj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(swProj, 'src', 'index.js'), NODE_JS, 'utf8');
      fs.writeFileSync(path.join(swProj, 'src', 'index.rs'), NODE_RS, 'utf8');
      fs.writeFileSync(
        path.join(swProj, 'fnode.yml'),
        'name: rt-switch\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: false\nt::rust::features:\n  runtime:\n    type: rust\n  app: false\n  cli: false\n',
        'utf8'
      );
      expect(runCli(FNODE_CLI, ['build', '--mode', 'file'], swProj).status).toBe(0);
      expect(readWorkspaceMarker(path.join(swProj, WORKSPACE, 'bun')).marker.runtime).toBe('bun');
      expect(runCli(FNODE_CLI, ['build', '--mode', 'file', '--ftag', 'rust'], swProj).status).toBe(0);
      expect(readWorkspaceMarker(path.join(swProj, WORKSPACE, 'rust')).marker.runtime).toBe('rust');
      // Both workspaces remain intact simultaneously
      expect(readWorkspaceMarker(path.join(swProj, WORKSPACE, 'bun')).marker.runtime).toBe('bun');
      expect(readWorkspaceMarker(path.join(swProj, WORKSPACE, 'rust')).marker.runtime).toBe('rust');

      // 3. Standing in the umbrella .workspace/ (with or without old flat marker) resolves the project root
      const umbDir = path.join(swProj, WORKSPACE);
      expect(runCli(FNODE_CLI, ['build', '--mode', 'file'], umbDir).status).toBe(0);
      fs.writeFileSync(
        path.join(umbDir, WORKSPACE_MARKER),
        JSON.stringify({ version: 1, name: 'bun', kind: 'fnode', runtime: 'bun', projectRoot: '..' }),
        'utf8'
      );
      expect(runCli(FNODE_CLI, ['build', '--mode', 'file'], umbDir).status).toBe(0);
      fs.rmSync(path.join(umbDir, WORKSPACE_MARKER), { force: true });

      // 4. Both fnode.yml and fnet.yml in one root
      const dualProj = path.join(root, 'dual');
      fs.mkdirSync(path.join(dualProj, 'src'), { recursive: true });
      fs.mkdirSync(path.join(dualProj, 'fnet'), { recursive: true });
      fs.writeFileSync(path.join(dualProj, 'src', 'index.js'), NODE_JS, 'utf8');
      fs.writeFileSync(path.join(dualProj, 'fnet', 'flows.yaml'), SIMPLE_FLOW, 'utf8');
      fs.writeFileSync(path.join(dualProj, 'fnode.yml'), 'name: dual-node\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: false\n', 'utf8');
      fs.writeFileSync(path.join(dualProj, 'fnet.yml'), 'name: dual-flow\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: false\n', 'utf8');

      expect(runCli(FNODE_CLI, ['build', '--mode', 'file'], dualProj).status).toBe(0);
      expect(readWorkspaceMarker(path.join(dualProj, WORKSPACE, 'bun')).marker.kind).toBe('fnode');
      const wrongFnet = runCli(FNET_CLI, ['build', '--mode', 'file'], path.join(dualProj, WORKSPACE, 'bun'));
      expect(wrongFnet.status).not.toBe(0);
      expect(wrongFnet.stderr).toContain('belongs to an fnode project');

      expect(runCli(FNET_CLI, ['build', '--mode', 'file'], dualProj).status).toBe(0);
      expect(readWorkspaceMarker(path.join(dualProj, WORKSPACE, 'bun')).marker.kind).toBe('fnet');
      const wrongFnode = runCli(FNODE_CLI, ['build', '--mode', 'file'], path.join(dualProj, WORKSPACE, 'bun'));
      expect(wrongFnode.status).not.toBe(0);
      expect(wrongFnode.stderr).toContain('belongs to an fnet project');

      // 5. C3: POSIX symlinked .workspace at asymmetric depths resolves from both paths
      if (process.platform !== 'win32') {
        const symProj = path.join(root, 'deep', 'nested', 'sym-proj');
        const symTarget = path.join(root, 'ws-target');
        fs.mkdirSync(path.join(symProj, 'src'), { recursive: true });
        fs.mkdirSync(symTarget, { recursive: true });
        fs.symlinkSync(symTarget, path.join(symProj, WORKSPACE));
        fs.writeFileSync(path.join(symProj, 'src', 'index.js'), NODE_JS, 'utf8');
        fs.writeFileSync(path.join(symProj, 'fnode.yml'), 'name: sym-proj\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: false\n', 'utf8');

        expect(runCli(FNODE_CLI, ['build', '--mode', 'file'], symProj).status).toBe(0);
        expect(fs.lstatSync(path.join(symProj, WORKSPACE)).isSymbolicLink()).toBe(true);
        const viaLink = readWorkspaceMarker(path.join(symProj, WORKSPACE, 'bun'));
        const viaTarget = readWorkspaceMarker(path.join(symTarget, 'bun'));
        expect(viaLink.status).toBe('valid');
        expect(viaLink.projectRoot).toBe(symProj);
        expect(viaTarget.status).toBe('valid');
        expect(viaTarget.projectRoot).toBe(symProj);
        expect(runCli(FNODE_CLI, ['build', '--mode', 'file'], path.join(symProj, WORKSPACE, 'bun')).status).toBe(0);
      }

      // 6. C3: Windows cross-drive .workspace junction via subst writes relative "../.." (never absolute drive path)
      if (process.platform === 'win32') {
        const drive = pickFreeWindowsDrive();
        const driveBacking = path.join(root, 'drive-backing');
        const wsTarget = path.join(driveBacking, 'ws-target');
        fs.mkdirSync(wsTarget, { recursive: true });
        const substRes = spawnSync('subst', [drive, driveBacking], { encoding: 'utf8' });
        expect(substRes.status).toBe(0);
        try {
          const xProj = path.join(root, 'xdrive-proj');
          fs.mkdirSync(path.join(xProj, 'src'), { recursive: true });
          fs.writeFileSync(path.join(xProj, 'src', 'index.js'), NODE_JS, 'utf8');
          fs.writeFileSync(path.join(xProj, 'fnode.yml'), 'name: xdrive-proj\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: false\n', 'utf8');

          const xWs = path.join(xProj, WORKSPACE);
          const mkRes = spawnSync('cmd.exe', ['/c', 'mklink', '/J', xWs, `${drive}\\ws-target`], { encoding: 'utf8' });
          expect(mkRes.status).toBe(0);

          const buildFromRoot = runCli(FNODE_CLI, ['build', '--mode', 'file'], xProj);
          expect(buildFromRoot.status).toBe(0);

          const xBun = path.join(xWs, 'bun');
          const rawMarker = fs.readFileSync(path.join(xBun, WORKSPACE_MARKER), 'utf8');
          const parsedMarker = JSON.parse(rawMarker);
          expect(parsedMarker.projectRoot).toBe('../..');
          expect(rawMarker).not.toContain('\\');
          expect(parsedMarker.projectRoot).not.toMatch(/^[A-Za-z]:/);

          const readFromLink = readWorkspaceMarker(xBun);
          expect(readFromLink.status).toBe('valid');
          expect(readFromLink.projectRoot).toBe(fs.realpathSync(xProj));

          const buildFromWs = runCli(FNODE_CLI, ['build', '--mode', 'file'], xBun);
          expect(buildFromWs.status).toBe(0);
        } finally {
          spawnSync('subst', [drive, '/D'], { encoding: 'utf8' });
        }
      }
    });
  }, 120_000);

  test('commands from inside .workspace/ (incl. migrate and project -u) resolve project root via marker', async () => {
    await withTempDir('fnet-ws-cwd-', (root) => {
      // fnode: --entry from cwd, bun pm ls, yml -i/-o, migrate --dry-run, project -u, no upward search
      const nodeProj = path.join(root, 'node-cwd');
      fs.mkdirSync(path.join(nodeProj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(nodeProj, 'src', 'index.js'), NODE_JS, 'utf8');
      fs.writeFileSync(path.join(nodeProj, 'src', 'alt.js'), `export default () => 'ALT_ENTRY';\n`, 'utf8');
      fs.writeFileSync(path.join(nodeProj, 'README.md'), '# node-cwd\n', 'utf8');
      fs.writeFileSync(
        path.join(nodeProj, 'fnode.yml'),
        [
          'name: node-cwd',
          'entry: src/alt.js',
          'features:',
          '  runtime:',
          '    type: bun',
          '  app: false',
          '  cli: false',
          '  copy:',
          '    options:',
          '      targets:',
          '        - src: README.md',
          '          dest: dist/README.md',
          '',
        ].join('\n'),
        'utf8'
      );

      expect(runCli(FNODE_CLI, ['build', '--mode', 'file'], nodeProj).status).toBe(0);
      const ws = path.join(nodeProj, WORKSPACE, 'bun');

      const pmRes = runCli(FNODE_CLI, ['bun', 'pm', 'ls'], ws);
      expect(pmRes.stderr + pmRes.stdout).not.toContain('.workspace/.workspace');

      const entryRes = runCli(FNODE_CLI, ['build', '--mode', 'file', '--entry', '../../src/alt.js'], ws);
      expect(entryRes.status).toBe(0);
      expect(fs.readFileSync(path.join(ws, 'src', 'default', 'index.js'), 'utf8')).toContain('alt.js');

      const ymlRes = runCli(FNODE_CLI, ['yml', '-i', '../../fnode.yml', '-o', './rendered.yml'], ws);
      expect(ymlRes.status).toBe(0);
      expect(fs.existsSync(path.join(ws, 'rendered.yml'))).toBe(true);

      // C2: fnode migrate --dry-run from inside .workspace/ reads root fnode.yml (reports ../README.md -> README.md)
      const fnodeYmlPath = path.join(nodeProj, 'fnode.yml');
      fs.writeFileSync(fnodeYmlPath, fs.readFileSync(fnodeYmlPath, 'utf8').replace('src: README.md', 'src: ../README.md'), 'utf8');
      const migNodeRes = runCli(FNODE_CLI, ['migrate', '--dry-run'], ws);
      expect(migNodeRes.status).toBe(0);
      expect(migNodeRes.stdout).toContain('fnode.yml:');
      expect(migNodeRes.stdout).toContain('../README.md');
      expect(migNodeRes.stdout).toContain('README.md');
      expect(fs.existsSync(path.join(ws, WORKSPACE))).toBe(false);
      fs.writeFileSync(fnodeYmlPath, fs.readFileSync(fnodeYmlPath, 'utf8').replace('src: ../README.md', 'src: README.md'), 'utf8');

      // C2: fnode project -u from inside .workspace/ updates project root, never creates .workspace/.workspace/
      const projNodeRes = runCli(FNODE_CLI, ['project', '-u'], ws);
      expect(projNodeRes.status).toBe(0);
      expect(fs.existsSync(path.join(ws, WORKSPACE))).toBe(false);

      // Subdir inside .workspace/ does NOT search upward
      expect(resolveWorkspaceFromCwd(path.join(ws, 'src'), 'fnode')).toBeNull();

      // fnet: --flows from cwd, migrate --dry-run, wrong-kind migrate, project -u
      const flowProj = path.join(root, 'flow-cwd');
      fs.mkdirSync(path.join(flowProj, 'fnet'), { recursive: true });
      fs.writeFileSync(path.join(flowProj, 'fnet', 'flows.yaml'), SIMPLE_FLOW, 'utf8');
      fs.writeFileSync(path.join(flowProj, 'alt-flows.yaml'), `main:\n  steps:\n    - alt:\n        return: "ALT_FLOW"\n`, 'utf8');
      fs.writeFileSync(path.join(flowProj, 'README.md'), '# flow-cwd\n', 'utf8');
      fs.writeFileSync(
        path.join(flowProj, 'fnet.yml'),
        [
          'name: flow-cwd',
          'main: fnet/flows.yaml',
          'features:',
          '  runtime:',
          '    type: bun',
          '  app: false',
          '  cli: false',
          '  copy:',
          '    options:',
          '      targets:',
          '        - src: README.md',
          '          dest: dist/README.md',
          '',
        ].join('\n'),
        'utf8'
      );

      expect(runCli(FNET_CLI, ['build', '--mode', 'file'], flowProj).status).toBe(0);
      const flowWs = path.join(flowProj, WORKSPACE, 'bun');
      const flowsRes = runCli(FNET_CLI, ['build', '--mode', 'file', '--flows', '../../alt-flows.yaml'], flowWs);
      expect(flowsRes.status).toBe(0);
      const defaultFiles = walkFilesRel(path.join(flowWs, 'src', 'default'))
        .map((rel) => fs.readFileSync(path.join(flowWs, 'src', 'default', rel), 'utf8'))
        .join('\n');
      expect(defaultFiles).toContain('ALT_FLOW');

      // C2: fnet migrate --dry-run from inside .workspace/ targets root fnet.yml
      const fnetYmlPath = path.join(flowProj, 'fnet.yml');
      fs.writeFileSync(fnetYmlPath, fs.readFileSync(fnetYmlPath, 'utf8').replace('src: README.md', 'src: ../README.md'), 'utf8');
      const migFlowRes = runCli(FNET_CLI, ['migrate', '--dry-run'], flowWs);
      expect(migFlowRes.status).toBe(0);
      expect(migFlowRes.stdout).toContain('fnet.yml:');
      expect(migFlowRes.stdout).toContain('../README.md');
      expect(fs.existsSync(path.join(flowWs, WORKSPACE))).toBe(false);
      fs.writeFileSync(fnetYmlPath, fs.readFileSync(fnetYmlPath, 'utf8').replace('src: ../README.md', 'src: README.md'), 'utf8');

      // C2: wrong-kind fnode migrate --dry-run inside fnet workspace is refused
      const wrongMigRes = runCli(FNODE_CLI, ['migrate', '--dry-run'], flowWs);
      expect(wrongMigRes.status).not.toBe(0);
      expect(wrongMigRes.stderr).toContain('belongs to an fnet project');

      // C2: fnet project -u from inside .workspace/ updates project root, never creates .workspace/.workspace/
      const projFlowRes = runCli(FNET_CLI, ['project', '-u'], flowWs);
      expect(projFlowRes.status).toBe(0);
      expect(fs.existsSync(path.join(flowWs, WORKSPACE))).toBe(false);
    });
  }, 120_000);

  test('depth-2 dts-types replaces full workspace prefix and host-bundle rejects both projectRoot and workspace', async () => {
    await withTempDir('fnet-ws-depth2-', async (root) => {
      const ws = path.join(root, WORKSPACE, 'bun');
      const wsPaths = workspacePaths({ workspaceDir: ws, projectRoot: root });
      expect(wsPaths).toEqual({
        rootFromWorkspace: '../..',
        rootFromEntry: '../../../..',
        workspaceFromRoot: '.workspace/bun',
      });

      const nodeDir = path.join(CLI_ROOT, 'template', 'fnode', 'bun');
      const atom = {
        doc: {
          name: 'depth2-demo',
          features: {
            dts: true,
            host: true,
            runtime: { target: 'bun' },
            copy_targets: [],
            host_flows: ['main'],
          },
        },
        typesDir: `./types/${wsPaths.workspaceFromRoot}/src`,
        typesRootDir: wsPaths.rootFromWorkspace,
      };
      const buildView = buildBuildView(atom, { kind: 'node', runtime: 'bun', workspacePaths: wsPaths });
      expect(buildView.workspaceFromRoot).toBe('.workspace/bun');
      expect(buildView.rootFromWorkspace).toBe('../..');

      const dtsSnippet = await renderFromOverlay({
        dirs: [nodeDir],
        file: 'build/dts-types.js.njk',
        context: { atom, buildView },
        name: 'dts-types.js.njk',
      });
      expect(dtsSnippet).not.toContain('HERE');
      expect(dtsSnippet).toContain("'.workspace/bun'");

      const fnBody = dtsSnippet
        .slice(dtsSnippet.indexOf('const TYPES_ROOT ='))
        .replace(/async function writeTypes[\s\S]*$/, 'return { placeOf };');
      const { placeOf } = new Function('relative', 'sep', 'join', 'dirname', fnBody)(
        path.relative,
        path.sep,
        path.join,
        path.dirname
      );
      expect(placeOf('./types/.workspace/bun/src/default/index.d.ts')).toBe(path.join('dist', 'default', 'types', 'engine', 'src', 'default', 'index.d.ts'));
      expect(placeOf('./types/.workspace/bun/src/default/index.d.ts')).not.toContain('.workspace');
      expect(placeOf('./types/src/.workspace/bun/extra.d.ts')).toBe(path.join('dist', 'default', 'types', 'src', '.workspace', 'bun', 'extra.d.ts'));

      const hostSnippet = await renderFromOverlay({
        dirs: [nodeDir],
        file: 'build/host-bundle.js.njk',
        context: { atom, buildView },
        name: 'host-bundle.js.njk',
      });
      expect(hostSnippet).toContain("'../..'");
      fs.mkdirSync(path.join(ws, 'dist', 'host', 'esm'), { recursive: true });
      const hostFile = path.join(ws, 'dist', 'host', 'esm', 'index.js');

      const hostBody = hostSnippet
        .replace(/^import[^\n]*\n/gm, '')
        .replace(/async function buildHost[\s\S]*$/, 'return { whyNotHost };');
      const makeWhyNotHost = (wsDir) => new Function('fs', 'join', 'resolve', '__dirname', 'isBuiltin', 'console', hostBody)(
        fs,
        path.join,
        path.resolve,
        wsDir,
        () => false,
        { log() {} }
      ).whyNotHost;

      const prevCwd = process.cwd();
      try {
        process.chdir(ws);
        fs.writeFileSync(hostFile, 'export default () => 42;\n', 'utf8');
        expect(makeWhyNotHost(ws)()).toBeUndefined();
        fs.writeFileSync(hostFile, `// ${root}\nexport default () => 42;\n`, 'utf8');
        expect(makeWhyNotHost(ws)()).toContain('path of this build');
        fs.writeFileSync(hostFile, `// ${ws}\nexport default () => 42;\n`, 'utf8');
        expect(makeWhyNotHost(ws)()).toContain('path of this build');
      } finally {
        process.chdir(prevCwd);
      }
    });
  });

  test('marker never leaves the machine across real CLI dry-run deploys and packs', async () => {
    await withTempDir('fnet-ws-noleak-', async (root) => {
      // 1. Bun node: real `fnode deploy` with npm, docker, rust-warp, and atom (all dryRun: true)
      const nodeProj = path.join(root, 'noleak-node');
      fs.mkdirSync(path.join(nodeProj, 'src'), { recursive: true });
      fs.mkdirSync(path.join(nodeProj, '.fnet'), { recursive: true });
      fs.writeFileSync(path.join(nodeProj, 'src', 'index.js'), NODE_JS, 'utf8');
      fs.writeFileSync(path.join(nodeProj, '.fnet', 'npm.fnet'), 'env:\n  NPM_TOKEN: fake-token\n', 'utf8');
      fs.writeFileSync(
        path.join(nodeProj, 'fnode.yml'),
        [
          'name: noleak-node',
          'features:',
          '  runtime:',
          '    type: bun',
          '  app: true',
          '  cli: false',
          'targets:',
          '  npm:',
          '    enabled: true',
          '    type: npm',
          '    version: 0.0.1',
          '    dryRun: true',
          '    params:',
          '      name: "@demo/noleak-node"',
          '  dock:',
          '    enabled: true',
          '    type: docker',
          '    dryRun: true',
          '    params:',
          '      name: noleak-dock',
          '      template: docker',
          '  warp:',
          '    enabled: true',
          '    type: rust-warp',
          '    dryRun: true',
          '    params:',
          '      name: noleak-warp',
          '      entry: app/esm',
          '  atom:',
          '    enabled: true',
          '    type: atom',
          '    version: 0.0.0',
          '    dryRun: true',
          '    params:',
          '      name: "@demo/noleak-atom"',
          '',
        ].join('\n'),
        'utf8'
      );

      const atomServer = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch() {
          return Response.json({ publish: true });
        },
      });
      try {
        const nodeDeployRes = await runCliAsync(FNODE_CLI, ['deploy'], nodeProj, {
          ATOM_URL: `http://127.0.0.1:${atomServer.port}`,
          ATOM_TOKEN: 'fake-atom-token',
        });
        expect(nodeDeployRes.status).toBe(0);
        expect(nodeDeployRes.stdout).toMatch(/Dry run: @demo\/noleak-atom 0\.0\.1 .*archive of [1-9]\d* bytes/);
      } finally {
        atomServer.stop(true);
      }

      const nodeWs = path.join(nodeProj, WORKSPACE, 'bun');
      expect(fs.existsSync(path.join(nodeWs, WORKSPACE_MARKER))).toBe(true);

      // npm / bun pm pack tarball
      const nodePackDir = path.join(root, 'pack-node');
      fs.mkdirSync(nodePackDir, { recursive: true });
      const packNodeRes = spawnSync('bun', ['pm', 'pack', '--destination', nodePackDir], { cwd: nodeWs, encoding: 'utf8' });
      expect(packNodeRes.status).toBe(0);
      const nodeTgz = path.join(nodePackDir, fs.readdirSync(nodePackDir).find((f) => f.endsWith('.tgz')));
      const nodeTarFiles = listArchivePaths(nodeTgz);
      expect(nodeTarFiles.length).toBeGreaterThan(0);
      expect(nodeTarFiles).toContain('package/package.json');
      expect(nodeTarFiles.some((p) => p.includes(WORKSPACE_MARKER))).toBe(false);

      // atom's own pack() tarball
      const packedAtom = await atomPack({ projectDir: nodeWs, name: '@demo/noleak-atom', version: '0.0.1' });
      try {
        const atomTarFiles = listArchivePaths(packedAtom.file);
        expect(atomTarFiles.length).toBeGreaterThan(0);
        expect(atomTarFiles).toContain('package/package.json');
        expect(atomTarFiles.some((p) => p.includes(WORKSPACE_MARKER))).toBe(false);
      } finally {
        fs.rmSync(packedAtom.dir, { recursive: true, force: true });
      }

      // docker staged output
      const dockerFiles = walkFilesRel(path.join(nodeWs, '.out', 'noleak-dock'));
      expect(dockerFiles.length).toBeGreaterThan(0);
      expect(dockerFiles).toContain('Dockerfile');
      expect(dockerFiles.some((f) => f.includes(WORKSPACE_MARKER))).toBe(false);

      // rust-warp staged output
      const warpFiles = walkFilesRel(path.join(nodeWs, '.out', 'noleak-warp'));
      expect(warpFiles.length).toBeGreaterThan(0);
      expect(warpFiles).toContain('Cargo.toml');
      expect(warpFiles.some((f) => f.includes(WORKSPACE_MARKER))).toBe(false);

      // 2. Bun flow: real build + bun pm pack
      const flowProj = path.join(root, 'noleak-flow');
      fs.mkdirSync(path.join(flowProj, 'fnet'), { recursive: true });
      fs.writeFileSync(path.join(flowProj, 'fnet', 'flows.yaml'), SIMPLE_FLOW, 'utf8');
      fs.writeFileSync(path.join(flowProj, 'fnet.yml'), 'name: noleak-flow\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: false\n', 'utf8');
      expect(runCli(FNET_CLI, ['build', '--mode', 'file'], flowProj).status).toBe(0);
      const flowWs = path.join(flowProj, WORKSPACE, 'bun');
      fs.mkdirSync(path.join(flowWs, 'dist', 'default', 'esm'), { recursive: true });
      fs.writeFileSync(path.join(flowWs, 'dist', 'default', 'esm', 'index.js'), 'export default () => ({});\n', 'utf8');
      const flowPackDir = path.join(root, 'pack-flow');
      fs.mkdirSync(flowPackDir, { recursive: true });
      const packFlowRes = spawnSync('bun', ['pm', 'pack', '--destination', flowPackDir], { cwd: flowWs, encoding: 'utf8' });
      expect(packFlowRes.status).toBe(0);
      const flowTgz = path.join(flowPackDir, fs.readdirSync(flowPackDir).find((f) => f.endsWith('.tgz')));
      const flowTarFiles = listArchivePaths(flowTgz);
      expect(flowTarFiles.length).toBeGreaterThan(0);
      expect(flowTarFiles).toContain('package/package.json');
      expect(flowTarFiles.some((p) => p.includes(WORKSPACE_MARKER))).toBe(false);

      // 3. Rust node: ONE fixture with BOTH crates and binary targets (real CLI dry-run deploy)
      expect(isBlockedSecretName(WORKSPACE_MARKER)).toBe(true);
      const rustProj = path.join(root, 'noleak-rust');
      fs.mkdirSync(path.join(rustProj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(rustProj, 'src', 'index.rs'), NODE_RS, 'utf8');
      fs.writeFileSync(
        path.join(rustProj, 'fnode.yml'),
        [
          'name: noleak-rust',
          'description: No-leak marker test crate',
          'license: MIT',
          'features:',
          '  runtime:',
          '    type: rust',
          '  app: false',
          '  cli: true',
          'targets:',
          '  cr:',
          '    enabled: true',
          '    type: crates',
          '    dryRun: true',
          '    params:',
          '      name: noleak-rust-crate',
          '  bin:',
          '    enabled: true',
          '    type: binary',
          '    dryRun: true',
          '    params:',
          '      name: noleak-rust-bin',
          '      profile: debug',
          '',
        ].join('\n'),
        'utf8'
      );
      const rustDeployRes = runCli(FNODE_CLI, ['deploy'], rustProj);
      expect(rustDeployRes.status).toBe(0);
      const rustWs = path.join(rustProj, WORKSPACE, 'rust');
      expect(fs.existsSync(path.join(rustWs, WORKSPACE_MARKER))).toBe(true);

      // crates staged dir + .crate archive
      const crateDir = path.join(rustWs, '.out', 'noleak-rust-crate');
      const crateFiles = walkFilesRel(crateDir);
      expect(crateFiles.length).toBeGreaterThan(0);
      expect(crateFiles).toContain('Cargo.toml');
      expect(crateFiles).toContain('src/lib.rs');
      expect(crateFiles).toContain('src/core/mod.rs');
      expect(crateFiles).toContain('noleak-rust-crate-0.1.0.crate');
      expect(crateFiles.some((f) => f.includes(WORKSPACE_MARKER))).toBe(false);
      const crateTarFiles = listArchivePaths(path.join(crateDir, 'noleak-rust-crate-0.1.0.crate'));
      expect(crateTarFiles.length).toBeGreaterThan(0);
      expect(crateTarFiles.some((f) => f.includes(WORKSPACE_MARKER))).toBe(false);

      // binary staged dir + release archive
      const binDir = path.join(rustWs, '.out', 'noleak-rust-bin-binary');
      const binFiles = walkFilesRel(binDir);
      expect(binFiles.length).toBeGreaterThan(0);
      expect(binFiles).toContain('checksums.txt');
      expect(binFiles).toContain('manifest.json');
      const binArchiveName = binFiles.find((f) => f.endsWith('.tar.gz') || f.endsWith('.zip'));
      expect(binArchiveName).toBeTruthy();
      expect(binFiles.some((f) => f.includes(WORKSPACE_MARKER))).toBe(false);
      const binArchiveFiles = listArchivePaths(path.join(binDir, binArchiveName));
      expect(binArchiveFiles.length).toBeGreaterThan(0);
      expect(binArchiveFiles.some((f) => f.includes(WORKSPACE_MARKER))).toBe(false);
    });
  }, 180_000);

  test('named workspaces (--fworkspace, features.workspace per-tag), symlinked child refusal, listWorkspaces, not-built-yet errors, and in-workspace marker dispatch', () => {
    withTempDir('fnet-3c2-named-', (root) => {
      // 1. features.workspace default + per-tag + --fworkspace override + listWorkspaces
      const proj = path.join(root, 'named');
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'src', 'index.js'), NODE_JS, 'utf8');
      fs.writeFileSync(path.join(proj, 'src', 'index.rs'), NODE_RS, 'utf8');
      fs.writeFileSync(
        path.join(proj, 'fnode.yml'),
        [
          'name: named-demo',
          'features:',
          '  runtime:',
          '    type: bun',
          '  workspace: bun-main',
          '  app: false',
          '  cli: true',
          't::rust::features:',
          '  runtime:',
          '    type: rust',
          '  workspace: rust-a',
          't::rust-b::features:',
          '  runtime:',
          '    type: rust',
          '  workspace: rust-b',
          '',
        ].join('\n'),
        'utf8'
      );

      expect(runCli(FNODE_CLI, ['build', '--mode', 'file'], proj).status).toBe(0);
      expect(readWorkspaceMarker(path.join(proj, WORKSPACE, 'bun-main')).marker).toMatchObject({ name: 'bun-main', runtime: 'bun' });

      // Invalid --fworkspace names fail loudly
      for (const bad of ['Bad', 'con', 'a/b', 'a.']) {
        const rBad = runCli(FNODE_CLI, ['build', '--mode', 'file', '--fworkspace', bad], proj);
        expect(rBad.status).not.toBe(0);
        expect(rBad.stderr + rBad.stdout).toMatch(/Invalid --fworkspace/);
      }

      // Two named Rust workspaces coexist without touching each other
      expect(runCli(FNODE_CLI, ['build', '--mode', 'file', '--ftag', 'rust'], proj).status).toBe(0);
      expect(runCli(FNODE_CLI, ['build', '--mode', 'file', '--ftag', 'rust', '--ftag', 'rust-b'], proj).status).toBe(0);
      expect(runCli(FNODE_CLI, ['build', '--mode', 'file', '--fworkspace', 'custom-bun'], proj).status).toBe(0);
      expect(listWorkspaces(proj).map((w) => `${w.name}:${w.runtime}`)).toEqual([
        'bun-main:bun',
        'custom-bun:bun',
        'rust-a:rust',
        'rust-b:rust',
      ]);

      // Symlinked .workspace/<name> is refused on build and invalid in readWorkspaceMarker
      if (process.platform !== 'win32') {
        const extTarget = path.join(root, 'ext-ws');
        fs.mkdirSync(extTarget, { recursive: true });
        const symChild = path.join(proj, WORKSPACE, 'sym-child');
        fs.symlinkSync(extTarget, symChild);
        expect(readWorkspaceMarker(symChild).status).toBe('invalid');
        expect(readWorkspaceMarker(symChild).reason).toContain('must not be a symlink');
        const rSym = runCli(FNODE_CLI, ['build', '--mode', 'file', '--fworkspace', 'sym-child'], proj);
        expect(rSym.status).not.toBe(0);
        expect(rSym.stderr + rSym.stdout).toContain('Refusing to use symlinked workspace folder');
        fs.unlinkSync(symChild);
      }

      // Not built yet errors name the missing workspace (no guessed runtime!) and list existing workspaces
      for (const cmdArgs of [
        ['cli', '--fworkspace', 'missing-ws'],
        ['bun', '--fworkspace', 'missing-ws', '-e', '1'],
        ['cargo', '--fworkspace', 'missing-ws', '--version'],
        ['cli:compile', '--fworkspace', 'missing-ws'],
        ['cli:install', '--fworkspace', 'missing-ws'],
        ['install', '--fworkspace', 'missing-ws', '--yes'],
      ]) {
        const rMiss = runCli(FNODE_CLI, cmdArgs, proj);
        expect(rMiss.status).not.toBe(0);
        const msg = rMiss.stderr + rMiss.stdout;
        expect(msg).toContain('Workspace "missing-ws" is not built yet.');
        expect(msg).not.toContain('Workspace "missing-ws" (bun)');
        expect(msg).toContain("Run 'fnode build --fworkspace missing-ws' first.");
        expect(msg).toContain('Existing workspaces:');
        expect(msg).toContain('rust-a (rust)');
      }

      // Standing inside .workspace/rust-a without flags:
      const rustADir = path.join(proj, WORKSPACE, 'rust-a');
      // (a) Non-build command runs THAT workspace (rust-a, never bun-main!)
      const rPwd = runCli(FNODE_CLI, ['bun', '-e', 'console.log(process.cwd())'], rustADir);
      expect(rPwd.status).toBe(0);
      expect(fs.realpathSync(rPwd.stdout.trim())).toBe(fs.realpathSync(rustADir));

      // (b) Build command without flags STOPS without inventing an --ftag and without touching rust-a
      const beforeA = Object.fromEntries(walkFilesRel(rustADir).map((r) => [r, fs.readFileSync(path.join(rustADir, r), 'utf8')]));
      const rBareBuild = runCli(FNODE_CLI, ['build', '--mode', 'file'], rustADir);
      expect(rBareBuild.status).not.toBe(0);
      const bareMsg = rBareBuild.stderr + rBareBuild.stdout;
      expect(bareMsg).toContain('Inside workspace "rust-a" (rust)');
      expect(bareMsg).toContain('bun-main');
      expect(bareMsg).not.toContain('--ftag rust');
      expect(bareMsg).toContain('Re-run with the --ftag it was built with');
      const afterA = Object.fromEntries(walkFilesRel(rustADir).map((r) => [r, fs.readFileSync(path.join(rustADir, r), 'utf8')]));
      expect(afterA).toEqual(beforeA);

      // (c) Build command with explicit --ftag rust succeeds inside .workspace/rust-a
      expect(runCli(FNODE_CLI, ['build', '--mode', 'file', '--ftag', 'rust'], rustADir).status).toBe(0);

      // (d) Flow play --no-build with unbuilt --fworkspace stops with not-built-yet (no guessed runtime)
      const flowProj = path.join(root, 'flow-miss');
      fs.mkdirSync(path.join(flowProj, 'fnet'), { recursive: true });
      fs.writeFileSync(path.join(flowProj, 'fnet.yml'), 'name: flow-miss\nfeatures:\n  runtime:\n    type: bun\n', 'utf8');
      fs.writeFileSync(path.join(flowProj, 'fnet', 'flows.yaml'), SIMPLE_FLOW, 'utf8');
      const rPlay = runCli(FNET_CLI, ['play', '--no-build', '--fworkspace', 'nope'], flowProj);
      expect(rPlay.status).not.toBe(0);
      expect(rPlay.stderr + rPlay.stdout).toContain('Workspace "nope" is not built yet.');
    });
  }, 120_000);

  test('Commit 2b regressions: no invented --ftag, runtime ownership, user flags repeated, and --fworkspace next to --ftag', () => {
    withTempDir('fnet-3c2b-', (root) => {
      const proj = path.join(root, 'own');
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'src', 'index.js'), NODE_JS, 'utf8');
      fs.writeFileSync(path.join(proj, 'src', 'index.rs'), NODE_RS, 'utf8');
      fs.writeFileSync(
        path.join(proj, 'fnode.yml'),
        [
          'name: own-demo',
          'features:',
          '  runtime:',
          '    type: bun',
          '  app: false',
          '  cli: true',
          't::r::features:',
          '  runtime:',
          '    type: rust',
          't::alt::features:',
          '  runtime:',
          '    type: rust',
          '  workspace: rust-alt',
          't::bad::features:',
          '  workspace: rust',
          '',
        ].join('\n'),
        'utf8'
      );

      // 1. Build rust-alt with tag `alt` (NOT `rust`) and snapshot every file
      expect(runCli(FNODE_CLI, ['build', '--mode', 'file', '--ftag', 'alt'], proj).status).toBe(0);
      const altDir = path.join(proj, WORKSPACE, 'rust-alt');
      const snap = (d) => Object.fromEntries(walkFilesRel(d).sort().map((r) => [r, fs.readFileSync(path.join(d, r), 'utf8')]));
      const snapBefore = snap(altDir);

      // Fault 1: bare fnode build inside rust-alt does NOT invent --ftag rust and leaves rust-alt intact
      const rBare = runCli(FNODE_CLI, ['build', '--mode', 'file'], altDir);
      expect(rBare.status).not.toBe(0);
      expect(rBare.stderr + rBare.stdout).not.toContain('--ftag rust');
      expect(rBare.stderr + rBare.stdout).toContain('rust-alt');
      expect(snap(altDir)).toEqual(snapBefore);

      // Fault 2a: build --fworkspace rust-alt without --ftag refuses to overwrite rust with bun (files intact)
      const rOverwrite = runCli(FNODE_CLI, ['build', '--mode', 'file', '--fworkspace', 'rust-alt'], proj);
      expect(rOverwrite.status).not.toBe(0);
      expect(rOverwrite.stderr + rOverwrite.stdout).toContain('Refusing to overwrite rust workspace "rust-alt"');
      expect(snap(altDir)).toEqual(snapBefore);

      // Fault 2b: reserved name `rust` on a Bun project fails even when folder does not exist yet
      const rReserved = runCli(FNODE_CLI, ['build', '--mode', 'file', '--fworkspace', 'rust'], proj);
      expect(rReserved.status).not.toBe(0);
      expect(rReserved.stderr + rReserved.stdout).toContain('belongs to the rust runtime, not bun');
      expect(fs.existsSync(path.join(proj, WORKSPACE, 'rust'))).toBe(false);

      // Fault 2c: features.workspace: rust on a Bun project fails
      const rFeatReserved = runCli(FNODE_CLI, ['build', '--mode', 'file', '--ftag', 'bad'], proj);
      expect(rFeatReserved.status).not.toBe(0);
      expect(rFeatReserved.stderr + rFeatReserved.stdout).toContain('features.workspace belongs to the rust runtime, not bun');

      // Fault 2d: run command with --fworkspace rust-alt and no --ftag reads runtime `rust` from marker
      const rRunMarker = runCli(FNODE_CLI, ['bun', '--fworkspace', 'rust-alt', '-e', 'console.log(require("./package.json").flownet.runtime)'], proj);
      expect(rRunMarker.status).toBe(0);
      expect(rRunMarker.stdout.trim()).toBe('rust');

      // Fault 2e: run command with --fworkspace rust-alt and explicit --ftag selecting bun refuses
      const rRunMismatch = runCli(FNODE_CLI, ['bun', '--fworkspace', 'rust-alt', '--ftag', 'bad', '-e', '1'], proj);
      expect(rRunMismatch.status).not.toBe(0);

      // Fault 3: not-built-yet repeats user's own --ftag and --fworkspace without guessing runtime
      const rNotBuiltTag = runCli(FNODE_CLI, ['cli', '--ftag', 'r'], proj);
      expect(rNotBuiltTag.status).not.toBe(0);
      expect(rNotBuiltTag.stderr + rNotBuiltTag.stdout).toContain("Workspace \"rust\" is not built yet. Run 'fnode build --ftag r' first.");

      // Fault 4: --fworkspace next to --ftag in both orders and with =
      expect(runCli(FNODE_CLI, ['build', '--mode', 'file', '--ftag', 'alt', '--fworkspace', 'ws-one'], proj).status).toBe(0);
      expect(runCli(FNODE_CLI, ['build', '--mode', 'file', '--fworkspace=ws-two', '--ftag', 'alt'], proj).status).toBe(0);
      expect(readWorkspaceMarker(path.join(proj, WORKSPACE, 'ws-one')).marker).toMatchObject({ name: 'ws-one', runtime: 'rust' });
      expect(readWorkspaceMarker(path.join(proj, WORKSPACE, 'ws-two')).marker).toMatchObject({ name: 'ws-two', runtime: 'rust' });
    });
  }, 120_000);

  test('Commit 3: cleans legacy flat 1.72.0 layout, keeps .bin/ and user files, is concurrent-safe, handles symlinks, and protects valid markers', async () => {
    const seedFlat = (wsDir) => {
      const files = {
        'package.json': '{"name":"old"}',
        'Cargo.toml': '[package]\nname="old"\n',
        'Cargo.lock': '# lock\n',
        'bun.lock': '# lock\n',
        'tsconfig.json': '{}',
        'build.js': '// old\n',
        'README.md': '# old\n',
        '.gitignore': 'node_modules\n',
        'fnode.yml': 'name: old\n',
        '.npmrc': '//registry.npmjs.org/:_authToken=dummy\n',
        [WORKSPACE_MARKER]: JSON.stringify({ version: 1, name: 'bun', kind: 'fnode', runtime: 'bun', projectRoot: '..' }),
        'src/index.js': 'old',
        'dist/index.js': 'old',
        'types/index.d.ts': 'old',
        'node_modules/pkg/index.js': 'old',
        'target/debug/old': 'old-binary-bytes',
        '.cache/entry.json': '{}',
        '.dev/tmp': 'old',
        '.out/pkg/a': 'old',
        '.package/pkg/a': 'old',
        'fnet/targets.yaml': 'old',
        '.bin/my-local-bin': 'KEEP-ME-BIN',
        'notes.txt': 'KEEP-ME-USER',
      };
      for (const [rel, content] of Object.entries(files)) {
        const full = path.join(wsDir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
      }
    };

    // 1. Flat 1.72.0 project: cleans flat entries, keeps .bin/ and user file, silent on second build
    const root1 = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-3c3-flat-')));
    try {
      const proj = path.join(root1, 'proj');
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'src', 'index.js'), NODE_JS, 'utf8');
      fs.writeFileSync(path.join(proj, 'fnode.yml'), 'name: flat-demo\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: false\n', 'utf8');
      const ws = path.join(proj, WORKSPACE);
      seedFlat(ws);

      const r1 = runCli(FNODE_CLI, ['build', '--mode', 'file'], proj);
      expect(r1.status).toBe(0);
      const out1 = r1.stdout + r1.stderr;
      expect(out1).toMatch(/Cleaned old flat \.workspace\/ layout \(removed \d+ entries\)\./);
      expect(out1).not.toContain('freed ');
      expect(out1).toContain('Kept .workspace/.bin/');
      expect(out1).toContain('Left unrecognized entries in .workspace/ untouched: notes.txt.');
      expect(fs.readFileSync(path.join(ws, '.bin', 'my-local-bin'), 'utf8')).toBe('KEEP-ME-BIN');
      expect(fs.readFileSync(path.join(ws, 'notes.txt'), 'utf8')).toBe('KEEP-ME-USER');
      for (const flat of ['package.json', 'Cargo.toml', 'target', '.cache', '.out', '.package', 'fnet', '.npmrc', WORKSPACE_MARKER]) {
        expect(fs.existsSync(path.join(ws, flat))).toBe(false);
      }
      expect(readWorkspaceMarker(path.join(ws, 'bun')).status).toBe('valid');

      // Second nested build is completely silent about cleanup
      const r2 = runCli(FNODE_CLI, ['build', '--mode', 'file'], proj);
      expect(r2.status).toBe(0);
      expect(r2.stdout + r2.stderr).not.toContain('Cleaned old flat');

      // Simulated 1.72.0 build afterwards + new CLI again recovers cleanly
      seedFlat(ws);
      const r3 = runCli(FNODE_CLI, ['build', '--mode', 'file'], proj);
      expect(r3.status).toBe(0);
      expect(fs.readFileSync(path.join(ws, '.bin', 'my-local-bin'), 'utf8')).toBe('KEEP-ME-BIN');
      expect(fs.readFileSync(path.join(ws, 'notes.txt'), 'utf8')).toBe('KEEP-ME-USER');
      expect(fs.existsSync(path.join(ws, 'package.json'))).toBe(false);
      expect(readWorkspaceMarker(path.join(ws, 'bun')).status).toBe('valid');

      // Leftover .old-<pid>-<seq>-<name> trash entries are cleaned on the next build
      const leftover = path.join(ws, '.old-999999-0-package.json');
      fs.writeFileSync(leftover, '{"stale":true}', 'utf8');
      const rLeftover = runCli(FNODE_CLI, ['build', '--mode', 'file'], proj);
      expect(rLeftover.status).toBe(0);
      expect(fs.existsSync(leftover)).toBe(false);
      expect(rLeftover.stdout + rLeftover.stderr).toContain('Cleaned old flat .workspace/ layout (removed 1 entries).');

      // Valid workspace named `app` (which is also in FLAT_WORKSPACE_ENTRIES) is NEVER deleted
      expect(runCli(FNODE_CLI, ['build', '--mode', 'file', '--fworkspace', 'app'], proj).status).toBe(0);
      fs.writeFileSync(path.join(ws, 'package.json'), '{"flat":true}', 'utf8');
      cleanFlatWorkspace(proj, { targetName: 'bun', info: () => {}, warn: () => {} });
      expect(fs.existsSync(path.join(ws, 'package.json'))).toBe(false);
      expect(readWorkspaceMarker(path.join(ws, 'app')).status).toBe('valid');
    } finally {
      fs.rmSync(root1, { recursive: true, force: true });
    }

    // 2. Two first builds at once (concurrent bun + rust on the same flat 1.72.0 .workspace/)
    const root2 = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-3c3-race-')));
    try {
      const proj = path.join(root2, 'race');
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'src', 'index.js'), NODE_JS, 'utf8');
      fs.writeFileSync(path.join(proj, 'src', 'index.rs'), NODE_RS, 'utf8');
      fs.writeFileSync(
        path.join(proj, 'fnode.yml'),
        'name: race-demo\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: false\nt::r::features:\n  runtime:\n    type: rust\n  app: false\n  cli: false\n',
        'utf8'
      );
      const ws = path.join(proj, WORKSPACE);
      seedFlat(ws);
      const [rb, rr] = await Promise.all([
        runCliAsync(FNODE_CLI, ['build', '--mode', 'file'], proj),
        runCliAsync(FNODE_CLI, ['build', '--mode', 'file', '--ftag', 'r'], proj),
      ]);
      expect(rb.status).toBe(0);
      expect(rr.status).toBe(0);
      expect(readWorkspaceMarker(path.join(ws, 'bun')).marker.runtime).toBe('bun');
      expect(readWorkspaceMarker(path.join(ws, 'rust')).marker.runtime).toBe('rust');
      expect(fs.existsSync(path.join(ws, 'package.json'))).toBe(false);
      expect(fs.existsSync(path.join(ws, 'target'))).toBe(false);
      expect(fs.readFileSync(path.join(ws, '.bin', 'my-local-bin'), 'utf8')).toBe('KEEP-ME-BIN');
      expect(fs.readFileSync(path.join(ws, 'notes.txt'), 'utf8')).toBe('KEEP-ME-USER');
    } finally {
      fs.rmSync(root2, { recursive: true, force: true });
    }

    // 3. Build that fails after prepareWorkspace + refused build (wrong runtime)
    const root3 = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-3c3-fail-')));
    try {
      const proj = path.join(root3, 'fail');
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.mkdirSync(path.join(proj, 'fnet'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'src', 'index.js'), NODE_JS, 'utf8');
      fs.writeFileSync(path.join(proj, 'fnode.yml'), 'name: fail-demo\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: false\n', 'utf8');
      fs.writeFileSync(path.join(proj, 'fnet', 'targets.yaml'), 'not valid: [yaml\n', 'utf8');
      const ws = path.join(proj, WORKSPACE);
      seedFlat(ws);

      // Refused build before prepareWorkspace (reserved name rust on Bun project) leaves flat files untouched
      const rRefused = runCli(FNODE_CLI, ['build', '--mode', 'file', '--fworkspace', 'rust'], proj);
      expect(rRefused.status).not.toBe(0);
      expect(fs.existsSync(path.join(ws, 'package.json'))).toBe(true);

      // Failing build that reaches prepareWorkspace cleans flat layout, leaves marker, keeps .bin/ and notes.txt
      const rFail = runCli(FNODE_CLI, ['build', '--mode', 'file'], proj);
      expect(rFail.status).not.toBe(0);
      expect(fs.readFileSync(path.join(ws, '.bin', 'my-local-bin'), 'utf8')).toBe('KEEP-ME-BIN');
      expect(fs.readFileSync(path.join(ws, 'notes.txt'), 'utf8')).toBe('KEEP-ME-USER');
    } finally {
      fs.rmSync(root3, { recursive: true, force: true });
    }

    // 4. .workspace as a symlink (POSIX): cleans inside target without removing symlink
    if (process.platform !== 'win32') {
      const root4 = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-3c3-sym-')));
      try {
        const proj = path.join(root4, 'sym-proj');
        const target = path.join(root4, 'external-ws');
        fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
        fs.mkdirSync(target, { recursive: true });
        fs.symlinkSync(target, path.join(proj, WORKSPACE));
        fs.writeFileSync(path.join(proj, 'src', 'index.js'), NODE_JS, 'utf8');
        fs.writeFileSync(path.join(proj, 'fnode.yml'), 'name: sym-flat\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: false\n', 'utf8');
        seedFlat(target);

        const rSym = runCli(FNODE_CLI, ['build', '--mode', 'file'], proj);
        expect(rSym.status).toBe(0);
        expect(fs.lstatSync(path.join(proj, WORKSPACE)).isSymbolicLink()).toBe(true);
        expect(fs.existsSync(path.join(target, 'package.json'))).toBe(false);
        expect(fs.readFileSync(path.join(target, '.bin', 'my-local-bin'), 'utf8')).toBe('KEEP-ME-BIN');
        expect(fs.readFileSync(path.join(target, 'notes.txt'), 'utf8')).toBe('KEEP-ME-USER');
        expect(readWorkspaceMarker(path.join(target, 'bun')).status).toBe('valid');
      } finally {
        fs.rmSync(root4, { recursive: true, force: true });
      }
    }

    // 5. Windows open-file busy folder: build succeeds, reports busy entry, and next build removes it
    if (process.platform === 'win32') {
      const root5 = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-3c3-busy-')));
      let holder;
      try {
        const proj = path.join(root5, 'busy-proj');
        fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
        fs.writeFileSync(path.join(proj, 'src', 'index.js'), NODE_JS, 'utf8');
        fs.writeFileSync(path.join(proj, 'fnode.yml'), 'name: busy-flat\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: false\n', 'utf8');
        const ws = path.join(proj, WORKSPACE);
        fs.mkdirSync(path.join(ws, 'target'), { recursive: true });
        const lockFile = path.join(ws, 'target', 'busy.lock');

        holder = spawn(
          process.execPath,
          ['-e', `const fs=require('node:fs'); const fd=fs.openSync(${JSON.stringify(lockFile)},'w'); fs.writeSync(fd,'locked'); console.log('OPEN'); setInterval(()=>{},1000);`],
          { cwd: path.join(ws, 'target'), stdio: ['ignore', 'pipe', 'inherit'] }
        );
        await new Promise((resolve, reject) => {
          let buf = '';
          const t = setTimeout(() => reject(new Error('holder did not open lock file')), 10_000);
          holder.stdout.on('data', (c) => {
            buf += c.toString();
            if (buf.includes('OPEN')) { clearTimeout(t); resolve(); }
          });
          holder.on('error', (err) => { clearTimeout(t); reject(err); });
        });

        const rBusy = runCli(FNODE_CLI, ['build', '--mode', 'file'], proj);
        expect(rBusy.status).toBe(0);
        const busyOut = rBusy.stdout + rBusy.stderr;
        expect(busyOut).toContain('busy or in use');
        expect(busyOut).toContain('target');
        expect(readWorkspaceMarker(path.join(ws, 'bun')).status).toBe('valid');

        holder.kill();
        await new Promise((resolve) => holder.on('close', resolve));
        holder = null;

        const rRetry = runCli(FNODE_CLI, ['build', '--mode', 'file'], proj);
        expect(rRetry.status).toBe(0);
        expect(fs.existsSync(path.join(ws, 'target'))).toBe(false);
        expect(fs.readdirSync(ws).some((n) => n.startsWith('.old-'))).toBe(false);
      } finally {
        if (holder) { try { holder.kill(); } catch {} }
        fs.rmSync(root5, { recursive: true, force: true });
      }
    }
  }, 120_000);

  test('in-workspace fnode cli runs the Rust workspace program, not Bun, when inside .workspace/rust', () => {
    withTempDir('fnet-3c2-dual-cli-', (root) => {
      const proj = path.join(root, 'dual-cli');
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'src', 'index.js'), 'export default async () => ({ from: "bun" });\n', 'utf8');
      fs.writeFileSync(
        path.join(proj, 'src', 'index.rs'),
        'use serde::{Deserialize, Serialize};\n#[derive(Deserialize)] pub struct Input {}\n#[derive(Serialize)] pub struct Output { pub from: String }\npub fn default(_: Input) -> Result<Output, Box<dyn std::error::Error>> { Ok(Output { from: "rust".into() }) }\n',
        'utf8'
      );
      fs.writeFileSync(
        path.join(proj, 'fnode.yml'),
        'name: dual-cli\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: true\nt::rust::features:\n  runtime:\n    type: rust\n  app: false\n  cli: true\n',
        'utf8'
      );

      expect(runCli(FNODE_CLI, ['build', '--mode', 'file'], proj).status).toBe(0);
      expect(runCli(FNODE_CLI, ['build', '--mode', 'file', '--ftag', 'rust'], proj).status).toBe(0);

      const rustWs = path.join(proj, WORKSPACE, 'rust');
      const rWhich = runCli(FNODE_CLI, ['bun', '-e', 'const p = require("./package.json"); console.log(p.flownet.runtime + ":" + p.scripts.cli)'], rustWs);
      expect(rWhich.status).toBe(0);
      expect(rWhich.stdout.trim()).toBe(`rust:./.bin/dual-cli${process.platform === 'win32' ? '.exe' : ''}`);
    });
  }, 60_000);

  test('local-registry.mjs prefers nested .workspace/bun over stale flat .workspace and prints packed paths', async () => {
    const { startLocalRegistry } = await import('../scripts/process-corpus/local-registry.mjs');
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-reg-pref-')));
    try {
      const makePkg = (base, nestedVer, flatVer) => {
        fs.mkdirSync(path.join(base, '.workspace', 'bun'), { recursive: true });
        fs.writeFileSync(path.join(base, '.workspace', 'package.json'), JSON.stringify({ name: 'x', version: flatVer }), 'utf8');
        fs.writeFileSync(path.join(base, '.workspace', 'bun', 'package.json'), JSON.stringify({ name: 'x', version: nestedVer }), 'utf8');
      };
      const et = path.join(root, 'et');
      const sf = path.join(root, 'sf');
      makePkg(et, '0.3.0', '0.1.0');
      makePkg(sf, '0.8.0', '0.1.0');
      const reg = await startLocalRegistry({ endTreeDir: et, shellFlowDir: sf });
      try {
        expect(reg.packedFrom.endTree).toBe(path.join(et, '.workspace', 'bun'));
        expect(reg.packedFrom.shellFlow).toBe(path.join(sf, '.workspace', 'bun'));
      } finally {
        await reg.close();
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('carries over .cache (and Cargo.lock on Rust) from old flat .workspace/, drops bun.lock, and never overwrites existing destination entries', () => {
    const msKey = new Bun.CryptoHasher('sha256').update(JSON.stringify(['npm-pick-versions', 'ms', 1])).digest('hex');
    const cachedMs = JSON.stringify({ versions: ['1.0.0'], patchRange: '^1.0.0', minorRange: '^1.0', majorRange: '^1' });

    // 1. Bun default workspace keeps cached ms (^1.0), drops bun.lock/bun.lockb (matching 1.72.0)
    const bunRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-flat-carry-bun-')));
    try {
      const proj = path.join(bunRoot, 'proj');
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'src', 'index.js'), "import ms from 'ms'; export default () => ms('1s');\n", 'utf8');
      fs.writeFileSync(path.join(proj, 'fnode.yml'), 'name: carry-bun\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: false\n', 'utf8');
      const ws = path.join(proj, WORKSPACE);
      fs.mkdirSync(path.join(ws, '.cache'), { recursive: true });
      fs.writeFileSync(path.join(ws, '.cache', `${msKey}.json`), cachedMs, 'utf8');
      fs.writeFileSync(path.join(ws, 'bun.lock'), '{"lockfileVersion":1,"old":true}\n', 'utf8');
      fs.writeFileSync(path.join(ws, 'bun.lockb'), 'OLD-LOCKB', 'utf8');
      fs.writeFileSync(path.join(ws, 'Cargo.lock'), '# wrong-runtime-lock\n', 'utf8');
      fs.writeFileSync(path.join(ws, 'package.json'), '{"name":"old"}\n', 'utf8');
      fs.mkdirSync(path.join(ws, '.bin'), { recursive: true });
      fs.writeFileSync(path.join(ws, '.bin', 'keep-bin'), 'BIN', 'utf8');

      const r = runCli(FNODE_CLI, ['build', '--mode', 'file'], proj);
      expect(r.status).toBe(0);
      const out = r.stdout + r.stderr;
      expect(out).toContain('Carried over from old flat .workspace/ to .workspace/bun/: .cache.');
      const pkg = JSON.parse(fs.readFileSync(path.join(ws, 'bun', 'package.json'), 'utf8'));
      expect(pkg.dependencies?.ms).toBe('^1.0');
      expect(fs.existsSync(path.join(ws, 'bun', 'bun.lock'))).toBe(false);
      expect(fs.existsSync(path.join(ws, 'bun', 'bun.lockb'))).toBe(false);
      expect(fs.existsSync(path.join(ws, 'bun', 'Cargo.lock'))).toBe(false);
      expect(fs.existsSync(path.join(ws, 'Cargo.lock'))).toBe(false);
      expect(fs.existsSync(path.join(ws, '.cache'))).toBe(false);
      expect(fs.readFileSync(path.join(ws, '.bin', 'keep-bin'), 'utf8')).toBe('BIN');

      // Existing bun.lock in .workspace/bun/ is dropped on rebuild so patch releases inside the range arrive.
      fs.writeFileSync(path.join(ws, 'bun', 'bun.lock'), '{"lockfileVersion":1,"stalePatch":"2.1.0"}\n', 'utf8');
      fs.writeFileSync(path.join(ws, 'bun', 'bun.lockb'), 'STALE-LOCKB', 'utf8');
      const r2 = runCli(FNODE_CLI, ['build', '--mode', 'file'], proj);
      expect(r2.status).toBe(0);
      expect(fs.existsSync(path.join(ws, 'bun', 'bun.lock'))).toBe(false);
      expect(fs.existsSync(path.join(ws, 'bun', 'bun.lockb'))).toBe(false);
      expect(JSON.parse(fs.readFileSync(path.join(ws, 'bun', 'package.json'), 'utf8')).dependencies?.ms).toBe('^1.0');
    } finally {
      fs.rmSync(bunRoot, { recursive: true, force: true });
    }

    // 2. Rust default workspace keeps .cache and Cargo.lock (not bun.lock)
    const rustRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-flat-carry-rust-')));
    try {
      const proj = path.join(rustRoot, 'proj');
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'src', 'index.rs'), NODE_RS, 'utf8');
      fs.writeFileSync(path.join(proj, 'fnode.yml'), 'name: carry-rust\nfeatures:\n  runtime:\n    type: rust\n  app: false\n  cli: false\n', 'utf8');
      const ws = path.join(proj, WORKSPACE);
      fs.mkdirSync(path.join(ws, '.cache'), { recursive: true });
      fs.writeFileSync(path.join(ws, '.cache', `${msKey}.json`), cachedMs, 'utf8');
      fs.writeFileSync(path.join(ws, 'Cargo.lock'), '# kept-rust-lock\n', 'utf8');
      fs.writeFileSync(path.join(ws, 'bun.lock'), '# wrong-runtime-lock\n', 'utf8');
      fs.writeFileSync(path.join(ws, 'Cargo.toml'), '[package]\nname="old"\n', 'utf8');

      const r = runCli(FNODE_CLI, ['build', '--mode', 'file'], proj);
      expect(r.status).toBe(0);
      const out = r.stdout + r.stderr;
      expect(out).toContain('Carried over from old flat .workspace/ to .workspace/rust/: .cache, Cargo.lock.');
      expect(fs.readFileSync(path.join(ws, 'rust', 'Cargo.lock'), 'utf8')).toBe('# kept-rust-lock\n');
      expect(fs.readFileSync(path.join(ws, 'rust', '.cache', `${msKey}.json`), 'utf8')).toBe(cachedMs);
      expect(fs.existsSync(path.join(ws, 'rust', 'bun.lock'))).toBe(false);
    } finally {
      fs.rmSync(rustRoot, { recursive: true, force: true });
    }

    // 3. Named workspace receives carry-over, and existing destination entries are never overwritten
    const namedRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-flat-carry-named-')));
    try {
      const proj = path.join(namedRoot, 'proj');
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'src', 'index.js'), "import ms from 'ms'; export default () => ms('1s');\n", 'utf8');
      fs.writeFileSync(path.join(proj, 'fnode.yml'), 'name: carry-named\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: false\n', 'utf8');
      const ws = path.join(proj, WORKSPACE);
      fs.mkdirSync(path.join(ws, '.cache'), { recursive: true });
      fs.writeFileSync(path.join(ws, '.cache', `${msKey}.json`), cachedMs, 'utf8');
      fs.writeFileSync(path.join(ws, 'bun.lock'), '{"from":"flat"}\n', 'utf8');

      const rNamed = runCli(FNODE_CLI, ['build', '--mode', 'file', '--fworkspace', 'custom'], proj);
      expect(rNamed.status).toBe(0);
      expect(JSON.parse(fs.readFileSync(path.join(ws, 'custom', 'package.json'), 'utf8')).dependencies?.ms).toBe('^1.0');
      expect(fs.existsSync(path.join(ws, 'custom', 'bun.lock'))).toBe(false);

      // Now seed flat again with different .cache; existing custom/.cache MUST win
      fs.mkdirSync(path.join(ws, '.cache'), { recursive: true });
      fs.writeFileSync(path.join(ws, '.cache', `${msKey}.json`), JSON.stringify({ versions: ['9.9.9'], minorRange: '^9.9' }), 'utf8');
      const res = cleanFlatWorkspace(proj, { targetName: 'custom', runtime: 'bun', info: () => {}, warn: () => {} });
      expect(res.carriedOver).toEqual([]);
      expect(JSON.parse(fs.readFileSync(path.join(ws, 'custom', '.cache', `${msKey}.json`), 'utf8')).minorRange).toBe('^1.0');
      expect(fs.existsSync(path.join(ws, '.cache'))).toBe(false);
    } finally {
      fs.rmSync(namedRoot, { recursive: true, force: true });
    }
  }, 60_000);
});
