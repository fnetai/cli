#!/usr/bin/env bun
/**
 * Truth-enforcing runner for `matrix/runtime-features.yml` (fnetai/cli#253).
 *
 * Every feature has ONE behavioral probe parameterised by runtime: `PROBES[probeId](rt, { level })`.
 * The same behavioural assertion decides `yes` for Bun and `no` for Rust/Python so that:
 *   - `yes` / `partial` -> probe MUST pass.
 *   - `no`              -> probe MUST fail (flips automatically the instant a feature really works!).
 *   - `n/a`             -> skipped (must have a non-empty `note`).
 *
 * Offline/frozen `node (deprecated)` cells (and structural artifact checks) run with `level: 'file'`.
 *
 * Usage:
 *   bun scripts/matrix/run.mjs
 *   bun scripts/matrix/run.mjs --runtime bun,rust
 *   bun scripts/matrix/run.mjs --feature cli-mode-http
 *   bun scripts/matrix/run.mjs --list
 *   bun scripts/matrix/run.mjs --markdown-summary
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';

const CLI_ROOT = path.resolve(import.meta.dir, '..', '..');
const CLI_BIN = path.join(CLI_ROOT, 'bin');
const FNODE_REF = path.join(CLI_ROOT, 'fnode-reference');
const MATRIX_PATH = path.join(CLI_ROOT, 'matrix', 'runtime-features.yml');

const BASE_ENV = {
  ...process.env,
  PATH: `${CLI_BIN}:${process.env.PATH}`,
  NO_COLOR: '1',
};

const TAGS = {
  bun:    { base: 'bun-01',    core: 'mx-bun-core',  mcp: 'mx-bun-mcp',  ws: 'mx-bun-ws',   secrets: 'mx-bun-secrets',  async: 'bun-01',      buildArgs: [] },
  rust:   { base: 'rust-01',   core: 'mx-rust-core', mcp: 'mx-rust-core', ws: 'mx-rust-core', secrets: 'mx-rust-secrets', async: 'rust-04',     buildArgs: ['--dev'] },
  python: { base: 'python-01', core: 'mx-py-core',   mcp: 'mx-py-core',  ws: 'mx-py-core',  secrets: 'mx-py-secrets',   async: 'mx-py-async', buildArgs: [] },
  node:   { base: 'mx-node-core', core: 'mx-node-core', mcp: 'mx-node-core', ws: 'mx-node-core', secrets: 'mx-node-secrets', async: 'mx-node-core', buildArgs: ['--mode', 'file'] },
};

function runCmd(cmd, args, { cwd = FNODE_REF, env = BASE_ENV, input, timeout = 120000 } = {}) {
  const res = spawnSync(cmd, args, { cwd, env, input, encoding: 'utf8', timeout });
  return {
    status: res.status ?? 1,
    stdout: (res.stdout || '').trim(),
    stderr: (res.stderr || '').trim(),
    error: res.error?.message || null,
  };
}

function runCmdAsync(cmd, args, { cwd = FNODE_REF, env = BASE_ENV, timeout = 120000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, timeout);
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ status: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

/**
 * Start a CLI server mode (http / webhook / websocket / a2a) and run `testFn(port)`.
 * Fails immediately if the child process exits early (e.g. `Unknown CLI mode`), so `no`
 * cells fail in milliseconds while real servers stay alive until `testFn` finishes and flips
 * them to PASS automatically.
 */
async function withCliServer(args, { env = BASE_ENV, probeUrl, testFn, timeoutMs = 6000 }) {
  const srv = spawn('fnode', ['cli', ...args], {
    cwd: FNODE_REF,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let exited = false;
  let exitCode = null;
  let stderr = '';
  let stdout = '';
  srv.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
  srv.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
  srv.once('exit', (code) => { exited = true; exitCode = code; });

  try {
    const deadline = Date.now() + timeoutMs;
    if (probeUrl) {
      let ready = false;
      while (Date.now() < deadline) {
        if (exited) {
          throw new Error(`server exited early (${exitCode}): ${(stderr || stdout).trim().slice(0, 160)}`);
        }
        try {
          await fetch(probeUrl);
          ready = true;
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 80));
        }
      }
      assert(ready, `server did not listen at ${probeUrl} within ${timeoutMs}ms`);
    }
    await testFn(() => ({ exited, exitCode, stdout, stderr }));
  } finally {
    if (!exited) {
      srv.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 100));
      if (!exited) srv.kill('SIGKILL');
    }
  }
}

let activeTagKey = null;
let nextPort = 19730;
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-matrix-'));
const FAKE_HOME = path.join(SCRATCH, 'home');
fs.mkdirSync(FAKE_HOME, { recursive: true });

function allocPort() {
  return nextPort++;
}

function wsPath(...parts) {
  return path.join(FNODE_REF, '.workspace', ...parts);
}

function ensureBuilt(tag, extraArgs = []) {
  const key = `${tag}:${extraArgs.join(' ')}`;
  if (activeTagKey === key) return;
  const r = runCmd('fnode', ['build', '--ftag', tag, ...extraArgs]);
  assert(r.status === 0, `fnode build --ftag ${tag} ${extraArgs.join(' ')} failed (${r.status}): ${r.stderr || r.stdout}`);
  activeTagKey = key;
}

function ensureRuntimeBuilt(rt, kind = 'core', extraArgs = null) {
  const cfg = TAGS[rt];
  const tag = cfg[kind];
  const args = extraArgs ?? cfg.buildArgs;
  ensureBuilt(tag, args);
}

function invalidateActive() {
  activeTagKey = null;
}

function readNodeCli() {
  ensureRuntimeBuilt('node', 'core', ['--mode', 'file']);
  return fs.readFileSync(wsPath('src', 'cli', 'index.js'), 'utf8');
}

function parseJsonRpcResponses(stdout) {
  return stdout
    .split('\n')
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((m) => m && m.jsonrpc === '2.0');
}

/**
 * Shared per-feature probes parameterised by runtime: `PROBES[id](rt, { level })`.
 * Every live (`level: 'run'`) check executes the EXACT SAME behavioural assertion across
 * Bun, Rust, and Python so `no` cells flip automatically when real support lands.
 */
export const PROBES = {
  // === Core & Build ===
  'fnode-create': async (rt) => {
    const expectedSrc = rt === 'rust' ? 'index.rs' : rt === 'python' ? 'index.py' : 'index.js';
    const dir = path.join(SCRATCH, `create-${rt}-${Date.now()}`);
    fs.mkdirSync(dir, { recursive: true });
    const r = runCmd('fnode', ['create', '--name', `demo-${rt}`, '--runtime', rt, '--no-build', '--no-git'], { cwd: dir, input: '' });
    assert(r.status === 0, `fnode create exited ${r.status}: ${r.stderr || r.stdout}`);
    const proj = path.join(dir, `demo-${rt}`);
    assert(fs.existsSync(path.join(proj, 'fnode.yml')), 'fnode.yml not created');
    const rb = runCmd('fnode', ['build', '--mode', 'file'], { cwd: proj });
    assert(rb.status === 0, `fnode build --mode file exited ${rb.status}: ${rb.stderr || rb.stdout}`);
    assert(fs.existsSync(path.join(proj, 'src', expectedSrc)), `src/${expectedSrc} not scaffolded`);
  },

  'build-mode-file': async (rt) => {
    invalidateActive();
    const r = runCmd('fnode', ['build', '--ftag', TAGS[rt].base, '--mode', 'file']);
    assert(r.status === 0, r.stderr || r.stdout);
    if (rt === 'bun') {
      assert(fs.existsSync(wsPath('build.js')) && fs.existsSync(wsPath('package.json')), 'missing Bun build files');
    } else if (rt === 'rust') {
      assert(fs.existsSync(wsPath('Cargo.toml')) && fs.existsSync(wsPath('src', 'lib.rs')) && fs.existsSync(wsPath('src', 'bin', 'cli.rs')), 'missing Rust build files');
    } else if (rt === 'python') {
      assert(fs.existsSync(wsPath('src', 'cli', 'index.py')) && fs.existsSync(wsPath('fnode.yml')) && fs.existsSync(wsPath('src', 'default')), 'missing Python build files');
    } else {
      assert(fs.existsSync(wsPath('rollup.config.mjs')) && fs.existsSync(wsPath('package.json')), 'missing Node Rollup files');
    }
  },

  'build-dev': async (rt, { level }) => {
    if (level === 'file') return PROBES['build-mode-file'](rt, { level });
    ensureRuntimeBuilt(rt, 'core');
    if (rt === 'bun') assert(fs.existsSync(wsPath('dist', 'cli', 'esm', 'index.js')), 'missing dist/cli/esm/index.js');
    else if (rt === 'rust') assert(fs.existsSync(wsPath('.bin', 'fnode-reference')), 'missing .bin/fnode-reference');
    else if (rt === 'python') assert(fs.existsSync(wsPath('.conda', 'bin', 'python')) || fs.existsSync(wsPath('.conda', 'python.exe')), 'missing .conda python');
  },

  'custom-entry': async (rt, { level }) => {
    if (level === 'file') {
      ensureRuntimeBuilt(rt, 'core', ['--mode', 'file']);
      const src = fs.readFileSync(wsPath('src', 'default', 'index.js'), 'utf8');
      assert(src.includes('matrix.js'), 'custom entry not wired');
      return;
    }
    ensureRuntimeBuilt(rt, 'core');
    const r = runCmd('fnode', ['cli', '--name', 'Ada']);
    assert(r.status === 0 && r.stdout.includes('Ada') && r.stdout.includes(rt), r.stderr || r.stdout);
  },

  'async-core': async (rt, { level }) => {
    if (level === 'file') {
      assert(readNodeCli().includes('await '), 'generated node CLI does not await Core');
      return;
    }
    ensureRuntimeBuilt(rt, 'async');
    const r = runCmd('fnode', ['cli', '--name', 'Ada', '--stdout-format', 'json']);
    assert(r.status === 0, r.stderr || r.stdout);
    assert(!r.stdout.includes('<coroutine object'), `unawaited coroutine: ${r.stdout}`);
    assert(r.stdout.includes('Ada'), `expected awaited output with Ada, got: ${r.stdout}`);
  },

  'error-exit-message': async (rt, { level }) => {
    if (level === 'file') {
      assert(readNodeCli().includes('process.exit(1)'), 'generated node CLI missing exit(1)');
      return;
    }
    ensureRuntimeBuilt(rt, 'core');
    const r = runCmd('fnode', ['cli', '--name', 'Ada', '--fail', 'true']);
    assert(r.status !== 0 && `${r.stderr}\n${r.stdout}`.includes('The counter has no matcha'), `expected non-zero exit with message, got status=${r.status}`);
  },

  'structured-error-format': async (rt, { level }) => {
    if (level === 'file') {
      assert(readNodeCli().includes('error.message') || readNodeCli().includes('console.error'), 'generated node CLI missing error formatting');
      return;
    }
    ensureRuntimeBuilt(rt, 'core');
    const r = runCmd('fnode', ['cli', '--name', 'Ada', '--fail', 'true']);
    assert(r.status !== 0 && `${r.stderr}\n${r.stdout}`.includes('The counter has no matcha'), `expected error exit, got status=${r.status}`);
    assert(!r.stderr.includes('Traceback (most recent call last)'), `raw Python traceback leaked: ${r.stderr.slice(0, 120)}`);
  },

  'readme-generation': async (rt) => {
    ensureRuntimeBuilt(rt, 'core');
    const first = fs.readFileSync(wsPath('README.md'), 'utf8').split('\n')[0].trim();
    assert(first === '# fnode-reference', `expected '# fnode-reference', got ${JSON.stringify(first)}`);
  },

  // === Schema, Validation & Output ===
  'input-schema-flags': async (rt, { level }) => {
    if (level === 'file') {
      ensureRuntimeBuilt(rt, 'core', ['--mode', 'file']);
      assert(fs.existsSync(wsPath('src', 'default', 'input.args.js')), 'missing input.args.js');
      return;
    }
    ensureRuntimeBuilt(rt, 'core');
    const r = runCmd('fnode', ['cli', '--name', '007', '--count', '3', '--flag', '--stdout-format', 'json']);
    assert(r.status === 0, r.stderr || r.stdout);
    const o = JSON.parse(r.stdout);
    assert(o.name === '007' && o.count === 3 && o.flag === true, `expected typed {name:"007", count:3, flag:true}, got: ${r.stdout}`);
  },

  'input-schema-validation': async (rt, { level }) => {
    if (level === 'file') {
      ensureRuntimeBuilt(rt, 'core', ['--mode', 'file']);
      assert(fs.existsSync(wsPath('src', 'default', 'validate_input.js')), 'missing validate_input.js');
      return;
    }
    ensureRuntimeBuilt(rt, 'core');
    const rMissing = runCmd('fnode', ['cli', '--count', '2']);
    const rMin = runCmd('fnode', ['cli', '--name', 'Ada', '--count', '0', '--stdout-format', 'json']);
    const rRefFormatBad = runCmd('fnode', ['cli', '--name', 'Ada', '--email', 'not-an-email', '--stdout-format', 'json']);
    const rRefFormatOk = runCmd('fnode', ['cli', '--name', 'Ada', '--count', '2', '--email', 'ada@example.com', '--date', '2025-05-01', '--uri', 'https://example.com', '--stdout-format', 'json']);
    const rBadDate = runCmd('fnode', ['cli', '--name', 'Ada', '--date', 'not-a-date']);
    const rBadUri = runCmd('fnode', ['cli', '--name', 'Ada', '--uri', 'not-a-uri']);
    assert(rMissing.status !== 0 && rMin.status !== 0, `expected missing-required (${rMissing.status}) and minimum:1 (${rMin.status}) to fail`);
    assert(rRefFormatBad.status !== 0, `expected $ref + format:email violation to fail (got status=${rRefFormatBad.status})`);
    assert(rBadDate.status !== 0 && rBadUri.status !== 0, `expected invalid date (${rBadDate.status}) and uri (${rBadUri.status}) to fail`);
    const fmtErrs = `${rMin.stderr}\n${rMin.stdout}\n${rBadDate.stderr}\n${rBadUri.stderr}`;
    assert(!/TypeError|is not a function|is not an object/i.test(fmtErrs), `format validation crashed instead of reporting schema error: ${fmtErrs}`);
    assert(`${rMin.stderr}\n${rMin.stdout}`.includes('Validation Errors:'), `expected Validation Errors: shape on stderr/stdout`);
    assert(`${rBadDate.stderr}\n${rBadDate.stdout}`.includes('Validation Errors:') && `${rBadUri.stderr}\n${rBadUri.stdout}`.includes('Validation Errors:'), `expected Validation Errors: for invalid date/uri`);
    assert(rRefFormatOk.status === 0 && JSON.parse(rRefFormatOk.stdout).name === 'Ada', `expected valid $ref + format:email/date/uri input to succeed: ${rRefFormatOk.stderr || rRefFormatOk.stdout}`);
  },

  'output-schema': async (rt) => {
    ensureRuntimeBuilt(rt, 'core');
    if (rt === 'rust') {
      const src = fs.readFileSync(wsPath('src', 'lib.rs'), 'utf8') + fs.readFileSync(wsPath('src', 'bin', 'cli.rs'), 'utf8');
      assert(/output_schema|validate_output/i.test(src), 'output: schema absent from Rust lib.rs/cli.rs');
    } else if (rt === 'python') {
      const flownetPy = fs.existsSync(wsPath('src', '_flownet.py')) ? fs.readFileSync(wsPath('src', '_flownet.py'), 'utf8') : '';
      const src = flownetPy + fs.readFileSync(wsPath('src', 'cli', 'index.py'), 'utf8');
      assert(/output_schema|validate_output/i.test(src), 'output: schema absent from Python _flownet.py/index.py');
    } else {
      const cli = fs.readFileSync(wsPath('src', 'cli', 'index.js'), 'utf8');
      assert(cli.includes('output'), 'output schema absent from generated CLI');
    }
  },

  'stdout-format-json': async (rt, { level }) => {
    if (level === 'file') {
      assert(readNodeCli().includes('stdout-format'), 'missing --stdout-format in node CLI');
      return;
    }
    ensureRuntimeBuilt(rt, 'core');
    const r = runCmd('fnode', ['cli', '--name', 'Ada', '--stdout-format', 'json']);
    assert(r.status === 0 && JSON.parse(r.stdout).name === 'Ada', `stdout not valid JSON: ${r.stdout}`);
  },

  'json-input-flag': async (rt, { level }) => {
    if (level === 'file') {
      assert(readNodeCli().includes('--json'), 'no --json flag in node CLI');
      return;
    }
    ensureRuntimeBuilt(rt, 'core');
    const r = runCmd('fnode', ['cli', '--json', '{"name":"Grace","count":2,"user":{"id":1,"role":"ops"}}', '--user.id', '7', '--stdout-format', 'json']);
    assert(r.status === 0, r.stderr || r.stdout);
    const o = JSON.parse(r.stdout);
    assert(
      o.name === 'Grace' && o.count === 2 && o.user?.id === 7 && o.user?.role === 'ops',
      `--json deep-merge failed (expected user {id:7, role:"ops"}): ${r.stdout}`
    );
  },

  'cli-help-version': async (rt, { level }) => {
    if (level === 'file') {
      ensureRuntimeBuilt(rt, 'core', ['--mode', 'file']);
      const argsJs = fs.readFileSync(wsPath('src', 'default', 'input.args.js'), 'utf8');
      assert(argsJs.includes('@fnet/args') && readNodeCli().includes('input.args.js'), 'missing @fnet/args wiring');
      return;
    }
    ensureRuntimeBuilt(rt, 'core');
    const rh = runCmd('fnode', ['cli', '--help']);
    const rv = runCmd('fnode', ['cli', '--version']);
    assert(rh.status === 0 && rv.status === 0, `help=${rh.status}, ver=${rv.status}`);
    assert(/\d+\.\d+\.\d+/.test(rv.stdout) && !rv.stdout.includes('runtime'), `--version did not print version cleanly: ${rv.stdout}`);
  },

  'cli-help-from-schema': async (rt, { level }) => {
    if (level === 'file') {
      ensureRuntimeBuilt(rt, 'core', ['--mode', 'file']);
      const argsJs = fs.readFileSync(wsPath('src', 'default', 'input.args.js'), 'utf8');
      assert(argsJs.includes('@fnet/args') && argsJs.includes('inputSchema'), 'missing schema help wiring in node CLI');
      return;
    }
    ensureRuntimeBuilt(rt, 'core');
    const rh = runCmd('fnode', ['cli', '--help']);
    assert(rh.status === 0, `help failed: ${rh.stderr || rh.stdout}`);
    const out = rh.stdout.replace(/\x1b\[[0-9;]*m/g, '');
    assert(out.includes('Caller name') && out.includes('Item count'), `help missing descriptions: ${out}`);
    assert(out.includes('required') && out.includes('user') && out.includes('admin'), `help missing required/enum: ${out}`);
    assert(out.includes('User id'), `help missing nested user.id description: ${out}`);
    if (rt === 'rust' || rt === 'python') {
      const countLine = out.split('\n').find((l) => l.includes('--count '));
      assert(countLine && countLine.includes('[default: 1]'), `expected [default: 1] on --count line, got: ${out}`);
      assert(out.includes('--user.id <integer>'), `expected dotted --user.id line: ${out}`);
      assert(out.includes('--email <string>') && out.includes('Contact email address'), `expected resolved $ref email description: ${out}`);
      assert(out.includes('[enum: "user", "admin"]'), `expected enum values on --role line: ${out}`);
    } else {
      assert(/default:\s*1/.test(out), `expected 'default: 1' in Bun YAML help: ${out}`);
      assert(out.includes('Contact email address'), `expected $defs Email description in Bun YAML help: ${out}`);
    }
  },

  // === CLI Modes & Protocols (identical behavioral assertions across runtimes!) ===
  'pipeline-lines': async (rt, { level }) => {
    if (level === 'file') {
      assert(readNodeCli().includes('pipeline-mode'), 'missing pipeline mode in node CLI');
      return;
    }
    ensureRuntimeBuilt(rt, 'core');
    const r = runCmd('fnode', ['cli', '--cli-mode', 'pipeline'], {
      input: '{"name":"Ada","count":1}\n{"name":"Bad","fail":true}\n{"name":"Grace","count":2}\n',
    });
    assert(r.status === 0, r.stderr || r.stdout);
    const parsed = r.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const names = parsed.map((o) => o.name).sort();
    assert(names.includes('Ada') && names.includes('Grace'), `expected Ada & Grace JSON lines after failed line, got: ${r.stdout}`);
    assert(r.stderr.includes('Error processing line:'), `expected per-line error reported on stderr, got: ${r.stderr}`);
  },

  'pipeline-full': async (rt, { level }) => {
    if (level === 'file') {
      assert(readNodeCli().includes('pipeline-mode'), 'missing --pipeline-mode full in node CLI');
      return;
    }
    ensureRuntimeBuilt(rt, 'core');
    const r = runCmd('fnode', ['cli', '--cli-mode', 'pipeline', '--pipeline-mode', 'full'], { input: '{\n  "name": "Full",\n  "count": 2\n}\n' });
    assert(r.status === 0 && JSON.parse(r.stdout).name === 'Full', `pipeline full failed: ${r.stderr || r.stdout}`);
  },

  'pipeline-text': async (rt, { level }) => {
    if (level === 'file') {
      assert(readNodeCli().includes('pipeline-format'), 'missing --pipeline-format text in node CLI');
      return;
    }
    ensureRuntimeBuilt(rt, 'core');
    const r = runCmd('fnode', ['cli', '--cli-mode', 'pipeline', '--pipeline-format', 'text'], { input: 'hello-text\n' });
    assert(r.status === 0 && r.stdout.includes('hello-text') && !r.stdout.includes("'cli-mode'"), `pipeline text failed: ${r.stderr || r.stdout}`);
  },

  'http': async (rt, { level }) => {
    if (level === 'file') {
      const cli = readNodeCli();
      assert(cli.includes('http') && cli.includes('cli-port'), 'missing HTTP mode in node CLI');
      return;
    }
    ensureRuntimeBuilt(rt, 'core');
    const port = allocPort();
    await withCliServer(['--cli-mode', 'http', '--cli-host', '127.0.0.1', '--cli-port', String(port)], {
      probeUrl: `http://127.0.0.1:${port}/fnode-reference`,
      testFn: async () => {
        const respOpt = await fetch(`http://127.0.0.1:${port}/fnode-reference`, { method: 'OPTIONS' });
        assert(respOpt.status === 200 && respOpt.headers.get('access-control-allow-origin') === '*', `OPTIONS ${respOpt.status}`);

        const respGet = await fetch(`http://127.0.0.1:${port}/wrong`, { method: 'GET' });
        assert(respGet.status === 405, `expected GET 405 before 404, got ${respGet.status}`);

        const resp404 = await fetch(`http://127.0.0.1:${port}/wrong`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'HttpAda' }),
        });
        assert(resp404.status === 404, `expected POST /wrong 404, got ${resp404.status}`);

        const resp = await fetch(`http://127.0.0.1:${port}/fnode-reference`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'HttpAda', count: 1 }),
        });
        const body = await resp.text();
        assert(resp.status === 200 && JSON.parse(body).name === 'HttpAda', `HTTP ${resp.status}: ${body}`);
        assert(resp.headers.get('access-control-allow-origin') === '*', 'missing CORS header on 200');

        const respErr = await fetch(`http://127.0.0.1:${port}/fnode-reference`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'HttpAda', fail: true }),
        });
        const errBody = await respErr.text();
        assert(respErr.status === 500 && JSON.parse(errBody).error?.includes('The counter has no matcha'), `HTTP err ${respErr.status}: ${errBody}`);

        const respBad = await fetch(`http://127.0.0.1:${port}/fnode-reference`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{not-json',
        });
        const badBody = await respBad.text();
        assert(respBad.status === 500 && typeof JSON.parse(badBody).error === 'string', `HTTP bad JSON ${respBad.status}: ${badBody}`);
      },
    });
  },

  'webhook': async (rt, { level }) => {
    if (level === 'file') {
      assert(readNodeCli().includes('x-hub-signature-256'), 'missing webhook signature check in node CLI');
      return;
    }
    ensureRuntimeBuilt(rt, 'core');
    const port = allocPort();
    const secret = 'matrix-secret';
    const sign = (buf) => 'sha256=' + crypto.createHmac('sha256', secret).update(buf).digest('hex');
    await withCliServer(['--cli-mode', 'webhook', '--cli-host', '127.0.0.1', '--cli-port', String(port)], {
      env: { ...BASE_ENV, WEBHOOK_SECRET: secret },
      probeUrl: `http://127.0.0.1:${port}/webhook`,
      testFn: async () => {
        const base = `http://127.0.0.1:${port}`;
        const rOpt = await fetch(`${base}/webhook`, { method: 'OPTIONS' });
        assert(
          rOpt.status === 200 &&
            rOpt.headers.get('access-control-allow-origin') === '*' &&
            (rOpt.headers.get('access-control-allow-headers') || '').includes('x-hub-signature-256'),
          `webhook OPTIONS ${rOpt.status}`
        );

        const rGet = await fetch(`${base}/wrong`, { method: 'GET' });
        assert(rGet.status === 405, `webhook GET expected 405, got ${rGet.status}`);

        const r404 = await fetch(`${base}/wrong`, { method: 'POST', body: '{}' });
        assert(r404.status === 404, `webhook POST /wrong expected 404, got ${r404.status}`);

        const payload = JSON.stringify({ name: 'HookAda', count: 1 });
        const rMissing = await fetch(`${base}/webhook`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: payload,
        });
        assert(rMissing.status === 401, `webhook missing sig expected 401, got ${rMissing.status}`);

        const rBadSig = await fetch(`${base}/webhook`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) },
          body: payload,
        });
        assert(rBadSig.status === 401, `webhook bad sig expected 401, got ${rBadSig.status}`);

        const badJson = '{not-json';
        const rBadJson = await fetch(`${base}/webhook`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(badJson) },
          body: badJson,
        });
        assert(rBadJson.status === 400, `webhook signed bad JSON expected 400, got ${rBadJson.status}`);

        const rOk = await fetch(`${base}/webhook`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(payload) },
          body: payload,
        });
        const body = await rOk.text();
        assert(rOk.status === 200 && JSON.parse(body).name === 'HookAda', `webhook ok=${rOk.status}: ${body}`);

        const errPayload = JSON.stringify({ name: 'HookAda', fail: true });
        const rErr = await fetch(`${base}/webhook`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(errPayload) },
          body: errPayload,
        });
        const errBody = await rErr.text();
        const errObj = JSON.parse(errBody);
        assert(
          rErr.status === 500 && errObj.type === 'processing_error' && errObj.error?.includes('The counter has no matcha'),
          `webhook err=${rErr.status}: ${errBody}`
        );
      },
    });

    // Security check: `--webhook-secret 0` must still enforce HMAC verification (not treated as falsy/disabled).
    const portZero = allocPort();
    const cleanEnv = { ...BASE_ENV };
    delete cleanEnv.WEBHOOK_SECRET;
    await withCliServer(['--cli-mode', 'webhook', '--cli-host', '127.0.0.1', '--cli-port', String(portZero), '--webhook-secret', '0'], {
      env: cleanEnv,
      probeUrl: `http://127.0.0.1:${portZero}/webhook`,
      testFn: async () => {
        const base = `http://127.0.0.1:${portZero}`;
        const payload = JSON.stringify({ name: 'ZeroSecret', count: 1 });
        const rUnsigned = await fetch(`${base}/webhook`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: payload,
        });
        assert(rUnsigned.status === 401, `webhook --webhook-secret 0 unsigned expected 401, got ${rUnsigned.status}`);
        const sig0 = 'sha256=' + crypto.createHmac('sha256', '0').update(payload).digest('hex');
        const rSigned = await fetch(`${base}/webhook`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig0 },
          body: payload,
        });
        const body = await rSigned.text();
        assert(rSigned.status === 200 && JSON.parse(body).name === 'ZeroSecret', `webhook --webhook-secret 0 signed=${rSigned.status}: ${body}`);
      },
    });
  },

  'websocket': async (rt, { level }) => {
    if (level === 'file') {
      assert(readNodeCli().includes('WebSocketServer'), 'missing WebSocketServer in node CLI');
      return;
    }
    ensureRuntimeBuilt(rt, 'ws');
    const port = allocPort();
    await withCliServer(['--cli-mode', 'websocket', '--cli-host', '127.0.0.1', '--cli-port', String(port)], {
      probeUrl: `http://127.0.0.1:${port}/`,
      testFn: async (getState) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/any-path`);
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('ws open timeout')), 4000);
          ws.onopen = () => { clearTimeout(timer); resolve(); };
          ws.onerror = () => { clearTimeout(timer); reject(new Error('ws open error')); };
        });

        const sendAndRecv = (payload) => new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`ws reply timeout for ${payload}`)), 4000);
          const onMsg = (ev) => { clearTimeout(timer); ws.removeEventListener('message', onMsg); resolve(String(ev.data)); };
          ws.addEventListener('message', onMsg);
          ws.send(payload);
        });

        // 1. JSON message
        const rJson = JSON.parse(await sendAndRecv(JSON.stringify({ name: 'WsAda', count: 1 })));
        assert(rJson.name === 'WsAda', `unexpected ws JSON reply: ${JSON.stringify(rJson)}`);

        // 2. Plain text message -> { data }
        const rText = JSON.parse(await sendAndRecv('hello-ws-text'));
        assert(rText.data === 'hello-ws-text', `unexpected ws plain-text reply: ${JSON.stringify(rText)}`);

        // 3. Core error -> processing_error JSON and socket stays open
        const rErr = JSON.parse(await sendAndRecv(JSON.stringify({ name: 'WsAda', fail: true })));
        assert(
          rErr.type === 'processing_error' && rErr.error?.includes('The counter has no matcha'),
          `unexpected ws error reply: ${JSON.stringify(rErr)}`
        );

        const rAfterErr = JSON.parse(await sendAndRecv(JSON.stringify({ name: 'StillOpen', count: 2 })));
        assert(rAfterErr.name === 'StillOpen', `socket did not stay open after error: ${JSON.stringify(rAfterErr)}`);

        // 4. Close and assert disconnect lifecycle log
        await new Promise((resolve) => {
          ws.onclose = () => resolve();
          ws.close();
          setTimeout(resolve, 1000);
        });
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline && !getState().stdout.includes('WebSocket client disconnected')) {
          await new Promise((r) => setTimeout(r, 40));
        }
        const logs = getState().stdout;
        assert(logs.includes('WebSocket client connected'), `missing connected log: ${logs}`);
        assert(logs.includes('WebSocket client disconnected'), `missing disconnected log: ${logs}`);
      },
    });
  },

  'mcp-tools': async (rt, { level, status }) => {
    if (level === 'file') {
      assert(readNodeCli().includes('@modelcontextprotocol/sdk'), 'missing MCP SDK v1 in node CLI');
      return;
    }
    ensureRuntimeBuilt(rt, 'mcp');
    const reqs = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'matrix', version: '1.0' } } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'fnode-reference', arguments: { name: 'McpAda' } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'fnode-reference', arguments: {} } }),
      JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'fnode-reference', arguments: { name: 'McpAda', fail: true } } }),
    ].join('\n') + '\n';
    const r = runCmd('fnode', ['cli', '--cli-mode', 'mcp'], { input: reqs, timeout: 15000 });
    assert(r.status === 0, r.stderr || r.stdout);
    const msgs = parseJsonRpcResponses(r.stdout);
    const tools = msgs.find((m) => m.id === 2)?.result?.tools || [];
    const callOk = msgs.find((m) => m.id === 3)?.result;
    const callInvalid = msgs.find((m) => m.id === 4)?.result;
    const callFail = msgs.find((m) => m.id === 5)?.result;
    assert(tools.some((t) => t.name === 'fnode-reference') && JSON.stringify(callOk || '').includes('McpAda'), `MCP tools/call failed: ${r.stdout.slice(0, 200)}`);
    assert(callInvalid?.isError === true, `MCP invalid input should return isError: ${JSON.stringify(callInvalid)}`);
    assert(callFail?.isError === true && JSON.stringify(callFail).includes('The counter has no matcha'), `MCP Core error should return isError: ${JSON.stringify(callFail)}`);
    if (rt === 'rust' || rt === 'python') {
      const facts = callFail?._meta?.['ai.flownet/error'];
      assert(facts?.name === 'item.unknown' && facts?.code === 'NOT_ON_MENU' && facts?.status === 404, `MCP ${rt} FlowError _meta mismatch: ${JSON.stringify(callFail)}`);
    }

    if (status === 'partial') return;

    // Streamable HTTP transport (`--mcp-transport http`): initialize -> tools/call -> DELETE -> 404
    const port = allocPort();
    const parseSse = (txt) => txt
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim())
      .filter(Boolean)
      .map((s) => JSON.parse(s));
    await withCliServer(['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '127.0.0.1', '--cli-port', String(port)], {
      probeUrl: `http://127.0.0.1:${port}/mcp`,
      testFn: async () => {
        const url = `http://127.0.0.1:${port}/mcp`;
        const initResp = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({
            jsonrpc: '2.0', id: 1, method: 'initialize',
            params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'matrix', version: '1.0' } },
          }),
        });
        const initText = await initResp.text();
        assert(initResp.status === 200, `MCP HTTP initialize failed (${initResp.status}): ${initText}`);
        const sid = initResp.headers.get('mcp-session-id');
        assert(sid, 'MCP HTTP initialize missing Mcp-Session-Id header');

        const notifResp = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': sid },
          body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        });
        assert(notifResp.status === 202, `MCP HTTP notifications/initialized expected 202, got ${notifResp.status}`);

        const callResp = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': sid },
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'fnode-reference', arguments: { name: 'McpHttpAda' } } }),
        });
        const callText = await callResp.text();
        assert(callResp.status === 200, `MCP HTTP tools/call failed (${callResp.status}): ${callText}`);
        const callMsgs = parseSse(callText);
        assert(JSON.stringify(callMsgs).includes('McpHttpAda'), `MCP HTTP tools/call reply missing McpHttpAda: ${callText}`);

        const delResp = await fetch(url, { method: 'DELETE', headers: { 'mcp-session-id': sid } });
        assert(delResp.status === 200 || delResp.status === 202, `MCP HTTP DELETE expected 200/202, got ${delResp.status}`);

        const afterDel = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': sid },
          body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
        });
        const afterDelBody = await afterDel.text();
        assert(afterDel.status === 404 && JSON.parse(afterDelBody).error?.code === -32001, `MCP HTTP post-DELETE expected 404 -32001, got ${afterDel.status}: ${afterDelBody}`);
      },
    });
  },

  'mcp-resources': async (rt, { level }) => {
    if (level === 'file') {
      assert(readNodeCli().includes('project-readme'), 'project resources not emitted on node runtime');
      return;
    }
    ensureRuntimeBuilt(rt, 'mcp');
    const reqs = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'matrix', version: '1.0' } } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'resources/list', params: {} }),
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'flownet://fnode-reference/readme' } }),
      JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'flownet://fnode-reference/input' } }),
    ].join('\n') + '\n';
    const r = runCmd('fnode', ['cli', '--cli-mode', 'mcp'], { input: reqs, timeout: 15000 });
    assert(r.status === 0, r.stderr || r.stdout);
    const msgs = parseJsonRpcResponses(r.stdout);
    const uris = (msgs.find((m) => m.id === 2)?.result?.resources || []).map((x) => x.uri);
    assert(uris.includes('flownet://fnode-reference/readme') && uris.includes('flownet://fnode-reference/input'), `missing project resources: ${JSON.stringify(uris)}`);
    const readmeContents = msgs.find((m) => m.id === 3)?.result?.contents || [];
    const inputContents = msgs.find((m) => m.id === 4)?.result?.contents || [];
    assert(readmeContents.length > 0 && readmeContents[0].mimeType === 'text/markdown' && typeof readmeContents[0].text === 'string' && readmeContents[0].text.length > 0, `readme resource read failed: ${JSON.stringify(readmeContents)}`);
    assert(inputContents.length > 0 && inputContents[0].mimeType === 'application/schema+json' && inputContents[0].text.includes('"name"'), `input resource read failed: ${JSON.stringify(inputContents)}`);
  },

  'a2a': async (rt, { level }) => {
    if (level === 'file') {
      assert(readNodeCli().includes('agent-card'), 'no A2A mode on node runtime');
      return;
    }
    ensureRuntimeBuilt(rt, 'core');
    const port = allocPort();
    await withCliServer(['--cli-mode', 'a2a', '--cli-host', '127.0.0.1', '--cli-port', String(port)], {
      probeUrl: `http://127.0.0.1:${port}/.well-known/agent-card.json`,
      testFn: async () => {
        const resp = await fetch(`http://127.0.0.1:${port}/.well-known/agent-card.json`);
        const body = await resp.text();
        assert(resp.status === 200 && JSON.parse(body).name, `A2A agent-card ${resp.status}: ${body}`);
      },
    });
  },

  // === Runtime Primitives & Types ===
  'secrets': async (rt, { level }) => {
    if (level === 'file') {
      invalidateActive();
      const r = runCmd('fnode', ['build', '--ftag', TAGS[rt].secrets, '--mode', 'file']);
      assert(r.status === 0, r.stderr || r.stdout);
      return;
    }
    ensureRuntimeBuilt(rt, 'secrets');

    const runSecretCli = (args, { cwd, env }) => {
      if (rt === 'bun') {
        return runCmd('bun', [wsPath('dist', 'cli', 'esm', 'index.js'), ...args], { cwd, env });
      }
      if (rt === 'rust') {
        return runCmd(wsPath('.bin', 'fnode-reference'), args, { cwd, env });
      }
      if (rt === 'python') {
        const pyBin = wsPath('.conda', process.platform === 'win32' ? 'python.exe' : path.join('bin', 'python'));
        return runCmd(pyBin, [wsPath('src', 'cli', 'index.py'), ...args], {
          cwd,
          env: { ...env, PYTHONPATH: wsPath('src') },
        });
      }
      return runCmd('fnode', ['cli', ...args], { cwd: FNODE_REF, env });
    };

    const isoRoot = fs.mkdtempSync(path.join(SCRATCH, `secrets-${rt}-`));
    const isoHome = path.join(isoRoot, 'home');
    const emptyCwd = path.join(isoRoot, 'empty');
    const fileCwd = path.join(isoRoot, 'with-file');
    fs.mkdirSync(isoHome, { recursive: true });
    fs.mkdirSync(emptyCwd, { recursive: true });
    fs.mkdirSync(path.join(fileCwd, '.fnet'), { recursive: true });
    fs.writeFileSync(path.join(fileCwd, '.fnet', 'secrets.fnet'), 'api_key: "file-secret-7890"\n', 'utf8');

    const cleanEnv = { ...BASE_ENV, HOME: isoHome };
    delete cleanEnv.API_KEY;

    // 1. Env var source
    const rEnv = runSecretCli(['--name', 'Ada', '--stdout-format', 'json'], {
      cwd: emptyCwd,
      env: { ...cleanEnv, API_KEY: 'matrix-secret-val' },
    });
    assert(rEnv.status === 0, rEnv.stderr || rEnv.stdout);
    const oEnv = JSON.parse(rEnv.stdout);
    assert(oEnv.hasSecret === true && oEnv.tail === '-val', `expected env secret lookup, got: ${rEnv.stdout}`);

    // 2. Missing secret everywhere (env unset, no .fnet/secrets.fnet)
    const rMissing = runSecretCli(['--name', 'Ada', '--stdout-format', 'json'], {
      cwd: emptyCwd,
      env: cleanEnv,
    });
    assert(rMissing.status !== 0, `expected missing secret to fail, got status=0: ${rMissing.stdout}`);
    assert(
      `${rMissing.stderr}\n${rMissing.stdout}`.includes('The secret api_key is declared and was found nowhere. Looked at: the environment variable API_KEY, then '),
      `unexpected missing secret error: ${rMissing.stderr || rMissing.stdout}`,
    );

    // 3. .fnet/secrets.fnet file source
    const rFile = runSecretCli(['--name', 'Ada', '--stdout-format', 'json'], {
      cwd: fileCwd,
      env: cleanEnv,
    });
    assert(rFile.status === 0, rFile.stderr || rFile.stdout);
    const oFile = JSON.parse(rFile.stdout);
    assert(oFile.hasSecret === true && oFile.tail === '7890', `expected file secret lookup, got: ${rFile.stdout}`);

    // 4. Host-provider-empty (must refuse even when API_KEY is set in env)
    if (rt === 'bun') {
      const hostMod = wsPath('dist', 'host', 'esm', 'index.js');
      const rHost = runCmd(
        'bun',
        ['-e', `const { default: Host } = await import(${JSON.stringify(hostMod)}); try { await new Host({ secret: async () => undefined }).flow('main').run({ name: 'Ada' }); process.exit(2); } catch (e) { console.log(e.message); }`],
        { cwd: fileCwd, env: { ...cleanEnv, API_KEY: 'env-must-not-be-used' } },
      );
      assert(
        rHost.status === 0 && rHost.stdout.includes('The secret api_key is declared, and the host gave none when it was asked (context.secret).'),
        `expected Bun host-empty refusal, got status=${rHost.status}: ${rHost.stdout} ${rHost.stderr}`,
      );
    } else if (rt === 'rust') {
      const rHost = runCmd(
        'fnode',
        ['cargo', 'test', '--lib', 'host_provider_empty_refuses_even_when_env_is_set'],
        { cwd: FNODE_REF, env: { ...BASE_ENV, API_KEY: 'env-must-not-be-used' } },
      );
      assert(rHost.status === 0, `expected Rust host-empty unit test to pass: ${rHost.stderr || rHost.stdout}`);
    } else if (rt === 'python') {
      const pyBin = wsPath('.conda', process.platform === 'win32' ? 'python.exe' : path.join('bin', 'python'));
      const rHost = runCmd(
        pyBin,
        ['-c', 'import _flownet; _flownet.Context(secret_provider=lambda n: None).secret("api_key")'],
        { cwd: fileCwd, env: { ...cleanEnv, PYTHONPATH: wsPath('src'), API_KEY: 'env-must-not-be-used' } },
      );
      assert(
        rHost.status !== 0 && `${rHost.stdout}\n${rHost.stderr}`.includes('The secret api_key is declared, and the host gave none when it was asked (context.secret).'),
        `expected Python host-empty refusal, got status=${rHost.status}: ${rHost.stdout} ${rHost.stderr}`,
      );
    }
  },

  'host-bundle': async (rt) => {
    ensureRuntimeBuilt(rt, 'core');
    if (rt === 'bun') assert(fs.existsSync(wsPath('dist', 'host', 'esm', 'index.js')), 'missing dist/host/esm/index.js');
    else assert(fs.existsSync(wsPath('dist', 'host')) || fs.existsSync(wsPath('src', 'host', 'index.js')), `missing host artifact for ${rt}`);
  },

  'app-ux-layer': async (rt, { level }) => {
    ensureRuntimeBuilt(rt, 'core');
    if (level === 'file' && rt === 'node') {
      assert(fs.existsSync(wsPath('src', 'app', 'index.js')), 'missing src/app/index.js');
    } else if (rt === 'bun') {
      assert(fs.existsSync(wsPath('dist', 'app', 'esm', 'index.html')), 'missing dist/app/esm/index.html');
    } else {
      assert(fs.existsSync(wsPath('dist', 'app')), `missing app artifact for ${rt}`);
    }
  },

  'types-declarations': async (rt) => {
    ensureRuntimeBuilt(rt, 'core');
    if (rt === 'bun') assert(fs.existsSync(wsPath('dist', 'default', 'types', 'index.d.ts')), 'missing .d.ts');
    else if (rt === 'rust') {
      const lib = fs.readFileSync(wsPath('src', 'lib.rs'), 'utf8');
      assert(lib.includes('pub mod core') && lib.includes('pub struct FlowError'), 'missing Rust public API');
    } else if (rt === 'python') {
      const { default: deployToPypi } = await import(path.join(CLI_ROOT, 'src', 'builder', 'deploy', 'pypi', 'index.js'));
      const stageDir = path.join(SCRATCH, 'types-py-pkg');
      fs.rmSync(stageDir, { recursive: true, force: true });
      fs.mkdirSync(path.join(stageDir, 'src', 'default'), { recursive: true });
      fs.copyFileSync(path.join(FNODE_REF, 'src', 'python', 'hello.py'), path.join(stageDir, 'src', 'default', 'index.py'));
      await deployToPypi({
        atom: { doc: { name: 'types_probe', version: '0.1.0', features: { runtime: { type: 'python' } } } },
        target: { name: 'pypi', type: 'pypi', enabled: true, dryRun: true, version: '0.1.0', params: { name: 'types_probe' } },
        projectDir: stageDir,
        dependencies: [],
        context: { project: { projectDir: stageDir } },
        yamlTarget: { set() {} },
      });
      const pkgDir = path.join(stageDir, '.out', 'types_probe', 'types_probe');
      assert(fs.existsSync(path.join(pkgDir, 'py.typed')) && fs.existsSync(path.join(pkgDir, '__init__.pyi')), 'missing Python PyPI PEP 561 py.typed / __init__.pyi stubs');
    } else {
      assert(fs.readFileSync(wsPath('package.json'), 'utf8').includes('types'), 'missing types in node package.json');
    }
  },

  'cjs-json-bundler': async (rt) => {
    ensureRuntimeBuilt(rt, 'core');
    if (rt === 'bun') assert(fs.existsSync(wsPath('dist', 'default', 'cjs', 'index.cjs')), 'missing cjs output');
    else assert(fs.readFileSync(wsPath('rollup.config.mjs'), 'utf8').includes('cjs'), 'missing cjs output in rollup.config.mjs');
  },

  // === Binaries, Tooling & Lifecycle ===
  'cli-compile': async (rt) => {
    ensureRuntimeBuilt(rt, 'core');
    const binPath = wsPath('.bin', 'fnode-reference');
    fs.rmSync(binPath, { force: true });
    fs.rmSync(`${binPath}.fbin.json`, { force: true });
    const r = runCmd('fnode', ['cli:compile']);
    assert(r.status === 0, r.stderr || r.stdout);
    assert(fs.existsSync(binPath), 'missing .workspace/.bin/fnode-reference');
    const rv = runCmd(binPath, ['--version']);
    assert(rv.status === 0, `compiled binary --version failed: ${rv.stderr || rv.stdout}`);
  },

  'fnode-install-fbin': async (rt) => {
    ensureRuntimeBuilt(rt, 'base');
    invalidateActive();
    const installEnv = {
      ...BASE_ENV,
      HOME: FAKE_HOME,
      RUSTUP_HOME: process.env.RUSTUP_HOME || path.join(os.homedir(), '.rustup'),
      CARGO_HOME: process.env.CARGO_HOME || path.join(os.homedir(), '.cargo'),
    };
    const r = runCmd('fnode', ['install', '--ftag', TAGS[rt].base, '--yes'], { env: installEnv });
    assert(r.status === 0, r.stderr || r.stdout);
    const binDir = path.join(FAKE_HOME, '.fnet', 'bin');
    assert(fs.existsSync(binDir), 'missing $HOME/.fnet/bin');
    const installed = fs.readdirSync(binDir).find((f) => !f.endsWith('.json'));
    assert(installed, 'no binary installed in $HOME/.fnet/bin');
    const rv = runCmd(path.join(binDir, installed), ['--version'], { env: installEnv });
    assert(rv.status === 0, `installed binary --version failed: ${rv.stderr || rv.stdout}`);
  },

  'unit-test-passthrough': async (rt) => {
    ensureRuntimeBuilt(rt, 'core');
    if (rt === 'bun') {
      const r = runCmd('fnode', ['bun', '-e', 'console.log("ok-bun")']);
      assert(r.status === 0 && r.stdout.includes('ok-bun'), r.stderr || r.stdout);
    } else if (rt === 'rust') {
      const r = runCmd('fnode', ['cargo', 'test']);
      assert(r.status === 0, r.stderr || r.stdout);
    } else if (rt === 'python') {
      const r = runCmd('fnode', ['python', '-c', 'import unittest; print("ok-py")']);
      assert(r.status === 0 && r.stdout.includes('ok-py'), r.stderr || r.stdout);
    }
  },

  'migrate-cmd': async (rt) => {
    const dir = path.join(SCRATCH, `mig-${rt}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'fnode.yml'), `name: mig-${rt}\nfeatures:\n  s::runtime.type: ${rt}\n`);
    const r = runCmd('fnode', ['migrate', '--dry-run'], { cwd: dir });
    assert(r.status === 0 && r.stdout.includes('bun'), r.stderr || r.stdout);
  },

  // === Deploy & Flows ===
  'deploy-native-dryrun': async (rt, { level }) => {
    if (level === 'file') return PROBES['build-mode-file'](rt, { level });
    const targetType = rt === 'rust' ? 'crates' : rt === 'python' ? 'pypi' : 'npm';
    const dir = path.join(SCRATCH, `dep-${rt}-${targetType}`);
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.workspace'), { recursive: true });
    if (rt === 'bun') {
      fs.writeFileSync(path.join(dir, 'src', 'index.js'), 'export default async ({ name = "world" } = {}) => ({ name });\n');
    } else if (rt === 'rust') {
      ensureRuntimeBuilt('rust', 'core');
      fs.copyFileSync(path.join(FNODE_REF, 'src', 'rust', 'hello.rs'), path.join(dir, 'src', 'index.rs'));
      if (fs.existsSync(wsPath('target'))) fs.symlinkSync(wsPath('target'), path.join(dir, '.workspace', 'target'));
    } else if (rt === 'python') {
      ensureRuntimeBuilt('python', 'core');
      fs.copyFileSync(path.join(FNODE_REF, 'src', 'python', 'hello.py'), path.join(dir, 'src', 'index.py'));
      fs.symlinkSync(wsPath('.conda'), path.join(dir, '.workspace', '.conda'));
    }
    const pkgName = targetType === 'npm' ? `@fnet/dep-${rt}-${targetType}` : `dep-${rt}-${targetType}`;
    const extraMeta = rt === 'rust' ? 'description: "Matrix Rust crate dry-run probe"\nlicense: MIT\n' : '';
    fs.writeFileSync(path.join(dir, 'fnode.yml'), `name: dep-${rt}-${targetType}\n${extraMeta}features:\n  s::runtime.type: ${rt}\n  app: false\n  cli: false\n`);
    fs.writeFileSync(path.join(dir, 'fnet', 'targets.yaml'), `t1:\n  type: ${targetType}\n  enabled: true\n  dryRun: true\n  version: "0.1.0"\n  params:\n    name: "${pkgName}"\n`);
    const r = runCmd('fnode', ['deploy'], { cwd: dir, env: { ...BASE_ENV, NPM_TOKEN: 'dry' }, input: '' });
    assert(r.status === 0, r.stderr || r.stdout);
    if (rt === 'bun') {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, '.workspace', 'package.json'), 'utf8'));
      assert(pkg.name === pkgName && pkg.version === '0.1.1', 'unexpected dry-run package.json');
    } else if (rt === 'rust') {
      const stagedDir = path.join(dir, '.workspace', '.out', pkgName);
      const cargoToml = path.join(stagedDir, 'Cargo.toml');
      const crateFile = path.join(stagedDir, `${pkgName}-0.1.1.crate`);
      assert(fs.existsSync(cargoToml), `missing staged ${cargoToml}`);
      assert(fs.existsSync(crateFile), `missing verified ${crateFile}`);
      assert(r.stdout.includes('Packaged files'), 'expected cargo package --list output in dryRun summary');
      const targetsYaml = fs.readFileSync(path.join(dir, 'fnet', 'targets.yaml'), 'utf8');
      assert(targetsYaml.includes('version: "0.1.0"'), 'dryRun unexpectedly mutated fnet/targets.yaml version');
    } else if (rt === 'python') {
      const setupPy = path.join(dir, '.workspace', '.out', pkgName, 'setup.py');
      assert(fs.existsSync(setupPy), `missing staged ${setupPy}`);
      const setupContent = fs.readFileSync(setupPy, 'utf8');
      assert(setupContent.includes('version="0.1.1"'), `expected version="0.1.1" in ${setupPy}`);
      const targetsYaml = fs.readFileSync(path.join(dir, 'fnet', 'targets.yaml'), 'utf8');
      assert(targetsYaml.includes('version: "0.1.0"'), 'dryRun unexpectedly mutated fnet/targets.yaml version');
    }
  },

  'deploy-atom-dryrun': async (rt, { level }) => {
    if (level === 'file') return PROBES['build-mode-file'](rt, { level });
    const mockAtom = Bun.serve({
      port: 0,
      fetch() {
        return Response.json({ publish: true, runs: true });
      },
    });
    try {
      const dir = path.join(SCRATCH, `dep-${rt}-atom`);
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
      fs.mkdirSync(path.join(dir, '.workspace'), { recursive: true });
      if (rt === 'bun') {
        fs.writeFileSync(path.join(dir, 'src', 'index.js'), 'export default async ({ name = "world" } = {}) => ({ name });\n');
      } else if (rt === 'rust') {
        ensureRuntimeBuilt('rust', 'core');
        fs.copyFileSync(path.join(FNODE_REF, 'src', 'rust', 'hello.rs'), path.join(dir, 'src', 'index.rs'));
        if (fs.existsSync(wsPath('target'))) fs.symlinkSync(wsPath('target'), path.join(dir, '.workspace', 'target'));
      } else if (rt === 'python') {
        ensureRuntimeBuilt('python', 'core');
        fs.copyFileSync(path.join(FNODE_REF, 'src', 'python', 'hello.py'), path.join(dir, 'src', 'index.py'));
        fs.symlinkSync(wsPath('.conda'), path.join(dir, '.workspace', '.conda'));
      }
      fs.writeFileSync(path.join(dir, 'fnode.yml'), `name: dep-${rt}-atom\nfeatures:\n  s::runtime.type: ${rt}\n  app: false\n  cli: false\n  host: true\n`);
      fs.writeFileSync(path.join(dir, 'fnet', 'targets.yaml'), `t1:\n  type: atom\n  enabled: true\n  dryRun: true\n  version: "0.1.0"\n  params:\n    name: "@fnet/dep-${rt}-atom"\n`);
      const r = await runCmdAsync('fnode', ['deploy'], {
        cwd: dir,
        env: { ...BASE_ENV, ATOM_URL: `http://127.0.0.1:${mockAtom.port}`, ATOM_TOKEN: 'atom_dry' },
      });
      assert(r.status === 0 && r.stdout.includes('Dry run:'), r.stderr || r.stdout);
    } finally {
      mockAtom.stop(true);
    }
  },

  'fnet-flow-create': async (rt, { level }) => {
    const dir = path.join(SCRATCH, `fnet-create-${rt}-${Date.now()}`);
    fs.mkdirSync(dir, { recursive: true });
    const r = runCmd('fnet', ['create', '--name', `demo-flow-${rt}`, '--runtime', rt, '--no-build', '--no-git', '--no-vscode'], { cwd: dir, input: '' });
    assert(r.status === 0, `fnet create --runtime ${rt} exited ${r.status}: ${r.stderr || r.stdout}`);
    const proj = path.join(dir, `demo-flow-${rt}`);
    const fnetYml = path.join(proj, 'fnet.yml');
    assert(fs.existsSync(fnetYml), 'fnet.yml not created');
    assert(fs.existsSync(path.join(proj, 'src', 'index.yml')), 'src/index.yml not created');
    const ymlText = fs.readFileSync(fnetYml, 'utf8');
    if (rt === 'rust') {
      assert(ymlText.includes('s::runtime.type: rust'), `expected s::runtime.type: rust in fnet.yml:\n${ymlText}`);
    } else if (rt === 'bun') {
      assert(ymlText.includes('s::runtime.type: bun'), `expected s::runtime.type: bun in fnet.yml:\n${ymlText}`);
    }
    if (level === 'file') return;
    const rb = runCmd('fnet', ['build', '--mode', 'file'], { cwd: proj });
    assert(rb.status === 0, `fnet build --mode file exited ${rb.status}: ${rb.stderr || rb.stdout}`);
  },

  'fnet-flow-build': async (rt) => {
    const dir = path.join(SCRATCH, `flow-${rt}-${Date.now()}`);
    fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'fnet.yml'), `name: flow-${rt}\nfeatures:\n  runtime:\n    type: ${rt}\n  app: false\n`);
    fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), `main:\n  steps:\n    - hi:\n        return: { ok: true }\n`);
    const r = runCmd('fnet', ['build', '--mode', 'file'], { cwd: dir });
    assert(r.status === 0, `fnet build failed (${r.status}): ${r.stderr || r.stdout}`);
    const ws = path.join(dir, '.workspace');
    if (rt === 'bun') assert(fs.existsSync(path.join(ws, 'build.js')) && !fs.existsSync(path.join(ws, 'rollup.config.mjs')), 'expected native Bun flow');
    else if (rt === 'rust') assert(fs.existsSync(path.join(ws, 'Cargo.toml')), 'expected Rust flow Cargo.toml');
    else if (rt === 'python') assert(!fs.existsSync(path.join(ws, 'rollup.config.mjs')) && fs.existsSync(path.join(ws, 'src', 'cli', 'index.py')), 'fnet fell back to Node/Rollup JS instead of native Python');
    else assert(fs.existsSync(path.join(ws, 'rollup.config.mjs')), 'expected deprecated Rollup flow');
  },

  'fnet-flow-run': async (rt, { level }) => {
    if (level === 'file') return PROBES['fnet-flow-build'](rt, { level });
    const dir = path.join(SCRATCH, `flow-run-${rt}-${Date.now()}`);
    fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
    const profileYaml = rt === 'rust' ? '    profile: debug\n' : '';
    fs.writeFileSync(
      path.join(dir, 'fnet.yml'),
      `name: flow-run-${rt}\nfeatures:\n  print_steps: false\n  runtime:\n    type: ${rt}\n${profileYaml}  app: false\n`
    );
    fs.writeFileSync(
      path.join(dir, 'fnet', 'flows.yaml'),
      `main:\n  params:\n    - who: world\n  steps:\n    - set:\n        assign:\n          - ok: true\n    - done:\n        return:\n          who: v::who\n          ok: v::ok\n`
    );
    const buildEnv = { ...BASE_ENV };
    if (rt === 'rust') {
      ensureRuntimeBuilt('rust', 'core');
      buildEnv.CARGO_TARGET_DIR = wsPath('target');
    }
    const rb = runCmd('fnet', ['build'], { cwd: dir, env: buildEnv });
    assert(rb.status === 0, `fnet build (${rt}) failed (${rb.status}): ${rb.stderr || rb.stdout}`);
    const rr = runCmd('fnet', ['cli', '--who', 'Ada', '--stdout-format', 'json'], { cwd: dir, env: buildEnv });
    assert(rr.status === 0, `fnet cli (${rt}) failed (${rr.status}): ${rr.stderr || rr.stdout}`);
    const expectedPretty = JSON.stringify({ who: 'Ada', ok: true }, null, 2);
    assert(rr.stdout === expectedPretty, `expected 2-space pretty JSON ${JSON.stringify(expectedPretty)}, got: ${JSON.stringify(rr.stdout)}`);
  },

  'fnet-flow-mcp-tools': async (rt, { level }) => {
    if (level === 'file') {
      assert(rt === 'bun' || rt === 'rust', `native multi-tool MCP flow server requires bun or rust (got ${rt})`);
      return;
    }
    const dir = path.join(SCRATCH, `flow-mcp-${rt}-${Date.now()}`);
    fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'README.md'), `# flow-mcp-${rt}\n`);
    const profileYaml = rt === 'rust' ? '    profile: debug\n' : '';
    fs.writeFileSync(
      path.join(dir, 'fnet.yml'),
      `name: flow-mcp-${rt}\nfeatures:\n  print_steps: false\n  runtime:\n    type: ${rt}\n${profileYaml}  app: false\n  cli:\n    mcp:\n      enabled: true\n      resources: true\n`
    );
    fs.writeFileSync(
      path.join(dir, 'fnet', 'flows.yaml'),
      `main:\n  steps:\n    - done:\n        return: { ok: true }\n\ngreet:\n  tool:\n    name: greet\n    description: Greet someone\n  params:\n    - who: world\n  steps:\n    - done:\n        return:\n          who: v::who\n\necho-tag:\n  tool:\n    name: echo_tag\n    description: Echo a tag\n  params:\n    - tag: v1\n  steps:\n    - done:\n        return:\n          tag: v::tag\n`
    );
    const buildEnv = { ...BASE_ENV };
    if (rt === 'rust') {
      ensureRuntimeBuilt('rust', 'mcp');
      buildEnv.CARGO_TARGET_DIR = wsPath('target');
    }
    const rb = runCmd('fnet', ['build'], { cwd: dir, env: buildEnv });
    assert(rb.status === 0, `fnet build mcp (${rt}) failed (${rb.status}): ${rb.stderr || rb.stdout}`);

    const reqs = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'matrix', version: '1.0' } } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'greet', arguments: { who: 'Grace' } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'echo_tag', arguments: { tag: 'rust-8d' } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'resources/list', params: {} }),
    ].join('\n') + '\n';
    const r = runCmd('fnet', ['cli', '--cli-mode', 'mcp'], { cwd: dir, env: buildEnv, input: reqs, timeout: 15000 });
    assert(r.status === 0, `fnet cli --cli-mode mcp (${rt}) exited ${r.status}: ${r.stderr || r.stdout}`);
    const msgs = parseJsonRpcResponses(r.stdout);
    const toolNames = (msgs.find((m) => m.id === 2)?.result?.tools || []).map((t) => t.name).sort();
    assert(JSON.stringify(toolNames) === JSON.stringify(['echo_tag', 'greet']), `expected tools [echo_tag, greet], got: ${JSON.stringify(toolNames)}`);
    const c1 = JSON.parse(msgs.find((m) => m.id === 3)?.result?.content?.[0]?.text || '{}');
    const c2 = JSON.parse(msgs.find((m) => m.id === 4)?.result?.content?.[0]?.text || '{}');
    assert(c1.who === 'Grace' && c2.tag === 'rust-8d', `unexpected tool results: ${JSON.stringify({ c1, c2 })}`);
    const resUris = (msgs.find((m) => m.id === 5)?.result?.resources || []).map((x) => x.uri).sort();
    const expectedUris = [
      `flownet://flow-mcp-${rt}/bpmn`,
      `flownet://flow-mcp-${rt}/flows`,
      `flownet://flow-mcp-${rt}/input`,
      `flownet://flow-mcp-${rt}/readme`,
    ];
    assert(JSON.stringify(resUris) === JSON.stringify(expectedUris), `expected 4 project resources ${JSON.stringify(expectedUris)}, got: ${JSON.stringify(resUris)}`);
  },

  'fnet-unsupported-runtime-guard': async (rt) => {
    const dir = path.join(SCRATCH, `flow-guard-${rt}-${Date.now()}`);
    fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'fnet.yml'), `name: flow-guard-${rt}\nfeatures:\n  runtime:\n    type: ${rt}\n  app: false\n`);
    fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), `main:\n  steps:\n    - hi:\n        return: { ok: true }\n`);
    const r = runCmd('fnet', ['build', '--mode', 'file'], { cwd: dir });
    if (rt === 'rust') {
      assert(r.status !== 0 && `${r.stderr}\n${r.stdout}`.includes('does not support flow projects'), `expected clear rust flow refusal, got status=${r.status}: ${r.stderr || r.stdout}`);
    } else if (rt === 'python') {
      assert(r.status === 0, `fnet python fallback unexpectedly failed (${r.status}): ${r.stderr || r.stdout}`);
      assert(fs.existsSync(path.join(dir, '.workspace', 'rollup.config.mjs')), 'expected backward-compatible node/rollup fallback build');
      assert(/Warning:.*python.*deprecated/is.test(r.stderr), `expected deprecation warning on stderr, got: ${r.stderr}`);
    } else {
      assert(false, `unexpected runtime for fnet-unsupported-runtime-guard: ${rt}`);
    }
  },

  'call-mode': async (rt) => {
    ensureRuntimeBuilt(rt, 'core');
    const r = runCmd('fnode', ['cli', '--cli-mode', 'call'], {
      input: JSON.stringify({ name: 'Matrix', count: 2 }) + '\n',
    });
    assert(r.status === 0, `call mode exited ${r.status}: ${r.stderr || r.stdout}`);
    const parsed = JSON.parse(r.stdout.trim());
    assert(parsed && typeof parsed === 'object', `expected JSON object result, got: ${r.stdout}`);
    const rBad = runCmd('fnode', ['cli', '--cli-mode', 'call'], {
      input: '{"n":NaN}\n',
    });
    assert(rBad.status === 1, `expected exit 1 on NaN input, got ${rBad.status}`);
    const errEnv = JSON.parse(rBad.stdout.trim());
    assert(errEnv?.error?.name === 'InputError', `expected InputError envelope, got: ${rBad.stdout}`);
  },

  'cross-runtime-pipeline': async (rt) => {
    // Compile the target runtime's binary and invoke it from a Bun flow via `pipeline:`.
    ensureRuntimeBuilt(rt, 'core');
    const rc = runCmd('fnode', ['cli:compile']);
    assert(rc.status === 0, rc.stderr || rc.stdout);
    const targetBin = wsPath('.bin', 'fnode-reference');
    assert(fs.existsSync(targetBin), `missing compiled binary for ${rt}`);

    const dir = path.join(SCRATCH, `cross-bun-to-${rt}`);
    fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'fnet.yml'), `name: cross-bun-to-${rt}\nfeatures:\n  print_steps: false\n  runtime:\n    type: bun\n  app: false\n`);
    fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), `main:
  steps:
    - via_pipeline:
        pipeline: ${targetBin}
        args: ["--cli-mode", "pipeline"]
        input:
          name: "Ada"
          count: 1
        result: p_out
    - via_flags:
        pipeline: ${targetBin}
        args: ["--name", "Grace", "--count", "2", "--stdout-format", "json"]
        result: f_out
    - done:
        return:
          from_pipeline: v::p_out
          from_flags: v::f_out
`);
    const rb = runCmd('fnet', ['build'], { cwd: dir });
    assert(rb.status === 0, rb.stderr || rb.stdout);
    const rr = runCmd('fnet', ['cli', '--stdout-format', 'json'], { cwd: dir });
    assert(rr.status === 0, rr.stderr || rr.stdout);
    const o = JSON.parse(rr.stdout);
    assert(o.from_pipeline?.name === 'Ada' && o.from_flags?.name === 'Grace', rr.stdout);
  },
};

export function loadMatrix() {
  return Bun.YAML.parse(fs.readFileSync(MATRIX_PATH, 'utf8'));
}

async function main() {
  const args = process.argv.slice(2);
  const getArg = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : null;
  };
  const filterRuntimes = getArg('--runtime')?.split(',').map((s) => s.trim()).filter(Boolean) || null;
  const filterFeature = getArg('--feature');
  const listOnly = args.includes('--list');
  const markdownSummary = args.includes('--markdown-summary');

  const matrix = loadMatrix();
  const runtimeIds = matrix.runtimes.map((r) => r.id);

  const cells = [];
  for (const feat of matrix.features) {
    if (filterFeature && feat.id !== filterFeature) continue;
    for (const rt of runtimeIds) {
      if (filterRuntimes && !filterRuntimes.includes(rt)) continue;
      const cell = feat.cells?.[rt];
      if (!cell) throw new Error(`Feature '${feat.id}' missing cell for runtime '${rt}'`);
      if (cell.status === 'n/a') continue;
      const probeId = cell.probe || feat.probe;
      if (!probeId || !PROBES[probeId]) {
        throw new Error(`Feature '${feat.id}' (${rt}) references unknown probe '${probeId}'`);
      }
      cells.push({
        featureId: feat.id,
        runtime: rt,
        status: cell.status,
        level: cell.level || 'run',
        probe: probeId,
      });
    }
  }

  if (listOnly) {
    for (const c of cells) {
      console.log(`${c.runtime.padEnd(7)} ${c.status.padEnd(8)} ${c.level.padEnd(5)} ${c.probe.padEnd(26)} ${c.featureId}`);
    }
    return;
  }

  // Group by runtime so each runtime's workspace build cache stays hot.
  const order = ['bun', 'rust', 'python', 'node'];
  cells.sort((a, b) => order.indexOf(a.runtime) - order.indexOf(b.runtime));

  const t0 = Date.now();
  const mismatches = [];
  let verified = 0;

  try {
    for (const c of cells) {
      let ok = false;
      let errMsg = null;
      try {
        await PROBES[c.probe](c.runtime, { level: c.level, status: c.status });
        ok = true;
      } catch (err) {
        ok = false;
        errMsg = err?.message || String(err);
      }

      const expectPass = c.status === 'yes' || c.status === 'partial';
      const truthHolds = expectPass ? ok : !ok;

      if (truthHolds) {
        verified++;
        console.log(`✓ [${c.runtime}] ${c.featureId} (${c.status}, ${c.level}) via ${c.probe}`);
      } else {
        const reason = expectPass
          ? `Matrix says '${c.status}' (${c.level}) but probe '${c.probe}(${c.runtime})' FAILED: ${errMsg}`
          : `Matrix says 'no' (${c.level}) but probe '${c.probe}(${c.runtime})' PASSED — update matrix/runtime-features.yml and regenerate docs!`;
        mismatches.push({ ...c, reason });
        console.error(`✗ [${c.runtime}] ${c.featureId} (${c.status}, ${c.level}) via ${c.probe} — ${reason}`);
      }
    }
  } finally {
    fs.rmSync(SCRATCH, { recursive: true, force: true });
  }

  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  const sha = (process.env.GITHUB_SHA || '').slice(0, 7);
  const when = new Date().toISOString().slice(0, 10);
  const summary = `Matrix verification: ${verified}/${cells.length} cells match reality (${mismatches.length} mismatch${mismatches.length === 1 ? '' : 'es'}, ${secs}s${sha ? `, ${when} @ \`${sha}\`` : ''}).`;
  if (markdownSummary) {
    console.log(`\n### Runtime × Feature Matrix Verification\n\n${summary}\n`);
  } else {
    console.log(`\n${summary}`);
  }

  if (mismatches.length > 0) {
    process.exit(1);
  }
}

if (import.meta.main) {
  await main();
}
