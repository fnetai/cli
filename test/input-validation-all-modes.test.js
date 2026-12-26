import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  FNODE_ENTRY,
  mkTemp,
  runCmd,
  makeNodeFiles,
  exerciseAllModes,
} from './helpers/input-validation-all-modes.js';

describe('Group 3: input validation across all CLI modes (Bun, fnetai/cli#269, fnetai/cli#531)', () => {
  test('Bun validates & applies defaults across all modes when ON, and skips when validate_input: false', async () => {
    const tmpOn = mkTemp('fnet-g3-bun-on-', makeNodeFiles('bun'));
    const tmpOff = mkTemp('fnet-g3-bun-off-', makeNodeFiles('bun', { validateInput: false }));
    try {
      const b1 = await runCmd(process.execPath, [FNODE_ENTRY, 'build'], { cwd: tmpOn });
      expect(b1.status, b1.stderr).toBe(0);
      await exerciseAllModes({
        runtime: 'bun',
        binCmd: process.execPath,
        binArgs: [path.join(tmpOn, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js')],
        cwd: tmpOn,
        expectValidated: true,
      });

      const b2 = await runCmd(process.execPath, [FNODE_ENTRY, 'build'], { cwd: tmpOff });
      expect(b2.status, b2.stderr).toBe(0);
      await exerciseAllModes({
        runtime: 'bun',
        binCmd: process.execPath,
        binArgs: [path.join(tmpOff, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js')],
        cwd: tmpOff,
        expectValidated: false,
      });
    } finally {
      fs.rmSync(tmpOn, { recursive: true, force: true });
      fs.rmSync(tmpOff, { recursive: true, force: true });
    }
  }, 120_000);
});
