import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

describe('resolveTestCargoTargetDir (#357)', () => {
  const origEnv = process.env.FNET_TEST_CARGO_TARGET_DIR;
  const cleanupDirs = [];

  afterAll(() => {
    if (origEnv === undefined) {
      delete process.env.FNET_TEST_CARGO_TARGET_DIR;
    } else {
      process.env.FNET_TEST_CARGO_TARGET_DIR = origEnv;
    }
    for (const d of cleanupDirs) {
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch {}
    }
  });

  test('creates an isolated owned temp dir when FNET_TEST_CARGO_TARGET_DIR is unset and cleans it up', () => {
    delete process.env.FNET_TEST_CARGO_TARGET_DIR;
    const t = resolveTestCargoTargetDir('fnet-357-unit-iso-');
    expect(t.owned).toBe(true);
    expect(fs.existsSync(t.dir)).toBe(true);
    expect(path.basename(t.dir)).toStartWith('fnet-357-unit-iso-');
    t.cleanup();
    expect(fs.existsSync(t.dir)).toBe(false);
  });

  test('reuses FNET_TEST_CARGO_TARGET_DIR without deleting it on cleanup when set', () => {
    const sharedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-357-unit-shared-'));
    cleanupDirs.push(sharedRoot);
    const sharedDir = path.join(sharedRoot, 'cargo-cache');
    process.env.FNET_TEST_CARGO_TARGET_DIR = sharedDir;

    const a = resolveTestCargoTargetDir('fnet-357-a-');
    const b = resolveTestCargoTargetDir('fnet-357-b-');
    expect(a.owned).toBe(false);
    expect(b.owned).toBe(false);
    expect(a.dir).toBe(b.dir);
    expect(fs.existsSync(a.dir)).toBe(true);

    const sentinel = path.join(a.dir, 'sentinel.txt');
    fs.writeFileSync(sentinel, 'keep', 'utf8');
    a.cleanup();
    expect(fs.existsSync(sentinel)).toBe(true);
  });
});
