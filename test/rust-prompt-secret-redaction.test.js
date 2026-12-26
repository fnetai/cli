import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';
import {
  SECRET,
  IDEM_ENV,
  IDEM_RUST_YML,
  createDirTracker,
  startServer,
  rustProjectYml,
  buildProject,
  verifyMcp2026,
  verifyMcp2025,
  verifyA2a,
  verifyEdgeFlow,
  verifyLateRead,
  verifyA2aLateFresh,
} from './helpers/prompt-secret-redaction.js';

const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-557-target-');
const { makeDir, cleanup } = createDirTracker();

afterAll(() => {
  cleanup();
  CARGO_TARGET.cleanup();
});

describe('prompt secret redaction and value safety (Rust MCP & A2A)', () => {
  test.if(HAS_CARGO)('Rust: MCP 2025-11-25, MCP 2026-07-28, and A2A 1.0 under -D warnings', async () => {
    const dir = makeDir('fnet-557-rust-');
    fs.writeFileSync(path.join(dir, 'fnet.yml'), rustProjectYml(), 'utf8');
    buildProject(dir, { CARGO_TARGET_DIR: CARGO_TARGET.dir, RUSTFLAGS: '-D warnings' });
    const exe = process.platform === 'win32' ? 'probe-557-rust.exe' : 'probe-557-rust';
    const bin = path.join(CARGO_TARGET.dir, 'release', exe);

    const mcpSrv = await startServer(bin, ['--cli-mode', 'mcp', '--mcp-transport', 'http'], { TOK: SECRET });
    try {
      await verifyMcp2026(mcpSrv.port, 'rust');
      await verifyMcp2025(mcpSrv.port);
      expect(mcpSrv.getLogs()).not.toContain(SECRET);
    } finally {
      await mcpSrv.stop();
    }

    const a2aSrv = await startServer(bin, ['--cli-mode', 'a2a', '--cli-verbose'], { TOK: SECRET });
    try {
      await verifyA2a(a2aSrv.port);
      expect(a2aSrv.getLogs()).not.toContain(SECRET);
    } finally {
      await a2aSrv.stop();
    }
  }, 240_000);

  test.if(HAS_CARGO)('Rust -D warnings matrix: MCP-only and A2A-only without secrets', async () => {
    for (const [name, cliCfg] of [
      ['nosec-mcp-557', 'mcp:\n      enabled: true\n      http: true'],
      ['nosec-a2a-557', 'a2a:\n      enabled: true'],
    ]) {
      const dir = makeDir(`fnet-557-${name}-`);
      fs.writeFileSync(path.join(dir, 'fnet.yml'), `name: ${name}
features:
  runtime:
    type: rust
  cli:
    enabled: true
    ${cliCfg}
flows:
  main:
    steps:
      - done:
          return: "ok"
  ask_plain:
    tool: true
    skill: true
    steps:
      - q:
          prompt: { type: input, name: v, message: "Name?", initial: "alice" }
          result: r
      - done:
          return: 'e::flow.get_var("r")["v"].clone()'
`, 'utf8');
      buildProject(dir, { CARGO_TARGET_DIR: CARGO_TARGET.dir, RUSTFLAGS: '-D warnings' });
    }
  }, 240_000);

  test.if(HAS_CARGO)('Rust: idempotent redaction (token="token", other="secret") and late-read enum normalization', async () => {
    const rustDir = makeDir('fnet-557-idem-rust-');
    fs.writeFileSync(path.join(rustDir, 'fnet.yml'), IDEM_RUST_YML, 'utf8');
    buildProject(rustDir, { CARGO_TARGET_DIR: CARGO_TARGET.dir, RUSTFLAGS: '-D warnings' });
    const exe = process.platform === 'win32' ? 'idem-557-rust.exe' : 'idem-557-rust';
    const rustBin = path.join(CARGO_TARGET.dir, 'release', exe);

    const rustMcpIdem = await startServer(rustBin, ['--cli-mode', 'mcp', '--mcp-transport', 'http'], IDEM_ENV);
    try { await verifyEdgeFlow(rustMcpIdem.port, 'rust'); } finally { await rustMcpIdem.stop(); }
    const rustMcpLate = await startServer(rustBin, ['--cli-mode', 'mcp', '--mcp-transport', 'http'], IDEM_ENV);
    try { await verifyLateRead(rustMcpLate.port, 'mcp'); } finally { await rustMcpLate.stop(); }
    const rustA2aIdem = await startServer(rustBin, ['--cli-mode', 'a2a'], IDEM_ENV);
    try { await verifyLateRead(rustA2aIdem.port, 'a2a'); } finally { await rustA2aIdem.stop(); }
    const rustA2aLate = await startServer(rustBin, ['--cli-mode', 'a2a'], IDEM_ENV);
    try { await verifyA2aLateFresh(rustA2aLate.port); } finally { await rustA2aLate.stop(); }
  }, 240_000);
});
