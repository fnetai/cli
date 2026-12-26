#!/usr/bin/env node
/**
 * Seeded multi-turn dialogue parity fuzzer comparing two live MCP servers
 * (e.g., Bun vs Rust) over stdio across 2025-06-18, 2025-11-25, and 2026-07-28,
 * covering prompt: elicitation replay (select, multi-field, multiselect, list,
 * input, confirm, number, try:/catch:, for: loops, accept, decline, cancel,
 * misfit, and validate refusals).
 *
 * Usage:
 *   node scripts/fuzz-mcp-dialogues.mjs --a-cmd "bun ..." --b-cmd "./bin" [--cwd-a dir] [--cwd-b dir] [--seed 1] [--runs 150] [--versions 2025-06-18,2025-11-25,2026-07-28]
 */
import { spawn } from 'node:child_process';

function parseArgs(argv) {
  const out = {
    aCmd: null,
    bCmd: null,
    cwdA: process.cwd(),
    cwdB: process.cwd(),
    seed: 1,
    runs: 150,
    versions: ['2025-06-18', '2025-11-25', '2026-07-28'],
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--a-cmd') out.aCmd = next();
    else if (arg === '--b-cmd') out.bCmd = next();
    else if (arg === '--cwd-a') out.cwdA = next();
    else if (arg === '--cwd-b') out.cwdB = next();
    else if (arg === '--seed') out.seed = Number(next());
    else if (arg === '--runs') out.runs = Number(next());
    else if (arg === '--versions') out.versions = next().split(',').map((s) => s.trim()).filter(Boolean);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return out;
}

function splitCmd(cmd) {
  return cmd.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g).map((s) => s.replace(/^['"]|['"]$/g, ''));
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

function canon(v) {
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])]));
  }
  return v;
}

function startStdio(cmdStr, cwd, ver, caps = { elicitation: { form: {} } }) {
  const parts = splitCmd(cmdStr);
  const bin = parts[0];
  const args = [...parts.slice(1), '--cli-mode', 'mcp', '--mcp-transport', 'stdio'];
  const proc = spawn(bin, args, {
    cwd,
    env: { ...process.env, TOK: 'madeup-secret-7', tok: 'madeup-secret-7' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  let id = 0;
  const inbox = [];
  const waiters = [];
  proc.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { msg = { raw: line }; }
      const w = waiters.shift();
      if (w) w(msg); else inbox.push(msg);
    }
  });
  const send = (obj) => proc.stdin.write(JSON.stringify(obj) + '\n');
  const recv = (ms = 6000) => {
    if (inbox.length) return Promise.resolve(inbox.shift());
    return new Promise((resolve) => {
      const fn = (m) => { clearTimeout(timer); resolve(m); };
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(fn);
        if (idx >= 0) waiters.splice(idx, 1);
        resolve(null);
      }, ms);
      waiters.push(fn);
    });
  };
  const n26 = ver >= '2026-07-28';
  const meta = {
    'io.modelcontextprotocol/protocolVersion': ver,
    'io.modelcontextprotocol/clientInfo': { name: 'fuzz-mcp', version: '1.0' },
    'io.modelcontextprotocol/clientCapabilities': caps,
  };
  const session = {
    n26,
    async init() {
      if (n26) return;
      send({
        jsonrpc: '2.0',
        id: 'init',
        method: 'initialize',
        params: { protocolVersion: ver, capabilities: caps, clientInfo: { name: 'fuzz-mcp', version: '1.0' } },
      });
      await recv(10_000);
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    },
    call(name, args = {}, extra = {}) {
      session.cur = { name, args };
      session.id = ++id;
      send({
        jsonrpc: '2.0',
        id: session.id,
        method: 'tools/call',
        params: { name, arguments: args, ...extra, ...(n26 ? { _meta: meta } : {}) },
      });
      return session.next();
    },
    async next() {
      const m = await recv();
      session.last = m;
      if (m?.method === 'elicitation/create') {
        return { ask: m.params.message, schema: m.params.requestedSchema, mode: m.params.mode };
      }
      if (m?.result?.resultType === 'input_required') {
        const [k, v] = Object.entries(m.result.inputRequests)[0];
        session.k = k;
        session.rs = m.result.requestState;
        return { ask: v.params.message, schema: v.params.requestedSchema, mode: v.params.mode };
      }
      const o = structuredClone(m);
      if (o) {
        delete o.id;
        if (o.result?._meta) {
          delete o.result._meta['io.modelcontextprotocol/serverInfo'];
          if (!Object.keys(o.result._meta).length) delete o.result._meta;
        }
      }
      return { end: o };
    },
    reply(res) {
      if (n26) {
        return session.call(session.cur.name, session.cur.args, {
          requestState: session.rs,
          inputResponses: { [session.k]: res },
        });
      }
      send({ jsonrpc: '2.0', id: session.last.id, ...(res?.__error ? { error: res.__error } : { result: res }) });
      return session.next();
    },
    async stop() {
      try { proc.stdin.end(); } catch {}
      await new Promise((resolve) => {
        if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
        const t = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} resolve(); }, 4000);
        proc.once('exit', () => { clearTimeout(t); resolve(); });
      });
    },
  };
  return session;
}

const GOOD = {
  'Which size?': [{ size: 'small' }, { size: 'lg' }],
  'Who?\nAge?\nOK?': [
    { who: 'ann', age: 20, ok: true },
    { age: 3, ok: false },
    { who: '', age: 99, ok: true, extra: 1 },
    { who: 'toolongname', age: 20, ok: true },
  ],
  'Colours?': [{ cols: ['red'] }, { cols: [] }, { cols: ['red', 'green', 'blue'] }],
  'Tags?': [{ tags: 'x' }, { tags: '' }, { tags: 'a, b,,c' }],
  'X?': [{ x: 'z' }, { x: '' }, { x: 'é\n"q"' }, { x: 'madeup-secret-7' }],
  'Y?': [{ y: false }, { y: true }],
  'N?': [{ n: 7 }, { n: 1.0 }, { n: -3 }, { n: 1e21 }],
  'Z?': [{ z: 'k' }],
  'First try?': [{ sx: 'a' }, { sx: 'b' }],
  'Fallback?': [{ sy: 'fb' }, { sy: 'alt' }],
  'After fallback?': [{ sn: 'done' }],
  'Loop?': [{ item: 'p' }, { item: 'q' }],
};

const BAD = [
  { size: 5 },
  { size: 'off' },
  { who: 'ann', age: 2, ok: true },
  { who: 'ann', age: '20', ok: 'yes' },
  { cols: 'red' },
  { cols: ['pink'] },
  { tags: ['a'] },
  { x: 5 },
  { y: 'maybe' },
  { n: 1.5 },
  { n: '5' },
  { sx: 'bad' },
  { foo: 1 },
  {},
];

function buildReplyFor(askMsg, rng) {
  const key = GOOD[askMsg] ? askMsg : Object.keys(GOOD).find((k) => askMsg.endsWith(k));
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];
  const x = rng();
  if (x < 0.78 && key) return { action: 'accept', content: pick(GOOD[key]) };
  if (x < 0.90) return { action: 'accept', content: pick(BAD) };
  return { action: pick(['decline', 'cancel']) };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.aCmd || !opts.bCmd) {
    console.log('Usage: node scripts/fuzz-mcp-dialogues.mjs --a-cmd "<cmd>" --b-cmd "<cmd>" [--cwd-a dir] [--cwd-b dir] [--seed 1] [--runs 150] [--versions 2025-06-18,2025-11-25,2026-07-28]');
    process.exit(opts.help ? 0 : 1);
  }
  const totals = { steps: 0, diff: 0, wording: 0, done: {} };
  await Promise.all(opts.versions.map(async (ver, vi) => {
    const rng = makeRng(opts.seed + 100 + vi);
    const pick = (arr) => arr[Math.floor(rng() * arr.length)];
    const A = startStdio(opts.aCmd, opts.cwdA, ver);
    const B = startStdio(opts.bCmd, opts.cwdB, ver);
    await Promise.all([A.init(), B.init()]);
    try {
      for (let i = 0; i < opts.runs && totals.diff < 10; i++) {
        const name = pick(['ask', 'tryer', 'looper', 'sec']);
        const args = name === 'ask' ? { k: pick([0, 1]) } : {};
        const log = [];
        let pair = await Promise.all([A.call(name, args), B.call(name, args)]);
        for (let step = 0; step < 20; step++) {
          totals.steps++;
          const norm = (x) => JSON.stringify(canon(x)).replace(/does not fit the question: .*?","type/, 'does not fit the question: W","type');
          if (JSON.stringify(canon(pair[0])) !== JSON.stringify(canon(pair[1]))) totals.wording++;
          if (norm(pair[0]) !== norm(pair[1])) {
            totals.diff++;
            console.error(`DIFF [${ver}] ${name} (${log.slice(-3).join(' | ')})`);
            console.error('  A:', norm(pair[0]).slice(0, 400));
            console.error('  B:', norm(pair[1]).slice(0, 400));
            if (!A.n26) {
              for (const [s, r] of [[A, pair[0]], [B, pair[1]]]) {
                if (r.ask) await s.reply({ action: 'cancel' });
              }
            }
            break;
          }
          if (!pair[0].ask) {
            const k = pair[0].end?.result?._meta?.['ai.flownet/error']?.code || (pair[0].end?.result?.isError ? 'err' : 'ok');
            totals.done[k] = (totals.done[k] || 0) + 1;
            break;
          }
          const rep = buildReplyFor(pair[0].ask, rng);
          log.push(JSON.stringify(rep));
          pair = await Promise.all([A.reply(rep), B.reply(rep)]);
        }
      }
    } finally {
      await Promise.all([A.stop(), B.stop()]);
    }
  }));
  console.log(JSON.stringify(totals));
  process.exit(totals.diff > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
