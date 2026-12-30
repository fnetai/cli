/**
 * HTTP-to-stdio frame bridge for running the `#640` page-contract list over `--app-transport stdio`.
 * Spawned as the HTTP program (`App ready at http://127.0.0.1:<port>/`); forwards every request
 * over framed stdin/stdout to the real `--cli-mode app --app-transport stdio` child process.
 */
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  KIND_HEAD,
  KIND_DATA,
  KIND_END,
  MAX_DATA,
  encodeFrame,
  startStdioApp,
} from './app-stdio-642.js';

export const STDIO_BRIDGE_SCRIPT = fileURLToPath(import.meta.url);

export const STDIO_SKIPPED_PORT_HOST_CHECKS = new Set([
  'the order: --cli-port, <BIN>_PORT, PORT',
  'a port that is taken: one line, exit 1',
  'a port that is none: abc',
  'a port that is none: -1',
  'a port that is none: 65536',
  'a port that is none: 1.5',
  'open to the network: any host, and still only its own page',
]);

const DROP_HEADERS = new Set(['connection', 'transfer-encoding', 'expect']);

function stripCliPortArgs(args) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--cli-port') {
      i += 1;
      continue;
    }
    if (a.startsWith('--cli-port=')) continue;
    out.push(a);
  }
  return out;
}

const isMainEntry =
  import.meta.main ||
  (Boolean(process.argv[1]) &&
    path.resolve(process.argv[1]).toLowerCase() === path.resolve(STDIO_BRIDGE_SCRIPT).toLowerCase());

if (isMainEntry) {
  const argv = process.argv.slice(2);
  const cut = argv.indexOf('--cli-mode');
  const command = cut >= 0 ? argv.slice(0, cut) : argv;
  const rest = cut >= 0 ? stripCliPortArgs(argv.slice(cut + 2)) : [];
  const child = startStdioApp(
    command[0],
    [...command.slice(1), '--cli-mode', 'app', '--app-transport', 'stdio', ...rest],
  );
  child.child.stderr.pipe(process.stderr);

  const writeFrame = (buf) =>
    new Promise((resolve, reject) => {
      if (child.child.stdin.destroyed) {
        reject(new Error('bridge child stdin closed'));
        return;
      }
      if (child.child.stdin.write(buf)) {
        resolve();
      } else {
        child.child.stdin.once('drain', resolve);
      }
    });

  let nextId = 1;
  const server = http.createServer(async (req, res) => {
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!DROP_HEADERS.has(k.toLowerCase()) && v !== undefined) headers[k] = v;
    }
    const reqId = nextId++;
    const reqHandle = child.beginRequest(reqId, {
      method: req.method || 'GET',
      path: req.url || '/',
      headers,
    });
    req.on('error', () => {});
    res.on('error', () => {});

    reqHandle.promise.then(
      (answer) => {
        if (res.destroyed) return;
        res.writeHead(answer.status, answer.headers || {});
        const finish = () => {
          if (!res.destroyed && !res.writableEnded) res.end(answer.body);
        };
        if (!req.readableEnded && answer.status === 413 && req.readableLength >= 0) {
          // On Windows, closing a socket while the client is still flushing a 33 MiB upload
          // triggers TCP RST (ECONNRESET) before the client reads the 413 response.
          const contentLen = Number(req.headers['content-length'] || 0);
          if (contentLen > 0 && contentLen < 128 * 1024 * 1024) {
            const timer = setTimeout(finish, 1_000);
            req.once('end', () => { clearTimeout(timer); finish(); });
            req.once('close', () => { clearTimeout(timer); finish(); });
            req.resume();
            return;
          }
        }
        req.resume();
        finish();
      },
      (err) => {
        process.stderr.write(`[stdio-bridge] ${err?.message ?? err}\n`);
        res.destroy();
      },
    );

    try {
      await writeFrame(encodeFrame(reqId, KIND_HEAD, Buffer.from(JSON.stringify({
        method: req.method || 'GET',
        path: req.url || '/',
        headers,
      }), 'utf8')));
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        for (let off = 0; off < buf.length; off += MAX_DATA) {
          await writeFrame(encodeFrame(reqId, KIND_DATA, buf.subarray(off, Math.min(off + MAX_DATA, buf.length))));
        }
      }
      await writeFrame(encodeFrame(reqId, KIND_END));
    } catch {
      // Child exited or closed stdin; response promise rejects cleanly.
    }
  });

  child.waitClose(300_000).then(
    (info) => process.exit(info.code ?? 1),
    () => process.exit(1),
  );

  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => {
      server.close();
      try { child.child.stdin.end(); } catch {}
    });
  }
  process.on('exit', () => {
    try { child.kill('SIGKILL'); } catch {}
  });

  await child.waitReady();
  await child.request(nextId++, { method: 'HEAD', path: '/', headers: { host: 'localhost' } });
  server.listen(0, '127.0.0.1', () => {
    const addr = server.address();
    console.log(`App ready at http://127.0.0.1:${addr.port}/`);
  });
}
