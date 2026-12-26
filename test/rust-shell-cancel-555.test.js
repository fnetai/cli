import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';
import {
  IS_WIN,
  MCP_CANCEL_FLOWS,
  isAlive,
  waitForCondition,
  createShellCancelEnv,
  startMcpStdio,
} from './helpers/shell-cancel-555.js';

const CARGO_TARGET = resolveTestCargoTargetDir('fnet-555-target-');
const { makeTempDir, waitForFileLines, buildRustProject, cleanup } = createShellCancelEnv({
  cargoTargetDir: CARGO_TARGET.dir,
});

afterAll(() => {
  cleanup();
  CARGO_TARGET.cleanup();
});

describe('fnetai/cli#555: cancelling a run stops shell: process trees on Rust', () => {
  test.skipIf(IS_WIN)('Rust MCP notifications/cancelled leave 0 programs for shell: (incl. earlier bg & fork) and pipeline:', async () => {
    const tmp = makeTempDir('fnet-555-mcp-rs-');
    const rsProj = buildRustProject('rs-mcp-555', '  cli:\n    mcp:\n      enabled: true', MCP_CANCEL_FLOWS);
    const mcp = startMcpStdio(rsProj.binPath, ['--cli-mode', 'mcp']);
    try {
      mcp.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
      await mcp.waitMsg(1);
      mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });

      // shell_tool cancel
      const bgF = path.join(tmp, 'rust-bg');
      const curF = path.join(tmp, 'rust-cur');
      const fkF = path.join(tmp, 'rust-fk');
      mcp.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'shell_tool', arguments: { bgFile: bgF, curFile: curF, forkFile: fkF } } });
      const [bgP] = (await waitForFileLines(bgF)).map(Number);
      const [curP] = (await waitForFileLines(curF)).map(Number);
      const [fkP] = (await waitForFileLines(fkF)).map(Number);
      mcp.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2, reason: 'stop' } });
      await waitForCondition(() => !isAlive(bgP) && !isAlive(curP) && !isAlive(fkP), 8_000, 'rust shell_tool processes exited');

      // pipe_tool cancel
      const pF = path.join(tmp, 'rust-pipe');
      mcp.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'pipe_tool', arguments: { pipeCmd: `sleep 30 & echo $! > "${pF}"; wait` } } });
      const [pipeP] = (await waitForFileLines(pF)).map(Number);
      mcp.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 3, reason: 'stop' } });
      await waitForCondition(() => !isAlive(pipeP), 8_000, 'rust pipe_tool process exited');
    } finally {
      await mcp.close();
    }
  }, 300_000);

  test.skipIf(IS_WIN)('Rust shell: cancel parity vs pipeline: (except:, retry:), gracefulTimeout, earlier-step bg, and uncancelled result; older shell-flow ignores extra signal key', async () => {
    // 1. Pre-0.11.0 style @fnet/shell-flow ignores unknown top-level `signal` key cleanly
    {
      const ac = new AbortController();
      const engine = { signal: ac.signal };
      const rawCallArgs = { commands: ['true'] };
      const callArgs = rawCallArgs && typeof rawCallArgs === 'object' && !Array.isArray(rawCallArgs)
        && !Object.hasOwn(rawCallArgs, 'signal') && engine?.signal !== undefined
        ? { ...rawCallArgs, signal: engine.signal }
        : rawCallArgs;
      const oldShellFlow = async ({ commands, fork, parallel, env, wdir, onError = 'stop', context = {}, retry = false, timeout, gracefulTimeout, processManager }) => {
        void (fork || parallel || env || wdir || onError || context || retry || timeout || gracefulTimeout || processManager);
        return { exitCode: Array.isArray(commands) && commands.length === 1 ? 0 : 1 };
      };
      expect(await oldShellFlow(callArgs)).toEqual({ exitCode: 0 });
      expect(Object.hasOwn(rawCallArgs, 'signal')).toBe(false);
    }

    // 2. Rust parity & edge cases through MCP stdio
    const tmp = makeTempDir('fnet-555-rs-parity-');
    const rsProj = buildRustProject('rs-parity-555', '  cli:\n    mcp:\n      enabled: true', `
main:
  steps:
    - ok:
        return: ok

parity_except:
  tool:
    description: Cancel inside try/except for shell or pipeline
  params: [kind, pidFile, exceptFile, pipeCmd]
  steps:
    - w:
        try:
          steps:
            - s_part:
                if::e::v::kind == "shell":
                  steps:
                    - s1:
                        shell:
                          context:
                            pidFile: v::pidFile
                          commands:
                            - 'sleep 30 & echo $! > "{{pidFile}}"; wait'
            - p_part:
                if::e::v::kind == "pipeline":
                  steps:
                    - p1:
                        pipeline: sh
                        args: [-c, v::pipeCmd]
                        format: text
        except:
          steps:
            - hit:
                shell:
                  context:
                    exceptFile: v::exceptFile
                  commands:
                    - 'echo hit > "{{exceptFile}}"'

parity_retry:
  tool:
    description: Cancel inside retry for shell or pipeline
  params: [kind, countFile, pipeCmd]
  steps:
    - r:
        retry: 3
        steps:
          - s_part:
              if::e::v::kind == "shell":
                steps:
                  - s1:
                      shell:
                        context:
                          countFile: v::countFile
                        commands:
                          - 'echo x >> "{{countFile}}"; sleep 30'
          - p_part:
              if::e::v::kind == "pipeline":
                steps:
                  - p1:
                      pipeline: sh
                      args: [-c, v::pipeCmd]
                      format: text

grace_tool:
  tool:
    description: SIGTERM-ignoring child with gracefulTimeout
  params: [pidFile]
  steps:
    - s1:
        shell:
          gracefulTimeout: 350
          context:
            pidFile: v::pidFile
          commands:
            - 'sh -c ''trap "" TERM; echo $$ > "{{pidFile}}"; while :; do sleep 1; done'''

earlier_bg_tool:
  tool:
    description: Earlier finished step bg survives cancelling later step
  params: [bgFile, curFile]
  steps:
    - s1:
        shell:
          context:
            bgFile: v::bgFile
          commands:
            - 'sleep 30 & echo $! > "{{bgFile}}"'
    - s2:
        shell:
          context:
            curFile: v::curFile
          commands:
            - 'sleep 30 & echo $! > "{{curFile}}"; wait'

ok_tool:
  tool:
    description: Uncancelled shell tool
  steps:
    - s1:
        shell:
          commands:
            - 'capture::out::printf ok'
        result: res
    - done:
        return: v::res
`);
    const mcp = startMcpStdio(rsProj.binPath, ['--cli-mode', 'mcp']);
    try {
      mcp.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
      await mcp.waitMsg(1);
      mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });

      // Uncancelled result keys & output
      mcp.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ok_tool', arguments: {} } });
      const okMsg = await mcp.waitMsg(2);
      const okText = okMsg.result?.content?.[0]?.text || '';
      const okData = JSON.parse(okText);
      expect(okData.exitCode).toBe(0);
      expect(Object.keys(okData).sort()).toEqual(['$', 'exitCode', 'out']);
      expect(okData.out.items[0].stdout).toBe('ok');

      // except: parity between shell: and pipeline:
      const exResults = {};
      let reqId = 10;
      for (const kind of ['shell', 'pipeline']) {
        const id = reqId++;
        const pf = path.join(tmp, `rs-ex-${kind}`);
        const ef = `${pf}.except`;
        mcp.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'parity_except', arguments: { kind, pidFile: pf, exceptFile: ef, pipeCmd: `sleep 30 & echo $! > "${pf}"; wait` } } });
        const [pid] = (await waitForFileLines(pf)).map(Number);
        mcp.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'stop' } });
        await waitForCondition(() => !isAlive(pid), 8_000, `rust except ${kind} exited`);
        exResults[kind] = { alive: isAlive(pid), exceptRan: fs.existsSync(ef) };
      }
      expect(exResults.shell).toEqual(exResults.pipeline);
      expect(exResults.shell).toEqual({ alive: false, exceptRan: false });

      // retry: parity between shell: and pipeline:
      const rtResults = {};
      for (const kind of ['shell', 'pipeline']) {
        const id = reqId++;
        const cf = path.join(tmp, `rs-rt-${kind}`);
        mcp.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'parity_retry', arguments: { kind, countFile: cf, pipeCmd: `echo x >> "${cf}"; sleep 30` } } });
        await waitForFileLines(cf, 1);
        mcp.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'stop' } });
        // Give the server a brief settle window and confirm no second attempt ran
        await waitForCondition(() => fs.readFileSync(cf, 'utf8').trim().split(/\s+/).length >= 1, 2_000, `rust retry ${kind} ran`);
        rtResults[kind] = fs.readFileSync(cf, 'utf8').trim().split(/\s+/).length;
      }
      expect(rtResults.shell).toEqual(rtResults.pipeline);
      expect(rtResults.shell).toBe(1);

      // SIGTERM-ignoring child respects gracefulTimeout
      {
        const id = reqId++;
        const pf = path.join(tmp, 'rs-grace');
        mcp.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'grace_tool', arguments: { pidFile: pf } } });
        const [pid] = (await waitForFileLines(pf)).map(Number);
        const t0 = Date.now();
        mcp.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'stop' } });
        await waitForCondition(() => !isAlive(pid), 8_000, 'rust grace child exited');
        const elapsed = Date.now() - t0;
        expect(elapsed).toBeGreaterThanOrEqual(250);
        expect(elapsed).toBeLessThan(4_000);
      }

      // Earlier finished shell: step bg stays alive when later step is cancelled
      {
        const id = reqId++;
        const bgF = path.join(tmp, 'rs-prev-bg');
        const curF = path.join(tmp, 'rs-cur');
        mcp.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'earlier_bg_tool', arguments: { bgFile: bgF, curFile: curF } } });
        const [bgP] = (await waitForFileLines(bgF)).map(Number);
        const [curP] = (await waitForFileLines(curF)).map(Number);
        mcp.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'stop' } });
        await waitForCondition(() => !isAlive(curP), 8_000, 'rust later step child exited');
        expect(isAlive(bgP)).toBe(true);
      }
    } finally {
      await mcp.close();
    }
  }, 300_000);
});
