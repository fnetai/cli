/**
 * What a program with a page answers (fnetai/cli#640), as one list of requests and answers. It is
 * written from the contract, not from an implementation, and speaks plain sockets, so that `Host`,
 * `Origin` and a body that stops in the middle are said exactly as a test means them.
 *
 * The program under test offers these flows to its page:
 *   echo     returns its args
 *   nothing  returns nothing
 *   none     returns null
 *   circle   returns a value JSON cannot write (Bun only: every value of a Rust flow is JSON)
 *   boom     fails with a text that holds SECRET-TEXT
 *   refuse   fails with { status, name } as the args say
 *   slow     waits args.ms, writes the file args.mark, returns "done"
 *   file     args { file, mark?, then? }: writes file.path to the file args.mark, then fails
 *            (then: "fail"), waits 20 s ("wait"), or returns { file, exists, sha256 }
 * and holds a flow `hidden` that no `api:` names.
 */
import net from 'node:net';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const MIB = 1024 * 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const enc = (s) => Buffer.from(s, 'utf8');

/** One request over a socket of its own. `body` is a Buffer or a list of them (sent chunked). */
export function ask(port, { method = 'GET', target = '/', headers = {}, body, host = `127.0.0.1:${port}`, leaveAfterMs, connect = '127.0.0.1' } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, connect);
    const chunks = [];
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };
    const timer = setTimeout(() => { socket.destroy(); if (!settled) { settled = true; reject(new Error(`no answer to ${method} ${target} in 30 s`)); } }, 30_000);
    socket.on('data', (c) => { chunks.push(c); const a = parse(Buffer.concat(chunks), method); if (a?.complete) { socket.destroy(); done(a); } });
    socket.on('error', (e) => { const a = parse(Buffer.concat(chunks), method); if (a) done(a); else if (!settled) { settled = true; clearTimeout(timer); reject(e); } });
    socket.on('close', () => { const a = parse(Buffer.concat(chunks), method); if (a) done(a); else if (leaveAfterMs !== undefined) done(null); else if (!settled) { settled = true; clearTimeout(timer); reject(new Error(`the connection closed without an answer to ${method} ${target}`)); } });
    socket.on('connect', async () => {
      const h = { ...(host === null ? {} : { Host: host }), Connection: 'close', ...headers };
      const list = Array.isArray(body);
      if (list) h['Transfer-Encoding'] ??= 'chunked';
      else if (body !== undefined) h['Content-Length'] ??= String(body.length);
      socket.write(`${method} ${target} HTTP/1.1\r\n${Object.entries(h).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`);
      if (list) {
        for (const c of body) { if (socket.destroyed) return; socket.write(`${c.length.toString(16)}\r\n`); socket.write(c); socket.write('\r\n'); await sleep(0); }
        socket.write('0\r\n\r\n');
      } else if (body !== undefined) socket.write(body);
      if (leaveAfterMs !== undefined) setTimeout(() => socket.destroy(), leaveAfterMs);
    });
  });
}

function parse(buf, method) {
  const end = buf.indexOf('\r\n\r\n');
  if (end < 0) return null;
  const [line, ...rest] = buf.subarray(0, end).toString('latin1').split('\r\n');
  const status = Number(line.split(' ')[1]);
  const headers = {};
  for (const l of rest) { const i = l.indexOf(':'); headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim(); }
  let raw = buf.subarray(end + 4);
  let complete = false;
  if (method === 'HEAD' || status === 204 || status === 304) complete = true;
  else if (/chunked/i.test(headers['transfer-encoding'] || '')) {
    const out = []; let p = 0;
    for (;;) {
      const e = raw.indexOf('\r\n', p); if (e < 0) break;
      const n = parseInt(raw.subarray(p, e).toString('latin1'), 16);
      if (n === 0) { complete = true; break; }
      if (raw.length < e + 2 + n) break;
      out.push(raw.subarray(e + 2, e + 2 + n)); p = e + 2 + n + 2;
    }
    raw = Buffer.concat(out);
  } else if (headers['content-length'] !== undefined) complete = raw.length >= Number(headers['content-length']);
  return { status, headers, body: raw, text: raw.toString('utf8'), complete };
}

/** multipart/form-data by hand: `args` first, then the files at their places. */
export function multipart(args, files, { boundary = `fnet${crypto.randomBytes(12).toString('hex')}` } = {}) {
  const parts = [];
  const add = (head, bytes) => parts.push(enc(`--${boundary}\r\n${head}\r\n\r\n`), bytes, enc('\r\n'));
  if (args !== undefined) add('Content-Disposition: form-data; name="args"\r\nContent-Type: application/json', enc(typeof args === 'string' ? args : JSON.stringify(args)));
  for (const f of files) add(`Content-Disposition: form-data; name="${f.at}"; filename="${f.name}"\r\nContent-Type: ${f.type || 'application/octet-stream'}`, f.bytes);
  parts.push(enc(`--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), type: `multipart/form-data; boundary=${boundary}` };
}

/** Starts the program and waits for the line of P14. */
export async function start(command, args = [], { env = {}, cwd } = {}) {
  const child = spawn(command[0], [...command.slice(1), '--cli-mode', 'app', ...args], { cwd, env: { ...process.env, PORT: '', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const p = { child, stdout: '', stderr: '', exit: null, port: null };
  child.stdout.on('data', (c) => { p.stdout += c; });
  child.stderr.on('data', (c) => { p.stderr += c; });
  p.ended = new Promise((r) => child.once('exit', (code, signal) => { p.exit = { code, signal }; r(p.exit); }));
  const until = Date.now() + 15_000;
  while (Date.now() < until && !p.exit) {
    const m = p.stdout.match(/^App ready at http:\/\/([^\s/]+):(\d+)\/\r?$/m);
    if (m) { p.port = Number(m[2]); p.address = m[1]; return p; }
    await sleep(5);
  }
  return p;
}

export async function stop(p) {
  if (!p.exit) p.child.kill('SIGKILL');
  await p.ended;
}

const is = (got, want, what) => { if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`${what}: ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`); };
const yes = (v, what) => { if (!v) throw new Error(what); };
const JSON_TYPE = { 'Content-Type': 'application/json' };
const call = (c, flow, args, more = {}) => ask(c.port, { method: 'POST', target: `/api/${flow}`, headers: { ...JSON_TYPE, ...(more.headers || {}) }, body: more.body ?? enc(JSON.stringify(args)), ...Object.fromEntries(Object.entries(more).filter(([k]) => k !== 'headers' && k !== 'body')) });
const fails = (a, status, error, name) => {
  is(a.status, status, 'status');
  is(JSON.parse(a.text), name === undefined ? { error } : { error, name }, 'body');
  api(a);
};
const api = (a) => {
  is(a.headers['cache-control'], 'no-store', 'Cache-Control');
  is(a.headers['x-content-type-options'], 'nosniff', 'X-Content-Type-Options');
  yes(!Object.keys(a.headers).some((h) => h.startsWith('access-control-')), 'a CORS header is said');
};
const until = async (f, ms, what) => { const t = Date.now() + ms; while (Date.now() < t) { if (f()) return; await sleep(20); } throw new Error(what); };
const mark = (c) => path.join(c.tmp, `mark-${crypto.randomBytes(6).toString('hex')}`);
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

/** Each: the rule, what it says, and how it is seen. `c` is { port, tmp, program }. */
export const CHECKS = [
  ['P6', 'args go in and the value comes out', async (c) => {
    const v = { a: 1, b: [true, null, 'çğış 🧿'], c: { d: 0.5 } };
    const a = await call(c, 'echo', v);
    is(a.status, 200, 'status'); is(JSON.parse(a.text), v, 'value'); api(a);
    yes(/^application\/json\b/.test(a.headers['content-type']), `Content-Type is ${a.headers['content-type']}`);
  }],
  ['P6', 'a charset beside the type, and a query, change nothing', async (c) => {
    is((await call(c, 'echo', { a: 1 }, { headers: { 'Content-Type': 'application/json; charset=utf-8' } })).status, 200, 'charset');
    is((await call(c, 'echo', { a: 1 }, { target: '/api/echo?x=1' })).text, '{"a":1}', 'query');
  }],
  ['P6', 'a name like __proto__ is a name like any other', async (c) => {
    const a = await call(c, 'echo', null, { body: enc('{"__proto__":{"x":1},"constructor":2}') });
    is(a.status, 200, 'status'); is((await call(c, 'echo', {})).text, '{}', 'the next request');
  }],
  ['P6', 'a body in pieces', async (c) => {
    const a = await ask(c.port, { method: 'POST', target: '/api/echo', headers: JSON_TYPE, body: [enc('{"a":'), enc('"\u00e7'), enc('"}')] });
    is(a.text, '{"a":"ç"}', 'value');
  }],
  ...['', '[]', '"x"', 'null', '{', '{"a":1}x'].map((b) => ['P6', `a body that is no object: ${b || '(empty)'}`, async (c) => fails(await call(c, 'echo', null, { body: enc(b) }), 400, 'input.invalid')]),
  ['P6', 'bytes that are no UTF-8', async (c) => fails(await call(c, 'echo', null, { body: Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]) }), 400, 'input.invalid')],
  ['P6', 'another type, and none', async (c) => {
    fails(await call(c, 'echo', {}, { headers: { 'Content-Type': 'text/plain' } }), 400, 'input.invalid');
    fails(await ask(c.port, { method: 'POST', target: '/api/echo', body: enc('{}') }), 400, 'input.invalid');
  }],
  ...['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS'].map((method) => ['P6', `${method} on a flow is 405`, async (c) => {
    const a = await ask(c.port, { method, target: '/api/echo', headers: JSON_TYPE, body: method === 'PUT' ? enc('{}') : undefined });
    is(a.status, 405, 'status'); is(a.headers.allow, 'POST', 'Allow'); api(a);
    if (method !== 'HEAD') is(JSON.parse(a.text), { error: 'method.unknown' }, 'body');
  }]),
  ['P7', 'nothing is 204, null is a value', async (c) => {
    const a = await call(c, 'nothing', {});
    is([a.status, a.text], [204, ''], 'nothing'); api(a);
    const b = await call(c, 'none', {});
    is([b.status, b.text], [200, 'null'], 'null');
  }],
  ['P7', 'a value JSON cannot write', async (c) => { if (c.runtime === 'rust') return 'skipped: every value of a Rust flow is JSON'; fails(await call(c, 'circle', {}), 502, 'flow.failed'); }],
  ['P8', 'a failure says nothing of itself to the page, and all to stderr', async (c) => {
    const a = await call(c, 'boom', {});
    fails(a, 502, 'flow.failed'); yes(!/SECRET-TEXT/.test(a.text + JSON.stringify(a.headers)), 'the text of the failure is in the answer');
    await until(() => /SECRET-TEXT/.test(c.program.stderr), 2000, 'stderr does not say why the flow failed');
  }],
  ...[400, 403, 404, 409, 410, 422].map((status) => ['P8', `a flow that refuses with ${status}`, async (c) => fails(await call(c, 'refuse', { status, name: 'claim.exists' }), status, 'flow.refused', 'claim.exists')]),
  ...[200, 302, 401, 418, 500, 503, '404', 404.5].map((status) => ['P8', `a flow that fails with ${JSON.stringify(status)}`, async (c) => fails(await call(c, 'refuse', { status, name: 'claim.exists' }), 502, 'flow.failed')]),
  ...['Error', 'a b', 'x'.repeat(65), ''].map((name) => ['P8', `a name that is not told: ${name.slice(0, 12) || '(empty)'}`, async (c) => fails(await call(c, 'refuse', { status: 409, name }), 409, 'flow.refused')]),
  ...['/api/hidden', '/api/main', '/api/app', '/api/no-such', '/api/', '/api', '/api/echo/', '/api/echo/x', '/api/__proto__', '/api/constructor', '/api/toString', '/api/Echo'].map((target) => ['P5', `not open: ${target}`, async (c) => {
    const a = await ask(c.port, { method: 'POST', target, headers: JSON_TYPE, body: enc('{}') });
    is(a.status, 404, 'status'); is(JSON.parse(a.text), { error: 'address.unknown' }, 'body');
  }]),
  ['P9', 'the page\'s own origin', async (c) => {
    for (const host of [`127.0.0.1:${c.port}`, `localhost:${c.port}`, `shop.localhost:${c.port}`, `[::1]:${c.port}`]) is((await call(c, 'echo', {}, { host, headers: { Origin: `http://${host}` } })).status, 200, host);
  }],
  ...['http://evil.example', 'null', 'http://127.0.0.1:1', 'http://localhost', '', 'http://127.0.0.1.evil.example'].map((Origin) => ['P9', `from elsewhere: ${Origin || '(empty)'}`, async (c) => fails(await call(c, 'echo', {}, { headers: { Origin } }), 403, 'request.forged')]),
  ['P9', 'one name of this machine is not another', async (c) => fails(await call(c, 'echo', {}, { headers: { Origin: `http://localhost:${c.port}` } }), 403, 'request.forged')],
  ['P9', 'Sec-Fetch-Site where no Origin is said', async (c) => {
    for (const site of ['same-origin', 'none']) is((await call(c, 'echo', {}, { headers: { 'Sec-Fetch-Site': site } })).status, 200, site);
    for (const site of ['cross-site', 'same-site']) fails(await call(c, 'echo', {}, { headers: { 'Sec-Fetch-Site': site } }), 403, 'request.forged');
  }],
  ['P9', 'a forged request does not learn which flows there are', async (c) => {
    for (const target of ['/api/echo', '/api/no-such']) for (const method of ['POST', 'GET', 'OPTIONS']) {
      const a = await ask(c.port, { method, target, headers: { ...JSON_TYPE, Origin: 'http://evil.example' }, body: method === 'POST' ? enc('{}') : undefined });
      fails(a, 403, 'request.forged');
    }
  }],
  ...['evil.example', '127.0.0.1.evil.example', 'localhost.evil.example', '10.0.0.1', '0.0.0.0'].map((h) => ['P9', `a host that is not this machine: ${h}`, async (c) => {
    fails(await call(c, 'echo', {}, { host: `${h}:${c.port}` }), 421, 'host.unknown');
    is((await ask(c.port, { host: `${h}:${c.port}` })).status, 421, 'the page');
  }]),
  ['P9', 'X-Forwarded-Host is not believed', async (c) => {
    fails(await call(c, 'echo', {}, { headers: { Origin: 'http://evil.example', 'X-Forwarded-Host': 'evil.example', Forwarded: 'host=evil.example' } }), 403, 'request.forged');
    fails(await call(c, 'echo', {}, { host: 'evil.example', headers: { 'X-Forwarded-Host': `127.0.0.1:${c.port}` } }), 421, 'host.unknown');
  }],
  ['P9', 'a link to the page works from anywhere', async (c) => is((await ask(c.port, { headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate' } })).status, 200, 'status')],
  ['P10', 'two files come whole, with names that are not ASCII', async (c) => {
    const one = crypto.randomBytes(300_000), two = enc('\r\n--not a boundary\r\n');
    const m = multipart({ note: 'çok', file: null, more: [null] }, [{ at: '/file', name: 'şema ü.PNG', type: 'image/png', bytes: one }, { at: '/more/0', name: 'b.txt', type: 'text/plain', bytes: two }]);
    const a = await call(c, 'file', null, { body: m.body, headers: { 'Content-Type': m.type } });
    is(a.status, 200, 'status');
    const v = JSON.parse(a.text);
    is({ ...v.file, path: 0 }, { path: 0, name: 'şema ü.PNG', type: 'image/png', size: one.length }, 'file');
    is([v.exists, v.sha256], [true, sha(one)], 'the bytes on the disk');
    yes(path.isAbsolute(v.file.path) && !v.file.path.includes('şema'), `the path is ${v.file.path}`);
    await until(() => !fs.existsSync(v.file.path) && !fs.existsSync(path.dirname(v.file.path)), 2000, `the folder of the run is still there: ${path.dirname(v.file.path)}`);
  }],
  ['P10', 'an empty file is a file', async (c) => {
    const m = multipart({ file: null }, [{ at: '/file', name: 'e', bytes: Buffer.alloc(0) }]);
    const v = JSON.parse((await call(c, 'file', null, { body: m.body, headers: { 'Content-Type': m.type } })).text);
    is([v.exists, v.file.size, v.sha256], [true, 0, sha(Buffer.alloc(0))], 'file');
  }],
  ['P10', 'a name cannot leave the folder', async (c) => {
    for (const name of ['../../../../tmp/fnet-out', '/etc/passwd', '..\\..\\x', '..', 'a\0b']) {
      const m = multipart({ file: null }, [{ at: '/file', name, bytes: enc('x') }]);
      const a = await call(c, 'file', null, { body: m.body, headers: { 'Content-Type': m.type } });
      if (a.status === 400) continue;
      is(a.status, 200, `status for ${JSON.stringify(name)}`);
      const v = JSON.parse(a.text);
      yes(!/passwd|fnet-out|\.\./.test(v.file.path), `the path is ${v.file.path}`);
    }
    yes(!fs.existsSync('/tmp/fnet-out'), 'a file was written outside the folder');
  }],
  ['P10', 'the folder goes when the flow fails', async (c) => {
    const at = mark(c);
    const m = multipart({ file: null, mark: at, then: 'fail' }, [{ at: '/file', name: 'a', bytes: enc('x') }]);
    fails(await call(c, 'file', null, { body: m.body, headers: { 'Content-Type': m.type } }), 502, 'flow.failed');
    const file = fs.readFileSync(at, 'utf8').trim();
    await until(() => !fs.existsSync(path.dirname(file)), 2000, `still there: ${file}`);
  }],
  ...[
    ['no args', undefined, [{ at: '/file' }]],
    ['args that are no object', '[]', [{ at: '/0' }]],
    ['args that are no JSON', '{', [{ at: '/file' }]],
    ['a place that is not there', { a: null }, [{ at: '/file' }]],
    ['a place that holds something', { file: 'x' }, [{ at: '/file' }]],
    ['one place said twice', { file: null }, [{ at: '/file' }, { at: '/file' }]],
    ['a place of the language', { file: null }, [{ at: '/__proto__/x' }]],
    ['the args as a whole', { file: null }, [{ at: '' }]],
    ['65 files', { f: Array(65).fill(null) }, Array.from({ length: 65 }, (_, i) => ({ at: `/f/${i}` }))],
  ].map(([what, args, files]) => ['P10', `refused: ${what}`, async (c) => {
    const m = multipart(args, files.map((f) => ({ name: 'n', bytes: enc('x'), ...f })));
    fails(await call(c, 'file', null, { body: m.body, headers: { 'Content-Type': m.type } }), 400, 'input.invalid');
  }]),
  ['P10', 'a place with ~ and / in its name', async (c) => {
    const m = multipart({ 'a/b~c': null }, [{ at: '/a~1b~0c', name: 'n', bytes: enc('x') }]);
    const a = await call(c, 'echo', null, { body: m.body, headers: { 'Content-Type': m.type } });
    is([a.status, JSON.parse(a.text)['a/b~c']?.name], [200, 'n'], 'value');
  }],
  ['P10', 'multipart without a body is refused and said on stderr', async (c) => {
    const before = c.program.stderr.length;
    fails(await ask(c.port, { method: 'POST', target: '/api/file', headers: { 'Content-Type': 'multipart/form-data; boundary=x' }, body: Buffer.alloc(0) }), 400, 'input.invalid');
    await until(() => c.program.stderr.length > before, 2000, 'stderr says nothing');
  }],
  ['P10', 'multipart cut in the middle, and without a boundary', async (c) => {
    const m = multipart({ file: null }, [{ at: '/file', name: 'n', bytes: Buffer.alloc(1000) }]);
    fails(await call(c, 'file', null, { body: m.body.subarray(0, m.body.length - 40), headers: { 'Content-Type': m.type } }), 400, 'input.invalid');
    fails(await call(c, 'file', null, { body: m.body, headers: { 'Content-Type': 'multipart/form-data' } }), 400, 'input.invalid');
  }],
  ['P10', 'JSON: 1 MiB goes, one byte more does not', async (c) => {
    const at = (n) => enc(`{"a":"${'x'.repeat(n - 8)}"}`);
    is((await call(c, 'echo', null, { body: at(MIB) })).status, 200, '1 MiB');
    fails(await call(c, 'echo', null, { body: at(MIB + 1) }), 413, 'request.too_large');
  }],
  ['P10', 'too much is refused before it is sent', async (c) => {
    const a = await ask(c.port, { method: 'POST', target: '/api/echo', headers: { ...JSON_TYPE, 'Content-Length': String(10 * 1024 * MIB) } });
    fails(a, 413, 'request.too_large');
  }],
  ['P10', 'too much in pieces, with no length said', async (c) => {
    fails(await ask(c.port, { method: 'POST', target: '/api/echo', headers: JSON_TYPE, body: [enc('{"a":"'), ...Array(20).fill(Buffer.alloc(100_000, 120)), enc('"}')] }), 413, 'request.too_large');
  }],
  ['P10', 'files: 31 MiB go, 33 MiB do not', async (c) => {
    const big = (n) => multipart({ file: null }, [{ at: '/file', name: 'n', bytes: Buffer.alloc(n * MIB, 7) }]);
    const ok = big(31), no = big(33);
    is((await call(c, 'file', null, { body: ok.body, headers: { 'Content-Type': ok.type } })).status, 200, '31 MiB');
    fails(await call(c, 'file', null, { body: no.body, headers: { 'Content-Type': no.type } }), 413, 'request.too_large');
  }],
  ['P10', 'the JSON inside multipart has the limit of JSON', async (c) => {
    const m = multipart({ a: 'x'.repeat(2 * MIB), file: null }, [{ at: '/file', name: 'n', bytes: enc('x') }]);
    fails(await call(c, 'file', null, { body: m.body, headers: { 'Content-Type': m.type } }), 413, 'request.too_large');
  }],
  ['P11', 'the page, its script, and what is not there', async (c) => {
    const page = await ask(c.port);
    is(page.status, 200, '/'); yes(/^text\/html\b/.test(page.headers['content-type']), `type of / is ${page.headers['content-type']}`);
    is((await ask(c.port, { target: '/index.html' })).text, page.text, '/index.html');
    const scripts = [...page.text.matchAll(/(?:(?:src|href)=|\bfrom\s+)"(?:\.\/)?([^":]+\.(?:js|css|svg))"/g)].map((m) => m[1]);
    yes(scripts.length > 0, 'the page names no file of its own');
    for (const s of scripts) {
      const a = await ask(c.port, { target: `/${s}` });
      is(a.status, 200, s); yes(a.body.length > 0, `${s} is empty`);
      const want = { js: /javascript/, css: /text\/css/, svg: /image\/svg/ }[s.split('.').pop()];
      yes(want.test(a.headers['content-type']), `type of ${s} is ${a.headers['content-type']}`);
      is(a.headers['x-content-type-options'], 'nosniff', `nosniff of ${s}`);
      is((await ask(c.port, { target: `/${s}.map` })).status, 404, `${s}.map`);
    }
    for (const t of ['/no-such', '/index', '/../fnet.yml', '/%2e%2e/package.json', '/..%2fpackage.json', '/%00', '/%', '//etc/passwd', '/package.json']) {
      const a = await ask(c.port, { target: t });
      yes(a.status === 404 || a.status === 400, `${t} is ${a.status}`);
    }
  }],
  ['P11', 'HEAD, ETag and 304', async (c) => {
    const g = await ask(c.port), h = await ask(c.port, { method: 'HEAD' });
    is([h.status, h.text, h.headers.etag, h.headers['content-length']], [200, '', g.headers.etag, String(g.body.length)], 'HEAD');
    yes(/^(W\/)?"[^"]+"$/.test(g.headers.etag || ''), `ETag is ${g.headers.etag}`); is(g.headers['cache-control'], 'no-cache', 'Cache-Control');
    const same = await ask(c.port, { headers: { 'If-None-Match': g.headers.etag } });
    is([same.status, same.text], [304, ''], 'the same');
    is((await ask(c.port, { headers: { 'If-None-Match': `"x", ${g.headers.etag}` } })).status, 304, 'one of a list');
    is((await ask(c.port, { headers: { 'If-None-Match': '"x"' } })).status, 200, 'another');
  }],
  ['P11', 'a file copied into a subfolder of the page is served with its type and ETag', async (c) => {
    const a = await ask(c.port, { target: '/pics/logo.txt' });
    is(a.status, 200, 'status');
    yes(/^text\/plain\b/.test(a.headers['content-type']), `type is ${a.headers['content-type']}`);
    yes(/^(W\/)?"[^"]+"$/.test(a.headers.etag || ''), `ETag is ${a.headers.etag}`);
    is(a.headers['x-content-type-options'], 'nosniff', 'nosniff');
    is(a.text, 'copied-page-logo\n', 'body');
    const same = await ask(c.port, { target: '/pics/logo.txt', headers: { 'If-None-Match': a.headers.etag } });
    is([same.status, same.text], [304, ''], '304');
  }],
  ['P11', 'POST on the page is 405', async (c) => { const a = await ask(c.port, { method: 'POST', body: enc('') }); is([a.status, a.headers.allow], [405, 'GET, HEAD'], 'answer'); }],
  ['P16', 'a page that goes away does not stop its run', async (c) => {
    const at = mark(c);
    await call(c, 'slow', { ms: 600, mark: at }, { leaveAfterMs: 150 });
    yes(!fs.existsSync(at), 'the run ended before the page left, so nothing is seen');
    await until(() => fs.existsSync(at), 3000, 'the run did not go on');
  }],
  ['P17', 'runs go side by side and do not mix', async (c) => {
    const t = Date.now();
    const all = await Promise.all([...Array(8)].map((_, i) => i < 4 ? call(c, 'slow', { ms: 500, mark: mark(c) }) : call(c, 'echo', { i })));
    is(all.map((a) => a.text), ['"done"', '"done"', '"done"', '"done"', '{"i":4}', '{"i":5}', '{"i":6}', '{"i":7}'], 'answers');
    yes(Date.now() - t < 1700, `took ${Date.now() - t} ms, one after the other`);
  }],
];

const lan = () => Object.values(os.networkInterfaces()).flat().find((i) => i.family === 'IPv4' && !i.internal)?.address;
const free = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });

/** These start a program of their own. `s` is { command, envName, cwd }: envName is `<BIN>_PORT`. */
export const PROGRAM_CHECKS = [
  ['P12', 'the order: --cli-port, <BIN>_PORT, PORT', async (s) => {
    const [a, b, d] = [await free(), await free(), await free()];
    for (const [args, env, want] of [[['--cli-port', String(a)], { [s.envName]: String(b), PORT: String(d) }, a], [[], { [s.envName]: String(b), PORT: String(d) }, b], [[], { PORT: String(d) }, d]]) {
      const p = await start(s.command, args, { env, cwd: s.cwd });
      try { is([p.port, p.address], [want, '127.0.0.1'], `port with ${JSON.stringify([args, Object.keys(env)])} (${p.stderr.trim()})`); } finally { await stop(p); }
    }
  }],
  ['P12', 'a port that is taken: one line, exit 1', async (s) => {
    const held = net.createServer(); await new Promise((r) => held.listen(0, '127.0.0.1', r));
    const { port } = held.address();
    try {
      const p = await start(s.command, ['--cli-port', String(port)], { cwd: s.cwd });
      const e = await Promise.race([p.ended, sleep(5000)]); if (!e) await stop(p);
      is(e, { code: 1, signal: null }, 'exit'); is(p.stdout, '', 'stdout');
      const lines = p.stderr.trim().split('\n'); is(lines.length, 1, `lines on stderr (${p.stderr.trim()})`); yes(lines[0].includes(String(port)), `the line does not name the port: ${lines[0]}`);
    } finally { held.close(); }
  }],
  ...['abc', '-1', '65536', '1.5'].map((v) => ['P12', `a port that is none: ${v}`, async (s) => {
    const p = await start(s.command, [`--cli-port=${v}`], { cwd: s.cwd }); const e = await Promise.race([p.ended, sleep(5000)]); if (!e) await stop(p);
    yes(e && e.code !== 0 && e.code !== null, `exit is ${JSON.stringify(e)}`); yes(p.stderr.includes(v), `stderr: ${p.stderr.trim()}`);
  }]),
  ['P13', 'only this machine reaches it', async (s) => {
    const ip = lan(); if (!ip) return 'skipped: no address but this machine\'s own';
    const p = await start(s.command, ['--cli-port', '0'], { cwd: s.cwd });
    try { const a = await ask(p.port, { connect: ip }).catch((e) => e.code); is(a, 'ECONNREFUSED', `asked at ${ip}`); } finally { await stop(p); }
  }],
  ['P14', 'one line on stdout, and nothing for each request', async (s) => {
    const p = await start(s.command, ['--cli-port', '0'], { cwd: s.cwd });
    try { is((await ask(p.port)).status, 200, 'the page at the moment of the line'); is(p.stdout.replace('\r', ''), `App ready at http://127.0.0.1:${p.port}/\n`, 'stdout'); } finally { await stop(p); }
  }],
  ...(process.platform === 'win32' ? [] : ['SIGTERM', 'SIGINT'].map((sig) => ['P15', `${sig}: an idle program ends at once`, async (s) => {
    const p = await start(s.command, ['--cli-port', '0'], { cwd: s.cwd }); const t = Date.now(); p.child.kill(sig);
    const e = await Promise.race([p.ended, sleep(5000)]); if (!e) await stop(p);
    is(e, { code: 0, signal: null }, 'exit'); yes(Date.now() - t < 1500, `took ${Date.now() - t} ms`);
  }])),
  ...(process.platform === 'win32' ? [] : [['P15', 'SIGTERM in the middle of a run with a file: the folder goes, the end comes', async (s) => {
    const p = await start(s.command, ['--cli-port', '0'], { cwd: s.cwd }); const at = path.join(s.tmp, `term-${p.port}`);
    const m = multipart({ file: null, mark: at, then: 'wait' }, [{ at: '/file', name: 'n', bytes: enc('x') }]);
    const running = ask(p.port, { method: 'POST', target: '/api/file', headers: { 'Content-Type': m.type }, body: m.body }).catch(() => null);
    await until(() => fs.existsSync(at) && fs.readFileSync(at, 'utf8').trim(), 5000, 'the flow did not start');
    const file = fs.readFileSync(at, 'utf8').trim(); yes(fs.existsSync(file), 'the file is not there while the flow runs');
    const t = Date.now(); p.child.kill('SIGTERM');
    await until(() => true, 1, ''); await sleep(300);
    const late = await ask(p.port).then((a) => a.status, (e) => e.code);
    yes(['ECONNREFUSED', 'ECONNRESET', 503].includes(late), `a new request after SIGTERM is answered: ${late}`);
    const e = await Promise.race([p.ended, sleep(12_500)]); if (!e) await stop(p);
    yes(e, 'still there after 12.5 s'); await running;
    const elapsed = Date.now() - t;
    yes(elapsed < 8000, `took ${elapsed} ms, expected < 8000 ms`);
    yes(!fs.existsSync(path.dirname(file)), `the folder of the run is still there: ${path.dirname(file)}`);
    return `ended after ${elapsed} ms with ${JSON.stringify(e)}`;
  }]]),
  ...(process.platform === 'win32' ? [] : [['P15', 'SIGTERM with a child started by project code: gone and exit 0 under 2 s', async (s) => {
    const p = await start(s.command, ['--cli-port', '0'], { cwd: s.cwd });
    const at = path.join(s.tmp, `child-term-${p.port}`);
    const running = call({ port: p.port }, 'spawn', { mark: at, ignoreTerm: false }).catch(() => null);
    await until(() => fs.existsSync(at) && /^\d+$/.test(fs.readFileSync(at, 'utf8').trim()), 5000, 'the child did not start');
    const childPid = Number(fs.readFileSync(at, 'utf8').trim());
    const alive = () => { try { process.kill(childPid, 0); return true; } catch { return false; } };
    try {
      const t = Date.now();
      p.child.kill('SIGTERM');
      const e = await Promise.race([p.ended, sleep(8000)]);
      if (!e) await stop(p);
      const elapsed = Date.now() - t;
      await running;
      is(e, { code: 0, signal: null }, 'exit');
      yes(elapsed < 2000, `took ${elapsed} ms, expected < 2000 ms`);
      await until(() => !alive(), 1000, `child pid ${childPid} is still alive after SIGTERM`);
      return `ended after ${elapsed} ms`;
    } finally {
      try { process.kill(childPid, 'SIGKILL'); } catch {}
    }
  }],
  ['P15', 'SIGTERM with a child that ignores SIGTERM: gone after 5 s, all over before 8 s', async (s) => {
    const p = await start(s.command, ['--cli-port', '0'], { cwd: s.cwd });
    const at = path.join(s.tmp, `child-ignore-${p.port}`);
    const running = call({ port: p.port }, 'spawn', { mark: at, ignoreTerm: true }).catch(() => null);
    await until(() => fs.existsSync(at) && /^\d+$/.test(fs.readFileSync(at, 'utf8').trim()), 5000, 'the child did not start');
    const childPid = Number(fs.readFileSync(at, 'utf8').trim());
    const alive = () => { try { process.kill(childPid, 0); return true; } catch { return false; } };
    try {
      const t = Date.now();
      p.child.kill('SIGTERM');
      const e = await Promise.race([p.ended, sleep(10_000)]);
      if (!e) await stop(p);
      const elapsed = Date.now() - t;
      await running;
      is(e, { code: 0, signal: null }, 'exit');
      yes(elapsed >= 4500 && elapsed < 8000, `took ${elapsed} ms, expected 4500..7999 ms`);
      await until(() => !alive(), 1000, `child pid ${childPid} is still alive after SIGKILL`);
      return `ended after ${elapsed} ms`;
    } finally {
      try { process.kill(childPid, 'SIGKILL'); } catch {}
    }
  }],
  ['P15', 'SIGTERM in the middle of a shell: step: gone, exit 0 under 2 s, and page gets answer', async (s) => {
    const p = await start(s.command, ['--cli-port', '0'], { cwd: s.cwd });
    const at = path.join(s.tmp, `shell-term-${p.port}`);
    const running = call({ port: p.port }, 'shellsleep', { mark: at }).then((a) => a.status, (e) => `no answer: ${e.message}`);
    await until(() => fs.existsSync(at) && /^\d+$/.test(fs.readFileSync(at, 'utf8').trim()), 5000, 'the shell child did not start');
    const childPid = Number(fs.readFileSync(at, 'utf8').trim());
    const alive = () => { try { process.kill(childPid, 0); return true; } catch { return false; } };
    try {
      const t = Date.now();
      p.child.kill('SIGTERM');
      const got = await running;
      const e = await Promise.race([p.ended, sleep(8000)]);
      if (!e) await stop(p);
      const elapsed = Date.now() - t;
      yes([200, 502, 503].includes(got), `expected HTTP answer on shell: SIGTERM, got ${String(got)}`);
      is(e, { code: 0, signal: null }, 'exit');
      yes(elapsed < 2000, `took ${elapsed} ms, expected < 2000 ms`);
      await until(() => !alive(), 1000, `shell child pid ${childPid} is still alive after SIGTERM`);
      return `answered ${got}, ended after ${elapsed} ms`;
    } finally {
      try { process.kill(childPid, 'SIGKILL'); } catch {}
    }
  }],
  ['P15', 'SIGTERM with a detached child: child lives on after program exits', async (s) => {
    const p = await start(s.command, ['--cli-port', '0'], { cwd: s.cwd });
    const at = path.join(s.tmp, `child-det-${p.port}`);
    const running = call({ port: p.port }, 'spawn', { mark: at, detached: true }).catch(() => null);
    await until(() => fs.existsSync(at) && /^\d+$/.test(fs.readFileSync(at, 'utf8').trim()), 5000, 'the detached child did not start');
    const childPid = Number(fs.readFileSync(at, 'utf8').trim());
    const alive = () => { try { process.kill(childPid, 0); return true; } catch { return false; } };
    try {
      p.child.kill('SIGTERM');
      const e = await Promise.race([p.ended, sleep(8000)]);
      if (!e) await stop(p);
      await running;
      is(e, { code: 0, signal: null }, 'exit');
      await sleep(200);
      yes(alive(), `detached child pid ${childPid} was killed on SIGTERM`);
      return `detached pid ${childPid} survived`;
    } finally {
      try { process.kill(childPid, 'SIGKILL'); } catch {}
      try { process.kill(-childPid, 'SIGKILL'); } catch {}
    }
  }]]),
  ...(process.platform === 'win32' ? [] : [['P9', 'open to the network: any host, and still only its own page', async (s) => {
    const p = await start(s.command, ['--cli-port', '0', '--cli-host', '0.0.0.0'], { cwd: s.cwd });
    try {
      yes(p.port, `the program is not ready: ${p.stderr}`);
      const c = { port: p.port };
      for (const host of [`127.0.0.1:${p.port}`, `10.0.0.1:${p.port}`, 'app.example']) {
        is((await ask(c.port, { host })).status, 200, `the page for ${host}`);
        is((await call(c, 'echo', {}, { host })).status, 200, `a request for ${host}`);
        is((await call(c, 'echo', {}, { host, headers: { Origin: `http://${host}` } })).status, 200, `the page of http://${host}`);
        fails(await call(c, 'echo', {}, { host, headers: { Origin: 'http://evil.example' } }), 403, 'request.forged');
      }
      is((await call(c, 'echo', {}, { host: 'app.example', headers: { Origin: 'https://app.example' } })).status, 200, 'https ended by a proxy that keeps the host');
    } finally { await stop(p); }
  }],
  ['P9', 'behind a proxy that changes the host: the origin that is named', async (s) => {
    for (const named of ['https://app.example', 'https://app.example/', 'https://app.example:443']) {
      const p = await start(s.command, ['--cli-port', '0', '--cli-app-origin', named], { cwd: s.cwd });
      try {
        yes(p.port, `the program is not ready: ${p.stderr}`);
        const c = { port: p.port }, Origin = 'https://app.example';
        is((await call(c, 'echo', {}, { headers: { Origin } })).status, 200, `named as ${named}, host changed`);
        is((await call(c, 'echo', {}, { host: 'app.example', headers: { Origin } })).status, 200, `named as ${named}, host kept`);
        fails(await call(c, 'echo', {}, { headers: { Origin: 'https://evil.example' } }), 403, 'request.forged');
        fails(await call(c, 'echo', {}, { host: 'evil.example' }), 421, 'host.unknown');
      } finally { await stop(p); }
    }
  }],
  ['P15', 'SIGTERM in the middle of a run: the page that waits gets an answer', async (s) => {
    const p = await start(s.command, ['--cli-port', '0'], { cwd: s.cwd }); const at = path.join(s.tmp, `answer-${p.port}`);
    const running = call({ port: p.port }, 'slow', { ms: 700, mark: at }).then((a) => a.status, (e) => `no answer: ${e.message}`);
    await sleep(300); p.child.kill('SIGTERM');
    const got = await running; const e = await Promise.race([p.ended, sleep(12_500)]); if (!e) await stop(p);
    yes([200, 502, 503].includes(got), String(got)); is(e, { code: 0, signal: null }, 'exit');
    return `answered ${got}`;
  }]]),
];

export async function runAll({ command, envName, cwd, tmp, runtime, skipChecks = new Set() }) {
  const out = [];
  const one = async (list, arg) => {
    for (const [rule, what, run] of list) {
      if (skipChecks.has(what)) {
        out.push({ rule, what, ok: true, skipped: true, note: 'skipped: stdio has no port/host bind', ms: 0 });
        continue;
      }
      const t = Date.now();
      try { const note = await run(arg); out.push({ rule, what, ok: true, note, ms: Date.now() - t }); } catch (e) { out.push({ rule, what, ok: false, why: e.message, ms: Date.now() - t }); }
    }
  };
  const program = await start(command, ['--cli-port', '0'], { cwd });
  if (!program.port) { await stop(program); throw new Error(`the program is not ready.\nstdout: ${program.stdout}\nstderr: ${program.stderr}`); }
  try { await one(CHECKS, { port: program.port, tmp, program, runtime }); } finally { await stop(program); }
  await one(PROGRAM_CHECKS, { command, envName, cwd, tmp });
  return out;
}

if (import.meta.main) {
  const [envName, ...command] = process.argv.slice(2);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-page-contract-'));
  const out = await runAll({ command, envName, tmp, runtime: process.env.PAGE_RUNTIME });
  for (const r of out) if (!r.ok || r.note) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.rule} ${r.what}: ${r.why ?? r.note}`);
  console.log(`${out.filter((r) => r.ok).length} of ${out.length} hold, ${out.reduce((n, r) => n + r.ms, 0)} ms`);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(out.every((r) => r.ok) ? 0 : 1);
}
