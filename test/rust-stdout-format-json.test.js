import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const TEST_TIMEOUT = 180_000;

describe('Bun–Rust twin parity: default mode --stdout-format json (#322)', () => {
  const cargoTarget = resolveTestCargoTargetDir('fnet-322-stdout-json-target-');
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
    'Bun and Rust nodes (sync + async) produce byte-identical 2-space pretty JSON under --stdout-format json (including top-level null)',
    () => {
      const bunDir = makeTempDir('fnet-322-bun-node-', {
        'fnode.yml': `name: fmt-node
features:
  s::runtime.type: bun
  app: false
`,
        'src/index.js': `export default async (input) => {
  switch (input?.kind) {
    case 'obj': return { a: 1, b: 'x', c: { d: [1, true, null] } };
    case 'empty_obj': return {};
    case 'empty_arr': return [];
    case 'arr': return [1, 'a', null, {}, []];
    case 'str': return 'hello';
    case 'num': return 42;
    case 'float': return -0.0;
    case 'bool': return false;
    case 'nil': return null;
    default: return { a: 1, b: 'x' };
  }
};
`,
      });

      const rustSyncDir = makeTempDir('fnet-322-rust-sync-', {
        'fnode.yml': `name: fmt-node-sync
features:
  s::runtime.type: rust
  runtime:
    profile: dev
  app: false
`,
        'src/index.rs': `use serde_json::{json, Value};

pub fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    let kind = input.get("kind").and_then(Value::as_str).unwrap_or("");
    let out = match kind {
        "obj" => json!({ "a": 1, "b": "x", "c": { "d": [1, true, null] } }),
        "empty_obj" => json!({}),
        "empty_arr" => json!([]),
        "arr" => json!([1, "a", null, {}, []]),
        "str" => json!("hello"),
        "num" => json!(42),
        "float" => json!(-0.0_f64),
        "bool" => json!(false),
        "nil" => Value::Null,
        _ => json!({ "a": 1, "b": "x" }),
    };
    Ok(out)
}
`,
      });

      const rustAsyncDir = makeTempDir('fnet-322-rust-async-', {
        'fnode.yml': `name: fmt-node-async
features:
  s::runtime.type: rust
  runtime:
    profile: dev
  app: false
`,
        'src/index.rs': `use serde_json::{json, Value};

pub async fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    let kind = input.get("kind").and_then(Value::as_str).unwrap_or("");
    let out = match kind {
        "nil" => Value::Null,
        _ => json!({ "a": 1, "b": "x" }),
    };
    Ok(out)
}
`,
      });

      const bunBuild = spawnSync(process.execPath, [FNODE_CLI, 'build', '--dev'], {
        cwd: bunDir,
        encoding: 'utf8',
        timeout: 120_000,
      });
      expect(bunBuild.status, bunBuild.stderr).toBe(0);
      const bunCli = path.join(bunDir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');

      const cargoEnv = { ...process.env, CARGO_TARGET_DIR: cargoTarget.dir, RUSTFLAGS: '-D warnings' };
      const buildRustBin = (dir, binName) => {
        const gen = spawnSync(process.execPath, [FNODE_CLI, 'build', '--mode', 'file'], {
          cwd: dir,
          encoding: 'utf8',
          env: cargoEnv,
          timeout: 60_000,
        });
        expect(gen.status, gen.stderr).toBe(0);
        const compiled = spawnSync('cargo', ['build', '--bin', binName], {
          cwd: path.join(dir, '.workspace', 'rust'),
          encoding: 'utf8',
          env: cargoEnv,
          timeout: 180_000,
        });
        expect(compiled.status, compiled.stderr).toBe(0);
        const ext = process.platform === 'win32' ? '.exe' : '';
        return path.join(cargoTarget.dir, 'debug', `${binName}${ext}`);
      };

      const rustSyncBin = buildRustBin(rustSyncDir, 'fmt-node-sync');
      const rustAsyncBin = buildRustBin(rustAsyncDir, 'fmt-node-async');

      const kinds = ['obj', 'empty_obj', 'empty_arr', 'arr', 'str', 'num', 'float', 'bool', 'nil'];
      for (const kind of kinds) {
        const b = spawnSync(process.execPath, [bunCli, '--kind', kind, '--stdout-format', 'json'], {
          encoding: 'utf8',
          timeout: 15_000,
        });
        const r = spawnSync(rustSyncBin, ['--kind', kind, '--stdout-format', 'json'], {
          encoding: 'utf8',
          timeout: 15_000,
        });
        expect(b.status, `bun ${kind}: ${b.stderr}`).toBe(0);
        expect(r.status, `rust ${kind}: ${r.stderr}`).toBe(0);
        expect(b.stderr).toBe('');
        expect(r.stderr).toBe('');
        // Raw byte-for-byte parity
        expect(r.stdout, `raw stdout mismatch for ${kind}`).toBe(b.stdout);
      }

      // Explicit raw-byte checks for 2-space indent and top-level null
      const rObj = spawnSync(rustSyncBin, ['--kind', 'obj', '--stdout-format', 'json'], {
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(rObj.stdout).toBe(
        JSON.stringify({ a: 1, b: 'x', c: { d: [1, true, null] } }, null, 2) + '\n'
      );

      const rNull = spawnSync(rustSyncBin, ['--kind', 'nil', '--stdout-format', 'json'], {
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(rNull.stdout).toBe('null\n');

      // Async Rust node matches too
      const rAsyncObj = spawnSync(rustAsyncBin, ['--stdout-format', 'json'], {
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(rAsyncObj.status).toBe(0);
      expect(rAsyncObj.stdout).toBe('{\n  "a": 1,\n  "b": "x"\n}\n');

      const rAsyncNull = spawnSync(rustAsyncBin, ['--kind', 'nil', '--stdout-format', 'json'], {
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(rAsyncNull.status).toBe(0);
      expect(rAsyncNull.stdout).toBe('null\n');

      // Without --stdout-format json (Rust documented default): null prints 0 bytes, string prints raw, object prints 2-space pretty
      expect(spawnSync(rustSyncBin, ['--kind', 'nil'], { encoding: 'utf8', timeout: 15_000 }).stdout).toBe('');
      expect(spawnSync(rustSyncBin, ['--kind', 'str'], { encoding: 'utf8', timeout: 15_000 }).stdout).toBe('hello\n');
      expect(spawnSync(rustSyncBin, ['--kind', 'obj'], { encoding: 'utf8', timeout: 15_000 }).stdout).toBe(
        JSON.stringify({ a: 1, b: 'x', c: { d: [1, true, null] } }, null, 2) + '\n'
      );
    },
    TEST_TIMEOUT
  );

  test(
    'Bun and Rust flows produce byte-identical 2-space pretty JSON under --stdout-format json (object, null, and no-return)',
    () => {
      const flowYaml = `quiet:
  steps:
    - noop:
        assign:
          - x: 1

main:
  params:
    - kind: obj
  steps:
    - pick:
        switch:
          - condition: e::v::kind == "nil"
            return: null
          - condition: e::v::kind == "missing"
            return: v::missing
          - condition: e::v::kind == "quiet"
            call: quiet
            result: q
            return: v::q
          - condition: e::v::kind == "none"
            assign:
              - done: true
          - default:
              return:
                a: 1
                b: x
`;

      const bunDir = makeTempDir('fnet-322-bun-flow-', {
        'fnet.yml': `name: fmt-flow
features:
  print_steps: false
  s::runtime.type: bun
  app: false
`,
        'src/index.yml': flowYaml,
      });
      const rustDir = makeTempDir('fnet-322-rust-flow-', {
        'fnet.yml': `name: fmt-flow
features:
  print_steps: false
  s::runtime.type: rust
  runtime:
    profile: dev
  app: false
`,
        'src/index.yml': flowYaml,
      });

      const bunBuild = spawnSync(process.execPath, [FNET_CLI, 'build', '--dev'], {
        cwd: bunDir,
        encoding: 'utf8',
        timeout: 120_000,
      });
      expect(bunBuild.status, bunBuild.stderr).toBe(0);
      const bunCli = path.join(bunDir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');

      const cargoEnv = { ...process.env, CARGO_TARGET_DIR: cargoTarget.dir, RUSTFLAGS: '-D warnings' };
      const rustGen = spawnSync(process.execPath, [FNET_CLI, 'build', '--mode', 'file'], {
        cwd: rustDir,
        encoding: 'utf8',
        env: cargoEnv,
        timeout: 60_000,
      });
      expect(rustGen.status, rustGen.stderr).toBe(0);
      const rustCompiled = spawnSync('cargo', ['build', '--bin', 'fmt-flow'], {
        cwd: path.join(rustDir, '.workspace', 'rust'),
        encoding: 'utf8',
        env: cargoEnv,
        timeout: 180_000,
      });
      expect(rustCompiled.status, rustCompiled.stderr).toBe(0);
      const ext = process.platform === 'win32' ? '.exe' : '';
      const rustBin = path.join(cargoTarget.dir, 'debug', `fmt-flow${ext}`);

      for (const [kind, expected] of [
        ['obj', '{\n  "a": 1,\n  "b": "x"\n}\n'],
        ['nil', 'null\n'],
        ['missing', ''],
        ['quiet', ''],
        ['none', ''],
      ]) {
        const b = spawnSync(process.execPath, [bunCli, '--kind', kind, '--stdout-format', 'json'], {
          encoding: 'utf8',
          timeout: 15_000,
        });
        const r = spawnSync(rustBin, ['--kind', kind, '--stdout-format', 'json'], {
          encoding: 'utf8',
          timeout: 15_000,
        });
        expect(b.status, `bun flow ${kind}: ${b.stderr}`).toBe(0);
        expect(r.status, `rust flow ${kind}: ${r.stderr}`).toBe(0);
        expect(b.stdout).toBe(expected);
        expect(r.stdout).toBe(b.stdout);
      }

      // Default pipe mode (without --stdout-format json): both runtimes agree on null vs empty results.
      for (const [kind, expected] of [
        ['nil', 'null\n'],
        ['missing', ''],
        ['quiet', ''],
        ['none', ''],
      ]) {
        const b = spawnSync(process.execPath, [bunCli, '--kind', kind], {
          encoding: 'utf8',
          timeout: 15_000,
        });
        const r = spawnSync(rustBin, ['--kind', kind], {
          encoding: 'utf8',
          timeout: 15_000,
        });
        expect(b.status, `bun default flow ${kind}: ${b.stderr}`).toBe(0);
        expect(r.status, `rust default flow ${kind}: ${r.stderr}`).toBe(0);
        expect(b.stdout).toBe(expected);
        expect(r.stdout).toBe(b.stdout);
      }
    },
    TEST_TIMEOUT
  );
});
