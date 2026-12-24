import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const DIST_FNET = path.join(REPO_ROOT, 'dist', 'fnet', 'index.js');
const DIST_FNODE = path.join(REPO_ROOT, 'dist', 'fnode', 'index.js');

function mkTemp(prefix, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, 'utf8');
  }
  return dir;
}

async function runCli(entry, cwd, args) {
  const proc = Bun.spawn([process.execPath, entry, ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [status, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { status, stdout, stderr };
}

describe('Built dist/ CLI builds (fnetai/cli#531)', () => {
  test('dist/fnet and dist/fnode build Bun flow, Rust node with input:, and Rust flow with http:', async () => {
    expect(fs.existsSync(DIST_FNET)).toBe(true);
    expect(fs.existsSync(DIST_FNODE)).toBe(true);

    const bunFlowDir = mkTemp('fnet-dist-bun-flow-', {
      'fnet.yml': 'name: dist-bun-flow\nfeatures:\n  s::runtime.type: bun\nflows: g::file://./src/index.yml\n',
      'src/index.yml': 'main:\n  steps:\n    - r:\n        return: 1\n',
    });
    const rustNodeDir = mkTemp('fnet-dist-rust-node-', {
      'fnode.yml': 'name: dist-rust-node\nfeatures:\n  s::runtime.type: rust\ninput:\n  type: object\n  required: [name]\n  properties:\n    name: { type: string }\n',
      'src/index.rs': 'pub fn default(v: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> { Ok(v) }\n',
    });
    const rustHttpFlowDir = mkTemp('fnet-dist-rust-http-', {
      'fnet.yml': 'name: dist-rust-http\nfeatures:\n  s::runtime.type: rust\nflows: g::file://./src/index.yml\n',
      'src/index.yml': 'main:\n  steps:\n    - req:\n        http: https://example.com\n        result: res\n    - r:\n        return: v::res\n',
    });
    try {
      const rBun = await runCli(DIST_FNET, bunFlowDir, ['build', '--mode', 'file']);
      expect(rBun.status, rBun.stderr).toBe(0);
      expect(fs.existsSync(path.join(bunFlowDir, '.workspace', 'bun', 'package.json'))).toBe(true);

      const rNode = await runCli(DIST_FNODE, rustNodeDir, ['build', '--mode', 'file']);
      expect(rNode.status, rNode.stderr).toBe(0);
      expect(fs.existsSync(path.join(rustNodeDir, '.workspace', 'rust', 'Cargo.toml'))).toBe(true);

      const rHttp = await runCli(DIST_FNET, rustHttpFlowDir, ['build', '--mode', 'file']);
      expect(rHttp.status, rHttp.stderr).toBe(0);
      expect(fs.existsSync(path.join(rustHttpFlowDir, '.workspace', 'rust', 'Cargo.toml'))).toBe(true);
    } finally {
      fs.rmSync(bunFlowDir, { recursive: true, force: true });
      fs.rmSync(rustNodeDir, { recursive: true, force: true });
      fs.rmSync(rustHttpFlowDir, { recursive: true, force: true });
    }
  }, 60_000);
});
