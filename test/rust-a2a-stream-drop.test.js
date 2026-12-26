import { afterAll } from 'bun:test';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';
import { defineA2aStreamDropTests } from './helpers/a2a-stream-drop.js';

const CARGO_TARGET = resolveTestCargoTargetDir('fnet-556-target-');

afterAll(() => {
  CARGO_TARGET.cleanup();
});

defineA2aStreamDropTests('rust', { getCargoTargetDir: () => CARGO_TARGET.dir });
