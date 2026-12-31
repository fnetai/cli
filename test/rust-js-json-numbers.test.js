import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const TEST_TIMEOUT = 240_000;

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

async function wsSingleRoundTrip(url, message) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error('WS timeout'));
    }, 10_000);
    ws.onopen = () => ws.send(message);
    ws.onmessage = (ev) => {
      clearTimeout(timer);
      const text = typeof ev.data === 'string' ? ev.data : new TextDecoder().decode(ev.data);
      ws.close();
      resolve(text);
    };
    ws.onerror = (err) => {
      clearTimeout(timer);
      reject(err);
    };
  });
}

async function mcpStdioCallTool(cmd, args, toolName) {
  const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  try {
    const lines = [];
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        if (line) lines.push(line);
        buf = buf.slice(nl + 1);
        nl = buf.indexOf('\n');
      }
    });

    const init = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'num-test', version: '1.0.0' },
      },
    });
    const call = JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: toolName, arguments: {} },
    });

    child.stdin.write(init + '\n');
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('MCP init timeout')), 10_000);
      const iv = setInterval(() => {
        if (lines.length >= 1) {
          clearInterval(iv);
          clearTimeout(t);
          resolve();
        }
      }, 20);
    });
    child.stdin.write(call + '\n');
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('MCP call timeout')), 10_000);
      const iv = setInterval(() => {
        if (lines.length >= 2) {
          clearInterval(iv);
          clearTimeout(t);
          resolve();
        }
      }, 20);
    });

    return lines[1];
  } finally {
    child.stdin.end();
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((r) => child.once('exit', r));
    }
  }
}

describe('Rust JS-parity JSON number formatting (#276 + #358)', () => {
  const cargoTarget = resolveTestCargoTargetDir('fnet-276-js-json-target-');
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
    'Bun–Rust node twin matches JS JSON.stringify byte-for-byte across CLI, pipeline, call/1, HTTP, webhook, WS, and MCP (plus exact >2^53 integers)',
    async () => {
      const bunDir = makeTempDir('fnet-276-bun-node-', {
        'fnode.yml': `name: num-twin
features:
  s::runtime.type: bun
  app: false
  cli:
    host: 127.0.0.1
    pipeline: { enabled: true }
    http: { enabled: true }
    webhook: { enabled: true }
    websocket: { enabled: true }
    mcp:
      enabled: true
      http: true
      ws: true
      tool:
        output: true
output:
  type: object
`,
        'src/index.js': `export default async (input) => {
  if (input && input.echo) return input;
  return {
    a_zero: 0.0,
    b_neg_zero: -0.0,
    c_one: 1.0,
    d_neg_one: -1.0,
    e_hundred: 1e2,
    f_frac: 1.5,
    g_neg_frac: -2.5,
    h_safe_max: 9007199254740992.0,
    i_e20: 1e20,
    j_neg_e20: -1e20,
    k_e21: 1e21,
    l_neg_e21: -1e21,
    m_frac_e21: 1.5e21,
    n_e_neg6: 1e-6,
    o_e_neg7: 1e-7,
    p_neg_e_neg6: -1e-6,
    q_max: Number.MAX_VALUE,
    r_min_sub: Number.MIN_VALUE,
    s_nan: NaN,
    t_inf: Infinity,
    u_neg_inf: -Infinity,
    v_tie_neg25: 2 ** -25,
    w_tie_big: 1125899906842624.25,
    x_pow60: 2 ** 60,
    y_neg_pow63: -(2 ** 63),
  };
};
`,
      });

      const rustDir = makeTempDir('fnet-276-rust-node-', {
        'fnode.yml': `name: num-twin
features:
  s::runtime.type: rust
  runtime:
    profile: dev
  app: false
  cli:
    host: 127.0.0.1
    pipeline: { enabled: true }
    http: { enabled: true }
    webhook: { enabled: true }
    websocket: { enabled: true }
    mcp:
      enabled: true
      http: true
      ws: true
      tool:
        output: true
output:
  type: object
`,
        'src/index.rs': `use serde::Serialize;
use serde_json::{json, Value};

#[derive(Serialize)]
struct NumPayload {
    a_zero: f64,
    b_neg_zero: f64,
    c_one: f64,
    d_neg_one: f64,
    e_hundred: f64,
    f_frac: f64,
    g_neg_frac: f64,
    h_safe_max: f64,
    i_e20: f64,
    j_neg_e20: f64,
    k_e21: f64,
    l_neg_e21: f64,
    m_frac_e21: f64,
    n_e_neg6: f64,
    o_e_neg7: f64,
    p_neg_e_neg6: f64,
    q_max: f64,
    r_min_sub: f64,
    s_nan: f64,
    t_inf: f64,
    u_neg_inf: f64,
    v_tie_neg25: f64,
    w_tie_big: f64,
    x_pow60: f64,
    y_neg_pow63: f64,
}

pub fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    if input.get("echo").and_then(Value::as_bool) == Some(true) {
        return Ok(input);
    }
    if input.get("bigInt").and_then(Value::as_bool) == Some(true) {
        return Ok(json!({
            "u64_exact": 12345678901234567890u64,
            "i64_min": i64::MIN,
            "integral_f64": 1.0_f64,
            "neg_zero": -0.0_f64,
        }));
    }
    let payload = NumPayload {
        a_zero: 0.0,
        b_neg_zero: -0.0,
        c_one: 1.0,
        d_neg_one: -1.0,
        e_hundred: 1e2,
        f_frac: 1.5,
        g_neg_frac: -2.5,
        h_safe_max: 9007199254740992.0,
        i_e20: 1e20,
        j_neg_e20: -1e20,
        k_e21: 1e21,
        l_neg_e21: -1e21,
        m_frac_e21: 1.5e21,
        n_e_neg6: 1e-6,
        o_e_neg7: 1e-7,
        p_neg_e_neg6: -1e-6,
        q_max: f64::MAX,
        r_min_sub: f64::from_bits(1),
        s_nan: f64::NAN,
        t_inf: f64::INFINITY,
        u_neg_inf: f64::NEG_INFINITY,
        v_tie_neg25: 2.0_f64.powi(-25),
        w_tie_big: 1125899906842624.25,
        x_pow60: 2.0_f64.powi(60),
        y_neg_pow63: -(2.0_f64.powi(63)),
    };
    Ok(serde_json::to_value(payload)?)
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

      const cargoBuild = spawnSync('cargo', ['build', '--bin', 'num-twin'], {
        cwd: path.join(rustDir, '.workspace', 'rust'),
        encoding: 'utf8',
        env: cargoEnv,
        timeout: 180_000,
      });
      expect(cargoBuild.status, cargoBuild.stderr).toBe(0);
      const ext = process.platform === 'win32' ? '.exe' : '';
      const rustBin = path.join(cargoTarget.dir, 'debug', `num-twin${ext}`);

      const expectedCompact = JSON.stringify({
        a_zero: 0,
        b_neg_zero: 0,
        c_one: 1,
        d_neg_one: -1,
        e_hundred: 100,
        f_frac: 1.5,
        g_neg_frac: -2.5,
        h_safe_max: 9007199254740992,
        i_e20: 1e20,
        j_neg_e20: -1e20,
        k_e21: 1e21,
        l_neg_e21: -1e21,
        m_frac_e21: 1.5e21,
        n_e_neg6: 1e-6,
        o_e_neg7: 1e-7,
        p_neg_e_neg6: -1e-6,
        q_max: Number.MAX_VALUE,
        r_min_sub: Number.MIN_VALUE,
        s_nan: null,
        t_inf: null,
        u_neg_inf: null,
        v_tie_neg25: 2 ** -25,
        w_tie_big: 1125899906842624.25,
        x_pow60: 2 ** 60,
        y_neg_pow63: -(2 ** 63),
      });
      const expectedPretty = JSON.stringify(JSON.parse(expectedCompact), null, 2);

      // Sanity-check key substrings in expectedCompact (including round-to-even ties & 2**60)
      expect(expectedCompact).toContain('"b_neg_zero":0');
      expect(expectedCompact).toContain('"c_one":1');
      expect(expectedCompact).toContain('"i_e20":100000000000000000000');
      expect(expectedCompact).toContain('"k_e21":1e+21');
      expect(expectedCompact).toContain('"n_e_neg6":0.000001');
      expect(expectedCompact).toContain('"o_e_neg7":1e-7');
      expect(expectedCompact).toContain('"s_nan":null');
      expect(expectedCompact).toContain('"v_tie_neg25":2.9802322387695312e-8');
      expect(expectedCompact).toContain('"w_tie_big":1125899906842624.2');
      expect(expectedCompact).toContain('"x_pow60":1152921504606847000');
      expect(expectedCompact).toContain('"y_neg_pow63":-9223372036854776000');

      // 1. CLI default & --stdout-format json
      const rustDefault = spawnSync(rustBin, [], { encoding: 'utf8', timeout: 15_000 });
      expect(rustDefault.status).toBe(0);
      expect(rustDefault.stdout).toBe(expectedPretty + '\n');

      const bunJson = spawnSync(process.execPath, [bunCli, '--stdout-format', 'json'], { encoding: 'utf8', timeout: 15_000 });
      const rustJson = spawnSync(rustBin, ['--stdout-format', 'json'], { encoding: 'utf8', timeout: 15_000 });
      expect(bunJson.status).toBe(0);
      expect(rustJson.status).toBe(0);
      expect(rustJson.stdout).toBe(bunJson.stdout);
      expect(rustJson.stdout).toBe(expectedPretty + '\n');

      // Exact >2^53 integers stay exact in Rust (P3 intentional exception)
      const rustBig = spawnSync(rustBin, ['--json', '{"bigInt":true}', '--stdout-format', 'json'], {
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(rustBig.status).toBe(0);
      expect(rustBig.stdout).toBe(
        '{\n  "u64_exact": 12345678901234567890,\n  "i64_min": -9223372036854775808,\n  "integral_f64": 1,\n  "neg_zero": 0\n}\n'
      );

      // 2. Pipeline lines & full (raw bytes identical to Bun)
      const bunPipeLines = spawnSync(process.execPath, [bunCli, '--cli-mode', 'pipeline', '--pipeline-mode', 'lines', '--pipeline-format', 'json'], {
        input: '{}\n',
        encoding: 'utf8',
        timeout: 15_000,
      });
      const rustPipeLines = spawnSync(rustBin, ['--cli-mode', 'pipeline', '--pipeline-mode', 'lines', '--pipeline-format', 'json'], {
        input: '{}\n',
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(bunPipeLines.status).toBe(0);
      expect(rustPipeLines.status).toBe(0);
      expect(rustPipeLines.stdout).toBe(bunPipeLines.stdout);
      expect(rustPipeLines.stdout).toBe(expectedCompact + '\n');

      const bunPipeFull = spawnSync(process.execPath, [bunCli, '--cli-mode', 'pipeline', '--pipeline-mode', 'full', '--pipeline-format', 'json'], {
        input: '{}',
        encoding: 'utf8',
        timeout: 15_000,
      });
      const rustPipeFull = spawnSync(rustBin, ['--cli-mode', 'pipeline', '--pipeline-mode', 'full', '--pipeline-format', 'json'], {
        input: '{}',
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(bunPipeFull.status).toBe(0);
      expect(rustPipeFull.status).toBe(0);
      expect(rustPipeFull.stdout).toBe(bunPipeFull.stdout);

      // 3. call/1 mode (raw bytes identical to Bun, including float_roundtrip echo parity)
      const bunCall = spawnSync(process.execPath, [bunCli, '--cli-mode', 'call'], {
        input: '{}\n',
        encoding: 'utf8',
        timeout: 15_000,
      });
      const rustCall = spawnSync(rustBin, ['--cli-mode', 'call'], {
        input: '{}\n',
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(bunCall.status).toBe(0);
      expect(rustCall.status).toBe(0);
      expect(rustCall.stdout).toBe(bunCall.stdout);
      expect(rustCall.stdout).toBe(expectedCompact + '\n');

      // float_roundtrip echo parity: 1.4000000000000001 stays exact, 9007199254740993.0 rounds to even (...992)
      const echoInput = '{"a":1.4000000000000001,"b":9007199254740993.0,"echo":true}\n';
      const bunEcho = spawnSync(process.execPath, [bunCli, '--cli-mode', 'call'], {
        input: echoInput,
        encoding: 'utf8',
        timeout: 15_000,
      });
      const rustEcho = spawnSync(rustBin, ['--cli-mode', 'call'], {
        input: echoInput,
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(bunEcho.status).toBe(0);
      expect(rustEcho.status).toBe(0);
      expect(rustEcho.stdout).toBe(bunEcho.stdout);
      expect(rustEcho.stdout).toBe('{"a":1.4000000000000001,"b":9007199254740992,"echo":true}\n');

      // 4. HTTP mode (raw bytes identical to Bun)
      let bunHttp;
      let rustHttp;
      try {
        bunHttp = await startServer(process.execPath, [bunCli, '--cli-mode', 'http', '--cli-port', '0', '--cli-host', '127.0.0.1'], /HTTP server started on port (\d+)/);
        rustHttp = await startServer(rustBin, ['--cli-mode', 'http', '--cli-port', '0', '--cli-host', '127.0.0.1'], /HTTP server started on port (\d+)/);
        const bBody = await (await fetch(`http://127.0.0.1:${bunHttp.port}/num-twin`, { method: 'POST', body: '{}' })).text();
        const rBody = await (await fetch(`http://127.0.0.1:${rustHttp.port}/num-twin`, { method: 'POST', body: '{}' })).text();
        expect(rBody).toBe(bBody);
        expect(rBody).toBe(expectedCompact);
      } finally {
        await bunHttp?.stop();
        await rustHttp?.stop();
      }

      // 5. Webhook mode (raw bytes identical to Bun)
      let bunWh;
      let rustWh;
      try {
        bunWh = await startServer(process.execPath, [bunCli, '--cli-mode', 'webhook', '--cli-port', '0', '--cli-host', '127.0.0.1'], /Webhook server started on port (\d+)/);
        rustWh = await startServer(rustBin, ['--cli-mode', 'webhook', '--cli-port', '0', '--cli-host', '127.0.0.1'], /Webhook server started on port (\d+)/);
        const bBody = await (await fetch(`http://127.0.0.1:${bunWh.port}/webhook`, { method: 'POST', body: '{}' })).text();
        const rBody = await (await fetch(`http://127.0.0.1:${rustWh.port}/webhook`, { method: 'POST', body: '{}' })).text();
        expect(rBody).toBe(bBody);
        expect(rBody).toBe(expectedCompact);
      } finally {
        await bunWh?.stop();
        await rustWh?.stop();
      }

      // 6. WebSocket mode (raw bytes identical to Bun)
      let bunWs;
      let rustWs;
      try {
        bunWs = await startServer(process.execPath, [bunCli, '--cli-mode', 'websocket', '--cli-port', '0', '--cli-host', '127.0.0.1'], /WebSocket server started on port (\d+)/);
        rustWs = await startServer(rustBin, ['--cli-mode', 'websocket', '--cli-port', '0', '--cli-host', '127.0.0.1'], /WebSocket server started on port (\d+)/);
        const bReply = await wsSingleRoundTrip(`ws://127.0.0.1:${bunWs.port}`, '{}');
        const rReply = await wsSingleRoundTrip(`ws://127.0.0.1:${rustWs.port}`, '{}');
        expect(rReply).toBe(bReply);
        expect(rReply).toBe(expectedCompact);
      } finally {
        await bunWs?.stop();
        await rustWs?.stop();
      }

      // 7. MCP stdio (content[0].text identical to Bun + structuredContent normalized ints & round-to-even ties)
      const bunMcpRaw = await mcpStdioCallTool(process.execPath, [bunCli, '--cli-mode', 'mcp', '--mcp-transport', 'stdio'], 'num-twin');
      const rustMcpRaw = await mcpStdioCallTool(rustBin, ['--cli-mode', 'mcp', '--mcp-transport', 'stdio'], 'num-twin');
      const bunMcpMsg = JSON.parse(bunMcpRaw);
      const rustMcpMsg = JSON.parse(rustMcpRaw);
      expect(rustMcpMsg.result.content[0].text).toBe(bunMcpMsg.result.content[0].text);
      expect(rustMcpMsg.result.content[0].text).toBe(expectedCompact);
      // Verify structuredContent wire tokens: normalized ints (incl. 2**60 JS shortest digits) & round-to-even ties
      const scIdx = rustMcpRaw.indexOf('"structuredContent":');
      expect(scIdx).toBeGreaterThan(-1);
      const scSlice = rustMcpRaw.slice(scIdx);
      expect(scSlice).toContain('"b_neg_zero":0');
      expect(scSlice).toContain('"c_one":1');
      expect(scSlice).toContain('"e_hundred":100');
      expect(scSlice).toContain('"v_tie_neg25":2.9802322387695312e-8');
      expect(scSlice).toContain('"w_tie_big":1125899906842624.2');
      expect(scSlice).toContain('"x_pow60":1152921504606847000');
      expect(scSlice).not.toContain('"c_one":1.0');
      expect(scSlice).not.toContain('"b_neg_zero":-0.0');
      // Documented rmcp/serde_json::Value structuredContent sub-range limitations (content[0].text is exact)
      expect(scSlice).toMatch(/"i_e20":1e\+?20/);
      expect(scSlice).toMatch(/"y_neg_pow63":-9\.223372036854776e\+?18/);
      expect(scSlice).toContain('"n_e_neg6":1e-6');

      // 8. MCP Streamable HTTP companion /mcp/input & /mcp/ws (raw bytes identical to Bun)
      let bunMcpHttp;
      let rustMcpHttp;
      try {
        bunMcpHttp = await startServer(process.execPath, [bunCli, '--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-port', '0', '--cli-host', '127.0.0.1'], /Listening on [^:]+:(\d+)/);
        rustMcpHttp = await startServer(rustBin, ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-port', '0', '--cli-host', '127.0.0.1'], /Listening on [^:]+:(\d+)/);
        const bIn = await (await fetch(`http://127.0.0.1:${bunMcpHttp.port}/mcp/input`, { method: 'POST', body: '{}' })).text();
        const rIn = await (await fetch(`http://127.0.0.1:${rustMcpHttp.port}/mcp/input`, { method: 'POST', body: '{}' })).text();
        expect(rIn).toBe(bIn);
        expect(rIn).toBe(expectedCompact);

        const bWs = await wsSingleRoundTrip(`ws://127.0.0.1:${bunMcpHttp.port}/mcp/ws`, '{}');
        const rWs = await wsSingleRoundTrip(`ws://127.0.0.1:${rustMcpHttp.port}/mcp/ws`, '{}');
        expect(rWs).toBe(bWs);
        expect(rWs).toBe(expectedCompact);
      } finally {
        await bunMcpHttp?.stop();
        await rustMcpHttp?.stop();
      }
    },
    TEST_TIMEOUT
  );

  test(
    'Bun–Rust flow twin (#358) matches byte-for-byte on --stdout-format json and formats print: floats cleanly',
    () => {
      const flowYaml = `main:
  steps:
    - emit:
        assign:
          - payload:
              a_one: 1.0
              b_neg_zero: -0.0
              c_hundred: 100.0
              d_frac: 1.5
              e_neg_frac: -2.5
              f_e20: 1e20
              g_e21: 1e21
              h_e_neg6: 1e-6
              i_e_neg7: 1e-7
        print: v::payload
        return: v::payload
`;

      const bunDir = makeTempDir('fnet-358-bun-flow-', {
        'fnet.yml': `name: num-flow
features:
  print_steps: false
  s::runtime.type: bun
  app: false
`,
        'src/index.yml': flowYaml,
      });
      const rustDir = makeTempDir('fnet-358-rust-flow-', {
        'fnet.yml': `name: num-flow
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
      const cargoBuild = spawnSync('cargo', ['build', '--bin', 'num-flow'], {
        cwd: path.join(rustDir, '.workspace', 'rust'),
        encoding: 'utf8',
        env: cargoEnv,
        timeout: 180_000,
      });
      expect(cargoBuild.status, cargoBuild.stderr).toBe(0);
      const ext = process.platform === 'win32' ? '.exe' : '';
      const rustBin = path.join(cargoTarget.dir, 'debug', `num-flow${ext}`);

      const bRes = spawnSync(process.execPath, [bunCli, '--stdout-format', 'json'], {
        encoding: 'utf8',
        timeout: 15_000,
      });
      const rRes = spawnSync(rustBin, ['--stdout-format', 'json'], {
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(bRes.status).toBe(0);
      expect(rRes.status).toBe(0);

      // Both Bun and Rust write print: to stdout before the final JSON payload in default mode (#423 P1 #9).
      const expectedPretty = JSON.stringify(
        {
          a_one: 1,
          b_neg_zero: 0,
          c_hundred: 100,
          d_frac: 1.5,
          e_neg_frac: -2.5,
          f_e20: 1e20,
          g_e21: 1e21,
          h_e_neg6: 1e-6,
          i_e_neg7: 1e-7,
        },
        null,
        2
      );
      const expectedPrintLine =
        '{"a_one":1,"b_neg_zero":0,"c_hundred":100,"d_frac":1.5,"e_neg_frac":-2.5,"f_e20":100000000000000000000,"g_e21":1e+21,"h_e_neg6":0.000001,"i_e_neg7":1e-7}';
      expect(rRes.stdout).toBe(`${expectedPrintLine}\n${expectedPretty}\n`);
      expect(rRes.stderr).toBe('');
      expect(bRes.stdout.endsWith(expectedPretty + '\n')).toBe(true);
    },
    TEST_TIMEOUT
  );

  test(
    'RUSTFLAGS=-D warnings passes for library-only (cli: false) and MCP without output schema',
    () => {
      const cargoEnv = { ...process.env, CARGO_TARGET_DIR: cargoTarget.dir, RUSTFLAGS: '-D warnings' };

      const libOnlyDir = makeTempDir('fnet-276-lib-only-', {
        'fnode.yml': `name: lib-only-num
features:
  s::runtime.type: rust
  app: false
  cli:
    enabled: false
`,
        'src/index.rs': 'use serde_json::Value;\npub fn default(v: Value) -> Result<Value, Box<dyn std::error::Error>> { Ok(v) }\n',
      });
      const r1 = spawnSync(process.execPath, [FNODE_CLI, 'build', '--mode', 'file'], {
        cwd: libOnlyDir,
        encoding: 'utf8',
        env: cargoEnv,
        timeout: 60_000,
      });
      expect(r1.status, r1.stderr).toBe(0);
      const c1 = spawnSync('cargo', ['check', '--lib'], {
        cwd: path.join(libOnlyDir, '.workspace', 'rust'),
        encoding: 'utf8',
        env: cargoEnv,
        timeout: 120_000,
      });
      expect(c1.status, c1.stderr).toBe(0);

      const mcpNoOutDir = makeTempDir('fnet-276-mcp-noout-', {
        'fnode.yml': `name: mcp-noout-num
features:
  s::runtime.type: rust
  app: false
  cli:
    mcp:
      enabled: true
`,
        'src/index.rs': 'use serde_json::Value;\npub fn default(v: Value) -> Result<Value, Box<dyn std::error::Error>> { Ok(v) }\n',
      });
      const r2 = spawnSync(process.execPath, [FNODE_CLI, 'build', '--mode', 'file'], {
        cwd: mcpNoOutDir,
        encoding: 'utf8',
        env: cargoEnv,
        timeout: 60_000,
      });
      expect(r2.status, r2.stderr).toBe(0);
      const c2 = spawnSync('cargo', ['check', '--bin', 'mcp-noout-num'], {
        cwd: path.join(mcpNoOutDir, '.workspace', 'rust'),
        encoding: 'utf8',
        env: cargoEnv,
        timeout: 120_000,
      });
      expect(c2.status, c2.stderr).toBe(0);
    },
    TEST_TIMEOUT
  );
});
