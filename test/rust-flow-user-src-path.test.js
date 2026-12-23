import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { WORKSPACE } from '../src/utils/workspace.js';
import deployToCrates from '../src/builder/deploy/crates/index.js';
import deployToBinary from '../src/builder/deploy/binary/index.js';

const CLI_ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(CLI_ROOT, 'src', 'fnet-cli', 'index.js');

function withTempDir(prefix, fn) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

function runFnet(args, cwd) {
  return spawnSync(process.execPath, [FNET_CLI, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 240_000,
    env: { ...process.env, NO_COLOR: '1' },
  });
}

function listArchivePaths(archivePath) {
  const args = archivePath.toLowerCase().endsWith('.zip')
    ? ['-tf', archivePath]
    : ['-tzf', archivePath];
  return execFileSync('tar', args, { encoding: 'utf8' })
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function assertNoEscapingPathAttrs(crateRootDir) {
  const userSrcDir = path.join(crateRootDir, 'src', 'core', 'user_src');
  if (!fs.existsSync(userSrcDir)) return;
  const re = /#\[path\s*=\s*("(?:[^"\\]|\\.)*")\]/g;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.rs')) {
        const text = fs.readFileSync(full, 'utf8');
        let m;
        while ((m = re.exec(text)) !== null) {
          const target = JSON.parse(m[1]);
          expect(path.isAbsolute(target)).toBe(false);
          const resolved = path.resolve(path.dirname(full), target);
          const rel = path.relative(crateRootDir, resolved);
          expect(rel.startsWith('..')).toBe(false);
        }
      }
    }
  };
  walk(userSrcDir);
}

describe('Rust flow user_src uses #[path] (fnetai/cli#484)', () => {
  test('1. local build uses #[path] for include_str!("../assets/a.txt") without copying user .rs into user_src/', async () => {
    await withTempDir('fnet-rs-path-local-', (root) => {
      const proj = path.join(root, 'flow-asset');
      fs.mkdirSync(path.join(proj, 'fnet'), { recursive: true });
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.mkdirSync(path.join(proj, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'assets', 'a.txt'), 'EMBEDDED_HELLO_484', 'utf8');
      fs.writeFileSync(
        path.join(proj, 'src', 'asset_reader.rs'),
        'use serde_json::{json, Value};\npub fn default(_: Value) -> Result<Value, Box<dyn std::error::Error>> { Ok(json!({ "text": include_str!("../assets/a.txt").trim() })) }\n',
        'utf8'
      );
      fs.writeFileSync(
        path.join(proj, 'fnet', 'flows.yaml'),
        'main:\n  steps:\n    - read:\n        call: src:asset_reader\n        result: out\n    - done:\n        return: v::out\n',
        'utf8'
      );
      fs.writeFileSync(
        path.join(proj, 'fnet.yml'),
        'name: flow-asset\ndescription: Asset flow\nlicense: MIT\nfeatures:\n  runtime:\n    type: rust\n  app: false\n  cli: true\n',
        'utf8'
      );

      const buildRes = runFnet(['build'], proj);
      expect({ status: buildRes.status, err: buildRes.stderr }).toMatchObject({ status: 0 });

      const userSrcDir = path.join(proj, WORKSPACE, 'rust', 'src', 'user_src');
      expect(fs.existsSync(path.join(userSrcDir, 'asset_reader.rs'))).toBe(false);
      const modRs = fs.readFileSync(path.join(userSrcDir, 'mod.rs'), 'utf8');
      expect(modRs).toContain('#[path = "../../../../src/asset_reader.rs"]');
      expect(modRs).toContain('pub mod asset_reader;');

      const cliRes = runFnet(['cli'], proj);
      expect(cliRes.status).toBe(0);
      expect(cliRes.stdout).toContain('EMBEDDED_HELLO_484');
    });
  }, 240_000);

  test('2. crates deploy stages user_src inside crate with params.include and zero outside #[path]', async () => {
    await withTempDir('fnet-rs-path-crates-', async (root) => {
      const proj = path.join(root, 'flow-crate');
      fs.mkdirSync(path.join(proj, 'fnet'), { recursive: true });
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.mkdirSync(path.join(proj, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'assets', 'a.txt'), 'CRATE_ASSET_484', 'utf8');
      fs.writeFileSync(
        path.join(proj, 'src', 'asset_reader.rs'),
        'use serde_json::{json, Value};\npub fn default(_: Value) -> Result<Value, Box<dyn std::error::Error>> { Ok(json!({ "text": include_str!("../assets/a.txt").trim() })) }\n',
        'utf8'
      );
      fs.writeFileSync(
        path.join(proj, 'fnet', 'flows.yaml'),
        'main:\n  steps:\n    - read:\n        call: src:asset_reader\n        result: out\n    - done:\n        return: v::out\n',
        'utf8'
      );
      fs.writeFileSync(
        path.join(proj, 'fnet.yml'),
        'name: flow-crate\ndescription: Asset flow crate\nlicense: MIT\nfeatures:\n  runtime:\n    type: rust\n  app: false\n  cli: true\n',
        'utf8'
      );

      const buildRes = runFnet(['build'], proj);
      expect({ status: buildRes.status, err: buildRes.stderr }).toMatchObject({ status: 0 });

      const wsDir = path.join(proj, WORKSPACE, 'rust');
      await deployToCrates({
        atom: {
          id: 'flow-crate',
          doc: {
            name: 'flow-crate',
            description: 'Asset flow crate',
            license: 'MIT',
            features: { runtime: { type: 'rust' }, cli: { enabled: true } },
          },
        },
        target: {
          name: 'cr',
          type: 'crates',
          dryRun: true,
          params: {
            name: 'flow-crate-484',
            include: ['assets/a.txt'],
          },
        },
        projectDir: wsDir,
        context: { project: { projectDir: proj } },
      });

      const outDir = path.join(wsDir, '.out', 'flow-crate-484');
      expect(fs.existsSync(path.join(outDir, 'src', 'asset_reader.rs'))).toBe(true);
      expect(fs.existsSync(path.join(outDir, 'assets', 'a.txt'))).toBe(true);
      assertNoEscapingPathAttrs(outDir);

      const crateTar = listArchivePaths(path.join(outDir, 'flow-crate-484-0.1.0.crate'));
      expect(crateTar.some((p) => p.endsWith('src/asset_reader.rs'))).toBe(true);
      expect(crateTar.some((p) => p.endsWith('assets/a.txt'))).toBe(true);
    });
  }, 240_000);

  test('3. binary deploy copies include_str! asset safely inside crate and produces working binary', async () => {
    await withTempDir('fnet-rs-path-bin-', async (root) => {
      const proj = path.join(root, 'flow-bin');
      fs.mkdirSync(path.join(proj, 'fnet'), { recursive: true });
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.mkdirSync(path.join(proj, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'assets', 'a.txt'), 'BIN_ASSET_484', 'utf8');
      fs.writeFileSync(
        path.join(proj, 'src', 'asset_reader.rs'),
        'use serde_json::{json, Value};\npub fn default(_: Value) -> Result<Value, Box<dyn std::error::Error>> { Ok(json!({ "text": include_str!("../assets/a.txt").trim() })) }\n',
        'utf8'
      );
      fs.writeFileSync(
        path.join(proj, 'fnet', 'flows.yaml'),
        'main:\n  steps:\n    - read:\n        call: src:asset_reader\n        result: out\n    - done:\n        return: v::out\n',
        'utf8'
      );
      fs.writeFileSync(
        path.join(proj, 'fnet.yml'),
        'name: flow-bin\ndescription: Asset flow binary\nlicense: MIT\nfeatures:\n  runtime:\n    type: rust\n  app: false\n  cli: true\n',
        'utf8'
      );

      const buildRes = runFnet(['build'], proj);
      expect({ status: buildRes.status, err: buildRes.stderr }).toMatchObject({ status: 0 });

      const wsDir = path.join(proj, WORKSPACE, 'rust');
      await deployToBinary({
        atom: {
          id: 'flow-bin',
          doc: {
            name: 'flow-bin',
            description: 'Asset flow binary',
            license: 'MIT',
            features: { runtime: { type: 'rust' }, cli: { enabled: true } },
          },
        },
        target: {
          name: 'bin',
          type: 'binary',
          dryRun: true,
          params: {
            name: 'flow-bin-484',
            profile: 'debug',
          },
        },
        projectDir: wsDir,
      });

      const binOut = path.join(wsDir, '.out', 'flow-bin-484-binary');
      const archiveName = fs.readdirSync(binOut).find((f) => f.endsWith('.tar.gz') || f.endsWith('.zip'));
      expect(archiveName).toBeTruthy();

      const extractDir = path.join(root, 'extracted');
      fs.mkdirSync(extractDir, { recursive: true });
      execFileSync('tar', [archiveName.endsWith('.zip') ? '-xf' : '-xzf', path.join(binOut, archiveName), '-C', extractDir]);
      const exeName = process.platform === 'win32' ? 'flow-bin-484.exe' : 'flow-bin-484';
      const exePath = path.join(extractDir, exeName);
      expect(fs.existsSync(exePath)).toBe(true);
      const runOut = spawnSync(exePath, [], { encoding: 'utf8', timeout: 30_000 });
      expect(runOut.status).toBe(0);
      expect(runOut.stdout).toContain('BIN_ASSET_484');
    });
  }, 240_000);

  test('4. compile error in src/broken.rs names the user own file instead of .workspace/user_src', async () => {
    await withTempDir('fnet-rs-path-err-', (root) => {
      const proj = path.join(root, 'flow-broken');
      fs.mkdirSync(path.join(proj, 'fnet'), { recursive: true });
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(proj, 'src', 'broken.rs'),
        'use serde_json::Value;\npub fn default(_: Value) -> Result<Value, Box<dyn std::error::Error>> { let x: i32 = "not-an-int"; Ok(Value::from(x)) }\n',
        'utf8'
      );
      fs.writeFileSync(
        path.join(proj, 'fnet', 'flows.yaml'),
        'main:\n  steps:\n    - boom:\n        call: src:broken\n        result: out\n',
        'utf8'
      );
      fs.writeFileSync(
        path.join(proj, 'fnet.yml'),
        'name: flow-broken\nfeatures:\n  runtime:\n    type: rust\n  app: false\n  cli: false\n',
        'utf8'
      );

      const buildRes = runFnet(['build'], proj);
      expect(buildRes.status).not.toBe(0);
      const diag = `${buildRes.stderr}\n${buildRes.stdout}`.replaceAll('\\', '/');
      expect(diag).toContain('src/broken.rs');
      expect(diag).not.toContain('user_src/broken.rs');
    });
  }, 240_000);
});
