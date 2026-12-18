import { describe, test, expect, afterAll } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const SHARED_TARGET_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rust-8c-target-'));
const TMP_DIRS = [SHARED_TARGET_DIR];
const SPAWNED = [];

function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForPort(port, proc, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc && proc.exitCode !== null) {
      throw new Error(`Server process exited early with code ${proc.exitCode}`);
    }
    const ok = await new Promise((resolve) => {
      const s = net.connect({ host: '127.0.0.1', port }, () => {
        s.destroy();
        resolve(true);
      });
      s.on('error', () => resolve(false));
    });
    if (ok) return;
    await Bun.sleep(50);
  }
  throw new Error(`Timed out waiting for 127.0.0.1:${port}`);
}

async function stopProcess(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  try { proc.kill('SIGTERM'); } catch {}
  const deadline = Date.now() + 1500;
  while (proc.exitCode === null && proc.signalCode === null && Date.now() < deadline) {
    await Bun.sleep(25);
  }
  if (proc.exitCode === null && proc.signalCode === null) {
    try { proc.kill('SIGKILL'); } catch {}
  }
}

function buildRustFlow(name, flowsYaml, { files = {}, featuresExtra = '', topExtra = '' } = {}) {
  const dir = makeTempDir(`fnet-rs8c-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  app: false\n  print_steps: false\n  s::runtime.type: rust\n${featuresExtra}${topExtra}`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }

  const gen = spawnSync(process.execPath, [FNET_CLI, 'build', '--mode', 'file'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (gen.status !== 0) {
    throw new Error(`fnet build --mode file failed (${gen.status}):\n${gen.stdout}\n${gen.stderr}`);
  }

  const wsDir = path.join(dir, '.workspace');
  const cargo = spawnSync('cargo', ['build', '--message-format=json', '--bin', name], {
    cwd: wsDir,
    encoding: 'utf8',
    timeout: 240_000,
    env: { ...process.env, CARGO_TARGET_DIR: SHARED_TARGET_DIR },
  });
  if (cargo.status !== 0) {
    throw new Error(`cargo build failed (${cargo.status}):\n${cargo.stdout}\n${cargo.stderr}`);
  }
  const crateWarnings = [];
  for (const line of (cargo.stdout || '').split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.reason === 'compiler-message' && msg.message?.level === 'warning') {
        crateWarnings.push(msg.message.rendered || msg.message.message);
      }
    } catch {}
  }
  expect(crateWarnings).toEqual([]);

  const ext = process.platform === 'win32' ? '.exe' : '';
  const binPath = path.join(SHARED_TARGET_DIR, 'debug', `${name}${ext}`);
  return { dir, binPath };
}

function buildBunFlow(name, flowsYaml, { files = {}, featuresExtra = '', topExtra = '' } = {}) {
  const dir = makeTempDir(`fnet-bn8c-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  app: false\n  print_steps: false\n  s::runtime.type: bun\n${featuresExtra}${topExtra}`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }

  const res = spawnSync(process.execPath, [FNET_CLI, 'build'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (res.status !== 0) {
    throw new Error(`bun fnet build failed (${res.status}):\n${res.stdout}\n${res.stderr}`);
  }
  const entry = path.join(dir, '.workspace', 'dist', 'cli', 'esm', 'index.js');
  return { dir, entry };
}

function runRustBin(binPath, cliArgs = [], { env = process.env, input, cwd } = {}) {
  const res = spawnSync(binPath, cliArgs, {
    cwd,
    env,
    input,
    encoding: 'utf8',
    timeout: 30_000,
  });
  let json;
  try { json = JSON.parse((res.stdout || '').trim()); } catch {}
  return { ...res, json };
}

function runBunEntry(entry, cliArgs = [], { env = process.env, input, cwd } = {}) {
  const res = spawnSync(process.execPath, [entry, ...cliArgs], {
    cwd,
    env,
    input,
    encoding: 'utf8',
    timeout: 30_000,
  });
  let json;
  try { json = JSON.parse((res.stdout || '').trim()); } catch {}
  return { ...res, json };
}

function stripCliInternalKeys(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'stdout-format' || k === 'stdoutFormat' || k === 'cli-mode' || k === 'cliMode') continue;
    out[k] = v;
  }
  return out;
}

function parseJsonLines(text) {
  return (text || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function runMcpStdioSession(cmd, args, messages, { env = process.env, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    SPAWNED.push(proc);
    let stdout = '';
    let stderr = '';
    const responses = new Map();
    const expectedIds = messages.filter((m) => m.id !== undefined).map((m) => m.id);
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch {}
      reject(new Error(`MCP stdio timeout. Got ${responses.size}/${expectedIds.length}. stdout=${stdout}\nstderr=${stderr}`));
    }, 20_000);

    proc.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      const lines = stdout.split('\n');
      stdout = lines.pop() || '';
      for (const line of lines) {
        const t = line.trim();
        if (!t) continue;
        try {
          const parsed = JSON.parse(t);
          if (parsed.id !== undefined) responses.set(parsed.id, parsed);
        } catch {}
      }
      if (expectedIds.every((id) => responses.has(id))) {
        clearTimeout(timer);
        try { proc.stdin.end(); } catch {}
        stopProcess(proc).then(() => resolve({ responses, stderr }));
      }
    });
    proc.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    proc.on('error', (err) => { clearTimeout(timer); reject(err); });
    proc.on('exit', () => {
      if (expectedIds.every((id) => responses.has(id))) {
        clearTimeout(timer);
        resolve({ responses, stderr });
      }
    });

    for (const msg of messages) {
      proc.stdin.write(JSON.stringify(msg) + '\n');
    }
  });
}

afterAll(async () => {
  for (const proc of SPAWNED) {
    await stopProcess(proc);
  }
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 8c: Rust flow CLI, params, pipeline, HTTP, webhook, WebSocket, MCP & fnet create e2e (#253)', () => {
  test('params/01.yml, params/02.yml (--json param), params:[json], validate_input:true, and --cli-mode call detached drain', () => {
    // 1. params/01.yml twin (exact fnet-reference/fnet/params/01.yml!)
    const params01Yaml = fs.readFileSync(path.join(ROOT, 'fnet-reference', 'fnet', 'params', '01.yml'), 'utf8');
    const rsP1 = buildRustFlow('rs-params-01', params01Yaml, { featuresExtra: '  s::runtime.validate_input: true\n' });
    const bnP1 = buildBunFlow('bn-params-01', params01Yaml);

    // 1a. No args: `name` optional (absent), defaults applied, `all` ($params) has NO injected defaults
    const rsNoArgs = runRustBin(rsP1.binPath, ['--stdout-format', 'json']);
    const bnNoArgs = runBunEntry(bnP1.entry, ['--stdout-format', 'json']);
    expect(rsNoArgs.status).toBe(0);
    expect(bnNoArgs.status).toBe(0);
    expect({ ...rsNoArgs.json, all: stripCliInternalKeys(rsNoArgs.json.all) }).toEqual({
      ...bnNoArgs.json,
      all: stripCliInternalKeys(bnNoArgs.json.all),
    });
    expect(rsNoArgs.json.all).toEqual({});
    expect('name' in rsNoArgs.json).toBe(false);

    // 1b. Typed flags (--name, --times, repeated --tags)
    const flagArgs = ['--name', 'Ada', '--times', '3', '--tags', 'x', '--tags', 'y', '--stdout-format', 'json'];
    const rsFlags = runRustBin(rsP1.binPath, flagArgs);
    const bnFlags = runBunEntry(bnP1.entry, flagArgs);
    expect(rsFlags.status).toBe(0);
    expect(bnFlags.status).toBe(0);
    expect({ ...rsFlags.json, all: stripCliInternalKeys(rsFlags.json.all) }).toEqual({
      ...bnFlags.json,
      all: stripCliInternalKeys(bnFlags.json.all),
    });

    // 1c. --json object + flag override precedence (--json < CLI flag)
    const jsonOverrideArgs = ['--json', '{"name":"Grace","times":5}', '--times', '9', '--stdout-format', 'json'];
    const rsJson = runRustBin(rsP1.binPath, jsonOverrideArgs);
    const bnJson = runBunEntry(bnP1.entry, jsonOverrideArgs);
    expect(rsJson.status).toBe(0);
    expect(bnJson.status).toBe(0);
    expect({ ...rsJson.json, all: stripCliInternalKeys(rsJson.json.all) }).toEqual({
      ...bnJson.json,
      all: stripCliInternalKeys(bnJson.json.all),
    });

    // 1d. --help lists synthesized main.params
    const rsHelp = runRustBin(rsP1.binPath, ['--help']);
    expect(rsHelp.status).toBe(0);
    expect(rsHelp.stdout).toContain('--name');
    expect(rsHelp.stdout).toContain('--greeting');
    expect(rsHelp.stdout).toContain('--times');
    expect(rsHelp.stdout).toContain('--tags');

    // 2. Explicit input: schema with validate_input: true (matches Bun Ajv validation + defaults)
    const explicitSchema = `input:
  type: object
  required: [who]
  properties:
    who: { type: string }
    count: { type: integer, minimum: 1, default: 2 }
`;
    const explicitFlow = `main:
  params:
    - who
    - count
  steps:
    - ok:
        return:
          who: v::who
          count: v::count
          all: v::$params
`;
    const rsExp = buildRustFlow('rs-explicit-in', explicitFlow, {
      featuresExtra: '  s::runtime.validate_input: true\n',
      topExtra: explicitSchema,
    });
    const bnExp = buildBunFlow('bn-explicit-in', explicitFlow, { topExtra: explicitSchema });
    // Missing required `who` fails on both
    expect(runRustBin(rsExp.binPath, ['--stdout-format', 'json']).status).toBe(1);
    expect(runBunEntry(bnExp.entry, ['--stdout-format', 'json']).status).toBe(1);
    // Out-of-range `count: 0` fails on both
    expect(runRustBin(rsExp.binPath, ['--who', 'Ada', '--count', '0']).status).toBe(1);
    expect(runBunEntry(bnExp.entry, ['--who', 'Ada', '--count', '0']).status).toBe(1);
    // Valid `who` gets explicit schema default `count: 2` on both
    const rsExpOk = runRustBin(rsExp.binPath, ['--who', 'Ada', '--stdout-format', 'json']);
    const bnExpOk = runBunEntry(bnExp.entry, ['--who', 'Ada', '--stdout-format', 'json']);
    expect(rsExpOk.status).toBe(0);
    expect(bnExpOk.status).toBe(0);
    expect({ ...rsExpOk.json, all: stripCliInternalKeys(rsExpOk.json.all) }).toEqual({
      ...bnExpOk.json,
      all: stripCliInternalKeys(bnExpOk.json.all),
    });

    // 3. params/02.yml twin (special chars, multiline default, and param named `json`)
    const rsParams02Yaml = `main:
  params:
    - greeting: It's "me" & <you>
    - folder: C:\\temp\\new
    - json: '{"a": 1}'
    - lines: |
        first
        second
  steps:
    - finish:
        return:
          greeting: v::greeting
          folder: v::folder
          parsed: 'e::serde_json::from_str::<serde_json::Value>(v::json.as_str().unwrap_or("")).map(|v| v["a"].clone()).unwrap_or(serde_json::Value::Null)'
          lines: 'e::v::lines.as_str().unwrap_or("").split("\\n").filter(|s| !s.is_empty()).count() as i64'
`;
    const bnParams02Yaml = fs.readFileSync(path.join(ROOT, 'fnet-reference', 'fnet', 'params', '02.yml'), 'utf8');
    const rsP2 = buildRustFlow('rs-params-02', rsParams02Yaml);
    const bnP2 = buildBunFlow('bn-params-02', bnParams02Yaml);

    for (const args of [
      ['--stdout-format', 'json'],
      ['--json', '{"a":42}', '--stdout-format', 'json'],
      ['--json={"a":99}', '--stdout-format', 'json'],
    ]) {
      const r = runRustBin(rsP2.binPath, args);
      const b = runBunEntry(bnP2.entry, args);
      expect(r.status).toBe(0);
      expect(b.status).toBe(0);
      expect(r.json).toEqual(b.json);
    }
    // Non-JSON string passed to `--json` is NOT rejected by CLI JSON-object parser
    const rBadJsonStr = runRustBin(rsP2.binPath, ['--json', 'not-json', '--stdout-format', 'json']);
    expect(rBadJsonStr.status).toBe(0);
    expect(rBadJsonStr.stderr).not.toContain('Invalid JSON for --json');
    expect(rBadJsonStr.json.parsed).toBeNull();

    // 4. Bare `params: [json]` (no default) twin: bare `--json` sets `json: true`
    const bareJsonYaml = `main:
  params:
    - json
  steps:
    - done:
        return:
          raw: v::json
`;
    const rsBare = buildRustFlow('rs-bare-json', bareJsonYaml);
    const bnBare = buildBunFlow('bn-bare-json', bareJsonYaml);
    const rBare = runRustBin(rsBare.binPath, ['--json', '--stdout-format', 'json']);
    const bBare = runBunEntry(bnBare.entry, ['--json', '--stdout-format', 'json']);
    expect(rBare.status).toBe(0);
    expect(bBare.status).toBe(0);
    expect(rBare.json).toEqual(bBare.json);
    expect(rBare.json).toEqual({ raw: true });

    // 5. `--cli-mode call` drains detached tasks (e.g. parallel race loser) before exiting
    const markerFile = path.join(makeTempDir('fnet-8c-call-marker-'), 'detached-done.txt');
    const callDrainYaml = `main:
  params:
    - marker
  steps:
    - race_step:
        type: race
        parallel:
          - fast:
              return:
                winner: fast
          - slow_bg:
              sleep: 150ms
              return: 'e::{ std::fs::write(v::marker.as_str().unwrap(), "drained").unwrap(); "slow" }'
        result: r
    - done:
        return:
          started: true
`;
    const rsCall = buildRustFlow('rs-call-drain', callDrainYaml);
    const rCall = runRustBin(rsCall.binPath, ['--cli-mode', 'call'], {
      input: JSON.stringify({ marker: markerFile }) + '\n',
    });
    expect(rCall.status).toBe(0);
    expect(JSON.parse(rCall.stdout.trim())).toEqual({ started: true });
    // Because run_call_mode awaits drain_detached().await before returning, marker MUST already exist!
    expect(fs.existsSync(markerFile)).toBe(true);
    expect(fs.readFileSync(markerFile, 'utf8')).toBe('drained');
  }, 240_000);

  test('--cli-mode pipeline (lines & full, json & text, multibyte UTF-8) Bun-vs-Rust twin', () => {
    const flowYaml = `main:
  params:
    - msg
    - data
  steps:
    - text_mode:
        if::v::data:
          return: v::data
    - out:
        return:
          msg: v::msg
`;
    const pipeFeatures = `  cli:\n    pipeline:\n      enabled: true\n`;
    const rs = buildRustFlow('rs-pipe-mode', flowYaml, { featuresExtra: pipeFeatures });
    const bn = buildBunFlow('bn-pipe-mode', flowYaml, { featuresExtra: pipeFeatures });

    // 1. lines + json (valid, blank, invalid JSON skipped, multibyte UTF-8)
    const linesInput = '{"msg":"hello"}\n\n{bad-json\n{"msg":"ğüşİöç🚀"}\n';
    const rsLines = runRustBin(rs.binPath, ['--cli-mode', 'pipeline', '--pipeline-mode', 'lines', '--pipeline-format', 'json'], { input: linesInput });
    const bnLines = runBunEntry(bn.entry, ['--cli-mode', 'pipeline', '--pipeline-mode', 'lines', '--pipeline-format', 'json'], { input: linesInput });
    expect(rsLines.status).toBe(0);
    expect(bnLines.status).toBe(0);
    expect(parseJsonLines(rsLines.stdout)).toEqual(parseJsonLines(bnLines.stdout));
    expect(parseJsonLines(rsLines.stdout)).toEqual([{ msg: 'hello' }, { msg: 'ğüşİöç🚀' }]);
    expect(rsLines.stderr).toContain('Error processing line');

    // 2. full + json
    const fullJsonIn = '{"msg":"whole-doc"}';
    const rsFullJ = runRustBin(rs.binPath, ['--cli-mode', 'pipeline', '--pipeline-mode', 'full', '--pipeline-format', 'json'], { input: fullJsonIn });
    const bnFullJ = runBunEntry(bn.entry, ['--cli-mode', 'pipeline', '--pipeline-mode', 'full', '--pipeline-format', 'json'], { input: fullJsonIn });
    expect(rsFullJ.status).toBe(0);
    expect(bnFullJ.status).toBe(0);
    expect(rsFullJ.json).toEqual(bnFullJ.json);

    // 3. full + text
    const fullTextIn = 'line1\nğüşİöç🚀';
    const rsFullT = runRustBin(rs.binPath, ['--cli-mode', 'pipeline', '--pipeline-mode', 'full', '--pipeline-format', 'text'], { input: fullTextIn });
    const bnFullT = runBunEntry(bn.entry, ['--cli-mode', 'pipeline', '--pipeline-mode', 'full', '--pipeline-format', 'text'], { input: fullTextIn });
    expect(rsFullT.status).toBe(0);
    expect(bnFullT.status).toBe(0);
    expect(rsFullT.stdout.trim()).toBe(bnFullT.stdout.trim());
    expect(rsFullT.stdout.trim()).toBe(fullTextIn);
  }, 180_000);

  test('--cli-mode http & --cli-mode webhook (coexisting with call: bin: sha2_callbin + secrets redaction) Bun-vs-Rust twin', async () => {
    // Prepare isolated fake HOME with a call/1 callee binary for `call: bin:echo-callee`
    const fakeHome = makeTempDir('fnet-8c-http-home-');
    const binsDir = path.join(fakeHome, '.fnet', 'bin');
    const metaDir = path.join(fakeHome, '.fnet', 'metadata');
    fs.mkdirSync(binsDir, { recursive: true });
    fs.mkdirSync(metaDir, { recursive: true });
    const calleePath = path.join(binsDir, 'echo-callee');
    fs.writeFileSync(
      calleePath,
      `#!${process.execPath}
const raw = await new Response(Bun.stdin.stream()).text();
const input = JSON.parse(raw || '{}');
process.stdout.write(JSON.stringify({ echoed: input.text ?? null }) + '\\n');
`,
      'utf8'
    );
    fs.chmodSync(calleePath, 0o755);
    fs.writeFileSync(
      path.join(metaDir, 'binaries.json'),
      JSON.stringify({
        binaries: {
          'echo-callee': {
            name: 'echo-callee',
            path: calleePath,
            protocols: ['call/1'],
            sha256: sha256File(calleePath),
            isSymlink: false,
          },
        },
      }),
      'utf8'
    );

    const secretVal = 'TOP-SECRET-TOKEN-8C-999';
    const sharedEnv = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      API_SECRET: secretVal,
    };

    const makeFlowsYaml = (isRust) => `main:
  params:
    - text: hi
    - fail: false
  steps:
    - maybe_fail:
        if::v::fail:
          raise: ${isRust ? '\'e::format!("boom leaked {}", ctx.secret("api_secret")?)\'' : '\'e::`boom leaked ${engine.secret("api_secret")}`\''}
    - sub:
        call: bin:echo-callee
        args:
          text: v::text
        result: res
    - done:
        return:
          fromBin: v::res.echoed
          ok: true
`;
    const featuresExtra = `  cli:
    host: 127.0.0.1
    http:
      enabled: true
    webhook:
      enabled: true
`;
    const topExtra = `secrets:\n  api_secret:\n    description: test secret for redaction\n`;

    const rs = buildRustFlow('rs-http-wh', makeFlowsYaml(true), { featuresExtra, topExtra });
    const bn = buildBunFlow('bn-http-wh', makeFlowsYaml(false), { featuresExtra, topExtra });

    // --- Part A: HTTP mode on both Rust and Bun ---
    const rsHttpPort = await getFreePort();
    const bnHttpPort = await getFreePort();
    let rsHttpStderr = '';
    const rsHttp = spawn(rs.binPath, ['--cli-mode', 'http', '--cli-host', '127.0.0.1', '--cli-port', String(rsHttpPort)], {
      env: sharedEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    rsHttp.stderr.on('data', (c) => { rsHttpStderr += c.toString('utf8'); });
    const bnHttp = spawn(process.execPath, [bn.entry, '--cli-mode', 'http', '--cli-host', '127.0.0.1', '--cli-port', String(bnHttpPort)], {
      env: sharedEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    SPAWNED.push(rsHttp, bnHttp);

    try {
      await Promise.all([waitForPort(rsHttpPort, rsHttp), waitForPort(bnHttpPort, bnHttp)]);

      // POST /<name> (concurrent requests invoking call: bin:)
      const [rsP1, rsP2, bnP1] = await Promise.all([
        fetch(`http://127.0.0.1:${rsHttpPort}/rs-http-wh`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'alpha' }) }),
        fetch(`http://127.0.0.1:${rsHttpPort}/rs-http-wh`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'beta' }) }),
        fetch(`http://127.0.0.1:${bnHttpPort}/bn-http-wh`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'alpha' }) }),
      ]);
      expect(rsP1.status).toBe(200);
      expect(rsP2.status).toBe(200);
      expect(bnP1.status).toBe(200);
      const rsJ1 = await rsP1.json();
      const rsJ2 = await rsP2.json();
      const bnJ1 = await bnP1.json();
      expect(rsJ1).toEqual(bnJ1);
      expect(rsJ1).toEqual({ fromBin: 'alpha', ok: true });
      expect(rsJ2).toEqual({ fromBin: 'beta', ok: true });

      // OPTIONS preflight matches Bun status & CORS headers
      const [rsOpt, bnOpt] = await Promise.all([
        fetch(`http://127.0.0.1:${rsHttpPort}/rs-http-wh`, { method: 'OPTIONS' }),
        fetch(`http://127.0.0.1:${bnHttpPort}/bn-http-wh`, { method: 'OPTIONS' }),
      ]);
      expect(rsOpt.status).toBe(bnOpt.status);
      expect(rsOpt.headers.get('access-control-allow-origin')).toBe(bnOpt.headers.get('access-control-allow-origin'));

      // 404 wrong path & 405 GET
      expect((await fetch(`http://127.0.0.1:${rsHttpPort}/nope`, { method: 'POST', body: '{}' })).status).toBe(404);
      expect((await fetch(`http://127.0.0.1:${rsHttpPort}/rs-http-wh`, { method: 'GET' })).status).toBe(405);

      // 500 error with secrets redaction
      const rsErr = await fetch(`http://127.0.0.1:${rsHttpPort}/rs-http-wh`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ fail: true }),
      });
      expect(rsErr.status).toBe(500);
      const rsErrBody = await rsErr.text();
      expect(rsErrBody).not.toContain(secretVal);
      expect(rsErrBody).toContain('[secret api_secret]');
      expect(rsHttpStderr).not.toContain(secretVal);
    } finally {
      await Promise.all([stopProcess(rsHttp), stopProcess(bnHttp)]);
    }

    // --- Part B: Webhook mode (HMAC-SHA256 + call: bin: coexistence via sha2_callbin!) ---
    const whSecret = 'wh-hmac-secret-8c';
    const rsWhPort = await getFreePort();
    const bnWhPort = await getFreePort();
    const whEnv = { ...sharedEnv, WEBHOOK_SECRET: whSecret };
    const rsWh = spawn(rs.binPath, ['--cli-mode', 'webhook', '--cli-host', '127.0.0.1', '--cli-port', String(rsWhPort)], {
      env: whEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const bnWh = spawn(process.execPath, [bn.entry, '--cli-mode', 'webhook', '--cli-host', '127.0.0.1', '--cli-port', String(bnWhPort)], {
      env: whEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    SPAWNED.push(rsWh, bnWh);

    try {
      await Promise.all([waitForPort(rsWhPort, rsWh), waitForPort(bnWhPort, bnWh)]);

      const payload = JSON.stringify({ text: 'from-webhook' });
      const validSig = 'sha256=' + crypto.createHmac('sha256', whSecret).update(payload).digest('hex');

      const [rsOk, bnOk] = await Promise.all([
        fetch(`http://127.0.0.1:${rsWhPort}/webhook`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-hub-signature-256': validSig },
          body: payload,
        }),
        fetch(`http://127.0.0.1:${bnWhPort}/webhook`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-hub-signature-256': validSig },
          body: payload,
        }),
      ]);
      expect(rsOk.status).toBe(200);
      expect(bnOk.status).toBe(200);
      expect(await rsOk.json()).toEqual(await bnOk.json());

      // Invalid & missing HMAC signatures -> 401 on both
      const rsBad = await fetch(`http://127.0.0.1:${rsWhPort}/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=0000' },
        body: payload,
      });
      const bnBad = await fetch(`http://127.0.0.1:${bnWhPort}/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=0000' },
        body: payload,
      });
      expect(rsBad.status).toBe(401);
      expect(bnBad.status).toBe(401);

      const rsMiss = await fetch(`http://127.0.0.1:${rsWhPort}/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: payload,
      });
      expect(rsMiss.status).toBe(401);
    } finally {
      await Promise.all([stopProcess(rsWh), stopProcess(bnWh)]);
    }
  }, 240_000);

  test('--cli-mode websocket (JSON/text frames, concurrency, error keeps socket open) Bun-vs-Rust twin', async () => {
    const flowYaml = `main:
  params:
    - val
    - data
    - boom: false
  steps:
    - check_boom:
        if::v::boom:
          raise: ws-boom
    - done:
        return:
          val: v::val
          data: v::data
`;
    const featuresExtra = `  cli:
    host: 127.0.0.1
    websocket:
      enabled: true
`;
    const rs = buildRustFlow('rs-ws-flow', flowYaml, { featuresExtra });
    const bn = buildBunFlow('bn-ws-flow', flowYaml, { featuresExtra });

    const runWsTwin = async (cmd, args) => {
      const port = await getFreePort();
      const proc = spawn(cmd, [...args, '--cli-mode', 'websocket', '--cli-host', '127.0.0.1', '--cli-port', String(port)], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      SPAWNED.push(proc);
      try {
        await waitForPort(port, proc);
        const ws = new WebSocket(`ws://127.0.0.1:${port}`);
        const queue = [];
        let waiter = null;
        ws.onmessage = (ev) => {
          const parsed = JSON.parse(String(ev.data));
          if (waiter) {
            const r = waiter;
            waiter = null;
            r(parsed);
          } else {
            queue.push(parsed);
          }
        };
        await new Promise((resolve, reject) => {
          ws.onopen = resolve;
          ws.onerror = reject;
        });
        const recv = () => queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise((r) => { waiter = r; });

        // 1. JSON frame
        ws.send(JSON.stringify({ val: 'hello' }));
        const r1 = await recv();

        // 2. Plain text frame
        ws.send('raw-text');
        const r2 = await recv();

        // 3. Error frame keeps socket open
        ws.send(JSON.stringify({ boom: true }));
        const r3 = await recv();

        // 4. Subsequent frame after error still succeeds
        ws.send(JSON.stringify({ val: 'after-err' }));
        const r4 = await recv();

        ws.close();
        return { r1, r2, r3, r4 };
      } finally {
        await stopProcess(proc);
      }
    };

    const rsRes = await runWsTwin(rs.binPath, []);
    const bnRes = await runWsTwin(process.execPath, [bn.entry]);
    expect(rsRes.r1).toEqual(bnRes.r1);
    expect(rsRes.r1).toEqual({ val: 'hello' });
    expect(rsRes.r2).toEqual(bnRes.r2);
    expect(rsRes.r2).toEqual({ data: 'raw-text' });
    expect(rsRes.r3.error).toContain('ws-boom');
    expect(bnRes.r3.error).toContain('ws-boom');
    expect(rsRes.r4).toEqual(bnRes.r4);
    expect(rsRes.r4).toEqual({ val: 'after-err' });
  }, 180_000);

  test('--cli-mode mcp (stdio AND Streamable HTTP) with all 4 flow project resources byte-identical to Bun', async () => {
    const flowsYaml = `main:
  params:
    - name
    - greeting: Hello
    - fail: false
  steps:
    - maybe_fail:
        if::v::fail:
          raise:
            message: mcp-flow-failed
            name: CustomFlowError
            code: E_CUSTOM
            status: 422
    - greet:
        return:
          greeting: v::greeting
          name: v::name
          all: v::$params
`;
    const readmeMd = '# MCP Flow Twin\n\nTests all 4 flow project resources.\n';
    const topExtra = `input:
  type: object
  properties:
    name: { type: string }
    greeting: { type: string }
    fail: { type: boolean }
output:
  type: object
  properties:
    greeting: { type: string }
    name: { type: string }
    all: { type: object }
  required: [greeting, all]
`;
    const featuresExtra = `  cli:
    host: 127.0.0.1
    mcp:
      enabled: true
      resources: true
      tool:
        output: true
`;
    // Use the exact same project name for both so `flownet://<name>/*` URIs are byte-identical!
    const rs = buildRustFlow('mcp-twin', flowsYaml, { files: { 'readme.md': readmeMd }, featuresExtra, topExtra });
    const bn = buildBunFlow('mcp-twin', flowsYaml, { files: { 'readme.md': readmeMd }, featuresExtra, topExtra });

    // --- Part A: MCP stdio transport on BOTH Rust and Bun ---
    const stdioMsgs = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'mcp-twin', arguments: {} } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'mcp-twin', arguments: { name: 'Ada' } } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'mcp-twin', arguments: { fail: true } } },
      { jsonrpc: '2.0', id: 6, method: 'resources/list' },
      { jsonrpc: '2.0', id: 7, method: 'resources/read', params: { uri: 'flownet://mcp-twin/readme' } },
      { jsonrpc: '2.0', id: 8, method: 'resources/read', params: { uri: 'flownet://mcp-twin/input' } },
      { jsonrpc: '2.0', id: 9, method: 'resources/read', params: { uri: 'flownet://mcp-twin/flows' } },
      { jsonrpc: '2.0', id: 10, method: 'resources/read', params: { uri: 'flownet://mcp-twin/bpmn' } },
    ];

    const [rsStdio, bnStdio] = await Promise.all([
      runMcpStdioSession(rs.binPath, ['--cli-mode', 'mcp'], stdioMsgs),
      runMcpStdioSession(process.execPath, [bn.entry, '--cli-mode', 'mcp'], stdioMsgs),
    ]);

    // tools/call with `{}` (optional `name` omitted) + structuredContent
    expect(rsStdio.responses.get(3).result.isError).toBeFalsy();
    expect(bnStdio.responses.get(3).result.isError).toBeFalsy();
    expect(rsStdio.responses.get(3).result.structuredContent).toEqual(bnStdio.responses.get(3).result.structuredContent);
    expect(rsStdio.responses.get(3).result.structuredContent).toEqual({ greeting: 'Hello', all: {} });

    // tools/call with `{ name: "Ada" }`
    expect(rsStdio.responses.get(4).result.structuredContent).toEqual(bnStdio.responses.get(4).result.structuredContent);
    expect(rsStdio.responses.get(4).result.structuredContent).toEqual({ greeting: 'Hello', name: 'Ada', all: { name: 'Ada' } });

    // tools/call error carries _meta["ai.flownet/error"] matching Bun
    const rsErrRes = rsStdio.responses.get(5).result;
    const bnErrRes = bnStdio.responses.get(5).result;
    expect(rsErrRes.isError).toBe(true);
    expect(bnErrRes.isError).toBe(true);
    expect(rsErrRes.content[0].text).toContain('mcp-flow-failed');
    expect(rsErrRes._meta?.['ai.flownet/error']).toEqual(bnErrRes._meta?.['ai.flownet/error']);

    // resources/list contains all 4 project resources in identical order
    const rsUris = rsStdio.responses.get(6).result.resources.map((r) => r.uri);
    const bnUris = bnStdio.responses.get(6).result.resources.map((r) => r.uri);
    expect(rsUris).toEqual(bnUris);
    expect(rsUris).toEqual([
      'flownet://mcp-twin/readme',
      'flownet://mcp-twin/input',
      'flownet://mcp-twin/flows',
      'flownet://mcp-twin/bpmn',
    ]);

    // resources/read: input, flows, and bpmn are BYTE-IDENTICAL to Bun!
    const rsReadme = rsStdio.responses.get(7).result.contents[0].text;
    const bnReadme = bnStdio.responses.get(7).result.contents[0].text;
    expect(rsReadme.trim()).toBe(bnReadme.trim());

    const rsInputRes = rsStdio.responses.get(8).result.contents[0].text;
    const bnInputRes = bnStdio.responses.get(8).result.contents[0].text;
    expect(rsInputRes).toBe(bnInputRes);

    const rsFlowsRes = rsStdio.responses.get(9).result.contents[0].text;
    const bnFlowsRes = bnStdio.responses.get(9).result.contents[0].text;
    expect(rsFlowsRes).toBe(bnFlowsRes);

    const rsBpmnRes = rsStdio.responses.get(10).result.contents[0].text;
    const bnBpmnRes = bnStdio.responses.get(10).result.contents[0].text;
    expect(rsBpmnRes).toBe(bnBpmnRes);

    // --- Part B: MCP Streamable HTTP transport (`--mcp-transport http`) ---
    const mcpPort = await getFreePort();
    const rsMcpHttp = spawn(
      rs.binPath,
      ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '127.0.0.1', '--cli-port', String(mcpPort)],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    SPAWNED.push(rsMcpHttp);

    const parseMcpHttpBody = async (res) => {
      const ct = res.headers.get('content-type') || '';
      const raw = await res.text();
      if (ct.includes('text/event-stream')) {
        const dataLines = raw.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean);
        return JSON.parse(dataLines[dataLines.length - 1]);
      }
      return JSON.parse(raw);
    };

    try {
      await waitForPort(mcpPort, rsMcpHttp);
      const mcpUrl = `http://127.0.0.1:${mcpPort}/mcp`;
      const commonHeaders = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      };

      // initialize
      const initRes = await fetch(mcpUrl, {
        method: 'POST',
        headers: commonHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'http-test', version: '1.0' } },
        }),
      });
      expect(initRes.status).toBe(200);
      const sessionId = initRes.headers.get('mcp-session-id');
      expect(sessionId).toBeTruthy();

      const sessHeaders = { ...commonHeaders, 'mcp-session-id': sessionId };
      await fetch(mcpUrl, {
        method: 'POST',
        headers: sessHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      });

      // tools/call over Streamable HTTP
      const callRes = await fetch(mcpUrl, {
        method: 'POST',
        headers: sessHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mcp-twin', arguments: { name: 'Grace' } } }),
      });
      expect(callRes.status).toBe(200);
      const callJson = await parseMcpHttpBody(callRes);
      expect(callJson.result.structuredContent).toEqual({ greeting: 'Hello', name: 'Grace', all: { name: 'Grace' } });

      // resources/read flows & bpmn over Streamable HTTP match Bun byte-for-byte
      const flowsHttpRes = await fetch(mcpUrl, {
        method: 'POST',
        headers: sessHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'flownet://mcp-twin/flows' } }),
      });
      expect((await parseMcpHttpBody(flowsHttpRes)).result.contents[0].text).toBe(bnFlowsRes);

      const bpmnHttpRes = await fetch(mcpUrl, {
        method: 'POST',
        headers: sessHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'flownet://mcp-twin/bpmn' } }),
      });
      expect((await parseMcpHttpBody(bpmnHttpRes)).result.contents[0].text).toBe(bnBpmnRes);

      // DELETE session
      const delRes = await fetch(mcpUrl, { method: 'DELETE', headers: { 'mcp-session-id': sessionId } });
      expect([200, 202, 204]).toContain(delRes.status);
    } finally {
      await stopProcess(rsMcpHttp);
    }
  }, 240_000);

  test('fnet create --runtime rust + fnet build + fnet cli + fnet install end-to-end (isolated HOME, protocols: ["call/1"])', () => {
    const parent = makeTempDir('fnet-8c-e2e-create-');
    const fakeHome = makeTempDir('fnet-8c-e2e-home-');
    const env = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      CARGO_HOME: process.env.CARGO_HOME || path.join(os.homedir(), '.cargo'),
      RUSTUP_HOME: process.env.RUSTUP_HOME || path.join(os.homedir(), '.rustup'),
      CARGO_TARGET_DIR: SHARED_TARGET_DIR,
    };

    // 1. fnet create --runtime rust
    const created = spawnSync(process.execPath, [FNET_CLI, 'create', '--name', 'e2e-rs-flow', '--runtime', 'rust', '--no-build', '--no-git'], {
      cwd: parent,
      encoding: 'utf8',
      env,
      timeout: 60_000,
    });
    expect(created.status).toBe(0);
    const projDir = path.join(parent, 'e2e-rs-flow');
    expect(fs.existsSync(path.join(projDir, 'fnet.yml'))).toBe(true);
    expect(fs.existsSync(path.join(projDir, 'src', 'index.yml'))).toBe(true);

    // 2. fnet build (dev profile for fast compilation, then verify 0 warnings via cargo --message-format=json)
    const built = spawnSync(process.execPath, [FNET_CLI, 'build', '--dev'], {
      cwd: projDir,
      encoding: 'utf8',
      env,
      timeout: 180_000,
    });
    expect(built.status).toBe(0);

    const wsDir = path.join(projDir, '.workspace');
    const warnCheck = spawnSync('cargo', ['build', '--message-format=json', '--bin', 'e2e-rs-flow'], {
      cwd: wsDir,
      encoding: 'utf8',
      env,
      timeout: 120_000,
    });
    expect(warnCheck.status).toBe(0);
    const warnings = (warnCheck.stdout || '')
      .split('\n')
      .filter((l) => l.trim().startsWith('{'))
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((m) => m && m.reason === 'compiler-message' && m.message?.level === 'warning');
    expect(warnings).toEqual([]);

    // 3. fnet cli -- --stdout-format json
    const ranCli = spawnSync(process.execPath, [FNET_CLI, 'cli', '--', '--stdout-format', 'json'], {
      cwd: projDir,
      encoding: 'utf8',
      env,
      timeout: 60_000,
    });
    expect(ranCli.status).toBe(0);
    expect(JSON.parse(ranCli.stdout.trim())).toBe('Hello World!');

    // 4. fnet install --yes into isolated fake HOME
    const installed = spawnSync(process.execPath, [FNET_CLI, 'install', '--yes'], {
      cwd: projDir,
      encoding: 'utf8',
      env,
      timeout: 180_000,
    });
    expect(installed.status).toBe(0);

    const metaPath = path.join(fakeHome, '.fnet', 'metadata', 'binaries.json');
    expect(fs.existsSync(metaPath)).toBe(true);
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const rec = meta.binaries['e2e-rs-flow'];
    expect(rec).toBeTruthy();
    expect(rec.protocols).toEqual(['call/1']);
    expect(fs.existsSync(rec.path)).toBe(true);

    // 5. Run installed binary directly (default + call/1 mode)
    const runInstalled = runRustBin(rec.path, ['--stdout-format', 'json'], { env });
    expect(runInstalled.status).toBe(0);
    expect(runInstalled.json).toBe('Hello World!');

    const runInstalledCall = runRustBin(rec.path, ['--cli-mode', 'call'], { env, input: '{}\n' });
    expect(runInstalledCall.status).toBe(0);
    expect(JSON.parse(runInstalledCall.stdout.trim())).toBe('Hello World!');
  }, 300_000);
});
