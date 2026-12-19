import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const TEST_TIMEOUT = 180_000;

describe('Bun–Rust twin parity: object JSON string flags and array flags (#272)', () => {
  const cargoTarget = resolveTestCargoTargetDir('fnet-272-twin-target-');
  const tmpDirs = cargoTarget.owned ? [cargoTarget.dir] : [];

  function makeTempDir(prefix, files = {}) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    tmpDirs.push(dir);
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }
    return dir;
  }

  afterAll(() => {
    for (const dir of tmpDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test(
    'Bun and Rust nodes agree across object JSON deep-merge, single/repeated/JSON/leading-space/number array flags, and invalid JSON object validation errors',
    () => {
      const schemaBlock = `input:
  type: object
  properties:
    opts:
      type: object
      properties:
        a: { type: number }
        b:
          type: object
          properties:
            c: { type: number }
            d: { type: number }
    tags:
      type: array
      items: { type: string }
    ns:
      type: array
      items: { type: number }
`;

      const bunDir = makeTempDir('fnet-272-twin-bun-', {
        'fnode.yml': `name: twin-obj-arr
features:
  s::runtime.type: bun
  app: false
${schemaBlock}`,
        'src/index.js': 'export default async (args) => args;\n',
      });

      const rustDir = makeTempDir('fnet-272-twin-rust-', {
        'fnode.yml': `name: twin-obj-arr
features:
  s::runtime.type: rust
  runtime:
    validate_input: true
    profile: dev
  app: false
${schemaBlock}`,
        'src/index.rs': `use serde_json::Value;

pub fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    Ok(input)
}
`,
      });

      const bunBuild = spawnSync(process.execPath, [FNODE_CLI, 'build', '--dev'], {
        cwd: bunDir,
        encoding: 'utf8',
        timeout: 120_000,
      });
      expect(bunBuild.status, bunBuild.stderr).toBe(0);
      const bunCli = path.join(bunDir, '.workspace', 'dist', 'cli', 'esm', 'index.js');

      const cargoEnv = { ...process.env, CARGO_TARGET_DIR: cargoTarget.dir };
      const rustGen = spawnSync(process.execPath, [FNODE_CLI, 'build', '--mode', 'file'], {
        cwd: rustDir,
        encoding: 'utf8',
        env: cargoEnv,
        timeout: 60_000,
      });
      expect(rustGen.status, rustGen.stderr).toBe(0);
      const cargoBuild = spawnSync('cargo', ['build', '--bin', 'twin-obj-arr'], {
        cwd: path.join(rustDir, '.workspace'),
        encoding: 'utf8',
        env: cargoEnv,
        timeout: 180_000,
      });
      expect(cargoBuild.status, cargoBuild.stderr).toBe(0);
      const ext = process.platform === 'win32' ? '.exe' : '';
      const rustBin = path.join(cargoTarget.dir, 'debug', `twin-obj-arr${ext}`);

      const runBun = (argv) =>
        spawnSync(process.execPath, [bunCli, ...argv, '--stdout-format', 'json'], {
          encoding: 'utf8',
          timeout: 15_000,
        });
      const runRust = (argv) =>
        spawnSync(rustBin, [...argv, '--stdout-format', 'json'], {
          encoding: 'utf8',
          timeout: 15_000,
        });

      const okCases = [
        {
          label: 'object JSON deep-merge over --json',
          argv: ['--json', '{"opts":{"b":{"d":2}}}', '--opts', '{"a":5,"b":{"c":1}}'],
          expected: { opts: { a: 5, b: { c: 1, d: 2 } } },
        },
        {
          label: 'standalone object JSON flag',
          argv: ['--opts', '{"a":5}'],
          expected: { opts: { a: 5 } },
        },
        {
          label: 'single-value array flag',
          argv: ['--tags', 'x'],
          expected: { tags: ['x'] },
        },
        {
          label: 'repeated + JSON array + digit string items',
          argv: ['--tags', 'a', '--tags', '["b","c"]', '--tags', '007'],
          expected: { tags: ['a', 'b', 'c', '007'] },
        },
        {
          label: 'leading space before [ stays literal string (no trim)',
          argv: ['--tags', ' ["a","b"]'],
          expected: { tags: [' ["a","b"]'] },
        },
        {
          label: 'number array repeated flags',
          argv: ['--ns', '1', '--ns', '2'],
          expected: { ns: [1, 2] },
        },
        {
          label: 'number array single float flag',
          argv: ['--ns', '1.5'],
          expected: { ns: [1.5] },
        },
      ];

      for (const tc of okCases) {
        const b = runBun(tc.argv);
        const r = runRust(tc.argv);
        expect(b.status, `bun ${tc.label}: ${b.stderr}`).toBe(0);
        expect(r.status, `rust ${tc.label}: ${r.stderr}`).toBe(0);
        expect(b.stderr, `bun ${tc.label} stderr`).toBe('');
        expect(r.stderr, `rust ${tc.label} stderr`).toBe('');
        const bParsed = JSON.parse(b.stdout);
        const rParsed = JSON.parse(r.stdout);
        expect(bParsed, `bun ${tc.label}`).toEqual(tc.expected);
        expect(rParsed, `rust ${tc.label}`).toEqual(tc.expected);
        expect(bParsed, `bun vs rust ${tc.label}`).toEqual(rParsed);
      }

      const invalidCases = [
        { label: 'invalid JSON object standalone', argv: ['--opts', '{not-json'] },
        { label: 'invalid JSON object over --json', argv: ['--json', '{"opts":{"a":1}}', '--opts', '{not-json'] },
      ];

      for (const tc of invalidCases) {
        const b = runBun(tc.argv);
        const r = runRust(tc.argv);
        for (const [rt, res] of [
          ['bun', b],
          ['rust', r],
        ]) {
          expect(res.status, `${rt} ${tc.label} exit`).toBe(1);
          expect(res.stdout, `${rt} ${tc.label} stdout empty`).toBe('');
          expect(res.stderr, `${rt} ${tc.label} stderr`).toContain('Validation Errors:');
          expect(res.stderr, `${rt} ${tc.label} path`).toContain('instancePath: /opts');
        }
      }
    },
    TEST_TIMEOUT
  );
});
