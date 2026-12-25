#!/usr/bin/env node
/**
 * Compares two live A2A v1.0 servers (e.g., Bun vs Rust) using a deterministic
 * seeded sequence of Agent Card, protocol/security guard, SendMessage,
 * SendStreamingMessage (SSE), input-required (valid + invalid answer),
 * CancelTask, GetTask (default + historyLength), ListTasks (default +
 * historyLength), and unknown-skill requests.
 *
 * Normalizes UUIDs (per server, sequentially in order of first appearance) and
 * ISO-8601 timestamps, plus server host/port in URLs, then asserts deep JSON
 * equality across every response and SSE event list.
 *
 * Usage:
 *   node scripts/compare-a2a-servers.mjs --a http://127.0.0.1:8791 --b http://127.0.0.1:8792 [--seed 0] [--path /a2a] [--skill main] [--ask-skill <id>] [--sdk-dir <dir>]
 */
import path from 'node:path';
import { createRequire } from 'node:module';

function parseArgs(argv) {
  const out = {
    a: null,
    b: null,
    seed: 0,
    rpcPath: '/a2a',
    skill: undefined,
    askSkill: undefined,
    slowSkill: undefined,
    shellPidFileA: null,
    shellPidFileB: null,
    unknownSkill: '__no_such_skill__',
    sdkDir: null,
    checkSdk: false,
    matrix: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === '--a') out.a = next().replace(/\/+$/, '');
    else if (arg === '--b') out.b = next().replace(/\/+$/, '');
    else if (arg === '--seed') out.seed = Number(next());
    else if (arg === '--path') out.rpcPath = next();
    else if (arg === '--skill') out.skill = next();
    else if (arg === '--ask-skill') out.askSkill = next();
    else if (arg === '--slow-skill') out.slowSkill = next();
    else if (arg === '--shell-pid-a') out.shellPidFileA = next();
    else if (arg === '--shell-pid-b') out.shellPidFileB = next();
    else if (arg === '--unknown-skill') out.unknownSkill = next();
    else if (arg === '--sdk-dir') { out.sdkDir = next(); out.checkSdk = true; }
    else if (arg === '--check-sdk') out.checkSdk = true;
    else if (arg === '--matrix') out.matrix = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!out.a || !out.b) {
    throw new Error('Usage: compare-a2a-servers.mjs --a <urlA> --b <urlB> [--seed 0] [--path /a2a] [--skill <id>] [--ask-skill <id>]');
  }
  return out;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_GLOBAL_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

function createNormalizer(baseUrl) {
  const uuids = new Map();
  let nextUuid = 0;
  const escapedBase = baseUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const baseRe = new RegExp(escapedBase, 'g');
  const mapUuid = (u) => {
    const key = u.toLowerCase();
    if (!uuids.has(key)) uuids.set(key, `<uuid-${++nextUuid}>`);
    return uuids.get(key);
  };

  const norm = (val) => {
    if (typeof val === 'string') {
      if (UUID_RE.test(val)) return mapUuid(val);
      if (ISO_TS_RE.test(val)) return '<ts>';
      return val.replace(UUID_GLOBAL_RE, mapUuid).replace(baseRe, '<base>');
    }
    if (Array.isArray(val)) return val.map(norm);
    if (val && typeof val === 'object') {
      const out = {};
      for (const k of Object.keys(val).sort()) {
        out[k] = norm(val[k]);
      }
      return out;
    }
    return val;
  };
  return norm;
}

function firstDiff(a, b, p = '$') {
  if (Object.is(a, b)) return null;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') {
    return { path: p, a, b };
  }
  if (Array.isArray(a) !== Array.isArray(b)) {
    return { path: p, a, b };
  }
  if (Array.isArray(a)) {
    if (a.length !== b.length) return { path: `${p}.length`, a: a.length, b: b.length };
    for (let i = 0; i < a.length; i++) {
      const d = firstDiff(a[i], b[i], `${p}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  if (JSON.stringify(keysA) !== JSON.stringify(keysB)) {
    return { path: `${p}.<keys>`, a: keysA, b: keysB };
  }
  for (const k of keysA) {
    const d = firstDiff(a[k], b[k], `${p}.${k}`);
    if (d) return d;
  }
  return null;
}

async function rawPost(base, rpcPath, body, headers = {}) {
  const res = await fetch(`${base}${rpcPath}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return {
    status: res.status,
    contentType: (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase(),
    text: await res.text(),
  };
}

function parseSse(text) {
  return text
    .split(/\r?\n\r?\n/)
    .map((block) => block.trim())
    .filter((block) => block && !block.startsWith(':'))
    .map((block) => {
      const dataLines = block
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trimStart());
      const raw = dataLines.join('\n');
      try {
        return JSON.parse(raw);
      } catch {
        return raw;
      }
    });
}

async function runSequence(base, opts) {
  const norm = createNormalizer(base);
  const rand = mulberry32(opts.seed);
  const results = [];
  let seq = 0;
  const msgId = (tag) => `msg-${opts.seed}-${tag}-${++seq}`;
  const rpc = async (method, params, version = '1.0') => {
    const headers = version ? { 'a2a-version': version } : {};
    const res = await rawPost(base, opts.rpcPath, { jsonrpc: '2.0', id: ++seq, method, params }, headers);
    let parsed;
    if (res.contentType === 'text/event-stream') {
      parsed = parseSse(res.text);
    } else {
      try { parsed = JSON.parse(res.text); } catch { parsed = res.text; }
    }
    return { status: res.status, contentType: res.contentType, body: parsed };
  };
  const record = (name, value) => results.push({ name, value: norm(value) });

  // 1. Agent Card
  const cardRes = await fetch(`${base}/.well-known/agent-card.json`);
  record('agent_card', { status: cardRes.status, body: await cardRes.json() });

  // 2. Protocol & security guards
  const noVer = await rpc('SendMessage', {
    message: { messageId: msgId('nover'), role: 'ROLE_USER', parts: [{ text: 'hi' }] },
  }, null);
  record('guard_missing_version', noVer);

  const badJson = await rawPost(base, opts.rpcPath, '{', { 'a2a-version': '1.0' });
  record('guard_bad_json', { status: badJson.status, contentType: badJson.contentType, body: JSON.parse(badJson.text) });

  const badHost = await fetch(`${base}/.well-known/agent-card.json`, { headers: { host: 'evil.example' } });
  record('guard_bad_host_status', badHost.status);

  // 3. Unknown skill rejection
  const unkSkill = await rpc('SendMessage', {
    message: {
      messageId: msgId('unk'),
      role: 'ROLE_USER',
      metadata: { skill: opts.unknownSkill },
      parts: [{ text: 'hi' }],
    },
  });
  record('unknown_skill', unkSkill);

  // 4. Blocking SendMessage (seeded payload)
  const wordPool = ['alpha', 'beta', 'gamma', 'delta'];
  const pickWord = () => wordPool[Math.floor(rand() * wordPool.length)];
  const metaSkill = opts.skill ? { metadata: { skill: opts.skill } } : {};
  const sendRes = await rpc('SendMessage', {
    message: {
      messageId: msgId('send'),
      role: 'ROLE_USER',
      ...metaSkill,
      parts: [{ data: { mode: 'echo', tag: pickWord(), text: pickWord() } }],
    },
  });
  record('send_blocking', sendRes);
  const sentTaskId = sendRes.body?.result?.task?.id;

  // 5. Streaming SendStreamingMessage (SSE)
  const streamRes = await rpc('SendStreamingMessage', {
    message: {
      messageId: msgId('stream'),
      role: 'ROLE_USER',
      ...metaSkill,
      parts: [{ data: { mode: 'echo', tag: pickWord(), text: pickWord() } }],
    },
  });
  record('send_streaming', streamRes);

  // 6. Optional input-required flow: wrong answer (re-ask), valid answer, plus cancel-while-asking
  if (opts.askSkill) {
    const askMeta = { metadata: { skill: opts.askSkill } };
    const a1 = await rpc('SendMessage', {
      message: {
        messageId: msgId('ask1'),
        role: 'ROLE_USER',
        ...askMeta,
        parts: [{ data: { mode: 'ask', ask_first: true, tag: pickWord() } }],
      },
    });
    record('ask_initial', a1);
    const tid = a1.body?.result?.task?.id;
    const cid = a1.body?.result?.task?.contextId;
    if (tid && cid) {
      const aBad = await rpc('SendMessage', {
        message: {
          messageId: msgId('askbad'),
          role: 'ROLE_USER',
          taskId: tid,
          contextId: cid,
          parts: [{ text: '__invalid_choice__' }],
        },
      });
      record('ask_wrong_answer', aBad);

      const aGood = await rpc('SendMessage', {
        message: {
          messageId: msgId('askgood'),
          role: 'ROLE_USER',
          taskId: tid,
          contextId: cid,
          parts: [{ text: 'large' }],
        },
      });
      record('ask_valid_answer', aGood);
    }

    // Start a second asking task and CancelTask while waiting for input
    const c1 = await rpc('SendMessage', {
      message: {
        messageId: msgId('askcancel'),
        role: 'ROLE_USER',
        ...askMeta,
        parts: [{ data: { mode: 'ask', ask_first: true, tag: 'cancel' } }],
      },
    });
    record('ask_for_cancel', c1);
    if (c1.body?.result?.task?.id) {
      const cc = await rpc('CancelTask', { id: c1.body.result.task.id });
      record('cancel_asking', cc);
      record('get_canceled', await rpc('GetTask', { id: c1.body.result.task.id }));
    }
  }

  // 7. GetTask historyLength modes
  if (sentTaskId) {
    record('get_default', await rpc('GetTask', { id: sentTaskId }));
    record('get_hl0', await rpc('GetTask', { id: sentTaskId, historyLength: 0 }));
    record('get_hl1', await rpc('GetTask', { id: sentTaskId, historyLength: 1 }));
  }

  // 8. ListTasks default & historyLength: 0 (sorted by initial client messageId for determinism)
  const listDefaultRaw = await rpc('ListTasks', {});
  const taskOrder = new Map();
  if (Array.isArray(listDefaultRaw?.body?.result?.tasks)) {
    for (const t of listDefaultRaw.body.result.tasks) {
      taskOrder.set(t.id, String(t?.history?.[0]?.messageId ?? t.id ?? ''));
    }
  }
  const sortList = (res) => {
    const tasks = res?.body?.result?.tasks;
    if (Array.isArray(tasks)) {
      const keyOf = (t) => taskOrder.get(t?.id) ?? String(t?.history?.[0]?.messageId ?? t?.id ?? '');
      return {
        ...res,
        body: {
          ...res.body,
          result: {
            ...res.body.result,
            tasks: [...tasks].sort((x, y) => keyOf(x).localeCompare(keyOf(y))),
          },
        },
      };
    }
    return res;
  };
  record('list_default', sortList(listDefaultRaw));
  record('list_hl0', sortList(await rpc('ListTasks', { historyLength: 0 })));

  // 8b. Optional SSE disconnect completion check (known Bun issue #556: Bun stalls in WORKING).
  if (opts.slowSkill) {
    const ac = new AbortController();
    const resS = await fetch(`${base}${opts.rpcPath}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: ++seq,
        method: 'SendStreamingMessage',
        params: {
          message: {
            messageId: msgId('ssedisc'),
            role: 'ROLE_USER',
            metadata: { skill: opts.slowSkill },
            parts: [{ data: { mode: 'slow', tag: 'disc' } }],
          },
        },
      }),
      signal: ac.signal,
    });
    const reader = resS.body.getReader();
    const firstChunk = new TextDecoder().decode((await reader.read()).value || new Uint8Array());
    const firstLine = firstChunk.split(/\r?\n/).find((l) => l.startsWith('data:'));
    let sseTid = null;
    if (firstLine) {
      try { sseTid = JSON.parse(firstLine.slice(5).trim()).result?.task?.id || null; } catch {}
    }
    await reader.cancel();
    ac.abort();
    await new Promise((r) => setTimeout(r, 800));
    const after = sseTid ? await rpc('GetTask', { id: sseTid }) : null;
    record('sse_disconnect_completes', {
      state: after?.body?.result?.status?.state ?? null,
      hasArtifact: Array.isArray(after?.body?.result?.artifacts) && after.body.result.artifacts.length > 0,
    });
  }

  // 8c. Optional CancelTask child-process cleanup check (known Bun issue #555: Bun leaves children alive).
  const pidFile = opts.side === 'a' ? opts.shellPidFileA : opts.shellPidFileB;
  if (pidFile) {
    const fs = await import('node:fs');
    const started = await rpc('SendMessage', {
      message: {
        messageId: msgId('shcancel'),
        role: 'ROLE_USER',
        ...(opts.skill ? { metadata: { skill: opts.skill } } : {}),
        parts: [{ data: { mode: 'shell_cancel', pid_file: pidFile } }],
      },
      configuration: { returnImmediately: true },
    });
    const tid = started.body?.result?.task?.id;
    for (let i = 0; i < 60 && !fs.existsSync(pidFile); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await new Promise((r) => setTimeout(r, 150));
    const pids = fs.existsSync(pidFile)
      ? fs.readFileSync(pidFile, 'utf8').trim().split(/\s+/).map(Number).filter(Number.isInteger)
      : [];
    const canceled = tid ? await rpc('CancelTask', { id: tid }) : null;
    const isAlive = (pid) => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    };
    const deadline = Date.now() + 7000;
    while (pids.length > 0 && Date.now() < deadline && pids.some(isAlive)) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const alivePids = pids.filter(isAlive);
    for (const pid of alivePids) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
    record('cancel_task_ends_children', {
      state: canceled?.body?.result?.status?.state ?? null,
      spawnedCount: pids.length > 0,
      aliveAfterCancel: alivePids.length,
    });
  }

  // 9. Optional @a2a-js/sdk v1.0 client smoke check
  if (opts.checkSdk) {
    const fromPath = opts.sdkDir ? path.join(opts.sdkDir, 'package.json') : import.meta.url;
    const req = createRequire(fromPath);
    const { ClientFactory } = req('@a2a-js/sdk/client');
    const factory = new ClientFactory();
    const client = await factory.createFromUrl(base);
    const sdkRes = await client.sendMessage({
      message: {
        messageId: msgId('sdk'),
        role: 'ROLE_USER',
        parts: [{ content: { $case: 'text', value: 'sdk-ping' } }],
        ...(opts.skill ? { metadata: { skill: opts.skill } } : {}),
      },
    });
    record('sdk_client_send', sdkRes);
  }

  // 10. Full edge, JSON-RPC 2.0, message-normalization, ListTasks filter/pagination,
  //     version header, and HTTP route/Origin/Host matrix.
  if (opts.matrix) {
    const mRaw = async (body, headers = { 'a2a-version': '1.0' }) => {
      const res = await rawPost(base, opts.rpcPath, body, headers);
      let parsed;
      if (res.contentType === 'text/event-stream') parsed = parseSse(res.text);
      else {
        try { parsed = JSON.parse(res.text); } catch { parsed = res.text; }
      }
      return { status: res.status, contentType: res.contentType, body: parsed };
    };
    const mSend = (msg, conf) => rpc('SendMessage', { message: msg, ...(conf ? { configuration: conf } : {}) });
    const baseMsg = (over = {}) => ({ messageId: msgId('mx'), role: 'ROLE_USER', parts: [{ text: 'hi' }], ...metaSkill, ...over });

    // Message normalization & validation
    record('mx_empty_parts', await mSend(baseMsg({ parts: [] })));
    record('mx_no_message_id', await mSend({ role: 'ROLE_USER', parts: [{ text: 'a' }], ...metaSkill }));
    record('mx_empty_message_id', await mSend(baseMsg({ messageId: '' })));
    record('mx_no_role', await mSend({ messageId: msgId('nr'), parts: [{ text: 'a' }], ...metaSkill }));
    record('mx_role_lower', await mSend(baseMsg({ role: 'user' })));
    record('mx_role_num', await mSend(baseMsg({ role: 1 })));
    record('mx_role_bogus', await mSend(baseMsg({ role: 'XX' })));
    record('mx_unknown_field', await mSend(baseMsg({ foo: 1 })));
    record('mx_empty_ext', await mSend(baseMsg({ extensions: [], referenceTaskIds: [] })));
    record('mx_unknown_task_id', await mSend(baseMsg({ taskId: 'nope' })));
    record('mx_stream_unknown_task_id', await rpc('SendStreamingMessage', { message: baseMsg({ taskId: 'nope' }) }));
    record('mx_stream_no_msg', await rpc('SendStreamingMessage', {}));
    record('mx_skill_num', await mSend(baseMsg({ metadata: { skill: 5 } })));
    record('mx_skill_null', await mSend(baseMsg({ metadata: { skill: null } })));
    record('mx_skill_obj', await mSend(baseMsg({ metadata: { skill: { a: 1 } } })));
    record('mx_skill_quote', await mSend(baseMsg({ metadata: { skill: 'a"b\u0001é\u2028' } })));
    record('mx_conf_hl0', await mSend(baseMsg(), { historyLength: 0 }));
    record('mx_conf_hl1', await mSend(baseMsg(), { historyLength: 1 }));
    for (const [i, p] of [
      { text: null },
      { text: 5 },
      { data: null },
      { raw: 'aGk' },
      { raw: '_-8=' },
      { raw: '!!' },
      { raw: [1, 2] },
      { text: 'a', data: { z: 1 } },
      { foo: 1 },
      { kind: 'text', text: 'k' },
    ].entries()) {
      record(`mx_part_${i}`, await mSend(baseMsg({ parts: [p] })));
    }
    record('mx_stream_reject_two_events', await rpc('SendStreamingMessage', { message: baseMsg({ metadata: { skill: '__bad__' } }) }));

    // JSON-RPC 2.0 envelope & method errors
    record('mx_no_message', await rpc('SendMessage', {}));
    record('mx_message_null', await rpc('SendMessage', { message: null }));
    record('mx_get_none', await rpc('GetTask', {}));
    record('mx_get_unknown', await rpc('GetTask', { id: 'zz' }));
    record('mx_cancel_none', await rpc('CancelTask', {}));
    record('mx_cancel_unknown', await rpc('CancelTask', { id: 'zz' }));
    record('mx_sub_unknown', await rpc('SubscribeToTask', { id: 'zz' }));
    record('mx_unknown_method', await rpc('Foo', {}));
    record('mx_ext_card', await rpc('GetExtendedAgentCard', {}));
    for (const pm of [
      'CreateTaskPushNotificationConfig',
      'GetTaskPushNotificationConfig',
      'ListTaskPushNotificationConfigs',
      'DeleteTaskPushNotificationConfig',
    ]) {
      record(`mx_push_${pm}`, await rpc(pm, { taskId: 'x', id: 'y' }));
    }
    for (const [label, body] of [
      ['array', '[]'],
      ['batch', '[{"jsonrpc":"2.0","id":1,"method":"ListTasks"}]'],
      ['null', 'null'],
      ['num', '5'],
      ['no_jsonrpc', '{"id":1,"method":"GetTask","params":{"id":"z"}}'],
      ['jsonrpc_1', '{"jsonrpc":"1.0","id":1,"method":"GetTask","params":{"id":"z"}}'],
      ['no_method', '{"jsonrpc":"2.0","id":1}'],
      ['method_num', '{"jsonrpc":"2.0","id":1,"method":5}'],
      ['id_str', '{"jsonrpc":"2.0","id":"s","method":"GetTask","params":{"id":"z"}}'],
      ['id_null', '{"jsonrpc":"2.0","id":null,"method":"GetTask","params":{"id":"z"}}'],
      ['id_float', '{"jsonrpc":"2.0","id":1.5,"method":"GetTask","params":{"id":"z"}}'],
      ['id_obj', '{"jsonrpc":"2.0","id":{},"method":"GetTask","params":{"id":"z"}}'],
      ['id_arr', '{"jsonrpc":"2.0","id":[],"method":"GetTask","params":{"id":"z"}}'],
      ['id_bool', '{"jsonrpc":"2.0","id":true,"method":"GetTask","params":{"id":"z"}}'],
      ['id_neg0', '{"jsonrpc":"2.0","id":-0,"method":"GetTask","params":{"id":"z"}}'],
      ['params_arr', '{"jsonrpc":"2.0","id":1,"method":"GetTask","params":[]}'],
      ['params_null', '{"jsonrpc":"2.0","id":1,"method":"GetTask","params":null}'],
      ['params_str', '{"jsonrpc":"2.0","id":1,"method":"ListTasks","params":"x"}'],
    ]) {
      record(`mx_rpc_${label}`, await mRaw(body));
    }

    // Terminal task state checks (CancelTask, SubscribeToTask, SendMessage to done)
    if (sentTaskId) {
      record('mx_cancel_done', await rpc('CancelTask', { id: sentTaskId }));
      record('mx_sub_done', await rpc('SubscribeToTask', { id: sentTaskId }));
      record('mx_send_to_done', await mSend(baseMsg({ taskId: sentTaskId })));
      record('mx_stream_to_done', await rpc('SendStreamingMessage', { message: baseMsg({ taskId: sentTaskId }) }));
      for (const h of [-1, 0, 1, '1', 1.5]) {
        record(`mx_get_hl_${String(h)}`, await rpc('GetTask', { id: sentTaskId, historyLength: h }));
      }
    }

    // ListTasks validation, filtering & multi-page pagination walk
    const mxCtx = 'mtx-page-ctx';
    for (let i = 0; i < 6; i++) {
      await mSend(baseMsg({ contextId: mxCtx, parts: [{ data: { mode: 'echo', tag: `p${i}`, text: `p${i}` } }] }));
    }
    const listSummary = (res) => (res?.body?.result
      ? { n: res.body.result.tasks.length, ps: res.body.result.pageSize, t: res.body.result.totalSize, next: Boolean(res.body.result.nextPageToken) }
      : res);
    for (const [label, params] of [
      ['ps0', { pageSize: 0 }],
      ['psneg', { pageSize: -1 }],
      ['ps101', { pageSize: 101 }],
      ['psstr', { contextId: mxCtx, pageSize: '2' }],
      ['ctx_miss', { contextId: '__none__' }],
      ['ctx_hit', { contextId: mxCtx }],
      ['status_unspec', { contextId: mxCtx, status: 'TASK_STATE_UNSPECIFIED' }],
      ['status_bad', { status: 'BOGUS' }],
      ['tok_bad', { pageToken: 'xx' }],
      ['ts_past', { contextId: mxCtx, statusTimestampAfter: '2020-01-01T00:00:00Z', pageSize: 2 }],
      ['ts_future', { contextId: mxCtx, statusTimestampAfter: '2030-01-01T00:00:00Z' }],
      ['ts_bad', { statusTimestampAfter: 'bad' }],
      ['hl_neg', { contextId: mxCtx, historyLength: -1, pageSize: 1 }],
      ['inc_art', { contextId: mxCtx, includeArtifacts: true, pageSize: 1 }],
    ]) {
      record(`mx_list_${label}`, listSummary(await rpc('ListTasks', params)));
    }
    const pageLens = [];
    let tok = '';
    for (let i = 0; i < 6; i++) {
      const pr = await rpc('ListTasks', { contextId: mxCtx, pageSize: 2, ...(tok ? { pageToken: tok } : {}) });
      pageLens.push(pr?.body?.result?.tasks?.length ?? -1);
      tok = pr?.body?.result?.nextPageToken || '';
      if (!tok) break;
    }
    record('mx_list_pages', pageLens);

    // CancelTask idempotency on slow task
    if (opts.slowSkill) {
      const started = await mSend({
        messageId: msgId('mx-slow'),
        role: 'ROLE_USER',
        metadata: { skill: opts.slowSkill },
        parts: [{ data: { mode: 'slow', tag: 'c2' } }],
      }, { returnImmediately: true });
      const slowTid = started?.body?.result?.task?.id;
      if (slowTid) {
        record('mx_to_working', await mSend(baseMsg({ taskId: slowTid })));
        record('mx_cancel_once', await rpc('CancelTask', { id: slowTid }));
        record('mx_cancel_twice', await rpc('CancelTask', { id: slowTid }));
      }
    }

    // a2a-version header checks
    for (const v of ['1.0.0', '1', '2.0', '0.3', '1.1', '']) {
      record(`mx_ver_${v || 'empty'}`, await mRaw(
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ListTasks', params: { contextId: 'none' } }),
        v ? { 'a2a-version': v } : {},
      ));
    }

    // HTTP routes, Origin & Host checks
    for (const [me, p, h] of [
      ['GET', '/a2a', {}],
      ['POST', '/.well-known/agent-card.json', {}],
      ['HEAD', '/.well-known/agent-card.json', {}],
      ['POST', '/a2a/', {}],
      ['OPTIONS', '/a2a', {}],
      ['GET', '/.well-known/agent-card.json', { origin: 'null' }],
      ['GET', '/.well-known/agent-card.json', { origin: 'http://localhost:9' }],
      ['GET', '/.well-known/agent-card.json', { origin: 'http://evil' }],
      ['GET', '/.well-known/agent-card.json', { host: 'LOCALHOST' }],
      ['GET', '/.well-known/agent-card.json', { host: '[::1]:80' }],
      ['GET', '/.well-known/agent-card.json', { host: 'evil' }],
    ]) {
      const r = await fetch(`${base}${p}`, { method: me, headers: h });
      record(`mx_http_${me}_${p}_${JSON.stringify(h)}`, {
        status: r.status,
        contentType: r.headers.get('content-type'),
        body: (await r.text()).replaceAll(base, '<base>'),
      });
    }
  }

  return results;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const resA = await runSequence(opts.a, { ...opts, side: 'a' });
  const resB = await runSequence(opts.b, { ...opts, side: 'b' });

  // Named expected differences between Bun and Rust until Bun fixes the underlying issues.
  // Each entry still runs and MUST differ as described — if Bun is fixed, it turns red here.
  const EXPECTED_DIFFS = {
    cancel_task_ends_children: {
      issue: 'fnetai/cli#555',
      check: (a, b) => a?.aliveAfterCancel > 0 && b?.aliveAfterCancel === 0,
    },
    sse_disconnect_completes: {
      issue: 'fnetai/cli#556',
      check: (a, b) => a?.state === 'TASK_STATE_WORKING' && b?.state === 'TASK_STATE_COMPLETED',
    },
  };

  let diffs = 0;
  let expectedDiffs = 0;
  const max = Math.max(resA.length, resB.length);
  for (let i = 0; i < max; i++) {
    const a = resA[i];
    const b = resB[i];
    const stepName = a?.name || b?.name || '?';
    const d = firstDiff(a, b, `$[${i}](${stepName})`);
    const exp = EXPECTED_DIFFS[stepName];
    if (d) {
      if (exp && exp.check(a?.value, b?.value)) {
        expectedDiffs++;
        console.log(`EXPECTED_DIFF (${exp.issue}) at ${stepName}: A=${JSON.stringify(a?.value)} B=${JSON.stringify(b?.value)}`);
      } else {
        diffs++;
        console.error(`DIFF at ${d.path}:`);
        console.error('  A:', JSON.stringify(d.a));
        console.error('  B:', JSON.stringify(d.b));
      }
    } else if (exp) {
      diffs++;
      console.error(`STALE_EXPECTED_DIFF (${exp.issue}) at ${stepName}: A and B now match! Remove expected diff entry.`);
    }
  }
  console.log(`A2A parity check (seed=${opts.seed}): ${resA.length} steps, ${diffs} unexpected diff(s), ${expectedDiffs} expected diff(s)`);
  process.exit(diffs === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(2);
});
