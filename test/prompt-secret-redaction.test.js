import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const CLI_ENTRY = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-557-target-');
const TMP_DIRS = CARGO_TARGET.owned ? [CARGO_TARGET.dir] : [];

const SECRET = 'madeup-secret-999';
const HIDDEN_HINT = 'Leave empty to keep the default.';

function makeDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

function makeEnv(extra = {}) {
  const env = { ...process.env };
  if (process.platform === 'win32') delete env.Path;
  return {
    ...env,
    PATH: [path.dirname(process.execPath), env.PATH || ''].filter(Boolean).join(path.delimiter),
    ...extra,
  };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
    s.on('error', reject);
  });
}

async function waitForReady(url, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fetch(url);
      return;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function startServer(cmd, args, extraEnv = {}) {
  return (async () => {
    const port = await freePort();
    let logs = '';
    const proc = spawn(cmd, [...args, '--cli-host', '127.0.0.1', '--cli-port', String(port)], {
      env: makeEnv(extraEnv),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.stdout.on('data', (d) => { logs += d.toString('utf8'); });
    proc.stderr.on('data', (d) => { logs += d.toString('utf8'); });
    await waitForReady(`http://127.0.0.1:${port}/`);
    const stop = async () => {
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      try { proc.kill('SIGTERM'); } catch {}
      await Promise.race([
        new Promise((resolve) => proc.once('exit', resolve)),
        new Promise((resolve) => setTimeout(() => {
          try { proc.kill('SIGKILL'); } catch {}
          resolve();
        }, 3_000)),
      ]);
    };
    return { port, stop, getLogs: () => logs };
  })();
}

async function parseHttpResponse(res) {
  const ct = res.headers.get('content-type') || '';
  const text = await res.text();
  if (ct.includes('text/event-stream')) {
    const events = [];
    for (const chunk of text.split(/\r?\n\r?\n/)) {
      const data = chunk
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trim())
        .join('\n');
      if (data) events.push(JSON.parse(data));
    }
    return { status: res.status, events, raw: events.at(-1) };
  }
  if (!text.trim()) return { status: res.status, raw: null };
  return { status: res.status, raw: JSON.parse(text) };
}

async function mcpPost(url, body, headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
  });
  return { res, parsed: await parseHttpResponse(res) };
}

function decodeSignedState(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'fn1') return null;
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function bunProjectYml() {
  return `name: probe-557-bun
secrets:
  tok:
    description: Test secret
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
  secret_ask:
    tool: true
    skill: true
    steps:
      - g:
          assign:
            - tok: "e::await engine.secret('tok')"
      - q1:
          prompt:
            type: input
            name: ans1
            message: "e::'Repeat ' + v.tok + '?'"
            initial: "e::'init-' + v.tok"
            validate: "e::function(val) { return val === 'bad' ? ('Bad ' + v.tok) : true; }"
          result: r1
      - q2:
          prompt:
            type: select
            name: pick
            message: "e::'Pick ' + v.tok"
            choices:
              - name: "e::'c-' + v.tok"
                message: "e::'Label ' + v.tok"
              - "safe"
            initial: "e::'c-' + v.tok"
          result: r2
      - q3:
          prompt:
            type: multiselect
            name: picks
            message: "e::'Multi ' + v.tok"
            choices:
              - "e::'m-' + v.tok"
              - "plain"
            initial:
              - "e::'m-' + v.tok"
          result: r3
      - q4:
          prompt:
            type: input
            name: plain_field
            message: "Plain?"
            initial: "hello"
          result: r4
      - q5:
          prompt:
            type: input
            name: echo
            message: "Echo?"
          result: r5
      - q6:
          prompt:
            type: input
            name: after
            message: "After?"
          result: r6
      - done:
          return: "e::{ r1_ok: v.r1.ans1 === ('init-' + v.tok), r2_ok: v.r2.pick === ('c-' + v.tok), r3_ok: Array.isArray(v.r3.picks) && v.r3.picks[0] === ('m-' + v.tok) && (v.r3.picks.length === 1 || (v.r3.picks.length === 2 && v.r3.picks[1] === 'plain')), r3_len: Array.isArray(v.r3.picks) ? v.r3.picks.length : -1, r4: v.r4.plain_field, r5_ok: v.r5.echo === v.tok, r6: v.r6.after }"
  secret_collision:
    tool: true
    skill: true
    steps:
      - g:
          assign:
            - tok: "e::await engine.secret('tok')"
      - col:
          prompt:
            type: select
            name: choice
            message: "Pick one"
            choices:
              - "e::v.tok"
              - "[secret tok]"
          result: rc
      - done:
          return: "e::v.rc"
  secret_err:
    tool: true
    skill: true
    steps:
      - g:
          assign:
            - tok: "e::await engine.secret('tok')"
      - boom:
          raise:
            message: "e::'Boom ' + v.tok"
            code: "e::'ERR_' + v.tok"
  secret_not_asked:
    tool: true
    skill: true
    steps:
      - g:
          assign:
            - tok: "e::await engine.secret('tok')"
      - p:
          prompt:
            type: password
            name: pw
            message: "e::'Pass ' + v.tok"
  secret_form:
    tool: true
    skill: true
    steps:
      - g:
          assign:
            - tok: "e::await engine.secret('tok')"
      - qf:
          prompt:
            type: form
            name: f
            message: "e::'Form ' + v.tok"
            choices:
              - name: "e::'k-' + v.tok"
                message: "e::'Field ' + v.tok"
                initial: "e::'def-' + v.tok"
              - name: "plain"
                message: "Plain field"
                initial: "ok"
          result: rf
      - done:
          return: "e::v.rf"
  secret_form_collision:
    tool: true
    skill: true
    steps:
      - g:
          assign:
            - tok: "e::await engine.secret('tok')"
      - fc:
          prompt:
            type: form
            name: ff
            message: "Form collide"
            choices:
              - name: "e::v.tok"
                message: "A"
              - name: "[secret tok]"
                message: "B"
          result: rfc
      - done:
          return: "e::v.rfc"
`;
}

function rustProjectYml() {
  return `name: probe-557-rust
secrets:
  tok:
    description: Test secret
features:
  runtime:
    type: rust
  cli:
    enabled: true
    mcp:
      enabled: true
      http: true
    a2a:
      enabled: true
flows:
  main:
    steps:
      - done:
          return: "ok"
  secret_ask:
    tool: true
    skill: true
    steps:
      - g:
          assign:
            - tok: 'e::ctx.secret("tok")?'
      - q1:
          prompt:
            type: input
            name: ans1
            message: 'e::format!("Repeat {}?", flow.get_var("tok").as_str().unwrap_or(""))'
            initial: 'e::format!("init-{}", flow.get_var("tok").as_str().unwrap_or(""))'
            validate: 'e::|val: &serde_json::Value| if val.as_str() == Some("bad") { Err(format!("Bad {}", "${SECRET}")) } else { Ok(()) }'
          result: r1
      - q2:
          prompt:
            type: select
            name: pick
            message: 'e::format!("Pick {}", flow.get_var("tok").as_str().unwrap_or(""))'
            choices:
              - name: 'e::format!("c-{}", flow.get_var("tok").as_str().unwrap_or(""))'
                message: 'e::format!("Label {}", flow.get_var("tok").as_str().unwrap_or(""))'
              - "safe"
            initial: 'e::format!("c-{}", flow.get_var("tok").as_str().unwrap_or(""))'
          result: r2
      - q3:
          prompt:
            type: multiselect
            name: picks
            message: 'e::format!("Multi {}", flow.get_var("tok").as_str().unwrap_or(""))'
            choices:
              - 'e::format!("m-{}", flow.get_var("tok").as_str().unwrap_or(""))'
              - "plain"
            initial:
              - 'e::format!("m-{}", flow.get_var("tok").as_str().unwrap_or(""))'
          result: r3
      - q4:
          prompt:
            type: input
            name: plain_field
            message: "Plain?"
            initial: "hello"
          result: r4
      - q5:
          prompt:
            type: input
            name: echo
            message: "Echo?"
          result: r5
      - q6:
          prompt:
            type: input
            name: after
            message: "After?"
          result: r6
      - done:
          return: 'e::{ let tok_v = flow.get_var("tok"); let tok = tok_v.as_str().unwrap_or(""); let r3_v = flow.get_var("r3"); let p = &r3_v["picks"]; let r3_ok = p == &serde_json::json!([format!("m-{tok}")]) || p == &serde_json::json!([format!("m-{tok}"), "plain"]); let r3_len = p.as_array().map(|a| a.len() as i64).unwrap_or(-1); serde_json::json!({ "r1_ok": flow.get_var("r1")["ans1"].as_str() == Some(&format!("init-{tok}")), "r2_ok": flow.get_var("r2")["pick"].as_str() == Some(&format!("c-{tok}")), "r3_ok": r3_ok, "r3_len": r3_len, "r4": flow.get_var("r4")["plain_field"], "r5_ok": flow.get_var("r5")["echo"].as_str() == Some(tok), "r6": flow.get_var("r6")["after"] }) }'
  secret_collision:
    tool: true
    skill: true
    steps:
      - g:
          assign:
            - tok: 'e::ctx.secret("tok")?'
      - col:
          prompt:
            type: select
            name: choice
            message: "Pick one"
            choices:
              - 'e::flow.get_var("tok").as_str().unwrap_or("").to_string()'
              - "[secret tok]"
          result: rc
      - done:
          return: 'e::flow.get_var("rc").clone()'
  secret_err:
    tool: true
    skill: true
    steps:
      - g:
          assign:
            - tok: 'e::ctx.secret("tok")?'
      - boom:
          raise:
            message: 'e::format!("Boom {}", flow.get_var("tok").as_str().unwrap_or(""))'
            code: 'e::format!("ERR_{}", flow.get_var("tok").as_str().unwrap_or(""))'
  secret_not_asked:
    tool: true
    skill: true
    steps:
      - g:
          assign:
            - tok: 'e::ctx.secret("tok")?'
      - p:
          prompt:
            type: password
            name: pw
            message: 'e::format!("Pass {}", flow.get_var("tok").as_str().unwrap_or(""))'
`;
}

function buildProject(dir, extraEnv = {}) {
  const res = spawnSync(process.execPath, [CLI_ENTRY, 'build', '--mode', 'build'], {
    cwd: dir,
    env: makeEnv({ CARGO_TARGET_DIR: CARGO_TARGET.dir, ...extraEnv }),
    encoding: 'utf8',
    timeout: 240_000,
  });
  if (res.status !== 0) {
    throw new Error(`Build failed in ${dir}:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);
  }
  return res;
}

async function verifyMcp2026(port, runtimeLabel, { checkForm = false } = {}) {
  const url = `http://127.0.0.1:${port}/mcp`;
  const h26 = { 'Mcp-Protocol-Version': '2026-07-28' };
  const init = await mcpPost(url, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2026-07-28',
      capabilities: { elicitation: { form: {} } },
      clientInfo: { name: 'test-557', version: '1' },
    },
  }, h26);
  const sid = init.res.headers.get('mcp-session-id');
  const h = { ...h26, ...(sid ? { 'Mcp-Session-Id': sid } : {}) };
  await mcpPost(url, { jsonrpc: '2.0', method: 'notifications/initialized' }, h);

  let seq = 2;
  const call = (name, extraParams = {}) => mcpPost(url, {
    jsonrpc: '2.0',
    id: seq++,
    method: 'tools/call',
    params: {
      name,
      arguments: {},
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
      },
      ...extraParams,
    },
  }, { ...h, 'Mcp-Method': 'tools/call', 'Mcp-Name': name }).then((r) => r.parsed.raw);

  // 1. Round 1 (q1): secret in message/title, hidden default omitted + description + optional
  const r1 = await call('secret_ask');
  expect(JSON.stringify(r1)).not.toContain(SECRET);
  const q1Params = r1.result.inputRequests.q0.params;
  expect(q1Params.message).toBe('Repeat [secret tok]?');
  const ans1Schema = q1Params.requestedSchema.properties.ans1;
  expect(ans1Schema.title).toBe('Repeat [secret tok]?');
  expect(ans1Schema.default).toBeUndefined();
  expect(ans1Schema.description).toBe(HIDDEN_HINT);
  expect(q1Params.requestedSchema.required || []).not.toContain('ans1');

  // 2. Validate error text must be redacted
  const r1Bad = await call('secret_ask', {
    requestState: r1.result.requestState,
    inputResponses: { q0: { action: 'accept', content: { ans1: 'bad' } } },
  });
  expect(JSON.stringify(r1Bad)).not.toContain(SECRET);
  expect(r1Bad.result.inputRequests.q0.params.message).toContain('Bad [secret tok]');

  // 3. Submit empty object {} to trigger raw initial fallback on q1 -> advance to q2
  const r2 = await call('secret_ask', {
    requestState: r1.result.requestState,
    inputResponses: { q0: { action: 'accept', content: {} } },
  });
  expect(JSON.stringify(r2)).not.toContain(SECRET);
  const q2Params = r2.result.inputRequests.q1.params;
  expect(q2Params.message).toBe('Pick [secret tok]');
  const pickSchema = q2Params.requestedSchema.properties.pick;
  expect(pickSchema.enum).toEqual(['c-[secret tok]', 'safe']);
  expect(pickSchema.default).toBeUndefined();
  expect(pickSchema.description).toBe(HIDDEN_HINT);
  expect(q2Params.requestedSchema.required || []).not.toContain('pick');

  // 4. Select redacted choice -> advance to q3 (multiselect)
  const r3 = await call('secret_ask', {
    requestState: r2.result.requestState,
    inputResponses: { q1: { action: 'accept', content: { pick: 'c-[secret tok]' } } },
  });
  expect(JSON.stringify(r3)).not.toContain(SECRET);
  const q3Params = r3.result.inputRequests.q2.params;
  expect(q3Params.requestedSchema.properties.picks.items.enum).toEqual(['m-[secret tok]', 'plain']);
  expect(q3Params.requestedSchema.properties.picks.default).toBeUndefined();
  expect(q3Params.requestedSchema.properties.picks.description).toBe(HIDDEN_HINT);

  // 5. Submit empty array [] on multiselect -> falls back to raw initial ["m-<secret>"] -> advance to q4
  const r4 = await call('secret_ask', {
    requestState: r3.result.requestState,
    inputResponses: { q2: { action: 'accept', content: { picks: [] } } },
  });
  expect(JSON.stringify(r4)).not.toContain(SECRET);
  const plainSchema = r4.result.inputRequests.q3.params.requestedSchema.properties.plain_field;
  expect(plainSchema.default).toBe('hello');
  expect(plainSchema.description).toBeUndefined();

  // 6. Answer q4 -> advance to q5 (echo)
  const r5 = await call('secret_ask', {
    requestState: r4.result.requestState,
    inputResponses: { q3: { action: 'accept', content: { plain_field: 'world' } } },
  });
  // 7. Type literal SECRET in q5 -> advance to q6, verify requestState keeps unredacted answer on Bun
  const r6 = await call('secret_ask', {
    requestState: r5.result.requestState,
    inputResponses: { q4: { action: 'accept', content: { echo: SECRET } } },
  });
  if (runtimeLabel === 'bun') {
    expect(r6.result.requestState.startsWith('fn1.')).toBe(true);
    const decoded = decodeSignedState(r6.result.requestState);
    expect(decoded.asking).toBe('After?');
    expect(decoded.answers[0].message).toBe('Repeat [secret tok]?');
    expect(decoded.answers[1].content).toEqual({ pick: 'c-[secret tok]' });
    expect(decoded.answers[4].content).toEqual({ echo: SECRET });
  }

  // 8. Finish flow -> verify raw values restored on server!
  const done = await call('secret_ask', {
    requestState: r6.result.requestState,
    inputResponses: { q5: { action: 'accept', content: { after: 'fin' } } },
  });
  const out = JSON.parse(done.result.content[0].text);
  expect(out).toEqual({
    r1_ok: true,
    r2_ok: true,
    r3_ok: true,
    r3_len: 1,
    r4: 'world',
    r5_ok: true,
    r6: 'fin',
  });

  // 9. Also verify empty string "" falls back to raw initial on q1
  const r1EmptyStr = await call('secret_ask', {
    requestState: r1.result.requestState,
    inputResponses: { q0: { action: 'accept', content: { ans1: '' } } },
  });
  expect(r1EmptyStr.result.resultType).toBe('input_required');
  const r2ViaEmpty = await call('secret_ask', {
    requestState: r1EmptyStr.result.requestState,
    inputResponses: { q1: { action: 'accept', content: {} } },
  });
  expect(r2ViaEmpty.result.resultType).toBe('input_required');

  // 10. Collision fails before asking, naming step & field only, zero secret leak
  const col = await call('secret_collision');
  expect(col.result.isError).toBe(true);
  expect(col.result._meta['ai.flownet/error'].code).toBe('PROMPT_NOT_ASKED');
  expect(col.result.content[0].text).toContain('/secret_collision/col');
  expect(col.result.content[0].text).toContain('choice');
  expect(JSON.stringify(col)).not.toContain(SECRET);

  // 11. Errors redacted
  const errRes = await call('secret_err');
  expect(JSON.stringify(errRes)).not.toContain(SECRET);
  expect(errRes.result.content[0].text).toContain('[secret tok]');
  expect(errRes.result._meta['ai.flownet/error'].code).toBe('ERR_[secret tok]');

  const pwRes = await call('secret_not_asked');
  expect(JSON.stringify(pwRes)).not.toContain(SECRET);
  expect(pwRes.result.content[0].text).toContain('Pass [secret tok]');

  // 12. Bun type: form checks
  if (checkForm) {
    const rf = await call('secret_form');
    expect(JSON.stringify(rf)).not.toContain(SECRET);
    const fProps = rf.result.inputRequests.q0.params.requestedSchema.properties;
    expect(fProps['f.k-[secret tok]'].title).toBe('Field [secret tok]');
    expect(fProps['f.k-[secret tok]'].default).toBeUndefined();
    expect(fProps['f.k-[secret tok]'].description).toBe(HIDDEN_HINT);
    expect(fProps['f.plain'].default).toBe('ok');
    expect(fProps['f.plain'].description).toBeUndefined();
    const rfDone = await call('secret_form', {
      requestState: rf.result.requestState,
      inputResponses: { q0: { action: 'accept', content: { 'f.k-[secret tok]': '' } } },
    });
    expect(JSON.parse(rfDone.result.content[0].text)).toEqual({
      f: {
        [`k-${SECRET}`]: `def-${SECRET}`,
        plain: 'ok',
      },
    });

    const fCol = await call('secret_form_collision');
    expect(fCol.result.isError).toBe(true);
    expect(fCol.result._meta['ai.flownet/error'].code).toBe('PROMPT_NOT_ASKED');
    expect(fCol.result.content[0].text).toContain('/secret_form_collision/fc');
    expect(fCol.result.content[0].text).toContain('ff');
    expect(JSON.stringify(fCol)).not.toContain(SECRET);
  }
}

async function verifyMcp2025(port) {
  const url = `http://127.0.0.1:${port}/mcp`;
  const h25 = { 'Mcp-Protocol-Version': '2025-11-25' };
  const init = await mcpPost(url, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      capabilities: { elicitation: {} },
      clientInfo: { name: 'test-557-25', version: '1' },
    },
  }, h25);
  const sid = init.res.headers.get('mcp-session-id');
  const h = { ...h25, ...(sid ? { 'Mcp-Session-Id': sid } : {}) };
  await mcpPost(url, { jsonrpc: '2.0', method: 'notifications/initialized' }, h);

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...h },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'secret_ask', arguments: {} } }),
  });

  const elicits = [];
  let finalMsg = null;
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let round = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) !== -1 || (idx = buf.indexOf('\r\n\r\n')) !== -1) {
      const sepLen = buf.startsWith('\r\n\r\n', idx) ? 4 : 2;
      const chunk = buf.slice(0, idx);
      buf = buf.slice(idx + sepLen);
      const data = chunk
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trim())
        .join('\n');
      if (!data) continue;
      const msg = JSON.parse(data);
      if (msg.method === 'elicitation/create') {
        elicits.push(msg.params);
        expect(JSON.stringify(msg.params)).not.toContain(SECRET);
        round++;
        let content;
        if (round === 1) content = {};
        else if (round === 2) content = { pick: 'c-[secret tok]' };
        else if (round === 3) content = { picks: ['m-[secret tok]', 'plain'] };
        else if (round === 4) content = { plain_field: 'ok25' };
        else if (round === 5) content = { echo: SECRET };
        else content = { after: 'end25' };
        await mcpPost(url, { jsonrpc: '2.0', id: msg.id, result: { action: 'accept', content } }, h);
      } else if (msg.id === 2) {
        finalMsg = msg;
      }
    }
  }

  expect(elicits.length).toBe(6);
  expect(elicits[0].requestedSchema.properties.ans1.default).toBeUndefined();
  expect(elicits[0].requestedSchema.properties.ans1.description).toBe(HIDDEN_HINT);
  expect(elicits[1].requestedSchema.properties.pick.enum).toEqual(['c-[secret tok]', 'safe']);
  expect(elicits[2].requestedSchema.properties.picks.items.enum).toEqual(['m-[secret tok]', 'plain']);
  expect(elicits[3].requestedSchema.properties.plain_field.default).toBe('hello');
  expect(JSON.parse(finalMsg.result.content[0].text)).toEqual({
    r1_ok: true,
    r2_ok: true,
    r3_ok: true,
    r3_len: 2,
    r4: 'ok25',
    r5_ok: true,
    r6: 'end25',
  });
}

async function verifyA2a(port) {
  const url = `http://127.0.0.1:${port}/a2a`;
  let seq = 1;
  const rpc = async (method, params) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'A2A-Version': '1.0' },
      body: JSON.stringify({ jsonrpc: '2.0', id: seq++, method, params }),
    });
    return await res.json();
  };
  const msg = (parts, extra = {}) => ({
    messageId: `m-${seq}-${Math.random().toString(36).slice(2)}`,
    role: 'ROLE_USER',
    parts,
    ...extra,
  });

  // 1. Start task -> q1
  const s1 = await rpc('SendMessage', { message: msg([{ text: 'go' }], { metadata: { skill: 'secret_ask' } }) });
  const t1 = s1.result.task;
  const g1 = (await rpc('GetTask', { id: t1.id })).result;
  expect(JSON.stringify(g1)).not.toContain(SECRET);
  expect(g1.metadata.asking).toBe('Repeat [secret tok]?');
  const schema1 = t1.status.message.parts.find((p) => p.mediaType === 'application/schema+json').data;
  expect(schema1.properties.ans1.default).toBeUndefined();
  expect(schema1.properties.ans1.description).toBe(HIDDEN_HINT);
  expect(schema1.required || []).not.toContain('ans1');

  // 2. Empty text reply triggers raw initial fallback on q1 -> advance to q2
  const s2 = await rpc('SendMessage', { message: msg([{ text: '' }], { taskId: t1.id, contextId: t1.contextId }) });
  const t2 = s2.result.task;
  const g2 = (await rpc('GetTask', { id: t1.id })).result;
  expect(JSON.stringify(g2.history)).not.toContain(SECRET);
  expect(JSON.stringify(g2.metadata)).not.toContain(SECRET);
  expect(g2.metadata.answers[0].question).toBe('Repeat [secret tok]?');
  const schema2 = t2.status.message.parts.find((p) => p.mediaType === 'application/schema+json').data;
  expect(schema2.properties.pick.enum).toEqual(['c-[secret tok]', 'safe']);
  expect(schema2.properties.pick.default).toBeUndefined();
  expect(schema2.properties.pick.description).toBe(HIDDEN_HINT);

  // 3. Select redacted choice -> advance to q3 (multiselect)
  const s3 = await rpc('SendMessage', { message: msg([{ data: { pick: 'c-[secret tok]' } }], { taskId: t1.id, contextId: t1.contextId }) });
  const t3 = s3.result.task;
  expect(JSON.stringify(t3.status.message)).not.toContain(SECRET);
  expect(JSON.stringify(t3.metadata)).not.toContain(SECRET);
  expect(t3.metadata.answers[1].answer).toEqual({ pick: 'c-[secret tok]' });

  // 4. Empty array [] on multiselect -> falls back to raw initial -> advance to q4
  const s4 = await rpc('SendMessage', { message: msg([{ data: { picks: [] } }], { taskId: t1.id, contextId: t1.contextId }) });
  expect(s4.result.task.status.state).toBe('TASK_STATE_INPUT_REQUIRED');

  // 5. Answer q4 -> advance to q5 (echo)
  const s5 = await rpc('SendMessage', { message: msg([{ data: { plain_field: 'a2a-ok' } }], { taskId: t1.id, contextId: t1.contextId }) });
  expect(s5.result.task.status.state).toBe('TASK_STATE_INPUT_REQUIRED');

  // 6. Client sends literal SECRET -> verify metadata.answers preserves it unredacted!
  const s6 = await rpc('SendMessage', { message: msg([{ data: { echo: SECRET } }], { taskId: t1.id, contextId: t1.contextId }) });
  expect(s6.result.task.metadata.answers[4].answer).toEqual({ echo: SECRET });

  // 7. Complete
  const s7 = await rpc('SendMessage', { message: msg([{ data: { after: 'done-a2a' } }], { taskId: t1.id, contextId: t1.contextId }) });
  expect(s7.result.task.status.state).toBe('TASK_STATE_COMPLETED');
  expect(s7.result.task.artifacts[0].parts[0].data).toEqual({
    r1_ok: true,
    r2_ok: true,
    r3_ok: true,
    r3_len: 1,
    r4: 'a2a-ok',
    r5_ok: true,
    r6: 'done-a2a',
  });

  // 8. Collision refuses before asking, naming step & field only
  const sCol = await rpc('SendMessage', { message: msg([{ text: 'go' }], { metadata: { skill: 'secret_collision' } }) });
  expect(sCol.result.task.status.state).toBe('TASK_STATE_FAILED');
  expect(sCol.result.task.status.message.metadata.error.code).toBe('PROMPT_NOT_ASKED');
  expect(sCol.result.task.status.message.parts[0].text).toContain('/secret_collision/col');
  expect(sCol.result.task.status.message.parts[0].text).toContain('choice');
  expect(JSON.stringify(sCol.result.task)).not.toContain(SECRET);
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe('prompt secret redaction and value safety (MCP & A2A)', () => {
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

  test.if(HAS_CARGO)('Rust: MCP 2025-11-25, MCP 2026-07-28, and A2A 1.0 under -D warnings', async () => {
    const dir = makeDir('fnet-557-rust-');
    fs.writeFileSync(path.join(dir, 'fnet.yml'), rustProjectYml(), 'utf8');
    buildProject(dir, { RUSTFLAGS: '-D warnings' });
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
      buildProject(dir, { RUSTFLAGS: '-D warnings' });
    }
  }, 240_000);

  test('idempotent redaction (token="token", other="secret") and late-read enum normalization across Bun and Rust', async () => {
    const verifyEdgeFlow = async (port, label) => {
      // --- MCP 2026-07-28 ---
      const mcpUrl = `http://127.0.0.1:${port}/mcp`;
      const h26 = { 'Mcp-Protocol-Version': '2026-07-28' };
      let seq = 1;
      const call26 = (name, extraParams = {}) => mcpPost(mcpUrl, {
        jsonrpc: '2.0',
        id: seq++,
        method: 'tools/call',
        params: {
          name,
          arguments: {},
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
          },
          ...extraParams,
        },
      }, { ...h26, 'Mcp-Method': 'tools/call', 'Mcp-Name': name }).then((r) => r.parsed.raw);

      // A) Idempotent redaction: token="token", other="secret" (cross-secret inside marker!)
      const id1 = await call26('idem_ask');
      const id1Raw = JSON.stringify(id1);
      expect(id1Raw).not.toContain('[secret [secret');
      expect(id1Raw).not.toContain('[[secret other]');
      expect(id1.result.inputRequests.q0.params.message).toBe('Pick [secret token] [secret other]');
      expect(id1.result.inputRequests.q0.params.requestedSchema.properties.pick.enum).toEqual(['[secret token]', 'safe']);

      const id2 = await call26('idem_ask', {
        requestState: id1.result.requestState,
        inputResponses: { q0: { action: 'accept', content: { pick: '[secret token]' } } },
      });
      expect(id2.result.resultType).toBe('input_required');
      expect(JSON.stringify(id2)).not.toContain('[secret [secret');
      expect(JSON.stringify(id2)).not.toContain('[[secret other]');

      const id3 = await call26('idem_ask', {
        requestState: id2.result.requestState,
        inputResponses: { q1: { action: 'accept', content: { note: 'ok' } } },
      });
      expect(id3.result.resultType).toBe('complete');
      expect(JSON.parse(id3.result.content[0].text)).toEqual({ pick_ok: true, note: 'ok' });

      // B) Late-read enum normalization (use a fresh server instance below so secret isn't read yet!)
      return { call26, label };
    };

    const verifyLateRead = async (port, mode) => {
      if (mode === 'mcp') {
        const mcpUrl = `http://127.0.0.1:${port}/mcp`;
        const h26 = { 'Mcp-Protocol-Version': '2026-07-28' };
        let seq = 1;
        const call26 = (name, extraParams = {}) => mcpPost(mcpUrl, {
          jsonrpc: '2.0',
          id: seq++,
          method: 'tools/call',
          params: {
            name,
            arguments: {},
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
            },
            ...extraParams,
          },
        }, { ...h26, 'Mcp-Method': 'tools/call', 'Mcp-Name': name }).then((r) => r.parsed.raw);

        // q0: select before secret is read -> raw "token"
        const l1 = await call26('late_ask');
        expect(l1.result.inputRequests.q0.params.requestedSchema.properties.env.enum).toEqual(['token', 'prod']);
        // q1: multiselect before secret is read -> raw ["token", "prod"]
        const l2 = await call26('late_ask', {
          requestState: l1.result.requestState,
          inputResponses: { q0: { action: 'accept', content: { env: 'token' } } },
        });
        expect(l2.result.inputRequests.q1.params.requestedSchema.properties.envs.items.enum).toEqual(['token', 'prod']);
        // q2: free-text input before secret is read -> raw "token" (must NOT be rewritten)
        const l3 = await call26('late_ask', {
          requestState: l2.result.requestState,
          inputResponses: { q1: { action: 'accept', content: { envs: ['token'] } } },
        });
        expect(l3.result.resultType).toBe('input_required');
        // After answering q2, flow reads secret token="token" and asks q3!
        const l4 = await call26('late_ask', {
          requestState: l3.result.requestState,
          inputResponses: { q2: { action: 'accept', content: { free: 'token' } } },
        });
        expect(l4.result.resultType).toBe('input_required');
        expect(l4.result.inputRequests.q3.params.message).toBe('After [secret token]?');
        const lDone = await call26('late_ask', {
          requestState: l4.result.requestState,
          inputResponses: { q3: { action: 'accept', content: { done: 'yes' } } },
        });
        expect(lDone.result.resultType).toBe('complete');
        expect(JSON.parse(lDone.result.content[0].text)).toEqual({
          env_ok: true,
          envs_ok: true,
          free_ok: true,
          done: 'yes',
        });
      } else {
        const a2aUrl = `http://127.0.0.1:${port}/a2a`;
        let seq = 1;
        const rpc = async (method, params) => {
          const res = await fetch(a2aUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'A2A-Version': '1.0' },
            body: JSON.stringify({ jsonrpc: '2.0', id: seq++, method, params }),
          });
          return await res.json();
        };
        const msg = (parts, extra = {}) => ({
          messageId: `m-late-${seq}-${Math.random().toString(36).slice(2)}`,
          role: 'ROLE_USER',
          parts,
          ...extra,
        });
        // A2A idem_ask (token="token", other="secret")
        const ai1 = await rpc('SendMessage', { message: msg([{ text: 'go' }], { metadata: { skill: 'idem_ask' } }) });
        expect(ai1.result.task.status.state).toBe('TASK_STATE_INPUT_REQUIRED');
        expect(JSON.stringify(ai1.result.task)).not.toContain('[secret [secret');
        expect(JSON.stringify(ai1.result.task)).not.toContain('[[secret other]');
        const aiSchema = ai1.result.task.status.message.parts.find((p) => p.mediaType === 'application/schema+json').data;
        expect(aiSchema.properties.pick.enum).toEqual(['[secret token]', 'safe']);
        const ai2 = await rpc('SendMessage', {
          message: msg([{ data: { pick: '[secret token]' } }], { taskId: ai1.result.task.id, contextId: ai1.result.task.contextId }),
        });
        expect(ai2.result.task.status.state).toBe('TASK_STATE_INPUT_REQUIRED');
        const ai3 = await rpc('SendMessage', {
          message: msg([{ data: { note: 'ok' } }], { taskId: ai1.result.task.id, contextId: ai1.result.task.contextId }),
        });
        expect(ai3.result.task.status.state).toBe('TASK_STATE_COMPLETED');
        expect(ai3.result.task.artifacts[0].parts[0].data).toEqual({ pick_ok: true, note: 'ok' });

        // A2A late_ask (fresh server instance ensures secret isn't read until after q2!)
      }
    };

    const verifyA2aLateFresh = async (port) => {
      const a2aUrl = `http://127.0.0.1:${port}/a2a`;
      let seq = 1;
      const rpc = async (method, params) => {
        const res = await fetch(a2aUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'A2A-Version': '1.0' },
          body: JSON.stringify({ jsonrpc: '2.0', id: seq++, method, params }),
        });
        return await res.json();
      };
      const msg = (parts, extra = {}) => ({
        messageId: `m-lf-${seq}-${Math.random().toString(36).slice(2)}`,
        role: 'ROLE_USER',
        parts,
        ...extra,
      });
      const r1 = await rpc('SendMessage', { message: msg([{ text: 'go' }], { metadata: { skill: 'late_ask' } }) });
      const tid = r1.result.task.id;
      const cid = r1.result.task.contextId;
      const r2 = await rpc('SendMessage', { message: msg([{ data: { env: 'token' } }], { taskId: tid, contextId: cid }) });
      expect(r2.result.task.status.state).toBe('TASK_STATE_INPUT_REQUIRED');
      const r3 = await rpc('SendMessage', { message: msg([{ data: { envs: ['token'] } }], { taskId: tid, contextId: cid }) });
      expect(r3.result.task.status.state).toBe('TASK_STATE_INPUT_REQUIRED');
      const r4 = await rpc('SendMessage', { message: msg([{ data: { free: 'token' } }], { taskId: tid, contextId: cid }) });
      expect(r4.result.task.status.state).toBe('TASK_STATE_INPUT_REQUIRED');
      expect(r4.result.task.status.message.parts[0].text).toBe('After [secret token]?');
      const r5 = await rpc('SendMessage', { message: msg([{ data: { done: 'yes' } }], { taskId: tid, contextId: cid }) });
      expect(r5.result.task.status.state).toBe('TASK_STATE_COMPLETED');
      expect(r5.result.task.artifacts[0].parts[0].data).toEqual({
        env_ok: true,
        envs_ok: true,
        free_ok: true,
        done: 'yes',
      });
    };

    const bunDir = makeDir('fnet-557-idem-bun-');
    fs.writeFileSync(path.join(bunDir, 'fnet.yml'), `name: idem-557-bun
secrets:
  token:
    description: Token secret
  other:
    description: Cross secret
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
  idem_ask:
    tool: true
    skill: true
    steps:
      - g:
          assign:
            - tok: "e::await engine.secret('token')"
            - oth: "e::await engine.secret('other')"
      - q1:
          prompt:
            type: select
            name: pick
            message: "e::'Pick ' + v.tok + ' ' + v.oth"
            choices:
              - "e::v.tok"
              - "safe"
          result: r1
      - q2:
          prompt:
            type: input
            name: note
            message: "e::'Note ' + v.tok + ' ' + v.oth"
          result: r2
      - done:
          return: "e::{ pick_ok: v.r1.pick === v.tok, note: v.r2.note }"
  late_ask:
    tool: true
    skill: true
    steps:
      - q1:
          prompt:
            type: select
            name: env
            message: "Pick token"
            choices: ["token", "prod"]
          result: r1
      - q2:
          prompt:
            type: multiselect
            name: envs
            message: "Pick tokens"
            choices: ["token", "prod"]
          result: r2
      - q3:
          prompt:
            type: input
            name: free
            message: "Free?"
          result: r3
      - g:
          assign:
            - tok: "e::await engine.secret('token')"
      - q4:
          prompt:
            type: input
            name: done
            message: "e::'After ' + v.tok + '?'"
          result: r4
      - done:
          return: "e::{ env_ok: v.r1.env === v.tok, envs_ok: Array.isArray(v.r2.envs) && v.r2.envs.length === 1 && v.r2.envs[0] === v.tok, free_ok: v.r3.free === v.tok, done: v.r4.done }"
`, 'utf8');
    buildProject(bunDir);
    const bunEntry = path.join(bunDir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');
    const envIdem = { TOKEN: 'token', OTHER: 'secret' };

    // Unit-check Bun redact() + createEnvRedactor() idempotency directly
    const secMod = await import(path.join(bunDir, '.workspace', 'bun', 'src', 'default', 'secrets.js'));
    const sInstance = new secMod.Secrets(async (name) => (name === 'token' ? 'token' : 'secret'));
    await sInstance.read('token');
    await sInstance.read('other');
    const once = secMod.redact('use token and secret');
    expect(once).toBe('use [secret token] and [secret other]');
    expect(secMod.redact(once)).toBe(once);
    const envRed = secMod.createEnvRedactor({ TOKEN: 'token', OTHER: 'secret' });
    expect(envRed.redact(envRed.redact('use token and secret'))).toBe('use [secret token] and [secret other]');

    // Run Bun MCP & A2A (fresh processes for late_ask so secret isn't read yet)
    const bunMcpIdem = await startServer(process.execPath, [bunEntry, '--cli-mode', 'mcp', '--mcp-transport', 'http'], envIdem);
    try { await verifyEdgeFlow(bunMcpIdem.port, 'bun'); } finally { await bunMcpIdem.stop(); }
    const bunMcpLate = await startServer(process.execPath, [bunEntry, '--cli-mode', 'mcp', '--mcp-transport', 'http'], envIdem);
    try { await verifyLateRead(bunMcpLate.port, 'mcp'); } finally { await bunMcpLate.stop(); }
    const bunA2aIdem = await startServer(process.execPath, [bunEntry, '--cli-mode', 'a2a'], envIdem);
    try { await verifyLateRead(bunA2aIdem.port, 'a2a'); } finally { await bunA2aIdem.stop(); }
    const bunA2aLate = await startServer(process.execPath, [bunEntry, '--cli-mode', 'a2a'], envIdem);
    try { await verifyA2aLateFresh(bunA2aLate.port); } finally { await bunA2aLate.stop(); }

    if (HAS_CARGO) {
      const rustDir = makeDir('fnet-557-idem-rust-');
      fs.writeFileSync(path.join(rustDir, 'fnet.yml'), `name: idem-557-rust
secrets:
  token:
    description: Token secret
  other:
    description: Cross secret
features:
  runtime:
    type: rust
  cli:
    enabled: true
    mcp:
      enabled: true
      http: true
    a2a:
      enabled: true
flows:
  main:
    steps:
      - done:
          return: "ok"
  idem_ask:
    tool: true
    skill: true
    steps:
      - g:
          assign:
            - tok: 'e::ctx.secret("token")?'
            - oth: 'e::ctx.secret("other")?'
      - q1:
          prompt:
            type: select
            name: pick
            message: 'e::format!("Pick {} {}", flow.get_var("tok").as_str().unwrap_or(""), flow.get_var("oth").as_str().unwrap_or(""))'
            choices:
              - 'e::flow.get_var("tok").as_str().unwrap_or("").to_string()'
              - "safe"
          result: r1
      - q2:
          prompt:
            type: input
            name: note
            message: 'e::format!("Note {} {}", flow.get_var("tok").as_str().unwrap_or(""), flow.get_var("oth").as_str().unwrap_or(""))'
          result: r2
      - done:
          return: 'e::serde_json::json!({ "pick_ok": flow.get_var("r1")["pick"] == flow.get_var("tok"), "note": flow.get_var("r2")["note"] })'
  late_ask:
    tool: true
    skill: true
    steps:
      - q1:
          prompt:
            type: select
            name: env
            message: "Pick token"
            choices: ["token", "prod"]
          result: r1
      - q2:
          prompt:
            type: multiselect
            name: envs
            message: "Pick tokens"
            choices: ["token", "prod"]
          result: r2
      - q3:
          prompt:
            type: input
            name: free
            message: "Free?"
          result: r3
      - g:
          assign:
            - tok: 'e::ctx.secret("token")?'
      - q4:
          prompt:
            type: input
            name: done
            message: 'e::format!("After {}?", flow.get_var("tok").as_str().unwrap_or(""))'
          result: r4
      - done:
          return: 'e::{ let tok_v = flow.get_var("tok"); let tok = tok_v.as_str().unwrap_or(""); serde_json::json!({ "env_ok": flow.get_var("r1")["env"].as_str() == Some(tok), "envs_ok": flow.get_var("r2")["envs"] == serde_json::json!([tok]), "free_ok": flow.get_var("r3")["free"].as_str() == Some(tok), "done": flow.get_var("r4")["done"] }) }'
`, 'utf8');
      buildProject(rustDir, { RUSTFLAGS: '-D warnings' });
      const exe = process.platform === 'win32' ? 'idem-557-rust.exe' : 'idem-557-rust';
      const rustBin = path.join(CARGO_TARGET.dir, 'release', exe);

      const rustMcpIdem = await startServer(rustBin, ['--cli-mode', 'mcp', '--mcp-transport', 'http'], envIdem);
      try { await verifyEdgeFlow(rustMcpIdem.port, 'rust'); } finally { await rustMcpIdem.stop(); }
      const rustMcpLate = await startServer(rustBin, ['--cli-mode', 'mcp', '--mcp-transport', 'http'], envIdem);
      try { await verifyLateRead(rustMcpLate.port, 'mcp'); } finally { await rustMcpLate.stop(); }
      const rustA2aIdem = await startServer(rustBin, ['--cli-mode', 'a2a'], envIdem);
      try { await verifyLateRead(rustA2aIdem.port, 'a2a'); } finally { await rustA2aIdem.stop(); }
      const rustA2aLate = await startServer(rustBin, ['--cli-mode', 'a2a'], envIdem);
      try { await verifyA2aLateFresh(rustA2aLate.port); } finally { await rustA2aLate.stop(); }
    }
  }, 240_000);
});
