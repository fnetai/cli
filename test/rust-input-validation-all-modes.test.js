import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { parseRustcVersion, assertRustcMsrv } from '../src/builder/runtimes/rust/api/run-cargo-build.js';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';
import {
  FNODE_ENTRY,
  mkTemp,
  runCmd,
  startServer,
  stopServer,
  makeNodeFiles,
  exerciseAllModes,
} from './helpers/input-validation-all-modes.js';

const CARGO_TARGET = resolveTestCargoTargetDir('fnet-input-val-target-');

afterAll(() => {
  CARGO_TARGET.cleanup();
});

describe('Group 3: input validation across all CLI modes & Rust MSRV (Rust & parity, fnetai/cli#269, fnetai/cli#531)', () => {
  test('parseRustcVersion & assertRustcMsrv check 1.88.0 threshold and name both ways out', () => {
    expect(parseRustcVersion('rustc 1.87.0 (abc 2025-01-01)')).toEqual({ major: 1, minor: 87, patch: 0 });
    expect(parseRustcVersion('rustc 1.88.0 (def 2025-06-01)')).toEqual({ major: 1, minor: 88, patch: 0 });
    expect(parseRustcVersion('not rustc')).toBeNull();

    expect(() => assertRustcMsrv('rustc 1.87.0 (abc)', { validateInput: true })).toThrow(/1\.88\.0.*rustup update.*validate_input: false/s);
    expect(() => assertRustcMsrv('rustc 1.88.0 (abc)', { validateInput: true })).not.toThrow();
    expect(() => assertRustcMsrv('rustc 1.92.0 (abc)', { validateInput: true })).not.toThrow();
    expect(() => assertRustcMsrv('rustc 1.71.0 (abc)', { validateInput: false })).not.toThrow();
  });

  test('Rust validates & applies defaults across all modes by default, and skips when validate_input: false', async () => {
    const tmpOn = mkTemp('fnet-g3-rust-on-', makeNodeFiles('rust'));
    const tmpOff = mkTemp('fnet-g3-rust-off-', makeNodeFiles('rust', { validateInput: false }));
    const cargoEnv = { CARGO_TARGET_DIR: CARGO_TARGET.dir };
    try {
      const b1 = await runCmd(process.execPath, [FNODE_ENTRY, 'build'], { cwd: tmpOn, env: cargoEnv });
      expect(b1.status, b1.stderr).toBe(0);
      const binOn = path.join(tmpOn, '.workspace', 'rust', '.bin', process.platform === 'win32' ? 'val-modes.exe' : 'val-modes');
      await exerciseAllModes({
        runtime: 'rust',
        binCmd: binOn,
        binArgs: [],
        cwd: tmpOn,
        expectValidated: true,
      });

      const b2 = await runCmd(process.execPath, [FNODE_ENTRY, 'build'], { cwd: tmpOff, env: cargoEnv });
      expect(b2.status, b2.stderr).toBe(0);
      const binOff = path.join(tmpOff, '.workspace', 'rust', '.bin', process.platform === 'win32' ? 'val-modes.exe' : 'val-modes');
      await exerciseAllModes({
        runtime: 'rust',
        binCmd: binOff,
        binArgs: [],
        cwd: tmpOff,
        expectValidated: false,
      });
    } finally {
      fs.rmSync(tmpOn, { recursive: true, force: true });
      fs.rmSync(tmpOff, { recursive: true, force: true });
    }
  }, 240_000);

  test('Bun and Rust emit identical AJV validation error text for type, enum, and additionalProperties', async () => {
    const schemaYml = [
      'name: val-parity',
      'features:',
      '  s::runtime.type: __RT__',
      '__PROF__',
      '  cli:',
      '    enabled: true',
      '    http:',
      '      enabled: true',
      'input:',
      '  type: object',
      '  additionalProperties: false',
      '  properties:',
      '    count: { type: integer }',
      '    color: { type: string, enum: [red, blue] }',
    ].join('\n') + '\n';

    const bunDir = mkTemp('fnet-g3-eq-bun-', {
      'fnode.yml': schemaYml.replace('__RT__', 'bun').replace('__PROF__', ''),
      'src/index.js': 'export default async (x) => x;\n',
    });
    const rustDir = mkTemp('fnet-g3-eq-rust-', {
      'fnode.yml': schemaYml.replace('__RT__', 'rust').replace('__PROF__', '  s::runtime.profile: debug'),
      'src/index.rs': 'pub fn default(x: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> { Ok(x) }\n',
    });
    const cargoEnv = { CARGO_TARGET_DIR: CARGO_TARGET.dir };
    try {
      expect((await runCmd(process.execPath, [FNODE_ENTRY, 'build'], { cwd: bunDir })).status).toBe(0);
      expect((await runCmd(process.execPath, [FNODE_ENTRY, 'build'], { cwd: rustDir, env: cargoEnv })).status).toBe(0);

      let bunSrv;
      let rustSrv;
      try {
        bunSrv = await startServer(process.execPath, [path.join(bunDir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js'), '--cli-mode', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0'], { cwd: bunDir, portPattern: /port (\d+)/i });
        const rustBin = path.join(rustDir, '.workspace', 'rust', '.bin', process.platform === 'win32' ? 'val-parity.exe' : 'val-parity');
        rustSrv = await startServer(rustBin, ['--cli-mode', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0'], { cwd: rustDir, portPattern: /port (\d+)/i });
        for (const [label, payload] of [
          ['type', { count: 'not-an-int' }],
          ['enum', { color: 'green' }],
          ['additionalProperties', { extraField: 1 }],
        ]) {
          const [bRes, rRes] = await Promise.all([
            fetch(`http://127.0.0.1:${bunSrv.port}/val-parity`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }),
            fetch(`http://127.0.0.1:${rustSrv.port}/val-parity`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }),
          ]);
          expect(bRes.status).toBe(400);
          expect(rRes.status).toBe(400);
          const bErr = (await bRes.json()).error;
          const rErr = (await rRes.json()).error;
          expect(rErr, `error text parity for ${label}`).toBe(bErr);
        }
      } finally {
        if (bunSrv) await stopServer(bunSrv);
        if (rustSrv) await stopServer(rustSrv);
      }
    } finally {
      fs.rmSync(bunDir, { recursive: true, force: true });
      fs.rmSync(rustDir, { recursive: true, force: true });
    }
  }, 180_000);
});
