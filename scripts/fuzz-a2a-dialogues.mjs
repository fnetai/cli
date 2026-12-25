#!/usr/bin/env node
/**
 * Seeded multi-turn dialogue parity fuzzer comparing two live A2A v1.0 servers
 * (e.g., Bun vs Rust) across input-required prompt replay (select, form,
 * multiselect, list, confirm, toggle, number, try/loop questions, right/wrong
 * answers, text & data parts, blocking & SSE streaming).
 *
 * Usage:
 *   node scripts/fuzz-a2a-dialogues.mjs --a http://127.0.0.1:8791 --b http://127.0.0.1:8792 [--seed 1] [--runs 300] [--path /a2a] [--skills ask,tryer]
 */

function parseArgs(argv) {
  const out = {
    a: null,
    b: null,
    seed: 1,
    runs: 300,
    rpcPath: '/a2a',
    skills: ['ask', 'ask', 'tryer'],
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--a') out.a = next().replace(/\/+$/, '');
    else if (arg === '--b') out.b = next().replace(/\/+$/, '');
    else if (arg === '--seed') out.seed = Number(next());
    else if (arg === '--runs') out.runs = Number(next());
    else if (arg === '--path') out.rpcPath = next();
    else if (arg === '--skills') out.skills = next().split(',').map((s) => s.trim()).filter(Boolean);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return out;
}

function makeRng(seed) {
  let a = seed | 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function createNormalizer() {
  const map = new Map();
  const norm = (val) => {
    if (typeof val === 'string') {
      if (/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(val)) return '<ts>';
      return val.replace(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}/gi, (u) => {
        const key = u.toLowerCase();
        if (!map.has(key)) map.set(key, `<u${map.size + 1}>`);
        return map.get(key);
      });
    }
    if (Array.isArray(val)) return val.map(norm);
    if (val && typeof val === 'object') {
      const o = {};
      for (const k of Object.keys(val).sort()) o[k] = norm(val[k]);
      return o;
    }
    return val;
  };
  return norm;
}

function stripUserContextId(val) {
  if (Array.isArray(val)) val.forEach(stripUserContextId);
  else if (val && typeof val === 'object') {
    if (val.role === 'ROLE_USER') delete val.contextId;
    Object.values(val).forEach(stripUserContextId);
  }
  return val;
}

async function rpcCall(base, rpcPath, method, params, timeoutMs = 5000) {
  const res = await fetch(`${base}${rpcPath}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  const ct = (res.headers.get('content-type') || '').split(';')[0];
  if (ct === 'text/event-stream') {
    const ev = text
      .split(/\r?\n\r?\n/)
      .map((b) => b.trim())
      .filter((b) => b.startsWith('data:'))
      .map((b) => JSON.parse(b.slice(5).trimStart()));
    return { st: res.status, ev };
  }
  try {
    return { st: res.status, j: JSON.parse(text) };
  } catch {
    return { st: res.status, t: text };
  }
}

const GOOD_ANSWERS = {
  'Which size?': [{ size: 'small' }, { size: 'lg' }, 'small', 'LG', ' Small '],
  'Who?\nAge?\nOK?': [{ who: 'ann', age: 20, ok: true }, { age: 3, ok: false }, { who: '', age: 99, ok: true, extra: 1 }],
  'Colours?': [{ cols: ['red'] }, { cols: [] }, 'red, BLUE', 'green', { cols: ['red', 'green', 'blue'] }],
  'Tags?': ['a, b,,c', { tags: 'x' }, { tags: '' }, '', ' '],
  'X?': ['q', '', { x: 'z' }, 'é\n"q"'],
  'Y?': ['yes', 'N', 'ok', { y: false }, 'TRUE'],
  'N?': ['5', '-0', '1e3', { n: 7 }, { n: 1.0 }, ' 12 ', '+4'],
};

const ANY_ANSWERS = [
  '', '  ', 'zzz', 'off', '5.5', 'inf', 'NaN', 'null', '1,2', 'yes no', {},
  { size: 5 }, { size: null }, { who: 'toolongname', age: 20, ok: true },
  { who: 'ann', age: 2, ok: true }, { who: 'ann', age: '20', ok: 'yes' },
  { age: 20 }, { cols: 'red' }, { cols: ['pink', 1] }, { cols: null },
  { tags: ['a'] }, { tags: null }, { x: 5 }, { y: 'maybe' }, { n: 1.5 },
  { n: '5' }, { n: 1e21 }, { n: -3 }, { foo: 1 }, [1], 5, true, '"', '\u2028\u0001',
];

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.a || !opts.b) {
    console.log('Usage: node scripts/fuzz-a2a-dialogues.mjs --a <urlA> --b <urlB> [--seed 1] [--runs 300] [--path /a2a] [--skills ask,tryer]');
    process.exit(opts.help ? 0 : 2);
  }
  const rand = makeRng(opts.seed);
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const makeParts = (x) => {
    const p = (v) => (typeof v === 'string' ? { text: v } : { data: v });
    const out = [p(x)];
    if (rand() < 0.12) out.push(p(pick(ANY_ANSWERS)));
    if (rand() < 0.05) out.reverse();
    return out;
  };

  let diff = 0;
  let steps = 0;
  const done = {};

  for (let i = 0; i < opts.runs && diff < 12; i++) {
    const sk = pick(opts.skills);
    let ids = [undefined, undefined];
    const norms = [createNormalizer(), createNormalizer()];
    const log = [];
    let ps = [{ data: { k: pick([0, 1]) } }];

    for (let j = 0; j < 16; j++) {
      const method = rand() < 0.3 ? 'SendStreamingMessage' : 'SendMessage';
      const [rA, rB] = await Promise.all([
        rpcCall(opts.a, opts.rpcPath, method, {
          message: {
            messageId: `m${j}`,
            role: 'ROLE_USER',
            parts: ps,
            ...(ids[0] ? { taskId: ids[0] } : { metadata: { skill: sk } }),
          },
        }),
        rpcCall(opts.b, opts.rpcPath, method, {
          message: {
            messageId: `m${j}`,
            role: 'ROLE_USER',
            parts: ps,
            ...(ids[1] ? { taskId: ids[1] } : { metadata: { skill: sk } }),
          },
        }),
      ]);
      steps++;
      log.push(JSON.stringify(ps));
      const nA = JSON.stringify(norms[0](stripUserContextId(rA)));
      const nB = JSON.stringify(norms[1](stripUserContextId(rB)));
      if (nA !== nB) {
        diff++;
        let q = 0;
        while (nA[q] === nB[q]) q++;
        q = Math.max(0, q - 70);
        console.log('##', i, sk, method, log.slice(-3).join(' | '));
        console.log('  A:', nA.slice(q, q + 260));
        console.log('  B:', nB.slice(q, q + 260));
        break;
      }
      if (!ids[0]) {
        const taskOf = (r) => r.j?.result?.task ?? r.ev?.[0]?.result?.task;
        ids = [taskOf(rA)?.id, taskOf(rB)?.id];
      }
      const last = rA.j?.result?.task?.status ?? rA.ev?.at(-1)?.result?.statusUpdate?.status;
      if (!last || last.state !== 'TASK_STATE_INPUT_REQUIRED') {
        const key = last?.state || 'NONE';
        done[key] = (done[key] || 0) + 1;
        break;
      }
      const g = await rpcCall(opts.a, opts.rpcPath, 'GetTask', { id: ids[0] });
      const asking = g.j?.result?.metadata?.asking;
      const pool = GOOD_ANSWERS[asking];
      ps = makeParts(pool && rand() < 0.72 ? pick(pool) : pick(ANY_ANSWERS));
    }
  }

  console.log({ seed: opts.seed, runs: opts.runs, steps, diff, done });
  process.exit(diff === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(2);
});
