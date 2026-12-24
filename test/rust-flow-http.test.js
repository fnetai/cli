import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

// Removing a Cargo target folder on a Windows runner can take longer than a hook's default
// time; a cleanup that is cut short fails a test that passed (seen on #488).
const CLEANUP_TIMEOUT_MS = 180_000;

const IS_WIN = process.platform === 'win32';
const CLI_ENTRY = path.resolve(import.meta.dir, '../src/fnet-cli/index.js');
const CLI_VERSION = JSON.parse(fs.readFileSync(path.resolve(import.meta.dir, '../package.json'), 'utf8')).version;
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-http-target-');
const SHARED_CARGO_TARGET = CARGO_TARGET.dir;
const TMP_DIRS = CARGO_TARGET.owned ? [SHARED_CARGO_TARGET] : [];

function makeChildEnv(extra = {}) {
  const baseEnv = { ...process.env };
  const existingPath = baseEnv.PATH || baseEnv.Path || '';
  if (IS_WIN) delete baseEnv.Path;
  const bunBinDir = path.dirname(process.execPath);
  return {
    ...baseEnv,
    FNET_CLI_VERSION: CLI_VERSION,
    PATH: [bunBinDir, existingPath].filter(Boolean).join(path.delimiter),
    ...extra,
  };
}

function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

function buildRustFlow(name, flowsYaml, { extraArgs = [] } = {}) {
  const dir = makeTempDir(`fnet-http-rs-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  runtime:\n    type: rust\n    profile: debug\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');

  const env = makeChildEnv({ CARGO_TARGET_DIR: SHARED_CARGO_TARGET });
  const gen = spawnSync(process.execPath, [CLI_ENTRY, 'build', '--mode', 'file', ...extraArgs], {
    cwd: dir,
    encoding: 'utf8',
    env,
    timeout: 60_000,
  });
  if (gen.status !== 0) {
    throw new Error(`rust fnet build --mode file failed (${name}):\n${gen.stdout}\n${gen.stderr}`);
  }

  const cargo = spawnSync('cargo', ['build', '--message-format=json', '--bin', name], {
    cwd: path.join(dir, '.workspace', 'rust'),
    encoding: 'utf8',
    env,
    timeout: 240_000,
  });
  if (cargo.status !== 0) {
    throw new Error(`cargo build failed (${name}):\n${cargo.stdout}\n${cargo.stderr}`);
  }

  const warnings = [];
  for (const line of (cargo.stdout || '').split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.reason === 'compiler-message' && msg.message?.level === 'warning') {
        warnings.push(msg.message.rendered || msg.message.message);
      }
    } catch {}
  }
  expect(warnings).toEqual([]);

  const ext = process.platform === 'win32' ? '.exe' : '';
  return { dir, binPath: path.join(SHARED_CARGO_TARGET, 'debug', `${name}${ext}`) };
}

function buildBunFlow(name, flowsYaml, { extraArgs = [] } = {}) {
  const dir = makeTempDir(`fnet-http-bun-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  runtime:\n    type: bun\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');

  const build = spawnSync(process.execPath, [CLI_ENTRY, 'build', '--mode', 'build', ...extraArgs], {
    cwd: dir,
    encoding: 'utf8',
    env: makeChildEnv(),
    timeout: 120_000,
  });
  if (build.status !== 0) {
    throw new Error(`bun fnet build failed (${name}):\n${build.stdout}\n${build.stderr}`);
  }
  return { dir, entry: path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js') };
}

function runFlow(rt, built, args = [], { stdinText = null } = {}) {
  const cmd = rt === 'rust' ? built.binPath : process.execPath;
  const argv = rt === 'rust' ? args : [built.entry, ...args];
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, argv, {
      cwd: built.dir,
      env: makeChildEnv(),
      stdio: [stdinText !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    const out = [];
    const err = [];
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`runFlow(${rt}) timed out after 30000ms`));
    }, 30_000);
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      resolve({
        status,
        signal,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    });
    if (stdinText !== null) {
      child.stdin.on('error', () => {});
      child.stdin.end(stdinText);
    }
  });
}

function getClosedPortUrl() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(`http://127.0.0.1:${addr.port}`));
    });
    srv.on('error', reject);
  });
}

function startFixtureServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const urlObj = new URL(req.url, 'http://127.0.0.1');
        if (urlObj.pathname === '/json') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            method: req.method,
            path: urlObj.pathname,
            query: urlObj.search,
            header: req.headers['x-test'] || null,
            contentType: req.headers['content-type'] || null,
            body: rawBody,
          }));
          return;
        }
        if (urlObj.pathname === '/text') {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('plain-hello');
          return;
        }
        if (urlObj.pathname === '/noct-json') {
          res.writeHead(200, {});
          res.end('{"sniffed":true}');
          return;
        }
        if (urlObj.pathname === '/noct-text') {
          res.writeHead(200, {});
          res.end('not-json-body');
          return;
        }
        if (urlObj.pathname === '/ua') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            userAgent: req.headers['user-agent'] || null,
            referer: req.headers['referer'] || null,
          }));
          return;
        }
        if (urlObj.pathname === '/hop1') {
          res.writeHead(302, 'Found', { location: '/ua' });
          res.end();
          return;
        }
        if (urlObj.pathname === '/err-404') {
          res.writeHead(404, 'Not Found', { 'content-type': 'text/plain' });
          res.end('missing');
          return;
        }
        if (urlObj.pathname === '/slow') {
          setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200, { 'content-type': 'text/plain' });
              res.end('too-late');
            }
          }, 800);
          return;
        }
        res.writeHead(500, 'Internal Server Error');
        res.end('boom');
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe('Rust flow http: step parity & gating (#460 Step 1)', () => {
  afterAll(() => {
    for (const d of TMP_DIRS) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
    }
  }, CLEANUP_TIMEOUT_MS);

  test('non-HTTP Rust flows omit reqwest, http_client.rs, and flowNeedsHttp', () => {
    const dir = makeTempDir('fnet-no-http-');
    fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'fnet.yml'),
      `name: no-http\nfeatures:\n  runtime:\n    type: rust\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'fnet', 'flows.yaml'),
      `main:\n  steps:\n    - done:\n        return: "ok"\n`,
      'utf8'
    );
    const gen = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(gen.status).toBe(0);

    const cargoToml = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'Cargo.toml'), 'utf8');
    const flowCore = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'src', 'flow_core.rs'), 'utf8');
    const fnetYml = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'fnet.yml'), 'utf8');

    expect(cargoToml).not.toContain('reqwest');
    expect(flowCore).not.toContain('http_client');
    expect(fnetYml).not.toContain('flowNeedsHttp');
    expect(fs.existsSync(path.join(dir, '.workspace', 'rust', 'src', 'http_client.rs'))).toBe(false);
  }, 60_000);

  test('Bun and Rust http: twins match on GET/POST, params, headers, response parsing, non-2xx, timeout, m:: hooks, and BPMN', async () => {
    const { server, baseUrl } = await startFixtureServer();
    try {
      const flowsYaml = `main:
  params:
    - err404: false
    - timeout_mode: false
    - ua_mode: false
    - custom_ua_mode: false
    - single_url: ""
    - json_url: ""
    - text_url: ""
    - noct_json_url: ""
    - noct_text_url: ""
    - err_url: ""
    - slow_url: ""
  steps:
    - check_err404:
        if::v::err404:
          http: v::err_url
          result: bad_res
          return: v::bad_res
    - check_ua:
        if::v::ua_mode:
          http: v::single_url
          result: ua_res
          return: v::ua_res
    - check_custom_ua:
        if::v::custom_ua_mode:
          http:
            url: v::single_url
            headers:
              User-Agent: "custom-agent/1.0"
          result: custom_ua_res
          return: v::custom_ua_res
    - check_timeout:
        if::v::timeout_mode:
          http:
            url: v::slow_url
            timeout: 120
          result: slow_res
          return: v::slow_res
    - prep:
        modules:
          make_headers:
            export: true
            return:
              x-test: "from-hook"
          make_body:
            export: true
            return:
              ok: true
              n: 42
        assign:
          - ready: true
    - get_json:
        http:
          url: v::json_url
          method: GET
          params:
            q: "hello world"
            page: 2
          headers:
            x-test: "direct"
        result: r_get
    - post_hook:
        http:
          url: v::json_url
          method: POST
          headers: m::make_headers
          body: m::make_body
        result: r_post
    - get_text:
        http: v::text_url
        result: r_text
    - get_noct_json:
        http: v::noct_json_url
        result: r_noct_json
    - get_noct_text:
        http: v::noct_text_url
        result: r_noct_text
    - catch_404:
        try:
          steps:
            - bad:
                http: v::err_url
        except:
          assign:
            - caught_404: true
    - catch_timeout:
        try:
          steps:
            - slow:
                http:
                  url: v::slow_url
                  timeout: 120
        except:
          assign:
            - caught_timeout: true
    - done:
        return:
          get: v::r_get
          post: v::r_post
          text: v::r_text
          noct_json: v::r_noct_json
          noct_text: v::r_noct_text
          caught_404: v::caught_404
          caught_timeout: v::caught_timeout
`;

      const bb = buildBunFlow('http-twin', flowsYaml, { extraArgs: ['--bpmn'] });
      const rb = buildRustFlow('http-twin', flowsYaml, { extraArgs: ['--bpmn'] });

      // BPMN golden rule: identical BPMN diagram on Bun and Rust for an http: flow
      const bunBpmn = fs.readFileSync(path.join(bb.dir, 'fnet', 'flows.bpmn'), 'utf8');
      const rustBpmn = fs.readFileSync(path.join(rb.dir, 'fnet', 'flows.bpmn'), 'utf8');
      expect(rustBpmn).toBe(bunBpmn);

      const baseArgs = [
        '--json_url', `${baseUrl}/json`,
        '--text_url', `${baseUrl}/text`,
        '--noct_json_url', `${baseUrl}/noct-json`,
        '--noct_text_url', `${baseUrl}/noct-text`,
        '--err_url', `${baseUrl}/err-404`,
        '--slow_url', `${baseUrl}/slow`,
        '--stdout-format', 'json',
      ];
      const bRun = await runFlow('bun', bb, baseArgs);
      const rRun = await runFlow('rust', rb, baseArgs);

      if (bRun.status !== 0) {
        throw new Error(`bun run failed (status=${bRun.status}):\nstdout:\n${bRun.stdout}\nstderr:\n${bRun.stderr}`);
      }
      if (rRun.status !== 0) {
        throw new Error(`rust run failed (status=${rRun.status}):\nstdout:\n${rRun.stdout}\nstderr:\n${rRun.stderr}`);
      }
      expect(rRun.stdout).toBe(bRun.stdout);

      const parsed = JSON.parse(rRun.stdout);
      expect(parsed.get.method).toBe('GET');
      expect(parsed.get.query).toBe('?q=hello+world&page=2');
      expect(parsed.get.header).toBe('direct');
      expect(parsed.post.method).toBe('POST');
      expect(parsed.post.header).toBe('from-hook');
      expect(parsed.post.contentType).toBe('application/json');
      expect(JSON.parse(parsed.post.body)).toEqual({ ok: true, n: 42 });
      expect(parsed.text).toBe('plain-hello');
      expect(parsed.noct_json).toEqual({ sniffed: true });
      expect(parsed.noct_text).toBe('not-json-body');
      expect(parsed.caught_404).toBe(true);
      expect(parsed.caught_timeout).toBe(true);

      // Uncaught non-2xx error parity (exit code + exact stderr message)
      const b404 = await runFlow('bun', bb, ['--err404', 'true', ...baseArgs]);
      const r404 = await runFlow('rust', rb, ['--err404', 'true', ...baseArgs]);
      expect(b404.status).toBe(1);
      expect(r404.status).toBe(1);
      expect(r404.stderr).toBe(b404.stderr);
      expect(r404.stderr).toBe('HTTP 404: Not Found\n');

      // Uncaught timeout error parity (exit code + exact stderr message)
      const bTo = await runFlow('bun', bb, ['--timeout_mode', 'true', ...baseArgs]);
      const rTo = await runFlow('rust', rb, ['--timeout_mode', 'true', ...baseArgs]);
      expect(bTo.status).toBe(1);
      expect(rTo.status).toBe(1);
      expect(rTo.stderr).toBe(bTo.stderr);
      expect(rTo.stderr).toBe(`HTTP request timeout after 120ms: ${baseUrl}/slow\n`);

      // User-Agent default on Rust (`flownet/<cli version> (rust)`) and custom override parity
      const rUa = await runFlow('rust', rb, ['--ua_mode', 'true', '--single_url', `${baseUrl}/ua`, '--stdout-format', 'json']);
      expect(rUa.status).toBe(0);
      expect(JSON.parse(rUa.stdout).userAgent).toBe(`flownet/${CLI_VERSION} (rust)`);

      const bCustomUa = await runFlow('bun', bb, ['--custom_ua_mode', 'true', '--single_url', `${baseUrl}/ua`, '--stdout-format', 'json']);
      const rCustomUa = await runFlow('rust', rb, ['--custom_ua_mode', 'true', '--single_url', `${baseUrl}/ua`, '--stdout-format', 'json']);
      expect(bCustomUa.status).toBe(0);
      expect(rCustomUa.status).toBe(0);
      expect(rCustomUa.stdout).toBe(bCustomUa.stdout);
      expect(JSON.parse(rCustomUa.stdout).userAgent).toBe('custom-agent/1.0');

      // Redirect sends no Referer header (never leaks query secrets across redirects)
      const rHop = await runFlow('rust', rb, ['--ua_mode', 'true', '--single_url', `${baseUrl}/hop1?token=TOPSECRET42`, '--stdout-format', 'json']);
      expect(rHop.status).toBe(0);
      expect(JSON.parse(rHop.stdout).referer).toBe(null);

      // call/1 error facts: connection refused carries name TypeError + code ECONNREFUSED + full cause chain
      const closedUrl = await getClosedPortUrl();
      const refusedInput = JSON.stringify({ ua_mode: true, single_url: `${closedUrl}/x` });
      const bRefused = await runFlow('bun', bb, ['--cli-mode', 'call'], { stdinText: refusedInput });
      const rRefused = await runFlow('rust', rb, ['--cli-mode', 'call'], { stdinText: refusedInput });
      expect(bRefused.status).toBe(1);
      expect(rRefused.status).toBe(1);
      const bRefObj = JSON.parse(bRefused.stdout);
      const rRefObj = JSON.parse(rRefused.stdout);
      expect(bRefObj.error.name).toBe('TypeError');
      expect(rRefObj.error.name).toBe('TypeError');
      expect(bRefObj.error.code).toBe('ECONNREFUSED');
      expect(rRefObj.error.code).toBe('ECONNREFUSED');
      expect(rRefObj.error.message).toContain('tcp connect error');

      // call/1 error facts: invalid URL carries name TypeError + code ERR_INVALID_URL (#463)
      const badUrlInput = JSON.stringify({ ua_mode: true, single_url: 'not-a-url' });
      const bBadUrl = await runFlow('bun', bb, ['--cli-mode', 'call'], { stdinText: badUrlInput });
      const rBadUrl = await runFlow('rust', rb, ['--cli-mode', 'call'], { stdinText: badUrlInput });
      expect(bBadUrl.status).toBe(1);
      expect(rBadUrl.status).toBe(1);
      const bBadObj = JSON.parse(bBadUrl.stdout);
      const rBadObj = JSON.parse(rBadUrl.stdout);
      expect(bBadObj.error.name).toBe('TypeError');
      expect(rBadObj.error.name).toBe('TypeError');
      expect(bBadObj.error.code).toBe('ERR_INVALID_URL');
      expect(rBadObj.error.code).toBe('ERR_INVALID_URL');

      // call/1 error facts: self-signed TLS (openssl req -x509) carries name TypeError + code DEPTH_ZERO_SELF_SIGNED_CERT (#463)
      const certDir = makeTempDir('fnet-http-tls-');
      const keyPath = path.join(certDir, 'key.pem');
      const certPath = path.join(certDir, 'cert.pem');
      const sslGen = spawnSync(
        'openssl',
        ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', keyPath, '-out', certPath, '-days', '1', '-nodes', '-subj', '/CN=127.0.0.1'],
        { encoding: 'utf8', timeout: 15_000 }
      );
      if (sslGen.status === 0 && fs.existsSync(keyPath) && fs.existsSync(certPath)) {
        const tlsSrv = https.createServer(
          { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) },
          (_req, res) => { res.writeHead(200); res.end('ok'); }
        );
        await new Promise((resolve, reject) => {
          tlsSrv.on('error', reject);
          tlsSrv.listen(0, '127.0.0.1', resolve);
        });
        try {
          const tlsUrl = `https://127.0.0.1:${tlsSrv.address().port}/`;
          const tlsInput = JSON.stringify({ ua_mode: true, single_url: tlsUrl });
          const bTls = await runFlow('bun', bb, ['--cli-mode', 'call'], { stdinText: tlsInput });
          const rTls = await runFlow('rust', rb, ['--cli-mode', 'call'], { stdinText: tlsInput });
          expect(bTls.status).toBe(1);
          expect(rTls.status).toBe(1);
          const bTlsObj = JSON.parse(bTls.stdout);
          const rTlsObj = JSON.parse(rTls.stdout);
          expect(bTlsObj.error.name).toBe('TypeError');
          expect(rTlsObj.error.name).toBe('TypeError');
          expect(bTlsObj.error.code).toBe('DEPTH_ZERO_SELF_SIGNED_CERT');
          expect(rTlsObj.error.code).toBe('DEPTH_ZERO_SELF_SIGNED_CERT');
        } finally {
          await new Promise((resolve) => tlsSrv.close(resolve));
        }
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }, 240_000);
});
