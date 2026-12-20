import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const EXE_EXT = process.platform === 'win32' ? '.exe' : '';
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore', timeout: 10_000 }).status === 0;
const BUN_INSTALL_CACHE_DIR =
  process.env.BUN_INSTALL_CACHE_DIR || path.join(os.homedir(), '.bun', 'install', 'cache');

describe('Option parsing stops at `--` across Bun and Rust (#445)', () => {
  const CARGO_TARGET = resolveTestCargoTargetDir('fnet-rust-445-target-');
  const TMP_DIRS = CARGO_TARGET.owned ? [CARGO_TARGET.dir] : [];

  function makeTempDir(prefix, files = {}) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    TMP_DIRS.push(dir);
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }
    return dir;
  }

  afterAll(() => {
    for (const d of TMP_DIRS) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
    }
  });

  test.if(HAS_CARGO)('pipeline flags, CLI-reserved flags, and Core flags after `--` are ignored identically on Bun and Rust', () => {
    const env = {
      ...process.env,
      NO_COLOR: '1',
      BUN_INSTALL_CACHE_DIR,
      CARGO_TARGET_DIR: CARGO_TARGET.dir,
      RUSTFLAGS: '-D warnings',
    };

    const bunDir = makeTempDir('fnet-445-bun-', {
      'fnode.yml': `name: dd-parity
features:
  s::runtime.type: bun
  s::cli.pipeline.enabled: true
`,
      'src/index.js': 'export default async (input) => input;\n',
    });

    const rustDir = makeTempDir('fnet-445-rust-', {
      'fnode.yml': `name: dd-parity
features:
  s::runtime.type: rust
`,
      'src/index.rs': `use serde_json::Value;

pub async fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    Ok(input)
}
`,
    });

    const bBun = spawnSync('bun', [FNODE_CLI, 'build'], { cwd: bunDir, env, encoding: 'utf8', timeout: 120_000 });
    expect({ status: bBun.status, stderr: bBun.stderr }).toMatchObject({ status: 0 });
    const bRust = spawnSync('bun', [FNODE_CLI, 'build', '--dev'], { cwd: rustDir, env, encoding: 'utf8', timeout: 240_000 });
    expect({ status: bRust.status, stderr: bRust.stderr }).toMatchObject({ status: 0 });

    const bunEntry = path.join(bunDir, '.workspace', 'dist', 'cli', 'esm', 'index.js');
    const rustBin = path.join(rustDir, '.workspace', '.bin', `dd-parity${EXE_EXT}`);

    // Note: `bun <script> -- ...` strips a leading `--` before passing argv to the script,
    // so prepend one `--` when testing a leading `--` on `bun <script>` to match compiled binaries.
    const runBoth = (args, input) => {
      const bunArgs = args[0] === '--' ? [bunEntry, '--', ...args] : [bunEntry, ...args];
      const bunRes = spawnSync('bun', bunArgs, { cwd: bunDir, env, input, encoding: 'utf8', timeout: 20_000 });
      const rustRes = spawnSync(rustBin, args, { cwd: rustDir, env, input, encoding: 'utf8', timeout: 20_000 });
      return { bunRes, rustRes };
    };

    // 1. Pipeline flags after `--` are ignored (neither rejected nor applied)
    for (const pipeArgs of [
      ['--cli-mode', 'pipeline', '--', '--pipeline-order', 'foo'],
      ['--cli-mode', 'pipeline', '--', '--pipeline-mode', 'foo'],
      ['--cli-mode', 'pipeline', '--', '--pipeline-format', 'foo'],
      ['--cli-mode', 'pipeline', '--', '--pipeline-concurrency', '0'],
      ['--cli-mode', 'pipeline', '--', '--pipeline-concurrency'],
    ]) {
      const { bunRes, rustRes } = runBoth(pipeArgs, '{"ok":1}\n');
      expect({ pipeArgs, bun: bunRes.status, rust: rustRes.status }).toEqual({ pipeArgs, bun: 0, rust: 0 });
      expect({ pipeArgs, bun: bunRes.stderr, rust: rustRes.stderr }).toEqual({ pipeArgs, bun: '', rust: '' });
      expect({ pipeArgs, bun: bunRes.stdout, rust: rustRes.stdout }).toEqual({
        pipeArgs,
        bun: '{"ok":1}\n',
        rust: '{"ok":1}\n',
      });
    }

    // 2. CLI-reserved flags (`--cli-mode`, `--stdout-format`, `--json`, `--help`, `--version`) and Core flags after `--` are ignored
    for (const defaultArgs of [
      ['--stdout-format', 'json', '--', '--cli-mode', 'pipeline'],
      ['--stdout-format', 'json', '--', '--cli-mode', 'bogus'],
      ['--stdout-format', 'json', '--', '--json', '{"a":1}'],
      ['--stdout-format', 'json', '--', '--help'],
      ['--stdout-format', 'json', '--', '--version'],
      ['--stdout-format', 'json', '--foo', '1', '--', '--bar', '2', '--stdout-format', 'pretty'],
    ]) {
      const { bunRes, rustRes } = runBoth(defaultArgs);
      expect({ defaultArgs, bun: bunRes.status, rust: rustRes.status }).toEqual({ defaultArgs, bun: 0, rust: 0 });
      expect({ defaultArgs, bun: bunRes.stderr, rust: rustRes.stderr }).toEqual({ defaultArgs, bun: '', rust: '' });
      expect(rustRes.stdout).toBe(bunRes.stdout);
      const parsed = JSON.parse(rustRes.stdout);
      if (defaultArgs.includes('--foo')) {
        expect(parsed).toEqual({ foo: 1 });
      } else {
        expect(parsed).toEqual({});
      }
    }

    // 3. Leading `--` stops parsing immediately (neither `--cli-mode`, `--stdout-format`, `--help`, nor `--version` takes effect)
    for (const leadingArgs of [
      ['--', '--cli-mode', 'pipeline'],
      ['--', '--stdout-format', 'json'],
      ['--', '--help'],
      ['--', '--version'],
    ]) {
      const { bunRes, rustRes } = runBoth(leadingArgs);
      expect({ leadingArgs, bun: bunRes.status, rust: rustRes.status }).toEqual({ leadingArgs, bun: 0, rust: 0 });
      expect({ leadingArgs, bun: bunRes.stderr, rust: rustRes.stderr }).toEqual({ leadingArgs, bun: '', rust: '' });
      expect(rustRes.stdout.trim()).toBe('{}');
      expect(bunRes.stdout.trim()).toBe('{}');
    }

    // 4. Wrapper `fnode cli -- --stdout-format json` and `fnet cli -- --stdout-format json` drop the
    // outer `--` separator in bindSimpleContextCommand so `--stdout-format json` reaches the program
    // identically on BOTH Bun and Rust (while a second `--` still ends option parsing in the program).
    for (const [label, dir] of [['bun', bunDir], ['rust', rustDir]]) {
      const r = spawnSync('bun', [FNODE_CLI, 'cli', '--', '--stdout-format', 'json', '--name', 'Ada'], {
        cwd: dir,
        env,
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect({ kind: 'fnode', label, status: r.status }).toEqual({ kind: 'fnode', label, status: 0 });
      expect(JSON.parse(r.stdout)).toEqual({ name: 'Ada' });
    }

    const flowYaml = `main:\n  steps:\n    - hi:\n        return: "Hello World!"\n`;
    const bunFlowDir = makeTempDir('fnet-445-bun-flow-', {
      'fnet.yaml': 'name: dd-flow\nfeatures:\n  print_steps: false\n  app: false\n  runtime:\n    type: bun\n',
      'fnet/flows.yaml': flowYaml,
    });
    const rustFlowDir = makeTempDir('fnet-445-rust-flow-', {
      'fnet.yaml': 'name: dd-flow\nfeatures:\n  print_steps: false\n  app: false\n  runtime:\n    type: rust\n',
      'fnet/flows.yaml': flowYaml,
    });
    expect(spawnSync('bun', [FNET_CLI, 'build'], { cwd: bunFlowDir, env, encoding: 'utf8', timeout: 120_000 }).status).toBe(0);
    expect(spawnSync('bun', [FNET_CLI, 'build', '--dev'], { cwd: rustFlowDir, env, encoding: 'utf8', timeout: 240_000 }).status).toBe(0);

    for (const [label, dir] of [['bun', bunFlowDir], ['rust', rustFlowDir]]) {
      const r = spawnSync('bun', [FNET_CLI, 'cli', '--', '--stdout-format', 'json'], {
        cwd: dir,
        env,
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect({ kind: 'fnet', label, status: r.status }).toEqual({ kind: 'fnet', label, status: 0 });
      expect(r.stdout).toBe('"Hello World!"\n');
    }
  }, 300_000);
});
