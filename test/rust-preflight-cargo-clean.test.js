import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { cleanLocalCargoCrates, snapshotCargoTarget } from '../scripts/preflight/lib.mjs';

describe('preflight Cargo target cleanup (Rust lane)', () => {
  test.skipIf(process.platform !== 'linux')(
    'Cargo 1.101+ real build, cleanup, and rebuild succeeds (Linux container layout)',
    () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-clean-real-'));
      try {
        const targetDir = path.join(root, 'target');
        const proj = path.join(root, 'local-proj');
        fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
        fs.writeFileSync(
          path.join(proj, 'Cargo.toml'),
          '[package]\nname = "preflight_clean_demo"\nversion = "0.1.0"\nedition = "2021"\n'
        );
        fs.writeFileSync(path.join(proj, 'src', 'main.rs'), 'fn main() {}\n');
        const before = snapshotCargoTarget(targetDir);
        const cargoEnv = { ...process.env, CARGO_TARGET_DIR: targetDir, CARGO_INCREMENTAL: '0' };
        const b1 = spawnSync(
          'cargo',
          ['build', '--manifest-path', path.join(proj, 'Cargo.toml'), '--quiet'],
          { env: cargoEnv, encoding: 'utf8', timeout: 120_000 }
        );
        expect(b1.status, b1.stderr).toBe(0);
        const binPath = path.join(targetDir, 'debug', 'preflight_clean_demo');
        expect(fs.existsSync(binPath)).toBe(true);

        const freed = cleanLocalCargoCrates(targetDir, before, {
          cargoHome: process.env.CARGO_HOME,
          rustupHome: process.env.RUSTUP_HOME,
          realHome: os.homedir(),
        });
        expect(freed).toBeGreaterThan(0);
        expect(fs.existsSync(binPath)).toBe(false);
        expect(fs.existsSync(path.join(targetDir, 'debug', 'build', 'preflight_clean_demo'))).toBe(false);

        const b2 = spawnSync(
          'cargo',
          ['build', '--manifest-path', path.join(proj, 'Cargo.toml'), '--quiet'],
          { env: cargoEnv, encoding: 'utf8', timeout: 120_000 }
        );
        expect(b2.status, b2.stderr).toBe(0);
        expect(fs.existsSync(binPath)).toBe(true);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    120_000
  );
});
