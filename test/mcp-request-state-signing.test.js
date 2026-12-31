import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  ROOT,
  FNET_CLI,
  FNODE_CLI,
  FRUN_CLI,
  SHARED_KEY,
  OTHER_KEY,
  SHORT_ASCII,
  SHORT_UTF8,
  ENV_TEST_KEY,
  createDirTracker,
  makeEnv,
  startHttpServer,
  mcpPost2026,
  makeCall2026,
  makePrompt2026,
  makeResource2026,
  tamperB64UrlByte,
  buildProject,
  findBuiltBinary,
  bunFlowSigningYml,
  bunNodeNoSecretsYml,
  makeFakeCallBin,
  assertInvalidStateError,
} from './helpers/mcp-request-state-signing.js';

const { makeDir, cleanup } = createDirTracker();

describe('MCP 2026-07-28 requestState signing, FNET_MCP_STATE_KEY, and child env isolation (Bun)', () => {
  let bunFlowDir;
  let bunFlowCli;
  let bunNodeDir;
  let bunNodeCli;

  beforeAll(() => {
    bunFlowDir = makeDir('fnet-557-pr2-bun-flow-');
    buildProject(FNET_CLI, bunFlowDir, { 'fnet.yml': bunFlowSigningYml() }, ['--mode', 'build']);
    bunFlowCli = findBuiltBinary(bunFlowDir, 'bun', 'state-sign-bun');

    bunNodeDir = makeDir('fnet-557-pr2-bun-node-');
    buildProject(
      FNODE_CLI,
      bunNodeDir,
      {
        'fnode.yml': bunNodeNoSecretsYml(),
        'src/index.js': `export default async function (input) { throw new Error('node-leak=' + (input?.msg || '')); }\n`,
      },
      []
    );
    bunNodeCli = findBuiltBinary(bunNodeDir, 'bun', 'state-key-bun-node');
  }, 180_000);

  afterAll(() => {
    cleanup();
  });

  test('Bun builds flow and node MCP v2 servers without secrets:', () => {
    expect(fs.existsSync(bunFlowCli)).toBe(true);
    expect(fs.existsSync(bunNodeCli)).toBe(true);
  }, 60_000);

  test('Bun signs 2026-07-28 requestState across tools, prompts, resources, and receive: ask until: and rejects tampered/mismatched tokens with -32602', async () => {
    let serverA;
    let serverB;
    try {
      serverA = await startHttpServer(process.execPath, [bunFlowCli, '--cli-mode', 'mcp', '--mcp-transport', 'http'], {
        FNET_MCP_STATE_KEY: SHARED_KEY,
      });
      serverB = await startHttpServer(process.execPath, [bunFlowCli, '--cli-mode', 'mcp', '--mcp-transport', 'http'], {
        FNET_MCP_STATE_KEY: OTHER_KEY,
      });
      // 1. Happy path tools/call + canonical key order ({a:1,b:2} -> {b:2,a:1})
      const r1 = await mcpPost2026(serverA.url, makeCall2026(1, 'ask_a', { a: 1, b: 2 }));
      const token1 = r1.parsed.raw?.result?.requestState;
      expect(typeof token1).toBe('string');
      expect(token1.startsWith('fn1.')).toBe(true);

      const r2 = await mcpPost2026(serverA.url, makeCall2026(2, 'ask_a', { b: 2, a: 1 }, {
        requestState: token1,
        inputResponses: { q0: { action: 'accept', content: { first: 'hello' } } },
      }));
      const token2 = r2.parsed.raw?.result?.requestState;
      expect(typeof token2).toBe('string');
      expect(token2.startsWith('fn1.')).toBe(true);

      const r3 = await mcpPost2026(serverA.url, makeCall2026(3, 'ask_a', { a: 1, b: 2 }, {
        requestState: token2,
        inputResponses: { q1: { action: 'accept', content: { second: 'world' } } },
      }));
      expect(r3.parsed.raw?.result?.isError).toBeUndefined();
      const body3 = JSON.parse(r3.parsed.raw?.result?.content?.[0]?.text || '{}');
      expect(body3).toEqual({ first: 'hello', second: 'world', a: 1, b: 2 });

      // 2. Reject empty, corrupt, unsigned base64url JSON, tampered payload, tampered MAC
      const unsignedLegacy = Buffer.from(JSON.stringify({ answers: [], asking: 'First?', progressed: 0 }), 'utf8').toString('base64url');
      const [, payloadB64, macB64] = token1.split('.');
      const forgedPayload = Buffer.from(JSON.stringify({ answers: [{ action: 'accept', content: { first: 'evil' }, message: 'First?' }], asking: 'Second?', progressed: 0 }), 'utf8').toString('base64url');
      const badMac = tamperB64UrlByte(macB64);

      for (const badToken of ['', 'not-a-token', unsignedLegacy, `fn1.${forgedPayload}.${macB64}`, `fn1.${payloadB64}.${badMac}`]) {
        const res = await mcpPost2026(serverA.url, makeCall2026(10, 'ask_a', { a: 1, b: 2 }, {
          requestState: badToken,
          inputResponses: { q0: { action: 'accept', content: { first: 'x' } } },
        }));
        assertInvalidStateError(res.parsed, badToken);
      }

      // 3. Wrong key (serverB)
      const wrongKeyRes = await mcpPost2026(serverB.url, makeCall2026(11, 'ask_a', { a: 1, b: 2 }, {
        requestState: token1,
        inputResponses: { q0: { action: 'accept', content: { first: 'x' } } },
      }));
      assertInvalidStateError(wrongKeyRes.parsed, token1);

      // 4. Wrong target (ask_a token replayed on ask_b)
      const wrongTargetRes = await mcpPost2026(serverA.url, makeCall2026(12, 'ask_b', { a: 1, b: 2 }, {
        requestState: token1,
        inputResponses: { q0: { action: 'accept', content: { first: 'x' } } },
      }));
      assertInvalidStateError(wrongTargetRes.parsed, token1);

      // 5. Wrong args ({a:1,b:2} token replayed with {a:99,b:2})
      const wrongArgsRes = await mcpPost2026(serverA.url, makeCall2026(13, 'ask_a', { a: 99, b: 2 }, {
        requestState: token1,
        inputResponses: { q0: { action: 'accept', content: { first: 'x' } } },
      }));
      assertInvalidStateError(wrongArgsRes.parsed, token1);

      // 6. __proto__ args distinction (unit-tested directly on codec; MCP SDK's Zod request schema strips __proto__ before dispatch)
      const rsSrc = fs.readFileSync(path.join(ROOT, 'template/fnet/bun/src/cli/v2/modes/mcp/v2/tools/request-state.njk'), 'utf8')
        .replace(/^\{#[\s\S]*?#\}\s*/, '');
      const makeCodec = new Function('crypto', 'ProtocolError', 'ProtocolErrorCode', `${rsSrc}\nreturn createMcpRequestStateCodec;`);
      class FakeProtocolError extends Error { constructor(code, message) { super(message); this.code = code; } }
      const unitCodec = makeCodec(crypto, FakeProtocolError, { InvalidParams: -32602 })(Buffer.from(SHARED_KEY, 'utf8'));
      const pArg1 = JSON.parse('{"__proto__":{"x":1}}');
      const pArg2 = JSON.parse('{"__proto__":{"x":2}}');
      const pUnitTok = unitCodec.seal('tools/call', 'ask_a', pArg1, { answers: [], asking: 'First?' });
      expect(unitCodec.open('tools/call', 'ask_a', JSON.parse('{"__proto__":{"x":1}}'), pUnitTok)).toEqual({ answers: [], asking: 'First?' });
      expect(() => unitCodec.open('tools/call', 'ask_a', pArg2, pUnitTok)).toThrow();
      // Nested object canonical key order also matches
      const nestedTok = unitCodec.seal('tools/call', 'ask_a', { outer: { z: 1, a: [2, 3] }, k: true }, { ok: 1 });
      expect(unitCodec.open('tools/call', 'ask_a', { k: true, outer: { a: [2, 3], z: 1 } }, nestedTok)).toEqual({ ok: 1 });

      // 7. Wrong method (tools/call token replayed on prompts/get and resources/read)
      const wrongMethodPrompt = await mcpPost2026(serverA.url, makePrompt2026(16, 'ask_prompt', {}, {
        requestState: token1,
        inputResponses: { q0: { action: 'accept', content: { topic: 'x' } } },
      }));
      assertInvalidStateError(wrongMethodPrompt.parsed, token1);

      const wrongMethodResource = await mcpPost2026(serverA.url, makeResource2026(17, 'demo://notes/1', {
        requestState: token1,
        inputResponses: { q0: { action: 'accept', content: { note: 'x' } } },
      }));
      assertInvalidStateError(wrongMethodResource.parsed, token1);

      // 8. prompts/get happy path + mismatch
      const p1 = await mcpPost2026(serverA.url, makePrompt2026(18, 'ask_prompt', {}));
      const pTok = p1.parsed.raw?.result?.requestState;
      expect(pTok?.startsWith('fn1.')).toBe(true);
      const p2 = await mcpPost2026(serverA.url, makePrompt2026(19, 'ask_prompt', {}, {
        requestState: pTok,
        inputResponses: { q0: { action: 'accept', content: { topic: 'cats' } } },
      }));
      expect(p2.parsed.raw?.result?.messages?.[0]?.content?.text).toBe('cats');

      // 9. resources/read happy path + wrong URI target
      const res1 = await mcpPost2026(serverA.url, makeResource2026(20, 'demo://notes/42'));
      const resTok = res1.parsed.raw?.result?.requestState;
      expect(resTok?.startsWith('fn1.')).toBe(true);
      const resBadUri = await mcpPost2026(serverA.url, makeResource2026(21, 'demo://notes/99', {
        requestState: resTok,
        inputResponses: { q0: { action: 'accept', content: { note: 'hi' } } },
      }));
      assertInvalidStateError(resBadUri.parsed, resTok);
      const res2 = await mcpPost2026(serverA.url, makeResource2026(22, 'demo://notes/42', {
        requestState: resTok,
        inputResponses: { q0: { action: 'accept', content: { note: 'hi' } } },
      }));
      expect(res2.parsed.raw?.result?.contents?.[0]?.text).toBe('note:42:hi');

      // 10. receive: { ask } with until: tampered askingUntil
      const u1 = await mcpPost2026(serverA.url, makeCall2026(23, 'ask_until', {}));
      const uTok = u1.parsed.raw?.result?.requestState;
      expect(uTok?.startsWith('fn1.')).toBe(true);
      const [, uPayloadB64, uMacB64] = uTok.split('.');
      const uParsed = JSON.parse(Buffer.from(uPayloadB64, 'base64url').toString('utf8'));
      expect(typeof uParsed.askingUntil).toBe('string');
      const uTampered = Buffer.from(JSON.stringify({ ...uParsed, askingUntil: '2099-01-01T00:00:00.000Z' }), 'utf8').toString('base64url');
      const uBadRes = await mcpPost2026(serverA.url, makeCall2026(24, 'ask_until', {}, {
        requestState: `fn1.${uTampered}.${uMacB64}`,
        inputResponses: { q0: { action: 'accept', content: { ok: true } } },
      }));
      assertInvalidStateError(uBadRes.parsed, uTampered);
      const u2 = await mcpPost2026(serverA.url, makeCall2026(25, 'ask_until', {}, {
        requestState: uTok,
        inputResponses: { q0: { action: 'accept', content: { ok: true } } },
      }));
      const uBody = JSON.parse(u2.parsed.raw?.result?.content?.[0]?.text || '{}');
      expect(uBody.ans?.asked).toBe(true);
      expect(uBody.ans?.data?.ok).toBe(true);

      // 11. Shared key across restart (serverA2 with same SHARED_KEY completes token1)
      const serverA2 = await startHttpServer(process.execPath, [bunFlowCli, '--cli-mode', 'mcp', '--mcp-transport', 'http'], {
        FNET_MCP_STATE_KEY: SHARED_KEY,
      });
      try {
        const restarted = await mcpPost2026(serverA2.url, makeCall2026(26, 'ask_a', { a: 1, b: 2 }, {
          requestState: token1,
          inputResponses: { q0: { action: 'accept', content: { first: 'restarted' } } },
        }));
        expect(typeof restarted.parsed.raw?.result?.requestState).toBe('string');
      } finally {
        await serverA2.stop();
      }
    } finally {
      await serverA?.stop();
      await serverB?.stop();
    }
  }, 60_000);

  test('Bun short FNET_MCP_STATE_KEY fails fast without echoing value, and unconditional redaction works without secrets:', async () => {
    for (const bad of ['', SHORT_ASCII, SHORT_UTF8]) {
      const r = spawnSync(process.execPath, [bunFlowCli, '--cli-mode', 'mcp', '--mcp-transport', 'stdio'], {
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

    // Flow MCP error redaction without secrets:
    let flowSrv;
    let nodeSrv;
    try {
      flowSrv = await startHttpServer(process.execPath, [bunFlowCli, '--cli-mode', 'mcp', '--mcp-transport', 'http'], {
        FNET_MCP_STATE_KEY: SHARED_KEY,
      });
      nodeSrv = await startHttpServer(process.execPath, [bunNodeCli, '--cli-mode', 'mcp', '--mcp-transport', 'http'], {
        FNET_MCP_STATE_KEY: SHARED_KEY,
      });
      const fLeak = await mcpPost2026(flowSrv.url, makeCall2026(1, 'leak_key', { msg: SHARED_KEY }));
      const fText = fLeak.parsed.raw?.result?.content?.[0]?.text || '';
      expect(fText).not.toContain(SHARED_KEY);
      expect(fText).toContain('[secret FNET_MCP_STATE_KEY]');

      const nLeak = await mcpPost2026(nodeSrv.url, makeCall2026(2, 'state-key-bun-node', { msg: SHARED_KEY }));
      const nText = nLeak.parsed.raw?.result?.content?.[0]?.text || '';
      expect(nText).not.toContain(SHARED_KEY);
      expect(nText).toContain('[secret FNET_MCP_STATE_KEY]');
    } finally {
      await flowSrv?.stop();
      await nodeSrv?.stop();
    }

    // MCP startup removes FNET_MCP_STATE_KEY from process.env while two independent processes share the key.
    const inProcScript = `
      process.env.FNET_MCP_STATE_KEY = ${JSON.stringify(SHARED_KEY)};
      process.argv = [process.execPath, 'single', '--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0'];
      await import(${JSON.stringify(bunFlowCli)});
      console.log('STILL_SET=' + Object.prototype.hasOwnProperty.call(process.env, 'FNET_MCP_STATE_KEY'));
    `;
    const proc = spawn(process.execPath, ['-e', inProcScript], {
      env: makeEnv({ FNET_MCP_STATE_KEY: SHARED_KEY }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    proc.stdout.on('data', (d) => { out += d.toString('utf8'); });
    proc.stderr.on('data', (d) => { out += d.toString('utf8'); });
    try {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        if (out.includes('STILL_SET=') && out.includes('MCP endpoint:')) break;
        if (proc.exitCode !== null) throw new Error(`Env-check server exited early (${proc.exitCode}): ${out}`);
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(out).toContain('STILL_SET=false');
    } finally {
      try { proc.kill('SIGTERM'); } catch {}
      await Promise.race([
        new Promise((resolve) => proc.once('exit', resolve)),
        new Promise((resolve) => setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} resolve(); }, 3_000)),
      ]);
    }
  }, 60_000);

  test('Bun removes FNET_MCP_STATE_KEY in MCP mode (shell:, call: bin:, pipeline:, project fn) while default mode and frun pass it through', async () => {
    const dir = makeDir('fnet-557-pr2-env-bun-');
    const fakeBin = makeFakeCallBin(dir, 'envprobe557b');
    const shellOutFile = path.join(dir, 'shell-has.txt');
    const shellProbe = path.join(dir, 'shell-probe.js');
    fs.writeFileSync(
      shellProbe,
      `require('node:fs').writeFileSync(${JSON.stringify(shellOutFile)}, String(Object.prototype.hasOwnProperty.call(process.env, 'FNET_MCP_STATE_KEY')));\n`,
      'utf8'
    );
    const shellCmd = JSON.stringify(`bun ${shellProbe}`);
    const yml = `name: env-strip-bun
features:
  runtime:
    type: bun
  cli:
    enabled: true
    mcp:
      enabled: true
      sdk: 2
      http: true
commands:
  check:
    - "bun -e \\"console.log('FRUN_HAS=' + Object.prototype.hasOwnProperty.call(process.env, 'FNET_MCP_STATE_KEY'))\\""
flows:
  main:
    steps:
      - sh:
          shell: ${shellCmd}
      - cb:
          call: "bin:envprobe557b"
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
          return: 'e::({ parentHas: Object.prototype.hasOwnProperty.call(process.env, "FNET_MCP_STATE_KEY"), cbHas: v.cbRes?.hasKey, plHas: v.plRes?.hasKey, ownHas: v.ownRes?.hasKey })'
  probe:
    tool: true
    steps:
      - sh:
          shell: ${shellCmd}
      - cb:
          call: "bin:envprobe557b"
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
          return: 'e::({ parentHas: Object.prototype.hasOwnProperty.call(process.env, "FNET_MCP_STATE_KEY"), cbHas: v.cbRes?.hasKey, plHas: v.plRes?.hasKey, ownHas: v.ownRes?.hasKey })'
`;
    const ownJs = `import { spawnSync } from 'node:child_process';
export default function () {
  const r = spawnSync(process.execPath, ['-e', "console.log(Object.prototype.hasOwnProperty.call(process.env, 'FNET_MCP_STATE_KEY'))"], { encoding: 'utf8' });
  return { hasKey: r.stdout.trim() === 'true' };
}
`;
    buildProject(FNET_CLI, dir, { 'fnet.yml': yml, 'src/own.js': ownJs }, ['--mode', 'build']);
    const cliPath = findBuiltBinary(dir, 'bun', 'env-strip-bun');

    // 1. Default mode PASSES FNET_MCP_STATE_KEY through to all children (parent flow is NOT the MCP server)
    const defRun = spawnSync(process.execPath, [cliPath, '--cli-mode', 'default', '--stdout-format', 'json'], {
      env: makeEnv({ FNET_MCP_STATE_KEY: ENV_TEST_KEY, HOME: fakeBin.homeDir }),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(defRun.status).toBe(0);
    expect(fs.readFileSync(shellOutFile, 'utf8')).toBe('true');
    const defParsed = JSON.parse(defRun.stdout.slice(defRun.stdout.lastIndexOf('{')));
    expect(defParsed).toEqual({ parentHas: true, cbHas: true, plHas: true, ownHas: true });

    // 2. frun PASSES FNET_MCP_STATE_KEY through so `FNET_MCP_STATE_KEY=... frun serve` works
    const frun = spawnSync(process.execPath, [FRUN_CLI, 'check'], {
      cwd: dir,
      env: makeEnv({ FNET_MCP_STATE_KEY: ENV_TEST_KEY, HOME: fakeBin.homeDir }),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(frun.status).toBe(0);
    const frunCombined = frun.stdout + frun.stderr;
    expect(frunCombined).toContain('FRUN_HAS=true');
    expect(frunCombined).not.toContain('FRUN_HAS=false');

    // 3. MCP mode REMOVES FNET_MCP_STATE_KEY from process.env so NO child (shell:, call: bin:, pipeline:, own spawnSync) sees it
    fs.rmSync(shellOutFile, { force: true });
    const mcpSrv = await startHttpServer(process.execPath, [cliPath, '--cli-mode', 'mcp', '--mcp-transport', 'http'], {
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
  }, 120_000);

  test('startHttpServer terminates its child process when readiness times out', async () => {
    const dir = makeDir('fnet-557-pr2-startup-kill-');
    const pidFile = path.join(dir, 'child.pid');
    const script = `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 60000);`;
    await expect(
      startHttpServer(process.execPath, ['-e', script], {}, { timeoutMs: 3000 })
    ).rejects.toThrow();
    expect(fs.existsSync(pidFile)).toBe(true);
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    expect(pid).toBeGreaterThan(0);
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  }, 15_000);
});
