import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { spawnWithClosableStdout } from './helpers/broken-stdout.js';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const CLI_BIN = path.resolve(import.meta.dir, '..', 'dist', 'fnet', 'index.js');
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-mcp-broken-646-');
const TMP_DIRS = CARGO_TARGET.owned ? [CARGO_TARGET.dir] : [];

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);

function findWorkspaceDir(projectDir) {
  const wsRoot = path.join(projectDir, '.workspace');
  const entries = fs.readdirSync(wsRoot).filter((n) => !n.startsWith('.'));
  return path.join(wsRoot, entries[0]);
}

function findRustBinary(wsDir, binName) {
  const exe = process.platform === 'win32' ? `${binName}.exe` : binName;
  for (const profile of ['debug', 'release']) {
    const candidate = path.join(CARGO_TARGET.dir, profile, exe);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  const binDir = path.join(wsDir, '.bin');
  if (fs.existsSync(binDir)) {
    for (const e of fs.readdirSync(binDir, { withFileTypes: true })) {
      if (e.isFile() && !e.name.endsWith('.fbin.json')) return path.join(binDir, e.name);
    }
  }
  throw new Error(`Could not locate compiled Rust binary ${binName} in ${wsDir}`);
}

describe('#646: Rust MCP stdio exits cleanly on broken stdout while draining in-flight calls', () => {
  test('idle broken stdout exits 0 and all 4 client-disconnect orders drain 1.5 s tool without truncating work', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rust-mcp-646-'));
    TMP_DIRS.push(dir);
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'fnet.yml'), `name: rust-mcp-646
features:
  runtime:
    type: rust
  cli:
    mcp:
      enabled: true
`);
    fs.writeFileSync(path.join(dir, 'src', 'index.yml'), `main:
  steps:
    - done:
        return: ok
save:
  params:
    - file
  tool:
    description: writes half then whole after 1.5s
  steps:
    - half:
        shell:
          commands:
            - file::write::w:
                path: v::file
                content: half
    - whole:
        sleep: 1500
        shell:
          commands:
            - file::write::w:
                path: v::file
                content: whole
    - done:
        return: saved
`);
    const env = {
      ...process.env,
      NO_COLOR: '1',
      CARGO_TARGET_DIR: CARGO_TARGET.dir,
      RUSTFLAGS: '-Dwarnings',
    };
    execFileSync(process.execPath, [CLI_BIN, 'build', '--ftag', 'rust'], {
      cwd: dir,
      env,
      encoding: 'utf8',
      timeout: 240_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const wsDir = findWorkspaceDir(dir);
    const bin = findRustBinary(wsDir, 'rust-mcp-646');
    const rpc = (m) => `${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`;

    // 1. Idle server: close stdout, send ping with stdin kept open -> exits 0 promptly.
    {
      const idle = spawnWithClosableStdout(bin, ['--cli-mode', 'mcp'], { waitLines: 1 });
      try {
        idle.stdin.write(rpc({
          id: 0,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
        }));
        await idle.waitStdoutLines(5_000);
        idle.stdin.write(rpc({ method: 'notifications/initialized' }));
        await idle.closeStdout(5_000);
        const t0 = Date.now();
        idle.stdin.write(rpc({ id: 1, method: 'ping' }));
        const code = await idle.waitExit(5_000, 'Rust MCP stdio stayed open after stdout closed with stdin open');
        expect(code).toBe(0);
        expect(Date.now() - t0).toBeLessThan(3_000);
        expect(idle.getStderr()).not.toContain('MCP server error');
      } finally {
        idle.kill();
      }
    }

    // 2. All 4 client-disconnect orders while a 1.5 s tool is running.
    const cases = [
      'output closed, input open',
      'input closed, then output',
      'output closed, then input',
      'input closed only',
    ];
    for (const how of cases) {
      const marker = path.join(dir, `left-${how.replace(/[^a-z]+/g, '-')}.txt`);
      fs.rmSync(marker, { force: true });
      const proc = spawnWithClosableStdout(bin, ['--cli-mode', 'mcp'], { waitLines: 1 });
      try {
        proc.stdin.write(rpc({
          id: 0,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
        }));
        await proc.waitStdoutLines(5_000);
        proc.stdin.write(rpc({ method: 'notifications/initialized' }));
        proc.stdin.write(rpc({ id: 1, method: 'tools/call', params: { name: 'save', arguments: { file: marker } } }));

        await new Promise((resolve, reject) => {
          const started = Date.now();
          const tick = setInterval(() => {
            if (fs.existsSync(marker)) {
              clearInterval(tick);
              resolve();
            } else if (Date.now() - started > 5_000) {
              clearInterval(tick);
              reject(new Error(`${how}: tool did not write half marker`));
            }
          }, 15);
        });

        const t0 = Date.now();
        if (how === 'input closed, then output') {
          proc.stdin.write(rpc({ id: 2, method: 'ping' }));
          proc.stdin.end();
          await proc.closeStdout(5_000);
        } else if (how === 'input closed only') {
          proc.stdin.end();
        } else {
          await proc.closeStdout(5_000);
          proc.stdin.write(rpc({ id: 2, method: 'ping' }));
          if (how !== 'output closed, input open') {
            const endAfterPing = new Promise((resolve) => {
              const tm = setTimeout(resolve, 50);
              proc.onExit(() => { clearTimeout(tm); resolve(); });
            });
            await endAfterPing;
            proc.stdin.end();
          }
        }
        const exitCode = await proc.waitExit(6_000);
        const elapsed = Date.now() - t0;
        expect(exitCode, how).toBe(0);
        expect(fs.readFileSync(marker, 'utf8'), how).toBe('whole');
        expect(elapsed, `${how} should finish promptly after tool completes`).toBeLessThan(4_000);
        expect(proc.getStderr(), how).not.toContain('MCP server error');
      } finally {
        proc.kill();
        fs.rmSync(marker, { force: true });
      }
    }
  }, 240_000);
});
