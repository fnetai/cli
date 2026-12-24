#!/usr/bin/env bun
/**
 * End-to-end runner for `fnet-reference` Rust flow examples (`rust-01`..`rust-12`, #360).
 *
 * - Isolates `~/.fnet` in a temporary HOME directory (never touches real ~/.fnet) while
 *   preserving Rust/Bun caches (CARGO_HOME, RUSTUP_HOME, BUN_INSTALL_CACHE_DIR).
 * - Shares one `CARGO_TARGET_DIR` across all requested tags so Cargo compiles dependencies once.
 * - Builds and installs `fnet-reference/nodes/tax-rust` (`ref-tax-rust`) into the temporary HOME
 *   when `rust-04` or `rust-11` is requested.
 * - Supplies a default `API_SECRET` when unset for `rust-08` and `rust-11`.
 * - Compiles each flow with `cargo build --message-format=json` and asserts 0 compiler warnings.
 * - Executes each compiled binary and verifies its exact expected JSON output (plus `print_steps`
 *   stdout output on `rust-10`).
 * - Always cleans up temporary HOME, shared target dir, and `.workspace` directories in `finally`.
 *
 * Usage:
 *   bun ./scripts/run-rust-ref.mjs --all
 *   bun ./scripts/run-rust-ref.mjs rust-04 [rust-08 ...]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REF_DIR = path.resolve(SCRIPT_DIR, '..');
const REPO_ROOT = path.resolve(REF_DIR, '..');
const FNODE_CLI = path.join(REPO_ROOT, 'src', 'fnode-cli', 'index.js');
const FNET_CLI = path.join(REPO_ROOT, 'src', 'fnet-cli', 'index.js');
const TAX_NODE_DIR = path.join(REF_DIR, 'nodes', 'tax-rust');
const DEFAULT_API_SECRET = 'fnet-ref-demo-secret';

const ALL_TAGS = [
  'rust-01',
  'rust-02',
  'rust-03',
  'rust-04',
  'rust-05',
  'rust-06',
  'rust-07',
  'rust-08',
  'rust-09',
  'rust-10',
  'rust-11',
  'rust-12',
  'rust-13',
];

const NEEDS_TAX_BIN = new Set(['rust-04', 'rust-11']);
const NEEDS_API_SECRET = new Set(['rust-08', 'rust-11']);

export function expectedOutputFor(tag, apiSecretLen = DEFAULT_API_SECRET.length) {
  const table = {
    'rust-01': { sum: 100, greeting: 'hello!', list: [10, 99, 30] },
    'rust-02': { grade: 'B', doubled: 42, caught_code: 42, caught_status: 422 },
    'rust-03': {
      log: ['fast', 'slow'],
      all_res: [
        { type: 'return', value: 'from-slow' },
        { type: 'return', value: 'from-fast' },
      ],
      settled_res: [{ type: 'return', value: 'ok' }, null],
    },
    'rust-04': {
      tax: { region: 'EU', rate: 0.2, tax: 20, total: 120, runtime: 'rust' },
      piped: 'hello-pipe',
      sh: {
        exitCode: 0,
        ver: { items: [{ stdout: 'shell-ok\n', stderr: '', code: 0 }] },
        $: { ver: { items: [{ stdout: 'shell-ok\n', stderr: '', code: 0 }] } },
      },
    },
    'rust-05': { handled: 'ping', order: 1 },
    'rust-06': { greeting: 'Hello, world!', count: 1 },
    'rust-07': { ok: true },
    'rust-08': { label: 'default', key_len: apiSecretLen },
    'rust-09': { greeting: { greeting: 'Hello, Flownet!' }, shouted: 'FLOWNET!' },
    'rust-10': {
      total: 6,
      grade: 'B',
      grouped: true,
      attempts: 2,
      piped: 'pipe-only',
      sh: {
        exitCode: 0,
        out: { items: [{ stdout: 'shell-only\n', stderr: '', code: 0 }] },
        $: { out: { items: [{ stdout: 'shell-only\n', stderr: '', code: 0 }] } },
      },
    },
    'rust-11': {
      key_len: apiSecretLen,
      tax: { region: 'TR', rate: 0.18, tax: 1.8, total: 11.8, runtime: 'rust' },
    },
    'rust-12': {
      array: ['first', 'second'],
      measured: { length: 3 },
      missing_nested: {},
      invalid_error: "Invalid character 'x' in an index at position 5",
    },
    'rust-13': {
      saw_a: 'start',
      saw_b: 'start',
      from_sub: 'produced',
    },
  };
  return table[tag];
}

function fail(message) {
  console.error(`✗ run-rust-ref failed: ${message}`);
  process.exit(1);
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  const ak = Object.keys(a).sort();
  const bk = Object.keys(b).sort();
  return ak.length === bk.length && ak.every((k, i) => k === bk[i] && deepEqual(a[k], b[k]));
}

function buildIsolatedEnv(tmpHome, targetDir) {
  const realHome = os.homedir();
  const env = { ...process.env };
  const inheritedPath = process.env.PATH || process.env.Path || '';
  if (process.platform === 'win32') {
    delete env.Path;
    env.PATH = inheritedPath;
  }
  env.HOME = tmpHome;
  env.USERPROFILE = tmpHome;
  env.NO_COLOR = '1';
  env.CARGO_HOME = process.env.CARGO_HOME || path.join(realHome, '.cargo');
  env.RUSTUP_HOME = process.env.RUSTUP_HOME || path.join(realHome, '.rustup');
  env.BUN_INSTALL_CACHE_DIR =
    process.env.BUN_INSTALL_CACHE_DIR || path.join(realHome, '.bun', 'install', 'cache');
  env.CARGO_TARGET_DIR = targetDir;
  return env;
}

function runChecked(command, args, { cwd, env, label, capture = false }) {
  const res = spawnSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  });
  if (res.error) {
    fail(`${label}: failed to spawn ${command}: ${res.error.message}`);
  }
  if (res.status !== 0) {
    if (capture) {
      if (res.stdout) console.error(res.stdout);
      if (res.stderr) console.error(res.stderr);
    }
    fail(`${label}: exited with code ${res.status}`);
  }
  return res;
}

const isMain = import.meta.main;
if (isMain) {
  const cliArgs = process.argv.slice(2);
  const requested =
    cliArgs.length === 0 || cliArgs.includes('--all')
      ? ALL_TAGS
      : cliArgs.filter((a) => !a.startsWith('-'));

  for (const tag of requested) {
    if (!ALL_TAGS.includes(tag)) {
      fail(`Unknown Rust reference tag '${tag}'. Expected one of: ${ALL_TAGS.join(', ')}`);
    }
  }

  runChecked('cargo', ['--version'], { cwd: REF_DIR, env: process.env, label: 'cargo --version', capture: true });

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rust-ref-'));
  const tmpHome = path.join(tmpRoot, 'home');
  const targetDir = path.join(tmpRoot, 'target');
  const refCopy = path.join(tmpRoot, 'fnet-reference');
  fs.mkdirSync(tmpHome, { recursive: true });
  fs.mkdirSync(targetDir, { recursive: true });
  fs.cpSync(REF_DIR, refCopy, {
    recursive: true,
    filter: (src) => !src.includes('.workspace') && !src.includes('node_modules') && !src.includes('.bin'),
  });

  const isolatedEnv = buildIsolatedEnv(tmpHome, targetDir);
  const ext = process.platform === 'win32' ? '.exe' : '';

  try {
    if (requested.some((tag) => NEEDS_TAX_BIN.has(tag))) {
      const taxDir = path.join(refCopy, 'nodes', 'tax-rust');
      console.log('→ Installing ref-tax-rust into isolated temporary HOME...');
      runChecked(process.execPath, [FNODE_CLI, 'build'], {
        cwd: taxDir,
        env: isolatedEnv,
        label: 'fnode build (ref-tax-rust)',
        capture: true,
      });
      runChecked(process.execPath, [FNODE_CLI, 'install', '--yes'], {
        cwd: taxDir,
        env: isolatedEnv,
        label: 'fnode install --yes (ref-tax-rust)',
        capture: true,
      });
    }

    for (const tag of requested) {
      console.log(`→ Building & running ${tag}...`);
      runChecked(process.execPath, [FNET_CLI, 'build', '--mode', 'file', '--ftag', tag], {
        cwd: refCopy,
        env: isolatedEnv,
        label: `fnet build --mode file --ftag ${tag}`,
        capture: true,
      });

      const cargo = runChecked(
        'cargo',
        ['build', '--message-format=json', '--bin', 'fnet-reference'],
        {
          cwd: path.join(refCopy, '.workspace', 'rust'),
          env: isolatedEnv,
          label: `cargo build (${tag})`,
          capture: true,
        },
      );

      const warnings = (cargo.stdout || '')
        .split('\n')
        .filter((l) => l.trim().startsWith('{'))
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .filter((m) => m?.reason === 'compiler-message' && m.message?.level === 'warning');

      if (warnings.length > 0) {
        fail(`${tag}: cargo build produced ${warnings.length} compiler warning(s):\n${warnings.map((w) => w.message?.rendered || w.message?.message).join('\n')}`);
      }

      const binPath = path.join(targetDir, 'debug', `fnet-reference${ext}`);
      const runEnv = { ...isolatedEnv };
      if (NEEDS_API_SECRET.has(tag) && !runEnv.API_SECRET) {
        runEnv.API_SECRET = DEFAULT_API_SECRET;
      }

      const run = runChecked(binPath, ['--stdout-format', 'json'], {
        cwd: refCopy,
        env: runEnv,
        label: `run ${tag}`,
        capture: true,
      });

      let jsonText = run.stdout;
      if (tag === 'rust-10') {
        const stdout = run.stdout || '';
        if (!stdout.includes('/main/setup') || !stdout.includes('/main/done')) {
          fail(`${tag}: expected print_steps markers on stdout, got:\n${stdout}`);
        }
        if ((run.stderr || '') !== '') {
          fail(`${tag}: expected empty stderr when print_steps logs to stdout, got:\n${run.stderr}`);
        }
        const jsonStart = stdout.indexOf('\n{');
        if (jsonStart === -1) {
          fail(`${tag}: expected trailing JSON object after print_steps markers on stdout:\n${stdout}`);
        }
        jsonText = stdout.slice(jsonStart + 1);
      }

      let actual;
      try {
        actual = JSON.parse(jsonText);
      } catch (err) {
        fail(`${tag}: stdout is not valid JSON:\n${run.stdout}`);
      }

      const secretLen = (runEnv.API_SECRET || DEFAULT_API_SECRET).length;
      const expected = expectedOutputFor(tag, secretLen);
      if (!deepEqual(actual, expected)) {
        fail(
          `${tag}: output mismatch.\n  expected: ${JSON.stringify(expected)}\n  actual:   ${JSON.stringify(actual)}`,
        );
      }

      console.log(`✓ ${tag}: ${JSON.stringify(actual)}`);
    }

    console.log(`\n✓ Passed ${requested.length} Rust reference example(s): ${requested.join(', ')}`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    // Ensure we never leave a stray .workspace in the repo's tax-rust dir either
    fs.rmSync(path.join(TAX_NODE_DIR, '.workspace'), { recursive: true, force: true });
  }
}
