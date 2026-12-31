import { describe, test, expect } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cargoTargetDirOf, workspaceOf, writeWorkspaceMarker } from '../src/utils/workspace.js';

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
});
