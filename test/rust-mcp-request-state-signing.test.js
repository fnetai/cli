import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';
import {
  FNET_CLI,
  FNODE_CLI,
  SHARED_KEY,
  SHORT_ASCII,
  SHORT_UTF8,
  ENV_TEST_KEY,
  createDirTracker,
  makeEnv,
  startHttpServer,
  mcpPost2026,
  makeCall2026,
  buildProject,
  findBuiltBinary,
  bunFlowSigningYml,
  rustFlowSigningYml,
  rustFlowNoElicitYml,
  rustSyncNodeNoSecretsYml,
  makeFakeCallBin,
  assertInvalidStateError,
} from './helpers/mcp-request-state-signing.js';

const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-557-pr2-target-');
const { makeDir, cleanup } = createDirTracker();

describe('MCP 2026-07-28 requestState signing, FNET_MCP_STATE_KEY, and child env isolation (Rust & cross-runtime)', () => {
  let bunFlowDir;
  let bunFlowCli;
  let rustFlowDir;
  let rustFlowBin;
  let rustNoElicitDir;
  let rustNoElicitBin;
  let rustSyncNodeDir;
  let rustSyncNodeBin;

  beforeAll(() => {
    bunFlowDir = makeDir('fnet-557-pr2-xr-bun-flow-');
    buildProject(FNET_CLI, bunFlowDir, { 'fnet.yml': bunFlowSigningYml() }, ['--mode', 'build']);
    bunFlowCli = findBuiltBinary(bunFlowDir, 'bun', 'state-sign-bun');

    if (HAS_CARGO) {
      const cargoEnv = { CARGO_TARGET_DIR: CARGO_TARGET.dir, RUSTFLAGS: '-D warnings' };

      rustFlowDir = makeDir('fnet-557-pr2-rust-flow-');
      buildProject(FNET_CLI, rustFlowDir, { 'fnet.yml': rustFlowSigningYml() }, ['--mode', 'build'], cargoEnv);
      rustFlowBin = findBuiltBinary(rustFlowDir, 'rust', 'state-sign-rust', CARGO_TARGET.dir);

      rustNoElicitDir = makeDir('fnet-557-pr2-rust-noelicit-');
      buildProject(FNET_CLI, rustNoElicitDir, { 'fnet.yml': rustFlowNoElicitYml() }, ['--mode', 'build'], cargoEnv);
      rustNoElicitBin = findBuiltBinary(rustNoElicitDir, 'rust', 'state-key-rust-noelicit', CARGO_TARGET.dir);

      rustSyncNodeDir = makeDir('fnet-557-pr2-rust-syncnode-');
      buildProject(
        FNODE_CLI,
        rustSyncNodeDir,
        {
          'fnode.yml': rustSyncNodeNoSecretsYml(),
          'src/index.rs': `pub fn default(input: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> { let m = input.get("msg").and_then(|v| v.as_str()).unwrap_or(""); Err(format!("sync-leak={m}").into()) }\n`,
        },
        ['--dev'],
        cargoEnv
      );
      rustSyncNodeBin = findBuiltBinary(rustSyncNodeDir, 'rust', 'state-key-rust-sync-node', CARGO_TARGET.dir);
    }
  }, 300_000);

  afterAll(() => {
    cleanup();
    CARGO_TARGET.cleanup();
  });

  test.if(HAS_CARGO)('Rust builds MCP flow (with & without elicitation) and sync fnode with -D warnings and no secrets:', () => {
    expect(fs.existsSync(rustFlowBin)).toBe(true);
    expect(fs.existsSync(rustNoElicitBin)).toBe(true);
    expect(fs.existsSync(rustSyncNodeBin)).toBe(true);
  }, 60_000);

  test.if(HAS_CARGO)('Rust FNET_MCP_STATE_KEY: shared across restart, short-key fail-fast (with & without elicitation), unconditional redaction, and cross-runtime -32602', async () => {
    // 1. Short-key fail-fast on both eliciting and non-eliciting Rust MCP servers
    for (const bin of [rustFlowBin, rustNoElicitBin]) {
      for (const bad of ['', SHORT_ASCII, SHORT_UTF8]) {
        const r = spawnSync(bin, ['--cli-mode', 'mcp', '--mcp-transport', 'stdio'], {
          env: makeEnv({ FNET_MCP_STATE_KEY: bad }),
          encoding: 'utf8',
          input: '',
          timeout: 15_000,
        });
        expect(r.status).toBe(1);
        expect(r.stderr).toContain('FNET_MCP_STATE_KEY');
        expect(r.stderr).toContain('32 bytes');
        if (bad.length > 0) expect(r.stderr).not.toContain(bad);
      }
    }

    let rustA1;
    let rustA2;
    let rustSync;
    let bunA;
    try {
      rustA1 = await startHttpServer(rustFlowBin, ['--cli-mode', 'mcp', '--mcp-transport', 'http'], { FNET_MCP_STATE_KEY: SHARED_KEY });
      rustA2 = await startHttpServer(rustFlowBin, ['--cli-mode', 'mcp', '--mcp-transport', 'http'], { FNET_MCP_STATE_KEY: SHARED_KEY });
      rustSync = await startHttpServer(rustSyncNodeBin, ['--cli-mode', 'mcp', '--mcp-transport', 'http'], { FNET_MCP_STATE_KEY: SHARED_KEY });
      bunA = await startHttpServer(process.execPath, [bunFlowCli, '--cli-mode', 'mcp', '--mcp-transport', 'http'], { FNET_MCP_STATE_KEY: SHARED_KEY });
      // 2. Shared key across two Rust instances
      const rr1 = await mcpPost2026(rustA1.url, makeCall2026(1, 'ask_a', {}));
      const rustToken = rr1.parsed.raw?.result?.requestState;
      expect(typeof rustToken).toBe('string');
      expect(rustToken.startsWith('rs1.')).toBe(true);

      const rr2 = await mcpPost2026(rustA2.url, makeCall2026(2, 'ask_a', {}, {
        requestState: rustToken,
        inputResponses: { q0: { action: 'accept', content: { first: 'rust-cross' } } },
      }));
      expect(typeof rr2.parsed.raw?.result?.requestState).toBe('string');

      // 3. Cross-runtime rejection (same FNET_MCP_STATE_KEY, no crash)
      const br1 = await mcpPost2026(bunA.url, makeCall2026(3, 'ask_a', {}));
      const bunToken = br1.parsed.raw?.result?.requestState;
      expect(typeof bunToken).toBe('string');
      expect(bunToken.startsWith('fn1.')).toBe(true);

      const bunToRust = await mcpPost2026(rustA1.url, makeCall2026(4, 'ask_a', {}, {
        requestState: bunToken,
        inputResponses: { q0: { action: 'accept', content: { first: 'x' } } },
      }));
      assertInvalidStateError(bunToRust.parsed, bunToken);

      const rustToBun = await mcpPost2026(bunA.url, makeCall2026(5, 'ask_a', {}, {
        requestState: rustToken,
        inputResponses: { q0: { action: 'accept', content: { first: 'x' } } },
      }));
      assertInvalidStateError(rustToBun.parsed, rustToken);

      // 4. Both servers still healthy after cross-runtime -32602
      const rustOk = await mcpPost2026(rustA1.url, makeCall2026(6, 'ask_a', {}));
      expect(typeof rustOk.parsed.raw?.result?.requestState).toBe('string');
      const bunOk = await mcpPost2026(bunA.url, makeCall2026(7, 'ask_a', {}));
      expect(typeof bunOk.parsed.raw?.result?.requestState).toBe('string');

      // 5. Unconditional redaction on Rust flow and sync Rust node (no secrets:)
      const rLeak = await mcpPost2026(rustA1.url, makeCall2026(8, 'leak_key', { msg: SHARED_KEY }));
      const rText = rLeak.parsed.raw?.result?.content?.[0]?.text || '';
      expect(rText).not.toContain(SHARED_KEY);
      expect(rText).toContain('[secret FNET_MCP_STATE_KEY]');

      const sLeak = await mcpPost2026(rustSync.url, makeCall2026(9, 'state-key-rust-sync-node', { msg: SHARED_KEY }));
      const sText = sLeak.parsed.raw?.result?.content?.[0]?.text || '';
      expect(sText).not.toContain(SHARED_KEY);
      expect(sText).toContain('[secret FNET_MCP_STATE_KEY]');
    } finally {
      await rustA1?.stop();
      await rustA2?.stop();
      await rustSync?.stop();
      await bunA?.stop();
    }
  }, 60_000);

  test.if(HAS_CARGO)('Rust removes FNET_MCP_STATE_KEY before threads in MCP mode (shell:, call: bin:, pipeline:, Command) while default mode passes it through', async () => {
    const dir = makeDir('fnet-557-pr2-env-rust-');
    const fakeBin = makeFakeCallBin(dir, 'envprobe557r');
    const shellOutFile = path.join(dir, 'rshell-has.txt');
    const shellProbe = path.join(dir, 'rshell-probe.js');
    fs.writeFileSync(
      shellProbe,
      `require('node:fs').writeFileSync(${JSON.stringify(shellOutFile)}, String(Object.prototype.hasOwnProperty.call(process.env, 'FNET_MCP_STATE_KEY')));\n`,
      'utf8'
    );
    const shellCmd = JSON.stringify(`bun ${shellProbe}`);
    const yml = `name: env-strip-rust
features:
  runtime:
    type: rust
  cli:
    enabled: true
    mcp:
      enabled: true
      http: true
flows:
  main:
    steps:
      - sh:
          shell: ${shellCmd}
      - cb:
          call: "bin:envprobe557r"
          result: cbRes
      - pl:
          pipeline: ${JSON.stringify(process.execPath)}
          format: json
          args:
            - "-e"
            - "console.log(JSON.stringify({ hasKey: Object.prototype.hasOwnProperty.call(process.env, 'FNET_MCP_STATE_KEY') }))"
          result: plRes
      - own:
          call: "src:own"
          result: ownRes
      - done:
          return:
            parentHas: 'e::std::env::var_os("FNET_MCP_STATE_KEY").is_some()'
            cbHas: 'e::v::cbRes.get("hasKey").cloned().unwrap_or(serde_json::Value::Null)'
            plHas: 'e::v::plRes.get("hasKey").cloned().unwrap_or(serde_json::Value::Null)'
            ownHas: 'e::v::ownRes.get("hasKey").cloned().unwrap_or(serde_json::Value::Null)'
  probe:
    tool: true
    steps:
      - sh:
          shell: ${shellCmd}
      - cb:
          call: "bin:envprobe557r"
          result: cbRes
      - pl:
          pipeline: ${JSON.stringify(process.execPath)}
          format: json
          args:
            - "-e"
            - "console.log(JSON.stringify({ hasKey: Object.prototype.hasOwnProperty.call(process.env, 'FNET_MCP_STATE_KEY') }))"
          result: plRes
      - own:
          call: "src:own"
          result: ownRes
      - done:
          return:
            parentHas: 'e::std::env::var_os("FNET_MCP_STATE_KEY").is_some()'
            cbHas: 'e::v::cbRes.get("hasKey").cloned().unwrap_or(serde_json::Value::Null)'
            plHas: 'e::v::plRes.get("hasKey").cloned().unwrap_or(serde_json::Value::Null)'
            ownHas: 'e::v::ownRes.get("hasKey").cloned().unwrap_or(serde_json::Value::Null)'
`;
    const ownRs = `pub fn default(_input: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    let out = std::process::Command::new(${JSON.stringify(process.execPath)})
        .args(["-e", "console.log(Object.prototype.hasOwnProperty.call(process.env, 'FNET_MCP_STATE_KEY'))"])
        .output()?;
    let has_key = String::from_utf8_lossy(&out.stdout).trim() == "true";
    Ok(serde_json::json!({ "hasKey": has_key }))
}
`;
    buildProject(FNET_CLI, dir, { 'fnet.yml': yml, 'src/own.rs': ownRs }, ['--mode', 'build'], {
      CARGO_TARGET_DIR: CARGO_TARGET.dir,
      RUSTFLAGS: '-D warnings',
    });
    const binPath = findBuiltBinary(dir, 'rust', 'env-strip-rust', CARGO_TARGET.dir);

    // 1. Default mode PASSES FNET_MCP_STATE_KEY through
    const defRun = spawnSync(binPath, ['--cli-mode', 'default', '--stdout-format', 'json'], {
      env: makeEnv({ FNET_MCP_STATE_KEY: ENV_TEST_KEY, HOME: fakeBin.homeDir }),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(defRun.status).toBe(0);
    expect(fs.readFileSync(shellOutFile, 'utf8')).toBe('true');
    const defParsed = JSON.parse(defRun.stdout.slice(defRun.stdout.lastIndexOf('{')));
    expect(defParsed).toEqual({ parentHas: true, cbHas: true, plHas: true, ownHas: true });

    // 2. MCP mode REMOVES FNET_MCP_STATE_KEY before threads so NO child (shell:, call: bin:, pipeline:, Command) sees it
    fs.rmSync(shellOutFile, { force: true });
    const mcpSrv = await startHttpServer(binPath, ['--cli-mode', 'mcp', '--mcp-transport', 'http'], {
      FNET_MCP_STATE_KEY: ENV_TEST_KEY,
      HOME: fakeBin.homeDir,
    });
    try {
      const mcpRes = await mcpPost2026(mcpSrv.url, makeCall2026(1, 'probe', {}));
      const mcpParsed = JSON.parse(mcpRes.parsed.raw?.result?.content?.[0]?.text || '{}');
      expect(fs.readFileSync(shellOutFile, 'utf8')).toBe('false');
      expect(mcpParsed).toEqual({ parentHas: false, cbHas: false, plHas: false, ownHas: false });
    } finally {
      await mcpSrv.stop();
    }
  }, 240_000);
});
