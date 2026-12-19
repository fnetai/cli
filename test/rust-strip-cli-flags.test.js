import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const TEST_TIMEOUT = 180_000;

describe('Bun–Rust twin: additionalProperties: false + --stdout-format json (#321)', () => {
  const tmpDirs = [];
  const cargoTarget = resolveTestCargoTargetDir('fnet-321-cargo-target-');

  function makeTempDir(prefix, files = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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
    cargoTarget.cleanup();
  });

  test(
    'both Bun and Rust nodes with additionalProperties: false pass --stdout-format json and reject unknown extra flags',
    () => {
      const schemaBlock = `input:
  type: object
  additionalProperties: false
  required: [name]
  properties:
    name: { type: string }
`;

      const bunDir = makeTempDir('fnet-321-twin-bun-', {
        'fnode.yml': `name: twin-strict-bun\nfeatures:\n  s::runtime.type: bun\n  app: false\n${schemaBlock}`,
        'src/index.js': 'export default async (args) => ({ name: args.name, keys: Object.keys(args).sort() });\n',
      });

      const rustDir = makeTempDir('fnet-321-twin-rust-', {
        'fnode.yml': `name: twin-strict-rust\nfeatures:\n  s::runtime.type: rust\n  s::runtime.validate_input: true\n  app: false\n${schemaBlock}`,
        'src/index.rs': `use serde_json::{json, Value};

pub fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    let obj = input.as_object().ok_or("expected object")?;
    let mut keys: Vec<&String> = obj.keys().collect();
    keys.sort();
    Ok(json!({ "name": obj.get("name"), "keys": keys }))
}
`,
      });

      const bunBuild = spawnSync(process.execPath, [FNODE_CLI, 'build', '--dev'], {
        cwd: bunDir,
        encoding: 'utf8',
        timeout: 120_000,
      });
      expect(bunBuild.status).toBe(0);

      const rustBuild = spawnSync(process.execPath, [FNODE_CLI, 'build', '--dev'], {
        cwd: rustDir,
        env: { ...process.env, CARGO_TARGET_DIR: cargoTarget.dir },
        encoding: 'utf8',
        timeout: 180_000,
      });
      expect(rustBuild.status).toBe(0);

      const bunCli = path.join(bunDir, '.workspace', 'dist', 'cli', 'esm', 'index.js');
      const rustBin = path.join(
        rustDir,
        '.workspace',
        '.bin',
        process.platform === 'win32' ? 'twin-strict-rust.exe' : 'twin-strict-rust'
      );

      const okArgs = ['--name', 'Ada', '--stdout-format', 'json', '--cli-mode', 'default'];
      const bunOk = spawnSync(process.execPath, [bunCli, ...okArgs], { encoding: 'utf8', timeout: 30_000 });
      const rustOk = spawnSync(rustBin, okArgs, { encoding: 'utf8', timeout: 30_000 });

      expect(bunOk.status).toBe(0);
      expect(rustOk.status).toBe(0);
      expect(JSON.parse(bunOk.stdout)).toEqual({ name: 'Ada', keys: ['name'] });
      expect(JSON.parse(rustOk.stdout)).toEqual(JSON.parse(bunOk.stdout));

      const badArgs = ['--name', 'Ada', '--extra', 'nope', '--stdout-format', 'json'];
      const bunBad = spawnSync(process.execPath, [bunCli, ...badArgs], { encoding: 'utf8', timeout: 30_000 });
      const rustBad = spawnSync(rustBin, badArgs, { encoding: 'utf8', timeout: 30_000 });

      expect(bunBad.status).toBe(1);
      expect(rustBad.status).toBe(1);
    },
    TEST_TIMEOUT
  );
});
