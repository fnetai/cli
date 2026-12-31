import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const TEST_TIMEOUT = 180_000;

async function startServer(cmd, args, pattern) {
  const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`Timeout waiting for startup (${cmd}): stdout=${stdout} stderr=${stderr}`));
    }, 20_000);
    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
      const m = stdout.match(pattern);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Exited early (${code}): ${stderr || stdout}`));
    });
  });
  const stop = async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((r) => child.once('exit', r));
    }
  };
  return { port, child, stop };
}

describe('Bun–Rust node twin parity: JSON object key insertion order (#430)', () => {
  const cargoTarget = resolveTestCargoTargetDir('fnet-430-preserve-order-target-');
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
    'Rust node preserves non-alphabetical JSON object key insertion order byte-for-byte with Bun across CLI, call/1, HTTP, and echo',
    async () => {
      const bunDir = makeTempDir('fnet-430-bun-node-', {
        'fnode.yml': `name: order-node
features:
  s::runtime.type: bun
  app: false
  cli:
    host: 127.0.0.1
    http: { enabled: true }
`,
        'src/index.js': `export default async (input) => {
  if (input && input.echo) return input;
  return { z: 1, a: 2, m: { y: 3, b: 4 } };
};
`,
      });

      const rustDir = makeTempDir('fnet-430-rust-node-', {
        'fnode.yml': `name: order-node
features:
  s::runtime.type: rust
  runtime:
    profile: dev
  app: false
  cli:
    host: 127.0.0.1
    http: { enabled: true }
`,
        'src/index.rs': `use serde_json::{json, Value};

pub fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    if input.get("echo").and_then(Value::as_bool) == Some(true) {
        return Ok(input);
    }
    Ok(json!({ "z": 1, "a": 2, "m": { "y": 3, "b": 4 } }))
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
      const rustGen = spawnSync(process.execPath, [FNODE_CLI, 'build', '--mode', 'file'], {
        cwd: rustDir,
        encoding: 'utf8',
        env: cargoEnv,
        timeout: 60_000,
      });
      expect(rustGen.status, rustGen.stderr).toBe(0);
      const cargoBuild = spawnSync('cargo', ['build', '--bin', 'order-node'], {
        cwd: path.join(rustDir, '.workspace', 'rust'),
        encoding: 'utf8',
        env: cargoEnv,
        timeout: 180_000,
      });
      expect(cargoBuild.status, cargoBuild.stderr).toBe(0);
      const ext = process.platform === 'win32' ? '.exe' : '';
      const rustBin = path.join(cargoTarget.dir, 'debug', `order-node${ext}`);

      const expectedCompact = '{"z":1,"a":2,"m":{"y":3,"b":4}}';
      const expectedPretty = '{\n  "z": 1,\n  "a": 2,\n  "m": {\n    "y": 3,\n    "b": 4\n  }\n}\n';

      // 1. Default pretty output preserves exact non-alphabetical key order
      const rDefault = spawnSync(rustBin, [], { encoding: 'utf8', timeout: 15_000 });
      expect(rDefault.status).toBe(0);
      expect(rDefault.stdout).toBe(expectedPretty);

      // 2. call/1 mode raw bytes identical to Bun (both literal and echoed input key order)
      const bCall = spawnSync(process.execPath, [bunCli, '--cli-mode', 'call'], {
        input: '{}\n',
        encoding: 'utf8',
        timeout: 15_000,
      });
      const rCall = spawnSync(rustBin, ['--cli-mode', 'call'], {
        input: '{}\n',
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(bCall.status).toBe(0);
      expect(rCall.status).toBe(0);
      expect(rCall.stdout).toBe(bCall.stdout);
      expect(rCall.stdout).toBe(expectedCompact + '\n');

      const echoPayload = '{"echo":true,"zeta":1,"alpha":2,"mid":{"y":9,"a":8}}\n';
      const bEcho = spawnSync(process.execPath, [bunCli, '--cli-mode', 'call'], {
        input: echoPayload,
        encoding: 'utf8',
        timeout: 15_000,
      });
      const rEcho = spawnSync(rustBin, ['--cli-mode', 'call'], {
        input: echoPayload,
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(bEcho.status).toBe(0);
      expect(rEcho.status).toBe(0);
      expect(rEcho.stdout).toBe(bEcho.stdout);
      expect(rEcho.stdout).toBe(echoPayload);

      // 3. HTTP mode raw bytes identical to Bun
      let bunHttp;
      let rustHttp;
      try {
        bunHttp = await startServer(process.execPath, [bunCli, '--cli-mode', 'http', '--cli-port', '0', '--cli-host', '127.0.0.1'], /HTTP server started on port (\d+)/);
        rustHttp = await startServer(rustBin, ['--cli-mode', 'http', '--cli-port', '0', '--cli-host', '127.0.0.1'], /HTTP server started on port (\d+)/);
        const bBody = await (await fetch(`http://127.0.0.1:${bunHttp.port}/order-node`, { method: 'POST', body: '{}' })).text();
        const rBody = await (await fetch(`http://127.0.0.1:${rustHttp.port}/order-node`, { method: 'POST', body: '{}' })).text();
        expect(rBody).toBe(bBody);
        expect(rBody).toBe(expectedCompact);
      } finally {
        await bunHttp?.stop();
        await rustHttp?.stop();
      }
    },
    TEST_TIMEOUT
  );
});
