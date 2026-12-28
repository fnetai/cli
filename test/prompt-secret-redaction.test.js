import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  SECRET,
  IDEM_ENV,
  IDEM_BUN_YML,
  createDirTracker,
  startServer,
  mcpPost,
  bunProjectYml,
  buildProject,
  verifyMcp2026,
  verifyMcp2025,
  verifyA2a,
  verifyEdgeFlow,
  verifyLateRead,
  verifyA2aLateFresh,
} from './helpers/prompt-secret-redaction.js';

const { makeDir, cleanup } = createDirTracker();

afterAll(() => {
  cleanup();
});

describe('prompt secret redaction and value safety (Bun MCP & A2A)', () => {
  test('Bun: MCP 2025-11-25, MCP 2026-07-28, A2A 1.0, and type: form', async () => {
    const dir = makeDir('fnet-557-bun-');
    fs.writeFileSync(path.join(dir, 'fnet.yml'), bunProjectYml(), 'utf8');
    buildProject(dir);
    const entry = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');

    const mcpSrv = await startServer(process.execPath, [entry, '--cli-mode', 'mcp', '--mcp-transport', 'http'], { TOK: SECRET });
    try {
      await verifyMcp2026(mcpSrv.port, 'bun', { checkForm: true });
      await verifyMcp2025(mcpSrv.port);
      expect(mcpSrv.getLogs()).not.toContain(SECRET);
    } finally {
      await mcpSrv.stop();
    }

    const a2aSrv = await startServer(process.execPath, [entry, '--cli-mode', 'a2a', '--cli-verbose'], { TOK: SECRET });
    try {
      await verifyA2a(a2aSrv.port);
      expect(a2aSrv.getLogs()).not.toContain(SECRET);
    } finally {
      await a2aSrv.stop();
    }
  }, 120_000);

  test('non-secret Bun MCP/A2A project builds and calls cleanly (no ReferenceError)', async () => {
    const dir = makeDir('fnet-557-bun-nosec-');
    fs.writeFileSync(path.join(dir, 'fnet.yml'), `name: nosec-557-bun
features:
  runtime:
    type: bun
  cli:
    enabled: true
    mcp:
      enabled: true
      sdk: 2
      http: true
    a2a:
      enabled: true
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
          return: "e::v.r.v"
`, 'utf8');
    buildProject(dir);
    const entry = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');
    const mcpSrv = await startServer(process.execPath, [entry, '--cli-mode', 'mcp', '--mcp-transport', 'http']);
    try {
      const url = `http://127.0.0.1:${mcpSrv.port}/mcp`;
      const call = await mcpPost(url, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'ask_plain',
          arguments: {},
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
          },
        },
      }, { 'Mcp-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/call', 'Mcp-Name': 'ask_plain' });
      expect(call.parsed.raw.result.resultType).toBe('input_required');
      expect(call.parsed.raw.result.inputRequests.q0.params.requestedSchema.properties.v.default).toBe('alice');
    } finally {
      await mcpSrv.stop();
    }
  }, 120_000);

  test('Bun: idempotent redaction (token="token", other="secret") and late-read enum normalization', async () => {
    const bunDir = makeDir('fnet-557-idem-bun-');
    fs.writeFileSync(path.join(bunDir, 'fnet.yml'), IDEM_BUN_YML, 'utf8');
    buildProject(bunDir);
    const bunEntry = path.join(bunDir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');

    // Unit-check Bun redact() + createEnvRedactor() idempotency directly
    const everKey = Symbol.for('fnet.secrets.read');
    const prevEver = globalThis[everKey];
    const prevEntries = prevEver instanceof Map ? [...prevEver.entries()] : null;
    try {
      const secMod = await import(path.join(bunDir, '.workspace', 'bun', 'src', 'default', 'secrets.js'));
      const sInstance = new secMod.Secrets(async (name) => (name === 'token' ? 'token' : 'secret'));
      await sInstance.read('token');
      await sInstance.read('other');
      const once = secMod.redact('use token and secret');
      expect(once).toBe('use [secret token] and [secret other]');
      expect(secMod.redact(once)).toBe(once);
      const envRed = secMod.createEnvRedactor(IDEM_ENV);
      expect(envRed.redact(envRed.redact('use token and secret'))).toBe('use [secret token] and [secret other]');
    } finally {
      const cur = globalThis[everKey];
      if (cur instanceof Map) {
        cur.clear();
        if (prevEntries) {
          for (const [k, v] of prevEntries) cur.set(k, v);
        }
      }
      if (!(prevEver instanceof Map)) delete globalThis[everKey];
    }

    // Run Bun MCP & A2A (fresh processes for late_ask so secret isn't read yet)
    const bunMcpIdem = await startServer(process.execPath, [bunEntry, '--cli-mode', 'mcp', '--mcp-transport', 'http'], IDEM_ENV);
    try { await verifyEdgeFlow(bunMcpIdem.port, 'bun'); } finally { await bunMcpIdem.stop(); }
    const bunMcpLate = await startServer(process.execPath, [bunEntry, '--cli-mode', 'mcp', '--mcp-transport', 'http'], IDEM_ENV);
    try { await verifyLateRead(bunMcpLate.port, 'mcp'); } finally { await bunMcpLate.stop(); }
    const bunA2aIdem = await startServer(process.execPath, [bunEntry, '--cli-mode', 'a2a'], IDEM_ENV);
    try { await verifyLateRead(bunA2aIdem.port, 'a2a'); } finally { await bunA2aIdem.stop(); }
    const bunA2aLate = await startServer(process.execPath, [bunEntry, '--cli-mode', 'a2a'], IDEM_ENV);
    try { await verifyA2aLateFresh(bunA2aLate.port); } finally { await bunA2aLate.stop(); }
  }, 120_000);
});
