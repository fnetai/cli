import { describe, test, expect } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { cargoTargetDirOf, workspaceOf, writeWorkspaceMarker } from '../src/utils/workspace.js';

const CLI_ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(CLI_ROOT, 'src', 'fnode-cli', 'index.js');

const hash8Of = (p) => crypto.createHash('sha256').update(path.resolve(p)).digest('hex').slice(0, 8);

function withTempDir(prefix, fn) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

describe('cargoTargetDirOf (fnetai/cli#484)', () => {
  test('unit: unset, default rust verbatim, named <name>-<hash8>, and relative resolved from workspaceDir', () => {
    withTempDir('fnet-cargo-td-unit-', (root) => {
      const projA = path.join(root, 'proj-a');
      const projB = path.join(root, 'proj-b');
      const wsDefault = workspaceOf(projA, 'rust');
      const wsAltA = workspaceOf(projA, 'rust-alt');
      const wsAltB = workspaceOf(projB, 'rust-alt');
      fs.mkdirSync(wsDefault, { recursive: true });
      fs.mkdirSync(wsAltA, { recursive: true });
      fs.mkdirSync(wsAltB, { recursive: true });
      fs.writeFileSync(path.join(projA, 'fnode.yml'), 'name: a\n');
      fs.writeFileSync(path.join(projB, 'fnode.yml'), 'name: b\n');
      writeWorkspaceMarker(wsDefault, { name: 'rust', kind: 'fnode', runtime: 'rust', projectRoot: projA });
      writeWorkspaceMarker(wsAltA, { name: 'rust-alt', kind: 'fnode', runtime: 'rust', projectRoot: projA });
      writeWorkspaceMarker(wsAltB, { name: 'rust-alt', kind: 'fnode', runtime: 'rust', projectRoot: projB });

      // Unset / blank -> <ws>/target
      expect(cargoTargetDirOf({ workspaceDir: wsDefault, env: {} })).toBe(path.join(wsDefault, 'target'));
      expect(cargoTargetDirOf({ workspaceDir: wsAltA, env: { CARGO_TARGET_DIR: '   ' } })).toBe(path.join(wsAltA, 'target'));

      // Absolute CARGO_TARGET_DIR: default verbatim, named isolated with <name>-<hash8>
      const absBase = path.join(root, 'abs-target');
      expect(cargoTargetDirOf({ workspaceDir: wsDefault, env: { CARGO_TARGET_DIR: absBase } })).toBe(absBase);
      const altTargetA = cargoTargetDirOf({ workspaceDir: wsAltA, env: { CARGO_TARGET_DIR: absBase } });
      const altTargetB = cargoTargetDirOf({ workspaceDir: wsAltB, env: { CARGO_TARGET_DIR: absBase } });
      expect(altTargetA).toBe(path.join(absBase, `rust-alt-${hash8Of(wsAltA)}`));
      expect(altTargetB).toBe(path.join(absBase, `rust-alt-${hash8Of(wsAltB)}`));
      expect(altTargetA).not.toBe(altTargetB);

      // Relative CARGO_TARGET_DIR resolves from workspaceDir (NOT process.cwd())
      const relBaseDefault = path.resolve(wsDefault, '../shared-target');
      const relBaseAlt = path.resolve(wsAltA, '../shared-target');
      expect(cargoTargetDirOf({ workspaceDir: wsDefault, env: { CARGO_TARGET_DIR: '../shared-target' } })).toBe(relBaseDefault);
      expect(cargoTargetDirOf({ workspaceDir: wsAltA, env: { CARGO_TARGET_DIR: '../shared-target' } })).toBe(
        path.join(relBaseAlt, `rust-alt-${hash8Of(wsAltA)}`)
      );
    });
  });

  test('real builds isolate named --fworkspace rust-alt from default rust under relative CARGO_TARGET_DIR', async () => {
    await withTempDir('fnet-cargo-td-build-', (root) => {
      const proj = path.join(root, 'proj');
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(proj, 'src', 'index.rs'),
        'use serde_json::{json, Value};\npub fn default(_: Value) -> Result<Value, Box<dyn std::error::Error>> { Ok(json!({ "ok": true })) }\n',
        'utf8'
      );
      fs.writeFileSync(
        path.join(proj, 'fnode.yml'),
        'name: td-demo\nfeatures:\n  runtime:\n    type: rust\n    profile: debug\n  app: false\n  cli: true\n',
        'utf8'
      );

      const env = { ...process.env, NO_COLOR: '1', CARGO_TARGET_DIR: '../shared-cargo-target' };
      const rDef = spawnSync(process.execPath, [FNODE_CLI, 'build'], { cwd: proj, env, encoding: 'utf8', timeout: 240_000 });
      expect({ status: rDef.status, err: rDef.stderr }).toMatchObject({ status: 0 });

      const rAlt = spawnSync(process.execPath, [FNODE_CLI, 'build', '--fworkspace', 'rust-alt'], { cwd: proj, env, encoding: 'utf8', timeout: 240_000 });
      expect({ status: rAlt.status, err: rAlt.stderr }).toMatchObject({ status: 0 });

      const wsDef = workspaceOf(proj, 'rust');
      const wsAlt = workspaceOf(proj, 'rust-alt');
      const sharedBase = path.resolve(wsDef, '../shared-cargo-target');
      const altIsolated = path.join(sharedBase, `rust-alt-${hash8Of(wsAlt)}`);
      const exeExt = process.platform === 'win32' ? '.exe' : '';

      expect(fs.existsSync(path.join(sharedBase, 'debug', `td-demo${exeExt}`))).toBe(true);
      expect(fs.existsSync(path.join(altIsolated, 'debug', `td-demo${exeExt}`))).toBe(true);

      // 4c point 4: cli:dev and `fnode with` in named Rust workspace MUST see isolated CARGO_TARGET_DIR
      const envShow = spawnSync(
        process.execPath,
        [FNODE_CLI, 'bun', '--fworkspace', 'rust-alt', '-e', 'console.log(process.env.CARGO_TARGET_DIR)'],
        { cwd: proj, env, encoding: 'utf8', timeout: 60_000 }
      );
      expect(envShow.status).toBe(0);
      expect(envShow.stdout.trim()).toBe(altIsolated);

      const withShow = spawnSync(
        process.execPath,
        [FNODE_CLI, 'with', 'missing-cfg', process.execPath, '--fworkspace', 'rust-alt', '-e', 'console.log(process.env.CARGO_TARGET_DIR)'],
        { cwd: proj, env, encoding: 'utf8', timeout: 60_000 }
      );
      expect(withShow.status).toBe(0);
      expect(withShow.stdout.trim()).toBe(altIsolated);
    });
  }, 300_000);
});
