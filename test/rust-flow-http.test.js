import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const CLI_ENTRY = path.resolve(import.meta.dir, '../src/fnet-cli/index.js');
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-http-target-');
const SHARED_CARGO_TARGET = CARGO_TARGET.dir;
const TMP_DIRS = CARGO_TARGET.owned ? [SHARED_CARGO_TARGET] : [];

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

  const env = { ...process.env, CARGO_TARGET_DIR: SHARED_CARGO_TARGET };
  const gen = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file', ...extraArgs], {
    cwd: dir,
    encoding: 'utf8',
    env,
    timeout: 60_000,
  });
  if (gen.status !== 0) {
    throw new Error(`rust fnet build --mode file failed (${name}):\n${gen.stdout}\n${gen.stderr}`);
  }

  const cargo = spawnSync('cargo', ['build', '--message-format=json', '--bin', name], {
    cwd: path.join(dir, '.workspace'),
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

  const build = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'build', ...extraArgs], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (build.status !== 0) {
    throw new Error(`bun fnet build failed (${name}):\n${build.stdout}\n${build.stderr}`);
  }
  return { dir, entry: path.join(dir, '.workspace', 'dist', 'cli', 'esm', 'index.js') };
}

function runFlow(rt, built, args = []) {
  const cmd = rt === 'rust' ? built.binPath : 'bun';
  const argv = rt === 'rust' ? args : [built.entry, ...args];
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, argv, { cwd: built.dir, stdio: ['ignore', 'pipe', 'pipe'] });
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
  });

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

    const cargoToml = fs.readFileSync(path.join(dir, '.workspace', 'Cargo.toml'), 'utf8');
    const flowCore = fs.readFileSync(path.join(dir, '.workspace', 'src', 'flow_core.rs'), 'utf8');
    const fnetYml = fs.readFileSync(path.join(dir, '.workspace', 'fnet.yml'), 'utf8');

    expect(cargoToml).not.toContain('reqwest');
    expect(flowCore).not.toContain('http_client');
    expect(fnetYml).not.toContain('flowNeedsHttp');
    expect(fs.existsSync(path.join(dir, '.workspace', 'src', 'http_client.rs'))).toBe(false);
  }, 60_000);

  test('Bun and Rust http: twins match on GET/POST, params, headers, response parsing, non-2xx, timeout, m:: hooks, and BPMN', async () => {
    const { server, baseUrl } = await startFixtureServer();
    try {
      const flowsYaml = `main:
  params:
    - err404: false
    - timeout_mode: false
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
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }, 240_000);
});
