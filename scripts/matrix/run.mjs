#!/usr/bin/env bun
/**
 * Truth-enforcing runner for `matrix/runtime-features.yml` (fnetai/cli#253).
 *
 * For every cell in the matrix:
 *   - `yes` / `partial` -> probe MUST pass (exit cleanly / return truthy).
 *   - `no`              -> probe MUST fail (throw / return failure) — if a `no` probe starts
 *                          passing, the runner FAILS so the matrix and generated docs cannot lie.
 *   - `n/a`             -> skipped (must have a non-empty `note`).
 *
 * Usage:
 *   bun scripts/matrix/run.mjs
 *   bun scripts/matrix/run.mjs --runtime bun,rust
 *   bun scripts/matrix/run.mjs --feature input-schema-validation
 *   bun scripts/matrix/run.mjs --probe rust-http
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

async function waitForHttp(url, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fetch(url);
      return true;
    } catch {
      await new Promise((r) => setTimeout(r, 120));
    }
  }
  return false;
}

// Track active workspace state in fnode-reference so repeated probes for the same tag
// reuse a single build (and Rust reuses .workspace/target, Python reuses .workspace/.conda).
let activeTagKey = null;
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-matrix-'));
const FAKE_HOME = path.join(SCRATCH, 'home');
fs.mkdirSync(FAKE_HOME, { recursive: true });

function ensureBuilt(tag, extraArgs = []) {
  const key = `${tag}:${extraArgs.join(' ')}`;
  if (activeTagKey === key) return;
  const r = runCmd('fnode', ['build', '--ftag', tag, ...extraArgs]);
  assert(r.status === 0, `fnode build --ftag ${tag} ${extraArgs.join(' ')} failed (${r.status}): ${r.stderr || r.stdout}`);
  activeTagKey = key;
}

function invalidateActive() {
  activeTagKey = null;
}

function wsPath(...parts) {
  return path.join(FNODE_REF, '.workspace', ...parts);
}

function createProbe(rt, expectedSrcFile) {
  return async () => {
    const dir = path.join(SCRATCH, `create-${rt}-${Date.now()}`);
    fs.mkdirSync(dir, { recursive: true });
    const r = runCmd('fnode', ['create', '--name', `demo-${rt}`, '--runtime', rt, '--no-build', '--no-git'], { cwd: dir, input: '' });
    assert(r.status === 0, `fnode create exited ${r.status}: ${r.stderr || r.stdout}`);
    const proj = path.join(dir, `demo-${rt}`);
    assert(fs.existsSync(path.join(proj, 'fnode.yml')), 'fnode.yml not created');
    const rb = runCmd('fnode', ['build', '--mode', 'file'], { cwd: proj });
    assert(rb.status === 0, `fnode build --mode file exited ${rb.status}: ${rb.stderr || rb.stdout}`);
    assert(fs.existsSync(path.join(proj, 'src', expectedSrcFile)), `src/${expectedSrcFile} not scaffolded`);
  };
}

function fnetFlowProbe(rt, checkFn) {
  return async () => {
    const dir = path.join(SCRATCH, `flow-${rt}-${Date.now()}`);
    fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'fnet.yml'), `name: flow-${rt}\nfeatures:\n  runtime:\n    type: ${rt}\n  app: false\n`);
    fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), `main:\n  steps:\n    - hi:\n        return: { ok: true }\n`);
    const r = runCmd('fnet', ['build', '--mode', 'file'], { cwd: dir });
    assert(r.status === 0, `fnet build failed (${r.status}): ${r.stderr || r.stdout}`);
    checkFn(path.join(dir, '.workspace'));
  };
}

/**
 * Probe registry. Every probe throws on failure and returns cleanly on success.
 * Each probe id is referenced directly by `matrix/runtime-features.yml`.
 */
export const PROBES = {
  // === Core & Build ===
  'bun-create': createProbe('bun', 'index.js'),
  'rust-create': createProbe('rust', 'index.rs'),
  'py-create': createProbe('python', 'index.py'),
  'node-create': createProbe('node', 'index.js'),

  'bun-build-file': async () => {
    invalidateActive();
    const r = runCmd('fnode', ['build', '--ftag', 'bun-01', '--mode', 'file']);
    assert(r.status === 0, r.stderr || r.stdout);
    assert(fs.existsSync(wsPath('build.js')) && fs.existsSync(wsPath('package.json')), 'missing build.js or package.json');
  },
  'rust-build-file': async () => {
    invalidateActive();
    const r = runCmd('fnode', ['build', '--ftag', 'rust-01', '--mode', 'file']);
    assert(r.status === 0, r.stderr || r.stdout);
    assert(fs.existsSync(wsPath('Cargo.toml')) && fs.existsSync(wsPath('src', 'lib.rs')) && fs.existsSync(wsPath('src', 'bin', 'cli.rs')), 'missing Rust generated files');
  },
  'py-build-file': async () => {
    invalidateActive();
    const r = runCmd('fnode', ['build', '--ftag', 'python-01', '--mode', 'file']);
    assert(r.status === 0, r.stderr || r.stdout);
    assert(fs.existsSync(wsPath('src', 'cli', 'index.py')) && fs.existsSync(wsPath('fnode.yml')) && fs.existsSync(wsPath('src', 'default')), 'missing Python generated files');
  },
  'node-build-file': async () => {
    ensureBuilt('mx-node-core', ['--mode', 'file']);
    assert(fs.existsSync(wsPath('rollup.config.mjs')) && fs.existsSync(wsPath('package.json')), 'missing rollup.config.mjs');
  },

  'bun-build-dev': async () => {
    ensureBuilt('mx-bun-core');
    assert(fs.existsSync(wsPath('dist', 'cli', 'esm', 'index.js')), 'missing dist/cli/esm/index.js');
  },
  'rust-build-dev': async () => {
    ensureBuilt('mx-rust-core', ['--dev']);
    assert(fs.existsSync(wsPath('.bin', 'fnode-reference')), 'missing .workspace/.bin/fnode-reference');
  },
  'py-build-dev': async () => {
    ensureBuilt('mx-py-core');
    assert(fs.existsSync(wsPath('.conda', 'bin', 'python')) || fs.existsSync(wsPath('.conda', 'python.exe')), 'missing .workspace/.conda python');
  },

  'bun-entry': async () => {
    ensureBuilt('mx-bun-core');
    const r = runCmd('fnode', ['cli', '--name', 'Ada', '--stdout-format', 'json']);
    assert(r.status === 0 && JSON.parse(r.stdout).runtime === 'bun', r.stderr || r.stdout);
  },
  'rust-entry': async () => {
    ensureBuilt('mx-rust-core', ['--dev']);
    const r = runCmd('fnode', ['cli', '--name', 'Ada', '--stdout-format', 'json']);
    assert(r.status === 0 && JSON.parse(r.stdout).runtime === 'rust', r.stderr || r.stdout);
  },
  'py-entry': async () => {
    ensureBuilt('mx-py-core');
    const r = runCmd('fnode', ['cli', '--name', 'Ada']);
    assert(r.status === 0 && r.stdout.includes("'runtime': 'python'"), r.stderr || r.stdout);
  },
  'node-entry': async () => {
    ensureBuilt('mx-node-core', ['--mode', 'file']);
    const src = fs.readFileSync(wsPath('src', 'default', 'index.js'), 'utf8');
    assert(src.includes('matrix.js'), 'custom entry not wired in node src/default/index.js');
  },

  'bun-async': async () => {
    ensureBuilt('mx-bun-core');
    const r = runCmd('fnode', ['cli', '--name', 'AsyncAda', '--stdout-format', 'json']);
    assert(r.status === 0 && JSON.parse(r.stdout).name === 'AsyncAda', r.stderr || r.stdout);
  },
  'rust-async': async () => {
    ensureBuilt('rust-04', ['--dev']);
    const r = runCmd('fnode', ['cli', '--name', 'Ada', '--stdout-format', 'json']);
    assert(r.status === 0 && JSON.parse(r.stdout).async_mode === true, r.stderr || r.stdout);
  },
  'py-async': async () => {
    ensureBuilt('mx-py-async');
    const r = runCmd('fnode', ['cli', '--name', 'Ada']);
    assert(r.status === 0 && r.stdout.includes('Hello async, Ada!') && !r.stdout.includes('<coroutine object'), `expected awaited result, got: ${r.stdout}`);
  },
  'node-async': async () => {
    ensureBuilt('mx-node-core', ['--mode', 'file']);
    const cli = fs.readFileSync(wsPath('src', 'cli', 'index.js'), 'utf8');
    assert(cli.includes('await '), 'generated node CLI does not await Core');
  },

  'bun-error': async () => {
    ensureBuilt('mx-bun-core');
    const r = runCmd('fnode', ['cli', '--name', 'Ada', '--fail']);
    assert(r.status !== 0 && `${r.stderr}\n${r.stdout}`.includes('The counter has no matcha'), `expected error exit, got ${r.status}`);
  },
  'rust-error': async () => {
    ensureBuilt('mx-rust-core', ['--dev']);
    const r = runCmd('fnode', ['cli', '--name', 'Ada', '--fail', '--stdout-format', 'json']);
    assert(r.status !== 0 && `${r.stderr}\n${r.stdout}`.includes('The counter has no matcha'), `expected error exit, got ${r.status}`);
  },
  'py-error': async () => {
    ensureBuilt('mx-py-core');
    const r = runCmd('fnode', ['cli', '--name', 'Ada', '--fail', 'true']);
    assert(r.status !== 0 && `${r.stderr}\n${r.stdout}`.includes('The counter has no matcha'), `expected error exit, got ${r.status}`);
  },

  'bun-readme': async () => {
    ensureBuilt('mx-bun-core');
    const first = fs.readFileSync(wsPath('README.md'), 'utf8').split('\n')[0].trim();
    assert(first === '# fnode-reference', `expected '# fnode-reference', got ${JSON.stringify(first)}`);
  },
  'rust-readme': async () => {
    ensureBuilt('mx-rust-core', ['--dev']);
    const first = fs.readFileSync(wsPath('README.md'), 'utf8').split('\n')[0].trim();
    assert(first === '# fnode-reference', `expected '# fnode-reference', got ${JSON.stringify(first)}`);
  },
  'py-readme': async () => {
    ensureBuilt('mx-py-core');
    const first = fs.readFileSync(wsPath('README.md'), 'utf8').split('\n')[0].trim();
    assert(first === '# fnode-reference', `expected '# fnode-reference', got ${JSON.stringify(first)}`);
  },
  'node-readme': async () => {
    ensureBuilt('mx-node-core', ['--mode', 'file']);
    const first = fs.readFileSync(wsPath('README.md'), 'utf8').split('\n')[0].trim();
    assert(first === '# fnode-reference', `expected '# fnode-reference', got ${JSON.stringify(first)}`);
  },

  // === Schema, Validation & Output ===
  'bun-input-flags': async () => {
    ensureBuilt('mx-bun-core');
    const r = runCmd('fnode', ['cli', '--name', '007', '--count', '3', '--flag', '--user.name', 'Ada', '--items', 'a', '--items', 'b', '--stdout-format', 'json']);
    assert(r.status === 0, r.stderr || r.stdout);
    const o = JSON.parse(r.stdout);
    assert(o.name === '007' && o.count === 3 && o.flag === true && o.user?.name === 'Ada' && o.items?.length === 2, `unexpected parsed flags: ${r.stdout}`);
  },
  'rust-input-flags': async () => {
    ensureBuilt('mx-rust-core', ['--dev']);
    const r = runCmd('fnode', ['cli', '--name', '007', '--count', '3', '--flag', '--stdout-format', 'json']);
    assert(r.status === 0, r.stderr || r.stdout);
    const o = JSON.parse(r.stdout);
    assert(o.name === '007' && o.count === 3 && o.flag === true, `unexpected parsed flags: ${r.stdout}`);
  },
  'py-input-flags': async () => {
    ensureBuilt('mx-py-core');
    const r = runCmd('fnode', ['cli', '--name', '007', '--count', '3']);
    assert(r.status === 0 && r.stdout.includes("'countType': 'int'"), `count was not typed as int: ${r.stdout}`);
  },
  'node-input-flags': async () => {
    ensureBuilt('mx-node-core', ['--mode', 'file']);
    assert(fs.existsSync(wsPath('src', 'default', 'input.args.js')), 'missing input.args.js');
  },

  'bun-input-validation': async () => {
    ensureBuilt('mx-bun-core');
    const r1 = runCmd('fnode', ['cli', '--count', '2']);
    const r2 = runCmd('fnode', ['cli', '--name', 'Ada', '--count', '0']);
    assert(r1.status !== 0 && r2.status !== 0, `expected Ajv rejections, got r1=${r1.status}, r2=${r2.status}`);
  },
  'rust-input-validation': async () => {
    ensureBuilt('mx-rust-core', ['--dev']);
    const r1 = runCmd('fnode', ['cli', '--count', '2']);
    const r2 = runCmd('fnode', ['cli', '--name', 'Ada', '--count', '0', '--stdout-format', 'json']);
    assert(r1.status !== 0 && r2.status !== 0, `expected JSON Schema keyword rejection on count=0, got r1=${r1.status}, r2=${r2.status}`);
  },
  'py-input-validation': async () => {
    ensureBuilt('mx-py-core');
    const r1 = runCmd('fnode', ['cli', '--count', '2']);
    const r2 = runCmd('fnode', ['cli', '--name', 'Ada', '--count', '0']);
    assert(r1.status !== 0 && r2.status !== 0, `expected validation errors, got r1=${r1.status}, r2=${r2.status}`);
  },
  'node-input-validation': async () => {
    ensureBuilt('mx-node-core', ['--mode', 'file']);
    assert(fs.existsSync(wsPath('src', 'default', 'validate_input.js')), 'missing validate_input.js');
  },

  'bun-output-schema': async () => {
    ensureBuilt('mx-bun-core');
    const cli = fs.readFileSync(wsPath('src', 'cli', 'index.js'), 'utf8');
    assert(cli.includes('output'), 'output schema not referenced in generated Bun CLI');
  },
  'rust-output-schema': async () => {
    ensureBuilt('mx-rust-core', ['--dev']);
    const src = fs.readFileSync(wsPath('src', 'lib.rs'), 'utf8') + fs.readFileSync(wsPath('src', 'bin', 'cli.rs'), 'utf8');
    assert(/output_schema|validate_output/i.test(src), 'output schema absent from Rust lib.rs/cli.rs');
  },
  'py-output-schema': async () => {
    ensureBuilt('mx-py-core');
    const src = fs.readFileSync(wsPath('src', 'cli', 'index.py'), 'utf8');
    assert(/output_schema|validate_output/i.test(src), 'output schema absent from Python index.py');
  },
  'node-output-schema': async () => {
    ensureBuilt('mx-node-core', ['--mode', 'file']);
    const cli = fs.readFileSync(wsPath('src', 'cli', 'index.js'), 'utf8');
    assert(cli.includes('output'), 'output schema not referenced in generated node CLI');
  },

  'bun-stdout-json': async () => {
    ensureBuilt('mx-bun-core');
    const r = runCmd('fnode', ['cli', '--name', 'Ada', '--stdout-format', 'json']);
    assert(r.status === 0 && JSON.parse(r.stdout).name === 'Ada', r.stderr || r.stdout);
  },
  'rust-stdout-json': async () => {
    ensureBuilt('mx-rust-core', ['--dev']);
    const r = runCmd('fnode', ['cli', '--name', 'Ada', '--stdout-format', 'json']);
    assert(r.status === 0 && JSON.parse(r.stdout).name === 'Ada', r.stderr || r.stdout);
  },
  'py-stdout-json': async () => {
    ensureBuilt('mx-py-core');
    const r = runCmd('fnode', ['cli', '--name', 'Ada', '--stdout-format', 'json']);
    assert(r.status === 0 && JSON.parse(r.stdout).name === 'Ada', `stdout is not valid JSON: ${r.stdout}`);
  },
  'node-stdout-json': async () => {
    ensureBuilt('mx-node-core', ['--mode', 'file']);
    const cli = fs.readFileSync(wsPath('src', 'cli', 'index.js'), 'utf8');
    assert(cli.includes('stdout-format'), 'missing --stdout-format in node CLI');
  },

  'bun-json-input': async () => {
    ensureBuilt('mx-bun-core');
    const r = runCmd('fnode', ['cli', '--json', '{"name":"Grace","count":2}', '--stdout-format', 'json']);
    assert(r.status === 0 && JSON.parse(r.stdout).name === 'Grace', `--json not supported: ${r.stderr || r.stdout}`);
  },
  'rust-json-input': async () => {
    ensureBuilt('mx-rust-core', ['--dev']);
    const r = runCmd('fnode', ['cli', '--json', '{"name":"Grace","count":2}', '--stdout-format', 'json']);
    assert(r.status === 0 && JSON.parse(r.stdout).name === 'Grace' && JSON.parse(r.stdout).count === 2, r.stderr || r.stdout);
  },
  'py-json-input': async () => {
    ensureBuilt('mx-py-core');
    const r = runCmd('fnode', ['cli', '--json', '{"name":"Grace","count":2}']);
    assert(r.status === 0 && r.stdout.includes("'name': 'Grace'"), `--json not parsed: ${r.stdout}`);
  },
  'node-json-input': async () => {
    ensureBuilt('mx-node-core', ['--mode', 'file']);
    const cli = fs.readFileSync(wsPath('src', 'cli', 'index.js'), 'utf8');
    assert(cli.includes('--json'), 'no --json input flag in node CLI');
  },

  'bun-help-version': async () => {
    ensureBuilt('mx-bun-core');
    const rh = runCmd('fnode', ['cli', '--help']);
    const rv = runCmd('fnode', ['cli', '--version']);
    assert(rh.status === 0 && rv.status === 0 && /^\d+\.\d+\.\d+/.test(rv.stdout), `help=${rh.status}, ver=${rv.stdout}`);
  },
  'rust-help-version': async () => {
    ensureBuilt('mx-rust-core', ['--dev']);
    const rh = runCmd('fnode', ['cli', '--help']);
    const rv = runCmd('fnode', ['cli', '--version']);
    assert(rh.status === 0 && rv.status === 0 && rv.stdout.includes('0.1.0'), `help=${rh.status}, ver=${rv.stdout}`);
  },
  'py-help-version': async () => {
    ensureBuilt('mx-py-core');
    const rh = runCmd('fnode', ['cli', '--help']);
    const rv = runCmd('fnode', ['cli', '--version']);
    assert(rh.status === 0 && rv.status === 0 && /\d+\.\d+\.\d+/.test(rv.stdout) && !rv.stdout.includes("'runtime'"), `ver ran core: ${rv.stdout}`);
  },
  'node-help-version': async () => {
    ensureBuilt('mx-node-core', ['--mode', 'file']);
    const argsJs = fs.readFileSync(wsPath('src', 'default', 'input.args.js'), 'utf8');
    const cli = fs.readFileSync(wsPath('src', 'cli', 'index.js'), 'utf8');
    assert(argsJs.includes('@fnet/args') && cli.includes('input.args.js'), 'missing @fnet/args (--help/--version) wiring in node CLI');
  },

  // === CLI Modes & Protocols ===
  'bun-pipeline-lines': async () => {
    ensureBuilt('mx-bun-core');
    const r = runCmd('fnode', ['cli', '--cli-mode', 'pipeline'], { input: '{"name":"Ada"}\n{"name":"Grace"}\n' });
    assert(r.status === 0 && r.stdout.includes('Ada') && r.stdout.includes('Grace'), r.stderr || r.stdout);
  },
  'rust-pipeline-lines': async () => {
    ensureBuilt('mx-rust-core', ['--dev']);
    const r = runCmd('fnode', ['cli', '--cli-mode', 'pipeline'], { input: '{"name":"Ada","count":1}\n{"name":"Grace","count":2}\n' });
    assert(r.status === 0 && r.stdout.includes('Ada') && r.stdout.includes('Grace'), r.stderr || r.stdout);
  },
  'py-pipeline-lines': async () => {
    ensureBuilt('mx-py-core');
    const r = runCmd('fnode', ['cli', '--cli-mode', 'pipeline'], { input: '{"name":"Ada"}\n' });
    assert(r.status === 0 && r.stdout.includes('"Ada"'), `no pipeline mode: ${r.stdout}`);
  },
  'node-pipeline-file': async () => {
    ensureBuilt('mx-node-core', ['--mode', 'file']);
    const cli = fs.readFileSync(wsPath('src', 'cli', 'index.js'), 'utf8');
    assert(cli.includes('pipeline-mode') && cli.includes('pipeline-format'), 'missing pipeline mode in node CLI');
  },

  'bun-pipeline-full-text': async () => {
    ensureBuilt('mx-bun-core');
    const rFull = runCmd('fnode', ['cli', '--cli-mode', 'pipeline', '--pipeline-mode', 'full'], { input: '{\n  "name": "Full",\n  "count": 2\n}\n' });
    const rText = runCmd('fnode', ['cli', '--cli-mode', 'pipeline', '--pipeline-format', 'text'], { input: 'hello\n' });
    assert(rFull.status === 0 && rFull.stdout.includes('Full') && rText.status === 0, `full=${rFull.status}, text=${rText.status}`);
  },
  'rust-pipeline-full-text': async () => {
    ensureBuilt('mx-rust-core', ['--dev']);
    const rFull = runCmd('fnode', ['cli', '--cli-mode', 'pipeline', '--pipeline-mode', 'full'], { input: '{\n  "name": "Full",\n  "count": 2\n}\n' });
    assert(rFull.status === 0 && rFull.stdout.includes('Full'), `rust full pipeline failed: ${rFull.stderr || rFull.stdout}`);
  },

  'bun-http': async () => {
    ensureBuilt('mx-bun-core');
    const port = 19711;
    const srv = spawn('fnode', ['cli', '--cli-mode', 'http', '--cli-host', '127.0.0.1', '--cli-port', String(port)], {
      cwd: FNODE_REF, env: BASE_ENV, stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      assert(await waitForHttp(`http://127.0.0.1:${port}/fnode-reference`), 'HTTP server did not start');
      const resp = await fetch(`http://127.0.0.1:${port}/fnode-reference`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'HttpAda' }),
      });
      const body = await resp.text();
      assert(resp.status === 200 && body.includes('HttpAda'), `HTTP ${resp.status}: ${body}`);
    } finally {
      srv.kill('SIGTERM');
    }
  },
  'rust-http': async () => {
    ensureBuilt('mx-rust-core', ['--dev']);
    const r = runCmd('fnode', ['cli', '--cli-mode', 'http', '--cli-port', '19712'], { timeout: 5000 });
    assert(r.status === 0, r.stderr || r.stdout);
  },
  'py-http': async () => {
    ensureBuilt('mx-py-core');
    const src = fs.readFileSync(wsPath('src', 'cli', 'index.py'), 'utf8');
    assert(/cli-mode.*http|http\.server/i.test(src), 'no HTTP mode in Python index.py');
  },
  'node-http-file': async () => {
    ensureBuilt('mx-node-core', ['--mode', 'file']);
    const cli = fs.readFileSync(wsPath('src', 'cli', 'index.js'), 'utf8');
    assert(cli.includes('http') && cli.includes('cli-port'), 'missing HTTP mode in node CLI');
  },

  'bun-webhook': async () => {
    ensureBuilt('mx-bun-core');
    const port = 19713;
    const secret = 'matrix-secret';
    const srv = spawn('fnode', ['cli', '--cli-mode', 'webhook', '--cli-host', '127.0.0.1', '--cli-port', String(port)], {
      cwd: FNODE_REF, env: { ...BASE_ENV, WEBHOOK_SECRET: secret }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      assert(await waitForHttp(`http://127.0.0.1:${port}/webhook`), 'Webhook server did not start');
      const payload = JSON.stringify({ name: 'HookAda' });
      const sig = 'sha256=' + crypto.createHmac('sha256', secret).update(payload).digest('hex');
      const r1 = await fetch(`http://127.0.0.1:${port}/webhook`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: payload });
      const r2 = await fetch(`http://127.0.0.1:${port}/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig }, body: payload });
      const body = await r2.text();
      assert(r1.status === 401 && r2.status === 200 && body.includes('HookAda'), `unsigned=${r1.status}, signed=${r2.status}`);
    } finally {
      srv.kill('SIGTERM');
    }
  },
  'rust-webhook': async () => {
    ensureBuilt('mx-rust-core', ['--dev']);
    const r = runCmd('fnode', ['cli', '--cli-mode', 'webhook'], { timeout: 5000 });
    assert(r.status === 0, r.stderr || r.stdout);
  },
  'py-webhook': async () => {
    ensureBuilt('mx-py-core');
    const src = fs.readFileSync(wsPath('src', 'cli', 'index.py'), 'utf8');
    assert(/webhook|hmac/i.test(src), 'no webhook mode in Python index.py');
  },
  'node-webhook-file': async () => {
    ensureBuilt('mx-node-core', ['--mode', 'file']);
    const cli = fs.readFileSync(wsPath('src', 'cli', 'index.js'), 'utf8');
    assert(cli.includes('x-hub-signature-256'), 'missing webhook signature verification in node CLI');
  },

  'bun-websocket-file': async () => {
    invalidateActive();
    const r = runCmd('fnode', ['build', '--ftag', 'mx-bun-ws', '--mode', 'file']);
    assert(r.status === 0, r.stderr || r.stdout);
    const cli = fs.readFileSync(wsPath('src', 'cli', 'index.js'), 'utf8');
    assert(cli.includes('WebSocketServer'), 'missing WebSocketServer in Bun CLI');
  },
  'rust-websocket': async () => {
    ensureBuilt('mx-rust-core', ['--dev']);
    const r = runCmd('fnode', ['cli', '--cli-mode', 'websocket'], { timeout: 5000 });
    assert(r.status === 0, r.stderr || r.stdout);
  },
  'py-websocket': async () => {
    ensureBuilt('mx-py-core');
    const src = fs.readFileSync(wsPath('src', 'cli', 'index.py'), 'utf8');
    assert(/websocket/i.test(src), 'no websocket mode in Python index.py');
  },
  'node-websocket-file': async () => {
    ensureBuilt('mx-node-core', ['--mode', 'file']);
    const cli = fs.readFileSync(wsPath('src', 'cli', 'index.js'), 'utf8');
    assert(cli.includes('WebSocketServer'), 'missing WebSocketServer in node CLI');
  },

  'bun-mcp-file': async () => {
    ensureBuilt('mx-bun-mcp', ['--mode', 'file']);
    const cli = fs.readFileSync(wsPath('src', 'cli', 'index.js'), 'utf8');
    assert(cli.includes('@modelcontextprotocol/server') && cli.includes('registerTool'), 'missing MCP SDK v2 tool server in Bun CLI');
  },
  'bun-mcp-resources-file': async () => {
    ensureBuilt('mx-bun-mcp', ['--mode', 'file']);
    const cli = fs.readFileSync(wsPath('src', 'cli', 'index.js'), 'utf8');
    assert(cli.includes('registerResource') && cli.includes('project-readme'), 'missing MCP project resources in Bun CLI');
  },
  'rust-mcp': async () => {
    ensureBuilt('mx-rust-core', ['--dev']);
    const r = runCmd('fnode', ['cli', '--cli-mode', 'mcp'], { timeout: 5000 });
    assert(r.status === 0, r.stderr || r.stdout);
  },
  'py-mcp': async () => {
    ensureBuilt('mx-py-core');
    const src = fs.readFileSync(wsPath('src', 'cli', 'index.py'), 'utf8');
    assert(/tools\/list|jsonrpc/i.test(src), 'no MCP mode in Python index.py');
  },
  'node-mcp-file': async () => {
    ensureBuilt('mx-node-core', ['--mode', 'file']);
    const cli = fs.readFileSync(wsPath('src', 'cli', 'index.js'), 'utf8');
    assert(cli.includes('@modelcontextprotocol/sdk'), 'missing MCP SDK v1 in node CLI');
  },
  'node-mcp-resources-file': async () => {
    ensureBuilt('mx-node-core', ['--mode', 'file']);
    const cli = fs.readFileSync(wsPath('src', 'cli', 'index.js'), 'utf8');
    assert(cli.includes('project-readme'), 'project resources are not emitted on deprecated node runtime');
  },

  'bun-a2a': async () => {
    ensureBuilt('mx-bun-core');
    const r = runCmd('fnode', ['cli', '--cli-mode', 'a2a']);
    assert(r.status === 0, r.stderr || r.stdout);
  },
  'rust-a2a': async () => {
    ensureBuilt('mx-rust-core', ['--dev']);
    const r = runCmd('fnode', ['cli', '--cli-mode', 'a2a']);
    assert(r.status === 0, r.stderr || r.stdout);
  },
  'py-a2a': async () => {
    ensureBuilt('mx-py-core');
    const src = fs.readFileSync(wsPath('src', 'cli', 'index.py'), 'utf8');
    assert(/agent-card|a2a/i.test(src), 'no A2A mode in Python index.py');
  },
  'node-a2a-file': async () => {
    ensureBuilt('mx-node-core', ['--mode', 'file']);
    const cli = fs.readFileSync(wsPath('src', 'cli', 'index.js'), 'utf8');
    assert(cli.includes('agent-card'), 'no A2A mode on node runtime');
  },

  // === Runtime Primitives & Types ===
  'bun-secrets': async () => {
    ensureBuilt('mx-bun-secrets');
    assert(fs.existsSync(wsPath('src', 'default', 'secrets.js')), 'missing src/default/secrets.js');
    const r = runCmd('fnode', ['cli', '--name', 'Ada', '--stdout-format', 'json'], { env: { ...BASE_ENV, API_KEY: 'matrix-secret-val' } });
    assert(r.status === 0 && JSON.parse(r.stdout).hasSecret === true, r.stderr || r.stdout);
  },
  'rust-secrets': async () => {
    invalidateActive();
    const r = runCmd('fnode', ['build', '--ftag', 'mx-rust-secrets', '--mode', 'file']);
    assert(r.status === 0, r.stderr || r.stdout);
  },
  'py-secrets': async () => {
    invalidateActive();
    const r = runCmd('fnode', ['build', '--ftag', 'mx-py-secrets', '--mode', 'file']);
    assert(r.status === 0, r.stderr || r.stdout);
  },
  'node-secrets': async () => {
    invalidateActive();
    const r = runCmd('fnode', ['build', '--ftag', 'mx-node-secrets', '--mode', 'file']);
    assert(r.status === 0, r.stderr || r.stdout);
  },

  'bun-host': async () => {
    ensureBuilt('mx-bun-core');
    assert(fs.existsSync(wsPath('dist', 'host', 'esm', 'index.js')), 'missing dist/host/esm/index.js');
  },
  'rust-host': async () => {
    ensureBuilt('mx-rust-core', ['--dev']);
    assert(fs.existsSync(wsPath('dist', 'host')), 'missing Rust host artifact');
  },
  'py-host': async () => {
    ensureBuilt('mx-py-core');
    assert(fs.existsSync(wsPath('dist', 'host')), 'missing Python host artifact');
  },
  'node-host-file': async () => {
    ensureBuilt('mx-node-core', ['--mode', 'file']);
    assert(fs.existsSync(wsPath('src', 'host', 'index.js')), 'missing src/host/index.js');
  },

  'bun-app': async () => {
    ensureBuilt('mx-bun-core');
    assert(fs.existsSync(wsPath('dist', 'app', 'esm', 'index.html')), 'missing dist/app/esm/index.html');
  },
  'rust-app': async () => {
    ensureBuilt('mx-rust-core', ['--dev']);
    assert(fs.existsSync(wsPath('dist', 'app')), 'missing Rust app artifact');
  },
  'node-app-file': async () => {
    ensureBuilt('mx-node-core', ['--mode', 'file']);
    assert(fs.existsSync(wsPath('src', 'app', 'index.js')), 'missing src/app/index.js');
  },

  'bun-dts': async () => {
    ensureBuilt('mx-bun-core');
    assert(fs.existsSync(wsPath('dist', 'default', 'types', 'index.d.ts')), 'missing dist/default/types/index.d.ts');
  },
  'rust-types': async () => {
    ensureBuilt('mx-rust-core', ['--dev']);
    const lib = fs.readFileSync(wsPath('src', 'lib.rs'), 'utf8');
    assert(lib.includes('pub mod core') && lib.includes('pub struct FlowError'), 'missing Rust crate public API');
  },
  'py-types': async () => {
    ensureBuilt('mx-py-core');
    assert(fs.existsSync(wsPath('src', 'py.typed')) || fs.existsSync(wsPath('src', 'default', 'index.pyi')), 'missing Python type stubs');
  },
  'node-dts-file': async () => {
    ensureBuilt('mx-node-core', ['--mode', 'file']);
    const pkg = fs.readFileSync(wsPath('package.json'), 'utf8');
    assert(pkg.includes('types'), 'missing types field in node package.json');
  },

  'bun-cjs': async () => {
    ensureBuilt('mx-bun-core');
    assert(fs.existsSync(wsPath('dist', 'default', 'cjs', 'index.cjs')), 'missing dist/default/cjs/index.cjs');
  },
  'node-cjs-file': async () => {
    ensureBuilt('mx-node-core', ['--mode', 'file']);
    const rollup = fs.readFileSync(wsPath('rollup.config.mjs'), 'utf8');
    assert(rollup.includes('cjs'), 'missing cjs output in rollup.config.mjs');
  },

  // === Binaries, Tooling & Lifecycle ===
  'bun-compile': async () => {
    ensureBuilt('mx-bun-core');
    const r = runCmd('fnode', ['cli:compile']);
    assert(r.status === 0 && fs.existsSync(wsPath('.bin', 'fnode-reference')), r.stderr || r.stdout);
  },
  'rust-compile': async () => {
    ensureBuilt('mx-rust-core', ['--dev']);
    const r = runCmd('fnode', ['cli:compile']);
    assert(r.status === 0 && fs.existsSync(wsPath('.bin', 'fnode-reference')), r.stderr || r.stdout);
  },
  'py-compile': async () => {
    ensureBuilt('mx-py-core');
    const r = runCmd('fnode', ['cli:compile']);
    assert(r.status === 0, r.stderr || r.stdout);
  },

  'bun-install': async () => {
    invalidateActive();
    const r = runCmd('fnode', ['install', '--ftag', 'bun-01', '--yes'], { env: { ...BASE_ENV, HOME: FAKE_HOME } });
    assert(r.status === 0 && fs.existsSync(path.join(FAKE_HOME, '.fnet', 'bin')), r.stderr || r.stdout);
  },
  'rust-install': async () => {
    ensureBuilt('rust-01', ['--dev']);
    invalidateActive();
    const rustInstallEnv = {
      ...BASE_ENV,
      HOME: FAKE_HOME,
      RUSTUP_HOME: process.env.RUSTUP_HOME || path.join(os.homedir(), '.rustup'),
      CARGO_HOME: process.env.CARGO_HOME || path.join(os.homedir(), '.cargo'),
    };
    const r = runCmd('fnode', ['install', '--ftag', 'rust-01', '--yes'], { env: rustInstallEnv });
    assert(r.status === 0 && fs.existsSync(path.join(FAKE_HOME, '.fnet', 'bin', 'fnode-reference')), r.stderr || r.stdout);
  },
  'py-install': async () => {
    invalidateActive();
    const r = runCmd('fnode', ['install', '--ftag', 'python-01', '--yes'], { env: { ...BASE_ENV, HOME: FAKE_HOME } });
    assert(r.status === 0, r.stderr || r.stdout);
  },

  'bun-passthrough': async () => {
    ensureBuilt('mx-bun-core');
    const r = runCmd('fnode', ['bun', '-e', 'console.log("ok-bun")']);
    assert(r.status === 0 && r.stdout.includes('ok-bun'), r.stderr || r.stdout);
  },
  'rust-cargo-test': async () => {
    ensureBuilt('mx-rust-core', ['--dev']);
    const r = runCmd('fnode', ['cargo', 'test']);
    assert(r.status === 0, r.stderr || r.stdout);
  },
  'py-passthrough': async () => {
    ensureBuilt('mx-py-core');
    const r = runCmd('fnode', ['python', '-c', 'import unittest; print("ok-py")']);
    assert(r.status === 0 && r.stdout.includes('ok-py'), r.stderr || r.stdout);
  },

  'bun-migrate': async () => {
    const dir = path.join(SCRATCH, 'mig-bun');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'fnode.yml'), 'name: mig-bun\nfeatures:\n  s::runtime.type: bun\n');
    const r = runCmd('fnode', ['migrate', '--dry-run'], { cwd: dir });
    assert(r.status === 0 && r.stdout.includes('already says runtime.type: bun'), r.stderr || r.stdout);
  },
  'node-migrate': async () => {
    const dir = path.join(SCRATCH, 'mig-node');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'fnode.yml'), 'name: mig-node\nfeatures:\n  s::runtime.type: node\n');
    const r = runCmd('fnode', ['migrate', '--dry-run'], { cwd: dir });
    assert(r.status === 0 && r.stdout.includes('bun'), r.stderr || r.stdout);
  },

  // === Deploy & Flows ===
  'bun-deploy-npm': async () => {
    const dir = path.join(SCRATCH, 'dep-bun-npm');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'index.js'), 'export default async ({ name = "world" } = {}) => ({ name });\n');
    fs.writeFileSync(path.join(dir, 'fnode.yml'), 'name: dep-bun-npm\nfeatures:\n  s::runtime.type: bun\n  app: false\n  cli: false\n');
    fs.writeFileSync(path.join(dir, 'fnet', 'targets.yaml'), 't1:\n  type: npm\n  enabled: true\n  dryRun: true\n  version: "0.1.0"\n  params:\n    name: "@fnet/dep-bun-npm"\n');
    const r = runCmd('fnode', ['deploy'], { cwd: dir, env: { ...BASE_ENV, NPM_TOKEN: 'dry' } });
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, '.workspace', 'package.json'), 'utf8'));
    assert(r.status === 0 && pkg.name === '@fnet/dep-bun-npm' && pkg.version === '0.1.1', r.stderr || r.stdout);
  },
  'rust-deploy-crates': async () => {
    const dir = path.join(SCRATCH, 'dep-rust-crates');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
    fs.copyFileSync(path.join(FNODE_REF, 'src', 'rust', 'hello.rs'), path.join(dir, 'src', 'index.rs'));
    fs.mkdirSync(path.join(dir, '.workspace'), { recursive: true });
    if (fs.existsSync(wsPath('target'))) fs.symlinkSync(wsPath('target'), path.join(dir, '.workspace', 'target'));
    fs.writeFileSync(path.join(dir, 'fnode.yml'), 'name: dep-rust-crates\nfeatures:\n  s::runtime.type: rust\n');
    fs.writeFileSync(path.join(dir, 'fnet', 'targets.yaml'), 't1:\n  type: rust\n  enabled: true\n  dryRun: true\n  version: "0.1.0"\n  params:\n    name: "dep-rust-crates"\n');
    const r = runCmd('fnode', ['deploy'], { cwd: dir });
    assert(r.status === 0, r.stderr || r.stdout);
  },
  'py-deploy-pypi': async () => {
    ensureBuilt('mx-py-core');
    const dir = path.join(SCRATCH, 'dep-py-pypi');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.workspace'), { recursive: true });
    fs.symlinkSync(wsPath('.conda'), path.join(dir, '.workspace', '.conda'));
    fs.copyFileSync(path.join(FNODE_REF, 'src', 'python', 'hello.py'), path.join(dir, 'src', 'index.py'));
    fs.writeFileSync(path.join(dir, 'fnode.yml'), 'name: dep-py-pypi\nfeatures:\n  s::runtime.type: python\n');
    fs.writeFileSync(path.join(dir, 'fnet', 'targets.yaml'), 't1:\n  type: pypi\n  enabled: true\n  dryRun: true\n  version: "0.1.0"\n  params:\n    name: "dep-py-pypi"\n');
    const r = runCmd('fnode', ['deploy'], { cwd: dir, input: '' });
    assert(r.status === 0, r.stderr || r.stdout);
  },

  'bun-deploy-atom-accepted': async () => {
    // Local mock Atom registry server (127.0.0.1, ephemeral port, zero network)
    const mockAtom = Bun.serve({
      port: 0,
      fetch() {
        return Response.json({ publish: true, runs: true });
      },
    });
    try {
      const dir = path.join(SCRATCH, 'dep-bun-atom');
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'index.js'), 'export default async ({ name = "world" } = {}) => ({ name });\n');
      fs.writeFileSync(path.join(dir, 'fnode.yml'), 'name: dep-bun-atom\nfeatures:\n  s::runtime.type: bun\n  app: false\n  cli: false\n  host: true\n');
      fs.writeFileSync(path.join(dir, 'fnet', 'targets.yaml'), 't1:\n  type: atom\n  enabled: true\n  dryRun: true\n  version: "0.1.0"\n  params:\n    name: "@fnet/dep-bun-atom"\n');
      const r = await runCmdAsync('fnode', ['deploy'], {
        cwd: dir,
        env: { ...BASE_ENV, ATOM_URL: `http://127.0.0.1:${mockAtom.port}`, ATOM_TOKEN: 'atom_dry' },
      });
      assert(r.status === 0 && r.stdout.includes('Dry run:'), r.stderr || r.stdout);
    } finally {
      mockAtom.stop(true);
    }
  },
  'rust-deploy-atom': async () => {
    const dir = path.join(SCRATCH, 'dep-rust-atom');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
    fs.copyFileSync(path.join(FNODE_REF, 'src', 'rust', 'hello.rs'), path.join(dir, 'src', 'index.rs'));
    fs.mkdirSync(path.join(dir, '.workspace'), { recursive: true });
    if (fs.existsSync(wsPath('target'))) fs.symlinkSync(wsPath('target'), path.join(dir, '.workspace', 'target'));
    fs.writeFileSync(path.join(dir, 'fnode.yml'), 'name: dep-rust-atom\nfeatures:\n  s::runtime.type: rust\n');
    fs.writeFileSync(path.join(dir, 'fnet', 'targets.yaml'), 't1:\n  type: atom\n  enabled: true\n  dryRun: true\n  version: "0.1.0"\n  params:\n    name: "@fnet/dep-rust-atom"\n');
    const r = runCmd('fnode', ['deploy'], { cwd: dir, env: { ...BASE_ENV, ATOM_URL: 'http://127.0.0.1:4280', ATOM_TOKEN: 'atom_dry' } });
    assert(r.status === 0, r.stderr || r.stdout);
  },
  'py-deploy-atom': async () => {
    ensureBuilt('mx-py-core');
    const dir = path.join(SCRATCH, 'dep-py-atom');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.workspace'), { recursive: true });
    fs.symlinkSync(wsPath('.conda'), path.join(dir, '.workspace', '.conda'));
    fs.copyFileSync(path.join(FNODE_REF, 'src', 'python', 'hello.py'), path.join(dir, 'src', 'index.py'));
    fs.writeFileSync(path.join(dir, 'fnode.yml'), 'name: dep-py-atom\nfeatures:\n  s::runtime.type: python\n');
    fs.writeFileSync(path.join(dir, 'fnet', 'targets.yaml'), 't1:\n  type: atom\n  enabled: true\n  dryRun: true\n  version: "0.1.0"\n  params:\n    name: "@fnet/dep-py-atom"\n');
    const r = runCmd('fnode', ['deploy'], { cwd: dir, env: { ...BASE_ENV, ATOM_URL: 'http://127.0.0.1:4280', ATOM_TOKEN: 'atom_dry' } });
    assert(r.status === 0, r.stderr || r.stdout);
  },

  'bun-fnet-flow': fnetFlowProbe('bun', (ws) => {
    assert(fs.existsSync(path.join(ws, 'build.js')) && !fs.existsSync(path.join(ws, 'rollup.config.mjs')), 'expected native Bun flow');
  }),
  'rust-fnet-flow': fnetFlowProbe('rust', (ws) => {
    assert(fs.existsSync(path.join(ws, 'Cargo.toml')), 'expected Rust flow Cargo.toml');
  }),
  'py-fnet-flow': fnetFlowProbe('python', (ws) => {
    assert(!fs.existsSync(path.join(ws, 'rollup.config.mjs')) && fs.existsSync(path.join(ws, 'src', 'cli', 'index.py')), 'fnet silently fell back to Node/Rollup JS');
  }),
  'node-fnet-flow': fnetFlowProbe('node', (ws) => {
    assert(fs.existsSync(path.join(ws, 'rollup.config.mjs')), 'expected deprecated Rollup flow');
  }),

  'cross-bun-to-rust': async () => {
    ensureBuilt('rust-01', ['--dev']);
    const rustBin = wsPath('.bin', 'fnode-reference');
    const dir = path.join(SCRATCH, 'cross-bun-rust');
    fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'fnet.yml'), 'name: cross-bun-rust\nfeatures:\n  print_steps: false\n  runtime:\n    type: bun\n  app: false\n');
    fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), `main:\n  steps:\n    - via_pipeline:\n        pipeline: ${rustBin}\n        args: ["--cli-mode", "pipeline"]\n        input:\n          name: "Ada"\n        result: p_out\n    - via_flags:\n        pipeline: ${rustBin}\n        args: ["--name", "Grace", "--stdout-format", "json"]\n        result: f_out\n    - done:\n        return:\n          from_pipeline: v::p_out\n          from_flags: v::f_out\n`);
    const rb = runCmd('fnet', ['build'], { cwd: dir });
    assert(rb.status === 0, rb.stderr || rb.stdout);
    const rr = runCmd('fnet', ['cli', '--stdout-format', 'json'], { cwd: dir });
    assert(rr.status === 0, rr.stderr || rr.stdout);
    const o = JSON.parse(rr.stdout);
    assert(o.from_pipeline?.message === 'Hello, Ada!' && o.from_flags?.message === 'Hello, Grace!', rr.stdout);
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
  const filterProbe = getArg('--probe');
  const listOnly = args.includes('--list');
  const markdownSummary = args.includes('--markdown-summary');

  const matrix = loadMatrix();
  const runtimeIds = matrix.runtimes.map((r) => r.id);

  // Collect unique probes to execute, grouped by runtime so build caches stay hot.
  const cells = [];
  for (const feat of matrix.features) {
    if (filterFeature && feat.id !== filterFeature) continue;
    for (const rt of runtimeIds) {
      if (filterRuntimes && !filterRuntimes.includes(rt)) continue;
      const cell = feat.cells?.[rt];
      if (!cell) throw new Error(`Feature '${feat.id}' missing cell for runtime '${rt}'`);
      if (filterProbe && cell.probe !== filterProbe) continue;
      if (cell.status === 'n/a') continue;
      if (!cell.probe || !PROBES[cell.probe]) {
        throw new Error(`Feature '${feat.id}' (${rt}) references unknown probe '${cell.probe}'`);
      }
      cells.push({ featureId: feat.id, runtime: rt, status: cell.status, probe: cell.probe });
    }
  }

  if (listOnly) {
    for (const c of cells) {
      console.log(`${c.runtime.padEnd(7)} ${c.status.padEnd(8)} ${c.probe.padEnd(28)} ${c.featureId}`);
    }
    return;
  }

  // Group by runtime so each runtime's workspace build is reused across its probes.
  const order = ['bun', 'rust', 'python', 'node'];
  cells.sort((a, b) => order.indexOf(a.runtime) - order.indexOf(b.runtime));

  const probeCache = new Map(); // probeId -> { ok, error }
  const mismatches = [];
  let verified = 0;

  try {
    for (const c of cells) {
      let result = probeCache.get(c.probe);
      if (!result) {
        try {
          await PROBES[c.probe]();
          result = { ok: true, error: null };
        } catch (err) {
          result = { ok: false, error: err?.message || String(err) };
        }
        probeCache.set(c.probe, result);
      }

      const expectPass = c.status === 'yes' || c.status === 'partial';
      const truthHolds = expectPass ? result.ok : !result.ok;

      if (truthHolds) {
        verified++;
        console.log(`✓ [${c.runtime}] ${c.featureId} (${c.status}) via ${c.probe}`);
      } else {
        const reason = expectPass
          ? `Matrix says '${c.status}' but probe '${c.probe}' FAILED: ${result.error}`
          : `Matrix says 'no' but probe '${c.probe}' PASSED — update matrix/runtime-features.yml and regenerate docs!`;
        mismatches.push({ ...c, reason });
        console.error(`✗ [${c.runtime}] ${c.featureId} (${c.status}) via ${c.probe} — ${reason}`);
      }
    }
  } finally {
    fs.rmSync(SCRATCH, { recursive: true, force: true });
  }

  const summary = `Matrix verification: ${verified}/${cells.length} cells match reality (${mismatches.length} mismatch${mismatches.length === 1 ? '' : 'es'}, ${probeCache.size} unique probes run).`;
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
