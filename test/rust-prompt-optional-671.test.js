import { describe, test, expect, afterAll } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;
const TMP_DIRS = [];
// HOME is an empty folder in these tests: cargo still has to find the real toolchain and cache.
const CARGO_ENV = {
  RUSTUP_HOME: process.env.RUSTUP_HOME || path.join(os.homedir(), '.rustup'),
  CARGO_HOME: process.env.CARGO_HOME || path.join(os.homedir(), '.cargo'),
};

function makeTemp(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function driveStdio(cmd, args, env, onMessage, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], env });
    let buf = '';
    let stderr = '';
    let done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { proc.kill('SIGTERM'); } catch {}
      if (err) reject(new Error(`${err.message}\nstderr=${stderr}`));
      else resolve({ value: val, stderr });
    };
    const timer = setTimeout(() => finish(new Error('timeout waiting for stdio MCP response')), timeoutMs);
    const send = (obj) => proc.stdin.write(JSON.stringify(obj) + '\n');
    proc.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      while (true) {
        const nl = buf.indexOf('\n');
        if (nl === -1) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        Promise.resolve(onMessage(msg, send, (val) => finish(null, val))).catch((e) => finish(e));
      }
    });
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    proc.on('exit', (code) => {
      if (!done) finish(new Error(`stdio MCP exited early (${code})`));
    });
    Promise.resolve(onMessage(null, send, (val) => finish(null, val))).catch((e) => finish(e));
  });
}

describe('Rust prompt: required: false without initial (2b)', () => {
  test.if(HAS_CARGO)('omits input, text, list, and multiselect from wire required and returns empty values, keeping numeral, confirm, and select required', async () => {
    const cargoTarget = resolveTestCargoTargetDir('fnet-671-rust-2b-');
    if (cargoTarget.owned) TMP_DIRS.push(cargoTarget.dir);
    const dir = makeTemp('fnet-671-rust-2b-');
    const home = path.join(dir, 'home');
    fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'fnet.yml'),
      `name: rust2b\nfeatures:\n  runtime:\n    type: rust\n  app: false\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n      transport: stdio\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'fnet', 'flows.yaml'),
      `main:
  steps:
    - ok:
        return: ok

optPrompt:
  tool: Tests optional prompt fields in Rust replay schema.
  steps:
    - ask:
        prompt:
          - - type: input
              name: note
              message: Note?
              required: false
            - type: text
              name: body
              message: Body?
              required: false
            - type: list
              name: tags
              message: Tags?
              required: false
            - type: multiselect
              name: flags
              message: Flags?
              choices: [a, b]
              required: false
            - type: numeral
              name: count
              message: Count?
              required: false
            - type: confirm
              name: ok
              message: OK?
              required: false
            - type: select
              name: mode
              message: Mode?
              choices: [fast, safe]
              required: false
        result: out
    - done:
        return: v::out
`,
      'utf8'
    );
    const env = { ...process.env, ...CARGO_ENV, HOME: home, CARGO_TARGET_DIR: cargoTarget.dir };
    const gen = spawnSync('bun', [FNET, 'build', '--mode', 'file'], {
      cwd: dir,
      env,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(gen.status, `${gen.stdout}\n${gen.stderr}`).toBe(0);
    const ws = path.join(dir, '.workspace', 'rust');
    const c = spawnSync('cargo', ['build', '--release'], {
      cwd: ws,
      env,
      encoding: 'utf8',
      timeout: 240_000,
    });
    expect(c.status, `${c.stdout}\n${c.stderr}`).toBe(0);
    const binName = process.platform === 'win32' ? 'rust2b.exe' : 'rust2b';
    const bin = path.join(cargoTarget.dir, 'release', binName);
    expect(fs.existsSync(bin)).toBe(true);

    let wireRequired;
    const res = await driveStdio(
      bin,
      ['--cli-mode', 'mcp', '--mcp-transport', 'stdio'],
      env,
      (msg, send, done) => {
        if (!msg) {
          send({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-11-25', capabilities: { elicitation: {} }, clientInfo: { name: 'rust-2b', version: '1.0' } },
          });
          return;
        }
        if (msg.id === 1 && !msg.method) {
          send({ jsonrpc: '2.0', method: 'notifications/initialized' });
          send({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'optPrompt', arguments: {} } });
          return;
        }
        if (msg.method === 'elicitation/create') {
          wireRequired = msg.params.requestedSchema?.required;
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { action: 'accept', content: { count: 3, ok: true, mode: 'fast' } },
          });
          return;
        }
        if (msg.id === 99 && !msg.method) done(msg);
      }
    );
    expect(wireRequired).toEqual(['count', 'ok', 'mode']);
    const toolOut = JSON.parse(res.value.result.content[0].text);
    expect(toolOut).toEqual({
      note: '',
      body: '',
      tags: [],
      flags: [],
      count: 3,
      ok: true,
      mode: 'fast',
    });
  }, 240_000);

  // Bun wire contract (measured from questions.njk):
  // 1. Field `title` = non-empty `title`, else `message`, else `name` (redacted).
  // 2. Field `description` = [redacted non-empty `description`, "Leave empty to keep the default." when initial holds a secret] joined by "\n"; omitted if empty.
  // 3. Multi-question `validate` returning false -> "<title>: That answer is not valid.\n<message>".
  // 4. Single-question `validate` returning false -> "That answer is not valid.\n<message>".
  // 5. Author error string returned by `validate` -> "<author text>\n<message>" verbatim.
  test.if(HAS_CARGO)('matches Bun MCP requestedSchema and refused message (title, description, secret hint, validate)', async () => {
    const cargoTarget = resolveTestCargoTargetDir('fnet-671-rust-parity-');
    if (cargoTarget.owned) TMP_DIRS.push(cargoTarget.dir);
    const secretVal = 'madeup-parity-secret-671';
    const makeYml = (runtime, name) => {
      const isRust = runtime === 'rust';
      const valFalse = isRust
        ? 'e::|v: &serde_json::Value| v.as_str() == Some("ok")'
        : "e::(v) => v === 'ok'";
      const valPin = isRust
        ? 'e::|v: &serde_json::Value| v.as_str() == Some("1234")'
        : "e::(v) => v === '1234'";
      const valAuthor = isRust
        ? 'e::|v: &serde_json::Value| if v.as_str() == Some("ok") { Ok(()) } else { Err("Must be ok".to_string()) }'
        : "e::(v) => v === 'ok' ? true : 'Must be ok'";
      const secDesc = isRust
        ? 'e::format!("Using {}", ctx.secret("tok")?)'
        : "e::'Using ' + (await engine.secret('tok'))";
      const secInit = isRust
        ? 'e::ctx.secret("tok")?.to_string()'
        : "e::await engine.secret('tok')";
      const secEq = isRust
        ? 'e::{ let out_v = flow.get_var("out"); let got = out_v.get("tok").and_then(|v| v.as_str()).unwrap_or(""); let sec = ctx.secret("tok")?; serde_json::json!({ "same": got == sec.as_str(), "len": got.len() }) }'
        : "e::{ same: v.out?.tok === (await engine.secret('tok')), len: String(v.out?.tok ?? '').length }";
      return `name: ${name}
secrets:
  tok:
    description: Test secret for parity check
features:
  runtime:
    type: ${runtime}
  app: false
  cli:
    enabled: true
    mcp:
      enabled: true
      transport: stdio
flows:
  main:
    steps:
      - ok:
          return: ok
  parityForm:
    tool: Tests title, description, fallback title, and multi-question validate false parity.
    steps:
      - ask:
          prompt:
            - - type: input
                name: note
                title: Release Note
                message: Optional note?
                description: Shown in changelog
                required: false
              - type: input
                name: code
                title: Code
                message: Access code?
                validate: ${JSON.stringify(valFalse)}
              - type: select
                name: mode
                message: Mode?
                choices: [fast, safe]
              - type: input
                name: tag
                required: false
          result: out
      - done:
          return: v::out
  singleVal:
    tool: Tests single-question validate false parity.
    steps:
      - ask:
          prompt:
            type: input
            name: pin
            title: PIN
            message: PIN?
            validate: ${JSON.stringify(valPin)}
          result: out
      - done:
          return: v::out
  authorVal:
    tool: Tests multi-question author string validate parity.
    steps:
      - ask:
          prompt:
            - - type: input
                name: note
                title: Note
                message: Note?
                required: false
              - type: input
                name: code
                title: Code
                message: Access code?
                validate: ${JSON.stringify(valAuthor)}
          result: out
      - done:
          return: v::out
  secretDesc:
    tool: Tests redacted description joined with hidden-default hint.
    steps:
      - ask:
          prompt:
            type: input
            name: tok
            title: Token
            message: Token?
            description: ${JSON.stringify(secDesc)}
            initial: ${JSON.stringify(secInit)}
          result: out
      - done:
          return: ${JSON.stringify(secEq)}
`;
    };

    const runScenario = async (cmd, args, env, toolName, replies) => {
      const elicits = [];
      let replyIdx = 0;
      const res = await driveStdio(cmd, args, env, (msg, send, done) => {
        if (!msg) {
          send({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-11-25', capabilities: { elicitation: {} }, clientInfo: { name: 'parity-671', version: '1.0' } },
          });
          return;
        }
        if (msg.id === 1 && !msg.method) {
          send({ jsonrpc: '2.0', method: 'notifications/initialized' });
          send({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: toolName, arguments: {} } });
          return;
        }
        if (msg.method === 'elicitation/create') {
          elicits.push({ message: msg.params.message, requestedSchema: msg.params.requestedSchema });
          const content = replies[replyIdx++];
          send({ jsonrpc: '2.0', id: msg.id, result: { action: 'accept', content } });
          return;
        }
        if (msg.id === 99 && !msg.method) done(msg);
      });
      return { elicits, output: JSON.parse(res.value.result.content[0].text), stderr: res.stderr };
    };

    const bunDir = makeTemp('fnet-671-bun-parity-');
    const bunHome = path.join(bunDir, 'home');
    fs.mkdirSync(bunHome, { recursive: true });
    fs.writeFileSync(path.join(bunDir, 'fnet.yml'), makeYml('bun', 'parity671bun'), 'utf8');
    const bunEnv = { ...process.env, HOME: bunHome, TOK: secretVal, tok: secretVal };
    const bunGen = spawnSync('bun', [FNET, 'build', '--mode', 'file'], {
      cwd: bunDir,
      env: bunEnv,
      encoding: 'utf8',
      timeout: 120_000,
    });
    expect(bunGen.status, `${bunGen.stdout}\n${bunGen.stderr}`).toBe(0);
    const bunEntry = path.join(bunDir, '.workspace', 'bun', 'src', 'cli', 'index.js');

    const rustDir = makeTemp('fnet-671-rust-parity-');
    const rustHome = path.join(rustDir, 'home');
    fs.mkdirSync(rustHome, { recursive: true });
    fs.writeFileSync(path.join(rustDir, 'fnet.yml'), makeYml('rust', 'parity671rust'), 'utf8');
    const rustEnv = { ...process.env, ...CARGO_ENV, HOME: rustHome, CARGO_TARGET_DIR: cargoTarget.dir, TOK: secretVal, tok: secretVal };
    const rustGen = spawnSync('bun', [FNET, 'build', '--mode', 'file'], {
      cwd: rustDir,
      env: rustEnv,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(rustGen.status, `${rustGen.stdout}\n${rustGen.stderr}`).toBe(0);
    const rustBuild = spawnSync('cargo', ['build', '--release'], {
      cwd: path.join(rustDir, '.workspace', 'rust'),
      env: rustEnv,
      encoding: 'utf8',
      timeout: 240_000,
    });
    expect(rustBuild.status, `${rustBuild.stdout}\n${rustBuild.stderr}`).toBe(0);
    const rustBin = path.join(cargoTarget.dir, 'release', process.platform === 'win32' ? 'parity671rust.exe' : 'parity671rust');
    expect(fs.existsSync(rustBin)).toBe(true);

    const cases = [
      ['parityForm', [{ code: 'bad', mode: 'fast' }, { code: 'ok', mode: 'fast' }]],
      ['singleVal', [{ pin: 'bad' }, { pin: '1234' }]],
      ['authorVal', [{ code: 'bad' }, { code: 'ok' }]],
      ['secretDesc', [{}]],
    ];
    for (const [toolName, replies] of cases) {
      const bunRes = await runScenario('bun', [bunEntry, '--cli-mode', 'mcp', '--mcp-transport', 'stdio'], bunEnv, toolName, replies);
      const rustRes = await runScenario(rustBin, ['--cli-mode', 'mcp', '--mcp-transport', 'stdio'], rustEnv, toolName, replies);
      expect(rustRes.elicits, `${toolName} elicits`).toEqual(bunRes.elicits);
      expect(rustRes.output, `${toolName} output`).toEqual(bunRes.output);
      expect(JSON.stringify(rustRes.elicits)).not.toContain(secretVal);
      expect(JSON.stringify(bunRes.elicits)).not.toContain(secretVal);
    }
  }, 300_000);
});
