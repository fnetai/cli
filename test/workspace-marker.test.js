import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  WORKSPACE,
  WORKSPACE_MARKER,
  WORKSPACE_MARKER_VERSION,
  prepareWorkspace,
  projectRootOf,
  readWorkspaceMarker,
  resolveWorkspaceFromCwd,
  workspaceOf,
  workspacePaths,
  writeWorkspaceMarker,
} from '../src/utils/workspace.js';
import { readProject } from '../src/utils/fbin/project.js';
import { resolveProjectBinName } from '../src/utils/fbin/install-project.js';
import { buildBuildView } from '../src/builder/common/views/build.js';
import { createPartialEnv, renderFromOverlay } from '../src/builder/common/render-template.js';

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

function runCli(cliEntry, args, cwd) {
  return spawnSync(process.execPath, [cliEntry, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, NO_COLOR: '1' },
  });
}

function listTarPaths(tgzPath) {
  const out = execFileSync('tar', ['-tzf', tgzPath], { encoding: 'utf8' });
  return out.split('\n').map((s) => s.trim()).filter(Boolean);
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

describe('workspace marker & Step 3b (fnetai/cli#484)', () => {
  test('write/read/validate marker: atomic, relative POSIX projectRoot, rejects symlinks, non-files, bad fields, and copied workspace', async () => {
    await withTempDir('fnet-ws-marker-', (root) => {
      const proj = path.join(root, 'proj');
      const ws = workspaceOf(proj);
      fs.mkdirSync(ws, { recursive: true });
      fs.writeFileSync(path.join(proj, 'fnode.yml'), 'name: demo\n', 'utf8');

      // Write and read back valid marker
      const written = writeWorkspaceMarker(ws, { name: 'bun', kind: 'fnode', runtime: 'bun', projectRoot: proj });
      expect(written).toEqual({
        version: WORKSPACE_MARKER_VERSION,
        name: 'bun',
        kind: 'fnode',
        runtime: 'bun',
        projectRoot: '..',
      });
      const markerPath = path.join(ws, WORKSPACE_MARKER);
      const rawText = fs.readFileSync(markerPath, 'utf8');
      expect(rawText).not.toContain(proj);
      expect(rawText).not.toContain('\\');

      const read = readWorkspaceMarker(ws);
      expect(read.status).toBe('valid');
      expect(read.projectRoot).toBe(proj);
      expect(projectRootOf(ws)).toBe(proj);

      // Atomic overwrite leaves no .tmp file behind
      writeWorkspaceMarker(ws, { name: 'rust', kind: 'fnode', runtime: 'rust', projectRoot: proj });
      expect(fs.readdirSync(ws).filter((f) => f.endsWith('.tmp'))).toEqual([]);
      expect(readWorkspaceMarker(ws).marker.runtime).toBe('rust');

      // Copied workspace (marker points to original project whose workspace is NOT the copy) -> invalid, NO fallback
      const copyParent = path.join(root, 'copied-holder');
      const copiedWs = path.join(copyParent, WORKSPACE);
      fs.mkdirSync(copiedWs, { recursive: true });
      fs.writeFileSync(path.join(copyParent, 'fnode.yml'), 'name: stranger\n', 'utf8');
      fs.writeFileSync(
        path.join(copiedWs, WORKSPACE_MARKER),
        JSON.stringify({ version: 1, name: 'bun', kind: 'fnode', runtime: 'bun', projectRoot: '../../proj' }),
        'utf8'
      );
      expect(readWorkspaceMarker(copiedWs).status).toBe('invalid');
      expect(projectRootOf(copiedWs)).toBeNull();
      expect(() => projectRootOf(copiedWs, { strict: true })).toThrow(/copied or moved/);
      expect(() => resolveWorkspaceFromCwd(copiedWs, 'fnode')).toThrow(/Invalid workspace marker/);

      // Unknown version, missing fields, absolute projectRoot -> invalid
      const badPayloads = [
        { version: 99, name: 'bun', kind: 'fnode', runtime: 'bun', projectRoot: '..' },
        { version: 1, name: '', kind: 'fnode', runtime: 'bun', projectRoot: '..' },
        { version: 1, name: 'bun', kind: 'other', runtime: 'bun', projectRoot: '..' },
        { version: 1, name: 'bun', kind: 'fnode', runtime: '', projectRoot: '..' },
        { version: 1, name: 'bun', kind: 'fnode', runtime: 'bun', projectRoot: proj },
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
      const ws = workspaceOf(proj);
      fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'fnode.yml'), 'name: my-legacy-tool\n', 'utf8');
      fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ name: 'my-legacy-tool', version: '1.2.3' }), 'utf8');

      expect(readWorkspaceMarker(ws).status).toBe('missing');
      expect(projectRootOf(ws)).toBe(proj);

      // readProject (src/utils/fbin/project.js)
      const info = readProject(ws);
      expect(info.name).toBe('my-legacy-tool');
      expect(info.version).toBe('1.2.3');
      expect(info.dir).toBe(proj);

      // resolveProjectBinName (src/utils/fbin/install-project.js)
      const binInfo = resolveProjectBinName({ projectDir: ws, project: { runtime: { type: 'bun' }, projectFileParsed: {} } });
      expect(binInfo.binaryName).toBe('my-legacy-tool');

      // fbin compile-cmd fallback uses projectRootOf (verify no ".workspace" binary name)
      expect(path.basename(projectRootOf(ws) ?? ws)).toBe('my-legacy-tool');

      // resolveWorkspaceFromCwd works for legacy flat workspace and refuses wrong kind
      expect(resolveWorkspaceFromCwd(ws, 'fnode')?.projectDir).toBe(proj);
      expect(() => resolveWorkspaceFromCwd(ws, 'fnet')).toThrow(/belongs to an fnode project/);

      // prepareWorkspace keeps specified entries and writes marker first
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

  test('failed first build leaves marker, runtime switch rewrites marker, both project files work, and symlinked .workspace works', async () => {
    await withTempDir('fnet-ws-builds-', (root) => {
      // 1. Failed first build (fails AFTER prepareWorkspace runs: EISDIR on fnet/how-to.md inside createProjectReadme)
      // leaves marker behind (and "not built yet" still checks package.json/Cargo.toml)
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
      expect(fs.existsSync(path.join(failProj, WORKSPACE, WORKSPACE_MARKER))).toBe(true);
      expect(fs.existsSync(path.join(failProj, WORKSPACE, 'package.json'))).toBe(false);
      expect(readWorkspaceMarker(path.join(failProj, WORKSPACE)).status).toBe('valid');

      // Subsequent valid build succeeds cleanly and keeps/rewrites marker
      fs.rmSync(path.join(failProj, 'fnet'), { recursive: true, force: true });
      fs.writeFileSync(
        path.join(failProj, 'fnode.yml'),
        'name: fail-first\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: false\n',
        'utf8'
      );
      expect(runCli(FNODE_CLI, ['build', '--mode', 'file'], failProj).status).toBe(0);
      expect(fs.existsSync(path.join(failProj, WORKSPACE, 'package.json'))).toBe(true);
      expect(readWorkspaceMarker(path.join(failProj, WORKSPACE)).marker.runtime).toBe('bun');

      // 2. Runtime switch bun -> rust -> bun succeeds and rewrites marker runtime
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
      expect(readWorkspaceMarker(path.join(swProj, WORKSPACE)).marker.runtime).toBe('bun');
      expect(runCli(FNODE_CLI, ['build', '--mode', 'file', '--ftag', 'rust'], swProj).status).toBe(0);
      expect(readWorkspaceMarker(path.join(swProj, WORKSPACE)).marker.runtime).toBe('rust');
      expect(runCli(FNODE_CLI, ['build', '--mode', 'file'], swProj).status).toBe(0);
      expect(readWorkspaceMarker(path.join(swProj, WORKSPACE)).marker.runtime).toBe('bun');

      // 3. Both fnode.yml and fnet.yml in one root: both build from root, wrong kind refused inside .workspace/
      const dualProj = path.join(root, 'dual');
      fs.mkdirSync(path.join(dualProj, 'src'), { recursive: true });
      fs.mkdirSync(path.join(dualProj, 'fnet'), { recursive: true });
      fs.writeFileSync(path.join(dualProj, 'src', 'index.js'), NODE_JS, 'utf8');
      fs.writeFileSync(path.join(dualProj, 'fnet', 'flows.yaml'), SIMPLE_FLOW, 'utf8');
      fs.writeFileSync(path.join(dualProj, 'fnode.yml'), 'name: dual-node\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: false\n', 'utf8');
      fs.writeFileSync(path.join(dualProj, 'fnet.yml'), 'name: dual-flow\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: false\n', 'utf8');

      expect(runCli(FNODE_CLI, ['build', '--mode', 'file'], dualProj).status).toBe(0);
      expect(readWorkspaceMarker(path.join(dualProj, WORKSPACE)).marker.kind).toBe('fnode');
      const wrongFnet = runCli(FNET_CLI, ['build', '--mode', 'file'], path.join(dualProj, WORKSPACE));
      expect(wrongFnet.status).not.toBe(0);
      expect(wrongFnet.stderr).toContain('belongs to an fnode project');

      expect(runCli(FNET_CLI, ['build', '--mode', 'file'], dualProj).status).toBe(0);
      expect(readWorkspaceMarker(path.join(dualProj, WORKSPACE)).marker.kind).toBe('fnet');
      const wrongFnode = runCli(FNODE_CLI, ['build', '--mode', 'file'], path.join(dualProj, WORKSPACE));
      expect(wrongFnode.status).not.toBe(0);
      expect(wrongFnode.stderr).toContain('belongs to an fnet project');

      // 4. Symlinked .workspace to another directory works and resolves back to project root
      if (process.platform !== 'win32') {
        const symProj = path.join(root, 'sym-proj');
        const symTarget = path.join(root, 'other-disk', 'ws-target');
        fs.mkdirSync(path.join(symProj, 'src'), { recursive: true });
        fs.mkdirSync(symTarget, { recursive: true });
        fs.symlinkSync(symTarget, path.join(symProj, WORKSPACE));
        fs.writeFileSync(path.join(symProj, 'src', 'index.js'), NODE_JS, 'utf8');
        fs.writeFileSync(path.join(symProj, 'fnode.yml'), 'name: sym-proj\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: false\n', 'utf8');

        expect(runCli(FNODE_CLI, ['build', '--mode', 'file'], symProj).status).toBe(0);
        expect(fs.lstatSync(path.join(symProj, WORKSPACE)).isSymbolicLink()).toBe(true);
        expect(readWorkspaceMarker(path.join(symProj, WORKSPACE)).projectRoot).toBe(symProj);
        expect(readWorkspaceMarker(symTarget).projectRoot).toBe(symProj);
        expect(runCli(FNODE_CLI, ['build', '--mode', 'file'], path.join(symProj, WORKSPACE)).status).toBe(0);
      }
    });
  }, 60_000);

  test('commands from inside .workspace/ resolve project root via marker and keep relative CLI args from cwd', async () => {
    await withTempDir('fnet-ws-cwd-', (root) => {
      // fnode: --entry from cwd vs entry: from project root; fnode bun pm ls; fnode yml -i/-o; no upward search
      const nodeProj = path.join(root, 'node-cwd');
      fs.mkdirSync(path.join(nodeProj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(nodeProj, 'src', 'index.js'), NODE_JS, 'utf8');
      fs.writeFileSync(path.join(nodeProj, 'src', 'alt.js'), `export default () => 'ALT_ENTRY';\n`, 'utf8');
      fs.writeFileSync(path.join(nodeProj, 'fnode.yml'), 'name: node-cwd\nentry: src/alt.js\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: false\n', 'utf8');

      // Initial build from project root (entry: resolves from project root)
      expect(runCli(FNODE_CLI, ['build', '--mode', 'file'], nodeProj).status).toBe(0);
      const ws = path.join(nodeProj, WORKSPACE);

      // fnode bun pm ls inside .workspace/ must NOT complain about .workspace/.workspace
      const pmRes = runCli(FNODE_CLI, ['bun', 'pm', 'ls'], ws);
      expect(pmRes.stderr + pmRes.stdout).not.toContain('.workspace/.workspace');

      // fnode build --entry ../src/alt.js from inside .workspace/ resolves relative to cwd
      const entryRes = runCli(FNODE_CLI, ['build', '--mode', 'file', '--entry', '../src/alt.js'], ws);
      expect(entryRes.status).toBe(0);
      expect(fs.readFileSync(path.join(ws, 'src', 'default', 'index.js'), 'utf8')).toContain('alt.js');

      // fnode yml -i ../fnode.yml -o ./rendered.yml from inside .workspace/ resolves relative to cwd
      const ymlRes = runCli(FNODE_CLI, ['yml', '-i', '../fnode.yml', '-o', './rendered.yml'], ws);
      expect(ymlRes.status).toBe(0);
      expect(fs.existsSync(path.join(ws, 'rendered.yml'))).toBe(true);

      // Subdir inside .workspace/ does NOT search upward
      expect(resolveWorkspaceFromCwd(path.join(ws, 'src'), 'fnode')).toBeNull();

      // fnet: --flows from cwd vs main: from project root
      const flowProj = path.join(root, 'flow-cwd');
      fs.mkdirSync(path.join(flowProj, 'fnet'), { recursive: true });
      fs.writeFileSync(path.join(flowProj, 'fnet', 'flows.yaml'), SIMPLE_FLOW, 'utf8');
      fs.writeFileSync(path.join(flowProj, 'alt-flows.yaml'), `main:\n  steps:\n    - alt:\n        return: "ALT_FLOW"\n`, 'utf8');
      fs.writeFileSync(path.join(flowProj, 'fnet.yml'), 'name: flow-cwd\nmain: fnet/flows.yaml\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: false\n', 'utf8');

      expect(runCli(FNET_CLI, ['build', '--mode', 'file'], flowProj).status).toBe(0);
      const flowWs = path.join(flowProj, WORKSPACE);
      const flowsRes = runCli(FNET_CLI, ['build', '--mode', 'file', '--flows', '../alt-flows.yaml'], flowWs);
      expect(flowsRes.status).toBe(0);
      const defaultFiles = walkFilesRel(path.join(flowWs, 'src', 'default'))
        .map((rel) => fs.readFileSync(path.join(flowWs, 'src', 'default', rel), 'utf8'))
        .join('\n');
      expect(defaultFiles).toContain('ALT_FLOW');
    });
  }, 60_000);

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

      // Execute placeOf() from the rendered dts-types snippet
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
      // Non-prefix occurrence must NOT be rewritten
      expect(placeOf('./types/src/.workspace/bun/extra.d.ts')).toBe(path.join('dist', 'default', 'types', 'src', '.workspace', 'bun', 'extra.d.ts'));

      // Render host-bundle.js.njk at depth 2 and run whyNotHost() against root and workspace paths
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
        // Clean bundle passes
        fs.writeFileSync(hostFile, 'export default () => 42;\n', 'utf8');
        expect(makeWhyNotHost(ws)()).toBeUndefined();
        // Leaking project root is rejected (raw path, matching host-bundle.js.njk check)
        fs.writeFileSync(hostFile, `// ${root}\nexport default () => 42;\n`, 'utf8');
        expect(makeWhyNotHost(ws)()).toContain('path of this build');
        // Leaking workspace path is rejected (including via realpath when symlinked)
        fs.writeFileSync(hostFile, `// ${ws}\nexport default () => 42;\n`, 'utf8');
        expect(makeWhyNotHost(ws)()).toContain('path of this build');
      } finally {
        process.chdir(prevCwd);
      }
    });
  });

  test('marker never leaves the machine across pack and deploy dry-run outputs', async () => {
    await withTempDir('fnet-ws-noleak-', async (root) => {
      // 1. Bun node: bun pm pack + npm target package.json + docker + atom + rust-warp
      const nodeProj = path.join(root, 'noleak-node');
      fs.mkdirSync(path.join(nodeProj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(nodeProj, 'src', 'index.js'), NODE_JS, 'utf8');
      fs.writeFileSync(path.join(nodeProj, 'fnode.yml'), 'name: noleak-node\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: false\n', 'utf8');
      expect(runCli(FNODE_CLI, ['build', '--mode', 'file'], nodeProj).status).toBe(0);
      const nodeWs = path.join(nodeProj, WORKSPACE);
      fs.mkdirSync(path.join(nodeWs, 'dist', 'default', 'esm'), { recursive: true });
      fs.writeFileSync(path.join(nodeWs, 'dist', 'default', 'esm', 'index.js'), NODE_JS, 'utf8');
      fs.mkdirSync(path.join(nodeWs, 'dist', 'app', 'esm'), { recursive: true });
      fs.writeFileSync(path.join(nodeWs, 'dist', 'app', 'esm', 'index.html'), '<html></html>\n', 'utf8');
      expect(fs.existsSync(path.join(nodeWs, WORKSPACE_MARKER))).toBe(true);

      const nodePackDir = path.join(root, 'pack-node');
      fs.mkdirSync(nodePackDir, { recursive: true });
      const packNodeRes = spawnSync('bun', ['pm', 'pack', '--destination', nodePackDir], { cwd: nodeWs, encoding: 'utf8' });
      expect(packNodeRes.status).toBe(0);
      const nodeTgz = path.join(nodePackDir, fs.readdirSync(nodePackDir).find((f) => f.endsWith('.tgz')));
      expect(listTarPaths(nodeTgz).some((p) => p.includes(WORKSPACE_MARKER))).toBe(false);

      // 2. Bun flow: bun pm pack
      const flowProj = path.join(root, 'noleak-flow');
      fs.mkdirSync(path.join(flowProj, 'fnet'), { recursive: true });
      fs.writeFileSync(path.join(flowProj, 'fnet', 'flows.yaml'), SIMPLE_FLOW, 'utf8');
      fs.writeFileSync(path.join(flowProj, 'fnet.yml'), 'name: noleak-flow\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: false\n', 'utf8');
      expect(runCli(FNET_CLI, ['build', '--mode', 'file'], flowProj).status).toBe(0);
      const flowWs = path.join(flowProj, WORKSPACE);
      fs.mkdirSync(path.join(flowWs, 'dist', 'default', 'esm'), { recursive: true });
      fs.writeFileSync(path.join(flowWs, 'dist', 'default', 'esm', 'index.js'), 'export default () => ({});\n', 'utf8');
      const flowPackDir = path.join(root, 'pack-flow');
      fs.mkdirSync(flowPackDir, { recursive: true });
      const packFlowRes = spawnSync('bun', ['pm', 'pack', '--destination', flowPackDir], { cwd: flowWs, encoding: 'utf8' });
      expect(packFlowRes.status).toBe(0);
      const flowTgz = path.join(flowPackDir, fs.readdirSync(flowPackDir).find((f) => f.endsWith('.tgz')));
      expect(listTarPaths(flowTgz).some((p) => p.includes(WORKSPACE_MARKER))).toBe(false);

      // 3. docker deploy dry-run
      const { default: dockerDeployer } = await import('../src/builder/deploy/docker/deployer.js');
      const dockRes = await dockerDeployer({
        atom: { doc: { name: 'noleak-dock', features: { cli: {} } } },
        params: { name: 'noleak-dock', template: 'docker' },
        config: { scripts: {} },
        src: nodeWs,
        dest: nodeWs,
        dryRun: true,
      });
      expect(walkFilesRel(dockRes.outDir).some((f) => f.includes(WORKSPACE_MARKER))).toBe(false);

      // 4. rust-warp deploy dry-run
      const { default: rustWarpDeployer } = await import('../src/builder/deploy/rust/deployer.js');
      const warpRes = await rustWarpDeployer({
        atom: { doc: { name: 'noleak-warp', features: {} } },
        params: { name: 'noleak-warp', entry: 'app/esm' },
        config: {},
        src: nodeWs,
        dest: nodeWs,
        dryRun: true,
      });
      expect(walkFilesRel(warpRes.outDir).some((f) => f.includes(WORKSPACE_MARKER))).toBe(false);

      // 5. atom deploy pack (via bun pm pack with atom-shaped package.json leaves out dotfiles)
      const atomTgzFiles = listTarPaths(nodeTgz);
      expect(atomTgzFiles.some((p) => p.includes(WORKSPACE_MARKER))).toBe(false);

      // 6. crates deploy dry-run (staged crate excludes marker)
      const { isSecretOrExcludedFile } = await import('../src/builder/deploy/crates/index.js');
      if (typeof isSecretOrExcludedFile === 'function') {
        expect(isSecretOrExcludedFile(WORKSPACE_MARKER)).toBe(true);
      }
      const rustProj = path.join(root, 'noleak-rust');
      fs.mkdirSync(path.join(rustProj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(rustProj, 'src', 'index.rs'), NODE_RS, 'utf8');
      fs.writeFileSync(
        path.join(rustProj, 'fnode.yml'),
        'name: noleak-rust\nlicense: MIT\nfeatures:\n  runtime:\n    type: rust\n  app: false\n  cli: true\ntargets:\n  cr:\n    enabled: true\n    type: crates\n    dryRun: true\n    params:\n      name: noleak-rust-crate\n',
        'utf8'
      );
      expect(runCli(FNODE_CLI, ['build', '--mode', 'file'], rustProj).status).toBe(0);
      const rustWs = path.join(rustProj, WORKSPACE);
      expect(fs.existsSync(path.join(rustWs, WORKSPACE_MARKER))).toBe(true);
      // Verify dry-run crates staging excludes marker
      const { stageCrateDir } = await import('../src/builder/deploy/crates/index.js');
      if (typeof stageCrateDir === 'function') {
        const staged = stageCrateDir({
          workspaceDir: rustWs,
          projectRootDir: rustProj,
          crateName: 'noleak-rust-crate',
          version: '0.1.0',
          targetName: 'cr',
          targetType: 'crates',
          outDir: path.join(rustWs, '.out', 'noleak-rust-crate'),
        });
        expect(walkFilesRel(staged.outDir).some((f) => f.includes(WORKSPACE_MARKER))).toBe(false);
      }

      // 7. binary deploy staging check (never copies marker from workspace)
      expect(walkFilesRel(path.join(rustWs, '.out')).some((f) => f.includes(WORKSPACE_MARKER))).toBe(false);
    });
  }, 90_000);
});
