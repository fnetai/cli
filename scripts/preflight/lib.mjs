/**
 * Shared pure helpers for `bun run preflight` (formatting, output parsing, PowerShell encoding,
 * isolated empty-HOME env construction, and CI workflow parity/timeout helpers).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';

export const JSON_BEGIN = '__FNET_PREFLIGHT_JSON_BEGIN__';
export const JSON_END = '__FNET_PREFLIGHT_JSON_END__';

export const ALL_OSES = ['macos', 'linux', 'windows'];
/**
 * The compares of the generated code against the base: Bun flows (every fnet-reference example),
 * Bun nodes (real fnetai packages), Rust nodes, Rust flows and the Rust flow IR.
 */
export const COMPARES = [
  'compare-generated.sh',
  'compare-generated-packages.sh',
  'compare-generated-rust.sh',
  'compare-generated-rust-flows.sh',
  'compare-rust-flow-ir.mjs',
];

/**
 * Whether a compare found differences. Without --strict a compare passes with them, so its exit
 * code does not say. A report without the "nothing differs" sentence counts as different, and so
 * does one that could not build something with either CLI: that part was not compared.
 */
export function compareFoundDifferences(output) {
  const said = String(output);
  const noDiff =
    /^No generated .*differs\.$/m.test(said) ||
    /^(?:CODE_ONLY: )?ZERO_DIFF\b/m.test(said);
  return !noDiff || /^Built with neither CLI/m.test(said);
}

export const ALL_SUITES = [
  'fast',
  'rust-e2e',
  'window',
  'conformance',
  'compares',
  'play',
  'examples',
  'matrix',
  'fbin',
  'install-no-node',
];
export const LANE1_SUITES = ['fast', 'conformance', 'examples', 'matrix', 'rust-e2e', 'window'];
export const LANE2_SUITES = ['fbin', 'play', 'compares'];
export const RUST_SUITES = ['rust-e2e', 'window', 'conformance', 'examples', 'matrix'];

export const PLAY_GROUPS = ['all', 'probes', 'a2a', 'mcp', 'form'];
export const SOLO_PLAY_TARGETS = ['mcp-15'];
export const OPTIONAL_SUITES = ['image'];
export const KNOWN_SUITES = [...ALL_SUITES, ...OPTIONAL_SUITES];
export const IMAGE_SUITE_FILES = ['test/image-docker-650.suite.js'];
export const EXTRA_WINDOWS_PREFLIGHT_TESTS = ['test/rust-window-642.test.js'];
export const LINUX_STANDALONE_RUST_TESTS = ['test/rust-window-642.test.js'];

/**
 * Extracts skipped test names printed by `bun test` (`(skip) <name>` or `» <name>`) in order, deduplicated.
 */
export function parseSkippedTestNames(text) {
  const seen = new Set();
  const names = [];
  for (const rawLine of String(text || '').replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)) {
    const m = rawLine.match(/^\s*(?:\(skip\)|»)\s+(.+?)\s*$/);
    if (!m) continue;
    const name = m[1].trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

/**
 * Formats every skipped test reported across OS legs so skips are never hidden behind counts.
 */
export function formatSkippedTestLines(results = []) {
  const lines = [];
  for (const r of results || []) {
    const skipped = Array.isArray(r?.skippedTests) ? r.skippedTests : [];
    for (const entry of skipped) {
      for (const name of entry?.names || []) {
        lines.push(`  SKIP [${String(r.os).padEnd(7)}] ${entry.suite} ${entry.file}: ${name}`);
      }
    }
  }
  return lines;
}

/**
 * Removes `- frun <target>` step lines for targets that preflight runs solo after the lanes.
 * Preserves the `<target>:` command definition itself so `frun <target>` still works standalone.
 */
export function stripSoloPlaySteps(fnetYmlText, targets = SOLO_PLAY_TARGETS) {
  if (!targets || targets.length === 0) return String(fnetYmlText || '');
  const escaped = targets.map((t) => String(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`^\\s*-\\s+frun\\s+(?:${escaped.join('|')})\\s*$`);
  return String(fnetYmlText || '')
    .split('\n')
    .filter((line) => !re.test(line))
    .join('\n');
}

/**
 * Formats dedicated summary lines for solo play checks run after the parallel lanes.
 */
export function formatSoloPlaySummaryLines(results = []) {
  const lines = [];
  for (const r of results || []) {
    const ps = r?.suites?.['play-solo'];
    if (!ps) continue;
    const status = ps.ok ? 'PASS' : 'FAIL';
    const targetParts = Array.isArray(ps.results) && ps.results.length > 0
      ? ps.results.map((t) => `${t.target}=${t.ok ? '1/1' : '0/1'}`)
      : [`${ps.pass}/${ps.pass + ps.fail}`];
    lines.push(`play-solo (${r.os}): ${status}  ${targetParts.join('  ')}  (${formatDuration(ps.ms)})`);
  }
  return lines;
}
export const RUST_E2E_PATTERNS = ['test/rust-*.test.js', 'test/default-loopback-host.test.js'];
export const CONFORMANCE_RUNTIMES = ['bun', 'rust'];
export const RUST_WINDOWS_TARGET_SCRIPT = '.github/scripts/check-rust-windows-target.mjs';
export const INSTALL_NO_NODE_CHECKS = [
  'Pack tarball and compile binaries',
  'Verify bun install -g and real fnet build without node',
  'Verify compiled standalone binaries without node or bun',
  'Verify scripts/postinstall.js syntax under Node (no Bun required for npm i -g)',
];
export const EXAMPLE_COMMANDS = [
  { dir: 'fnode-reference', cmd: 'frun all' },
  { dir: 'fnet-reference', cmd: 'frun call-13' },
  { dir: 'fnet-reference', cmd: 'frun rust-all' },
];
export const FBIN_CHECKS = [
  { name: 'test/run-process.test.js', kind: 'bun-test', target: 'test/run-process.test.js' },
  { name: 'fbin-lifecycle', kind: 'bun', target: '.github/scripts/fbin-lifecycle.mjs' },
];

/**
 * Complete mapping of every job in `.github/workflows/regression.yml` to local preflight coverage.
 * Drift-checked by `test/preflight-runner.test.js`.
 */
export const REGRESSION_JOB_COVERAGE = {
  plan: { exempt: true, reason: 'CI tier planner' },
  ci: { exempt: true, reason: 'CI required aggregator' },
  'main-red': { exempt: true, reason: 'CI main failure reporter' },
  unit: { suite: 'fast' },
  'unit-call-bin-windows': { suite: 'windows-ci', os: 'windows' },
  'matrix-doc': { suite: 'fast', check: 'scripts/matrix/generate-doc.mjs --check' },
  'compare-generated-rust': { suite: 'compares', check: 'compare-generated-rust' },
  'compare-generated-rust-flows': { suite: 'compares', check: 'compare-generated-rust-flows' },
  'compare-rust-flow-ir': { suite: 'compares', check: 'compare-rust-flow-ir' },
  generated: { suite: 'compares', check: 'compare-generated' },
  'generated-node': { suite: 'compares', check: 'compare-generated-packages' },
  play: { suite: 'play' },
  'fnode-reference': { suite: 'examples' },
  'runtime-matrix': { suite: 'matrix' },
  'unit-rust': { suite: 'rust-e2e' },
  'install-no-node': { suite: 'install-no-node' },
  conformance: { suite: 'conformance' },
  fbin: { suite: 'fbin' },
};

export const DOCKER_LABEL = 'com.fnet.preflight=1';
export const SHARED_CACHE_VOLUMES = [
  'fnet-preflight-linux-cargo-target',
  'fnet-preflight-linux-bun-cache',
];

/**
 * Minimum free disk space (MB) required in Docker before starting the Linux leg.
 */
export function requiredDockerFreeSpaceMb(suites = []) {
  return Array.isArray(suites) && suites.some((s) => RUST_SUITES.includes(s) || s === 'compares')
    ? 6144
    : 2048;
}

const MAX_CAPTURE_BYTES = 32 * 1024 * 1024;

function appendCapped(buf, chunk) {
  const next = buf + chunk;
  if (next.length <= MAX_CAPTURE_BYTES) return next;
  return next.slice(next.length - MAX_CAPTURE_BYTES);
}

/**
 * Runs a command asynchronously without hanging forever if a descendant process keeps
 * stdout/stderr open after the direct child exits (or times out).
 */
export function runCmdAsync(
  cmd,
  args,
  { cwd, env = process.env, timeout = 300_000, streamGraceMs = 5_000 } = {}
) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let exitSeen = false;
    let exitCode = null;
    let leftoverStreams = false;
    let killTimer = null;
    let graceTimer = null;
    let spawnErr = null;

    const child = spawn(cmd, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const destroyStreams = () => {
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
    };

    const finish = (status, err = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (graceTimer) clearTimeout(graceTimer);
      const ms = Math.round(performance.now() - t0);
      const exitStatus = timedOut ? 124 : (status ?? 1);
      const ok = !timedOut && exitStatus === 0 && !err;
      const errMsg = timedOut
        ? `timed out after ${Math.round(timeout / 1000)}s`
        : err?.message || '';
      const combined = `${stdout}\n${stderr}${errMsg ? `\n${errMsg}` : ''}`;
      resolve({ ok, status: exitStatus, ms, stdout, stderr, combined, timedOut, leftoverStreams });
    };

    const startGraceTimer = (graceMs) => {
      if (graceTimer || settled) return;
      graceTimer = setTimeout(() => {
        if (settled) return;
        leftoverStreams = true;
        destroyStreams();
        finish(exitCode ?? 1, spawnErr);
      }, graceMs);
      if (typeof graceTimer.unref === 'function') graceTimer.unref();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch {}
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        startGraceTimer(Math.min(streamGraceMs, 2000));
      }, 2000);
      if (typeof killTimer.unref === 'function') killTimer.unref();
    }, timeout);

    child.stdout?.on('data', (c) => {
      stdout = appendCapped(stdout, c.toString('utf8'));
    });
    child.stderr?.on('data', (c) => {
      stderr = appendCapped(stderr, c.toString('utf8'));
    });
    child.on('error', (err) => {
      spawnErr = err;
      finish(1, err);
    });
    child.on('exit', (code) => {
      exitSeen = true;
      exitCode = code;
      startGraceTimer(streamGraceMs);
    });
    child.on('close', (code) => {
      finish(exitSeen ? (exitCode ?? code) : code, spawnErr);
    });
  });
}

function defaultIsPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

/**
 * Selects orphaned `run-<timestamp>-<pid>` directories under `~/.cache/fnet-preflight`
 * whose owning PID is no longer alive (never touching `currentRunDir` or unrelated entries).
 */
export function selectStaleStageDirs(
  entries = [],
  { currentRunDir = null, isPidAlive = defaultIsPidAlive } = {}
) {
  const stale = [];
  for (const name of entries) {
    if (!name || name === currentRunDir) continue;
    const m = /^run-(\d+)-(\d+)$/.exec(String(name));
    if (!m) continue;
    const pid = Number(m[2]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (!isPidAlive(pid)) stale.push(name);
  }
  return stale;
}

export const DEFAULT_TMP_SWEEP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_CARGO_CACHE_CAP_BYTES = 15 * 1024 * 1024 * 1024;

/**
 * Parse `worktree <path>` lines from `git worktree list --porcelain`.
 */
export function parseGitWorktreePaths(porcelainOutput = '') {
  const out = new Set();
  for (const rawLine of String(porcelainOutput).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('worktree ')) continue;
    const p = line.slice('worktree '.length).trim();
    if (p) out.add(p.replace(/[\\/]+$/, ''));
  }
  return out;
}

function isSameOrNestedPath(a, b) {
  const na = String(a || '').replace(/[\\/]+$/, '');
  const nb = String(b || '').replace(/[\\/]+$/, '');
  if (!na || !nb) return false;
  return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

/**
 * Returns true if any running-process line references `targetPath` at a path boundary.
 */
export function isPathReferencedByProcess(targetPath, processLines = []) {
  const target = String(targetPath || '').replace(/[\\/]+$/, '');
  if (!target) return false;
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|[\\s"'=:])${escaped}(?:$|[\\s"'/:\\\\])`);
  for (const line of processLines) {
    if (re.test(String(line || ''))) return true;
  }
  return false;
}

/**
 * Selects stale `fnet-*` temp directories safe to remove:
 * - name starts with `fnet-` and is not in `excludedNames`
 * - older than `maxAgeMs` (default 1 day)
 * - not a registered git worktree (nor ancestor/descendant of one)
 * - not referenced by any running process command line or open cwd
 */
export function selectStaleTmpFnetDirs(
  entries = [],
  {
    nowMs = Date.now(),
    maxAgeMs = DEFAULT_TMP_SWEEP_MAX_AGE_MS,
    registeredWorktrees = new Set(),
    activeProcessLines = [],
    excludedNames = new Set(),
  } = {}
) {
  const worktrees = [...registeredWorktrees];
  const stale = [];
  for (const entry of entries) {
    if (!entry || typeof entry.name !== 'string' || !entry.name.startsWith('fnet-')) continue;
    if (excludedNames.has(entry.name)) continue;
    if (entry.hasDotGitFile) continue;
    const newestMtime = Number.isFinite(entry.newestMtimeMs) ? entry.newestMtimeMs : entry.mtimeMs;
    if (!Number.isFinite(newestMtime) || nowMs - newestMtime <= maxAgeMs) continue;
    const candidate = String(entry.fullPath || entry.name).replace(/[\\/]+$/, '');
    const realCandidate = entry.realPath ? String(entry.realPath).replace(/[\\/]+$/, '') : candidate;
    if (worktrees.some((wt) => isSameOrNestedPath(candidate, wt) || isSameOrNestedPath(realCandidate, wt))) {
      continue;
    }
    if (
      isPathReferencedByProcess(candidate, activeProcessLines) ||
      (realCandidate !== candidate && isPathReferencedByProcess(realCandidate, activeProcessLines))
    ) {
      continue;
    }
    stale.push(entry);
  }
  return stale;
}

/**
 * Returns true when a Cargo target cache directory exceeds `capBytes` (default 15 GiB).
 */
export function shouldClearCargoCache(bytes, capBytes = DEFAULT_CARGO_CACHE_CAP_BYTES) {
  return Number.isFinite(bytes) && bytes > capBytes;
}

/**
 * Returns true when selected suites span both parallel lanes on macOS/Linux.
 */
export function needsTwoLanes(suites = []) {
  if (!Array.isArray(suites)) return false;
  return suites.some((s) => LANE1_SUITES.includes(s)) && suites.some((s) => LANE2_SUITES.includes(s));
}

/**
 * Builds an isolated environment for a suite running with an empty temporary `HOME`
 * (`USERPROFILE` on Windows), preserving only toolchain/cache locations and prepending
 * `<repoDir>/bin` to `PATH`.
 */
export function buildIsolatedSuiteEnv(
  baseEnv,
  emptyHome,
  repoDir,
  {
    realHome,
    isWin = process.platform === 'win32',
    execDir = path.dirname(process.execPath),
    unsetCargoEnv = false,
  } = {}
) {
  const src = baseEnv || {};
  const resolvedRealHome =
    realHome || (isWin ? src.USERPROFILE : src.HOME) || os.homedir();
  const env = { ...src };

  const pathApi = isWin ? path.win32 : path.posix;
  if (unsetCargoEnv) {
    delete env.RUSTUP_HOME;
    delete env.CARGO_HOME;
  } else {
    env.RUSTUP_HOME = src.RUSTUP_HOME || pathApi.join(resolvedRealHome, '.rustup');
    env.CARGO_HOME = src.CARGO_HOME || pathApi.join(resolvedRealHome, '.cargo');
  }
  env.BUN_INSTALL_CACHE_DIR =
    src.BUN_INSTALL_CACHE_DIR || pathApi.join(resolvedRealHome, '.bun', 'install', 'cache');

  if (src.CARGO_TARGET_DIR) env.CARGO_TARGET_DIR = src.CARGO_TARGET_DIR;
  if (src.FNET_TEST_CARGO_TARGET_DIR) env.FNET_TEST_CARGO_TARGET_DIR = src.FNET_TEST_CARGO_TARGET_DIR;

  env.HOME = emptyHome;
  if (isWin) {
    env.USERPROFILE = emptyHome;
    // Prevent fbin-lifecycle.mjs from mutating HKCU:\Environment PATH on persistent Windows VMs.
    delete env.CI;
  }

  const sep = isWin ? ';' : ':';
  const existingPath = src.PATH ?? src.Path ?? '';
  const binDir = pathApi.join(repoDir, 'bin');
  const prefixes = [binDir];
  if (execDir && !prefixes.includes(execDir)) {
    const firstPart = existingPath ? existingPath.split(sep)[0] : '';
    if (firstPart !== execDir) prefixes.push(execDir);
  }
  if (isWin && 'Path' in env) delete env.Path;
  env.PATH = existingPath ? `${prefixes.join(sep)}${sep}${existingPath}` : prefixes.join(sep);

  return env;
}

/**
 * Parses `timeout-minutes` for every job in `.github/workflows/regression.yml` and maps `fbin`
 * to `jobs.lifecycle['timeout-minutes']` from `.github/workflows/fbin.yml`.
 */
export function parseWorkflowJobTimeouts(regressionYmlText, fbinYmlText = '') {
  const timeouts = {};
  const regDoc = YAML.parse(String(regressionYmlText || ''));
  for (const [jobId, job] of Object.entries(regDoc?.jobs || {})) {
    const mins = Number(job?.['timeout-minutes']);
    if (Number.isFinite(mins) && mins > 0) {
      timeouts[jobId] = mins;
    }
  }
  if (fbinYmlText) {
    const fbinDoc = YAML.parse(String(fbinYmlText || ''));
    const fbinMins = Number(fbinDoc?.jobs?.lifecycle?.['timeout-minutes']);
    if (Number.isFinite(fbinMins) && fbinMins > 0) {
      timeouts.fbin = fbinMins;
    }
  }
  return timeouts;
}

/**
 * Parses `strategy.matrix.shard.length` for sharded jobs in `.github/workflows/regression.yml`.
 */
export function parseWorkflowJobShardCounts(regressionYmlText) {
  const counts = {};
  const regDoc = YAML.parse(String(regressionYmlText || ''));
  for (const [jobId, job] of Object.entries(regDoc?.jobs || {})) {
    const shards = job?.strategy?.matrix?.shard;
    if (Array.isArray(shards) && shards.length > 0) {
      counts[jobId] = shards.length;
    }
  }
  return counts;
}

/**
 * Extracts `jobs.play.strategy.matrix.group` from `.github/workflows/regression.yml`.
 */
export function extractPlayGroupsFromWorkflow(regressionYmlText) {
  const doc = YAML.parse(String(regressionYmlText || ''));
  const groups = doc?.jobs?.play?.strategy?.matrix?.group;
  return Array.isArray(groups) ? groups.map((g) => String(g)) : [];
}

/**
 * Extracts every `frun ...` command from `jobs['fnode-reference']` in `.github/workflows/regression.yml`.
 */
export function extractFnodeReferenceCommands(regressionYmlText) {
  const doc = YAML.parse(String(regressionYmlText || ''));
  const steps = doc?.jobs?.['fnode-reference']?.steps;
  if (!Array.isArray(steps)) return [];
  const out = [];
  for (const step of steps) {
    const run = String(step?.run || '').trim();
    if (run.startsWith('frun ')) {
      out.push({ dir: String(step?.['working-directory'] || ''), cmd: run });
    }
  }
  return out;
}

/**
 * Extracts `bun test ...` and `node .github/scripts/...` commands from `.github/workflows/fbin.yml`.
 */
export function extractFbinLifecycleCommands(fbinYmlText) {
  const doc = YAML.parse(String(fbinYmlText || ''));
  const steps = doc?.jobs?.lifecycle?.steps;
  if (!Array.isArray(steps)) return [];
  const out = [];
  for (const step of steps) {
    const run = String(step?.run || '').trim();
    if (run.startsWith('bun test ') || run.startsWith('bun .github/scripts/') || run.startsWith('node .github/scripts/')) {
      out.push(run);
    }
  }
  return out;
}

const SETUP_STEP_NAMES = new Set(['Summary', 'Pull verification images', 'Install WebKitGTK 4.1']);

function normalizeRunLines(rawRun) {
  const joined = String(rawRun || '').replace(/\s*\\\r?\n\s*/g, ' ');
  return joined
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .filter((line) => !/^set\s+-[a-zA-Z]*o\s+pipefail$/.test(line));
}

function isPureVersionLine(line) {
  const parts = line.split('&&').map((p) => p.trim()).filter(Boolean);
  return parts.length > 0 && parts.every((p) => /^[a-z0-9_-]+\s+--version$/.test(p));
}

function isSetupLine(line) {
  if (/^bun install(?:\s+--frozen-lockfile)?\s+--ignore-scripts$/.test(line)) return true;
  if (/^bun run build$/.test(line)) return true;
  if (/^echo\s+"\$GITHUB_WORKSPACE\/bin"\s*>>\s*"\$GITHUB_PATH"$/.test(line)) return true;
  if (/^printf\s+'BUN_INSTALL_CACHE_DIR=[^']*'\s+"\$RUNNER_TEMP"\s*>>\s*"\$GITHUB_ENV"$/.test(line)) return true;
  if (line === 'rustup target add x86_64-pc-windows-gnu') return true;
  if (isPureVersionLine(line)) return true;
  return false;
}

function isCompareSummaryBoilerplate(line) {
  return (
    /^printf\s+'%s\\n'\s+"\$OUT"\s*>>\s*"\$GITHUB_STEP_SUMMARY"$/.test(line) ||
    /^COUNT=\$\(printf\s+'%s\\n'\s+"\$OUT"/.test(line) ||
    /^if printf\s+'%s\\n'\s+"\$OUT"\s*\|\s*grep\s+-q\b/.test(line) ||
    /^echo\s+"summary=.*"\s*>>\s*"\$GITHUB_OUTPUT"$/.test(line) ||
    line === 'else' ||
    /^DIFF_COUNT=\$\(printf\s+'%s\\n'\s+"\$OUT"/.test(line) ||
    line === 'fi'
  );
}

/**
 * Extracts normalized verification commands for a workflow job, filtering only named
 * setup steps (install, build, PATH/env, version checks, summary blocks, target/image pulls).
 */
export function extractJobVerificationCommands(jobId, job) {
  const steps = Array.isArray(job?.steps) ? job.steps : [];
  if (jobId === 'install-no-node') {
    const names = [];
    for (const step of steps) {
      if (!step?.run) continue;
      if (SETUP_STEP_NAMES.has(step.name)) continue;
      const lines = normalizeRunLines(step.run).filter((l) => !isSetupLine(l));
      if (lines.length === 0) continue;
      names.push(String(step.name || lines[0]));
    }
    return names;
  }

  const commands = [];
  for (const step of steps) {
    if (!step?.run) continue;
    if (SETUP_STEP_NAMES.has(step.name)) continue;
    const workdir = String(step['working-directory'] || '').trim();
    const prefix = workdir ? `[${workdir}] ` : '';
    for (const line of normalizeRunLines(step.run)) {
      if (isSetupLine(line)) continue;
      if (jobId.startsWith('compare-')) {
        const outCapture = /^OUT=\$\((.+)\)$/.exec(line);
        if (outCapture) {
          commands.push(`${prefix}${outCapture[1].trim()}`);
          continue;
        }
        if (isCompareSummaryBoilerplate(line)) continue;
      }
      const cleaned = line
        .replace(/\s+2>&1\s*\|\s*tee\s+(?:-a\s+)?\S+$/, '')
        .replace(/\s+\|\s*tee\s+(?:-a\s+)?\S+$/, '')
        .replace(/\s+>>\s*"\$GITHUB_STEP_SUMMARY"$/, '')
        .trim();
      if (cleaned) commands.push(`${prefix}${cleaned}`);
    }
  }
  return commands;
}

/**
 * Verifies live step-level parity between `.github/workflows/regression.yml` +
 * `.github/workflows/fbin.yml` and local preflight constants.
 */
export function verifyWorkflowParity(regressionYmlText, fbinYmlText) {
  const mismatches = [];
  const regDoc = YAML.parse(String(regressionYmlText || ''));
  const fbinDoc = YAML.parse(String(fbinYmlText || ''));
  const regJobs = regDoc?.jobs || {};

  const coverageKeys = Object.keys(REGRESSION_JOB_COVERAGE).sort();
  const workflowKeys = Object.keys(regJobs).sort();
  if (JSON.stringify(coverageKeys) !== JSON.stringify(workflowKeys)) {
    mismatches.push(
      `regression.yml job keys mismatch: coverage=[${coverageKeys.join(', ')}] workflow=[${workflowKeys.join(', ')}]`
    );
  }

  for (const [jobId, mapping] of Object.entries(REGRESSION_JOB_COVERAGE)) {
    if (!mapping.exempt && !ALL_SUITES.includes(mapping.suite) && mapping.suite !== 'windows-ci') {
      mismatches.push(`job '${jobId}' maps to unknown suite '${mapping.suite}'`);
    }
  }

  const playGroups = extractPlayGroupsFromWorkflow(regressionYmlText);
  if (JSON.stringify(playGroups) !== JSON.stringify(PLAY_GROUPS)) {
    mismatches.push(
      `play matrix groups mismatch: expected=${JSON.stringify(PLAY_GROUPS)} actual=${JSON.stringify(playGroups)}`
    );
  }

  const winFiles = extractWindowsCiTestFiles(regressionYmlText);
  const expectedByJob = {
    unit: [`bun test test ${RUST_E2E_PATTERNS.map((p) => `--path-ignore-patterns '${p}'`).join(' ')} --shard=\${{ matrix.shard }}/2`],
    'unit-call-bin-windows': [`bun test ${winFiles.join(' ')} --shard=\${{ matrix.shard }}/2`],
    'matrix-doc': ['bun scripts/matrix/generate-doc.mjs --check'],
    'compare-generated-rust': ['bash pr/.github/scripts/compare-generated-rust.sh base pr'],
    'compare-generated-rust-flows': ['bash pr/.github/scripts/compare-generated-rust-flows.sh base pr'],
    'compare-rust-flow-ir': ['bun pr/.github/scripts/compare-rust-flow-ir.mjs base pr'],
    generated: ['bash pr/.github/scripts/compare-generated.sh base pr'],
    'generated-node': ['bash pr/.github/scripts/compare-generated-packages.sh base pr'],
    play: ['[fnet-reference] frun ${{ matrix.group }}'],
    'fnode-reference': EXAMPLE_COMMANDS.map((e) => `[${e.dir}] ${e.cmd}`),
    'runtime-matrix': [
      'bun scripts/matrix/generate-doc.mjs --check',
      'bun scripts/matrix/run.mjs --markdown-summary',
    ],
    'unit-rust': [
      `bun ${RUST_WINDOWS_TARGET_SCRIPT}`,
      `bun test ${RUST_E2E_PATTERNS.join(' ')} --shard=\${{ matrix.shard }}/4`,
    ],
    'install-no-node': [...INSTALL_NO_NODE_CHECKS],
    conformance: CONFORMANCE_RUNTIMES.map((rt) => `bun scripts/conformance/run.mjs --runtime ${rt}`),
  };

  for (const [jobId, mapping] of Object.entries(REGRESSION_JOB_COVERAGE)) {
    if (mapping.exempt) continue;
    const job = regJobs[jobId];
    if (!job) continue;
    if (jobId === 'fbin') {
      if (job.uses !== './.github/workflows/fbin.yml') {
        mismatches.push(`fbin job uses mismatch: expected './.github/workflows/fbin.yml', got '${job.uses}'`);
      }
      continue;
    }
    const actual = extractJobVerificationCommands(jobId, job);
    const expected = expectedByJob[jobId];
    if (!expected) {
      mismatches.push(`job '${jobId}' has no step-level parity expectation`);
      continue;
    }
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      mismatches.push(
        `job '${jobId}' verification steps mismatch:\n  expected: ${JSON.stringify(expected)}\n  actual:   ${JSON.stringify(actual)}`
      );
    }
  }

  const expectedFbinCmds = FBIN_CHECKS.map((c) =>
    c.kind === 'bun-test' ? `bun test ${c.target}` : c.kind === 'bun' ? `bun ${c.target}` : `node ${c.target}`
  );
  const actualFbinCmds = extractJobVerificationCommands('lifecycle', fbinDoc?.jobs?.lifecycle);
  if (JSON.stringify(actualFbinCmds) !== JSON.stringify(expectedFbinCmds)) {
    mismatches.push(
      `fbin.yml lifecycle verification steps mismatch:\n  expected: ${JSON.stringify(expectedFbinCmds)}\n  actual:   ${JSON.stringify(actualFbinCmds)}`
    );
  }

  for (const [wfName, doc] of [['regression.yml', regDoc], ['fbin.yml', fbinDoc]]) {
    for (const [jobId, job] of Object.entries(doc?.jobs || {})) {
      for (const step of job?.steps || []) {
        const run = String(step?.run || '');
        if (/\|\s*tee\b/.test(run) && !/\bset\s+-[a-zA-Z]*o\s+pipefail\b/.test(run)) {
          mismatches.push(`${wfName} job '${jobId}' pipes to tee without pipefail`);
        }
      }
    }
  }

  return { ok: mismatches.length === 0, mismatches };
}

const SUITE_TO_CI_JOB = {
  fast: 'unit',
  'windows-ci': 'unit-call-bin-windows',
  'rust-e2e': 'unit-rust',
  conformance: 'conformance',
  examples: 'fnode-reference',
  matrix: 'runtime-matrix',
  fbin: 'fbin',
  'install-no-node': 'install-no-node',
};

const COMPARE_TO_CI_JOB = {
  'compare-generated': 'generated',
  'compare-generated-packages': 'generated-node',
  'compare-generated-rust': 'compare-generated-rust',
  'compare-generated-rust-flows': 'compare-generated-rust-flows',
  'compare-rust-flow-ir': 'compare-rust-flow-ir',
};

/**
 * Returns warnings for any suite or sub-check whose measured runtime (divided by the
 * workflow's matrix shard count when `jobShardCounts` is provided) exceeds `threshold`
 * (default 70%) of its corresponding GitHub Actions job `timeout-minutes`.
 */
export function computeTimeoutWarnings(results, jobTimeouts = {}, threshold = 0.7, jobShardCounts = {}) {
  const warnings = [];
  const pushIfOver = ({ os: osName, suite, target, jobId, ms }) => {
    const limitMinutes = Number(jobTimeouts?.[jobId]);
    if (!Number.isFinite(limitMinutes) || limitMinutes <= 0) return;
    const rawShards = Number(jobShardCounts?.[jobId]);
    const shardCount = Number.isInteger(rawShards) && rawShards > 1 ? rawShards : 1;
    const limitMs = limitMinutes * 60_000;
    const totalMs = Number(ms) || 0;
    const measured = totalMs / shardCount;
    if (measured > threshold * limitMs) {
      warnings.push({
        os: osName,
        suite,
        target,
        jobId,
        ms: measured,
        totalMs,
        shardCount,
        limitMs,
        timeoutMinutes: limitMinutes,
        pct: (measured / limitMs) * 100,
      });
    }
  };

  for (const res of results || []) {
    for (const [suite, jobId] of Object.entries(SUITE_TO_CI_JOB)) {
      const s = res?.suites?.[suite];
      if (s && typeof s.ms === 'number') {
        pushIfOver({ os: res.os, suite, target: suite, jobId, ms: s.ms });
      }
    }
    for (const f of res?.fileTimes || []) {
      if (f?.suite === 'play') {
        pushIfOver({ os: res.os, suite: 'play', target: f.file, jobId: 'play', ms: f.ms });
      } else if (f?.suite === 'compares') {
        const jobId = COMPARE_TO_CI_JOB[f.file];
        if (jobId) {
          pushIfOver({ os: res.os, suite: 'compares', target: f.file, jobId, ms: f.ms });
        }
      }
    }
  }

  warnings.sort((a, b) => b.pct - a.pct);
  return warnings;
}

/**
 * Selects leftover Flownet preflight Docker volumes to remove at start-of-run.
 * When `keepCache` is true, shared cache volumes are preserved and only other
 * labelled (e.g. orphaned per-run) volumes are selected.
 * When `keepCache` is false, all labelled volumes plus known shared cache
 * volumes (including legacy unlabelled ones) are returned.
 */
export function selectLeftoverPreflightVolumes(labelledVolumes = [], { keepCache = false } = {}) {
  const shared = new Set(SHARED_CACHE_VOLUMES);
  const cleaned = [...new Set(
    (labelledVolumes || []).map((v) => String(v || '').trim()).filter(Boolean)
  )];
  if (keepCache) {
    return cleaned.filter((v) => !shared.has(v));
  }
  return [...new Set([...cleaned, ...SHARED_CACHE_VOLUMES])];
}

/**
 * Encodes a PowerShell script as UTF-16LE base64 for `powershell.exe -EncodedCommand`
 * so zero quoting is lost across `prlctl exec`.
 */
export function encodePowerShellCommand(script) {
  return Buffer.from(String(script), 'utf16le').toString('base64');
}

/**
 * Formats milliseconds into compact human-readable durations (`420ms`, `12.4s`, `3m12s`).
 */
export function formatDuration(ms) {
  const n = Math.max(0, Number(ms) || 0);
  if (n < 1000) return `${Math.round(n)}ms`;
  const totalSec = n / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = Math.round(totalSec % 60);
  if (secs === 60) return `${mins + 1}m00s`;
  return `${mins}m${String(secs).padStart(2, '0')}s`;
}

/**
 * Parses Bun test output (`N pass`, `M fail`, `K skip`) into counts.
 */
export function parseBunTestCounts(text) {
  const s = String(text || '');
  let pass = 0;
  let fail = 0;
  let skip = 0;
  const passMatches = [...s.matchAll(/^\s*(\d+)\s+pass\s*$/gm)];
  const failMatches = [...s.matchAll(/^\s*(\d+)\s+fail\s*$/gm)];
  const skipMatches = [...s.matchAll(/^\s*(\d+)\s+skip\s*$/gm)];
  if (passMatches.length > 0) pass = Number(passMatches[passMatches.length - 1][1]);
  if (failMatches.length > 0) fail = Number(failMatches[failMatches.length - 1][1]);
  if (skipMatches.length > 0) skip = Number(skipMatches[skipMatches.length - 1][1]);
  return { pass, fail, skip };
}

/**
 * Parses `scripts/conformance/run.mjs` summary line:
 * `Conformance (bun): 139 passed, 0 failed, 0 via deviations.yml (...)`
 */
export function parseConformanceCounts(text) {
  const s = String(text || '');
  const m = s.match(/Conformance\s*\([^)]+\):\s*(\d+)\s+passed,\s*(\d+)\s+failed(?:,\s*(\d+)\s+via deviations\.yml)?/);
  if (!m) return { pass: 0, fail: 0, deviations: 0 };
  return {
    pass: Number(m[1]),
    fail: Number(m[2]),
    deviations: m[3] ? Number(m[3]) : 0,
  };
}

/**
 * Extracts the exact `bun test ...` file list from the `unit-call-bin-windows` job
 * in `.github/workflows/regression.yml` so the Windows preflight leg stays 1:1 with CI.
 */
export function extractWindowsCiTestFiles(regressionYmlText) {
  const s = String(regressionYmlText || '');
  const jobIdx = s.indexOf('unit-call-bin-windows:');
  if (jobIdx === -1) return [];
  // Slice up to the next top-level job definition (`\n  <job-id>:`)
  const afterJob = s.slice(jobIdx + 'unit-call-bin-windows:'.length);
  const nextJobMatch = afterJob.match(/\n  [a-zA-Z0-9_-]+:/);
  const jobBlock = nextJobMatch ? afterJob.slice(0, nextJobMatch.index) : afterJob;
  const runMatch = jobBlock.match(/run:\s*bun test\s+([^\n]+)/);
  if (!runMatch) return [];
  return runMatch[1]
    .trim()
    .split(/\s+/)
    .filter((tok) => tok.startsWith('test/') && tok.endsWith('.test.js'));
}

/**
 * Extracts the JSON summary payload delimited by JSON_BEGIN / JSON_END from inner runner stdout.
 */
export function extractPreflightJson(stdout) {
  const s = String(stdout || '');
  const start = s.lastIndexOf(JSON_BEGIN);
  if (start === -1) return null;
  const bodyStart = start + JSON_BEGIN.length;
  const end = s.indexOf(JSON_END, bodyStart);
  if (end === -1) return null;
  const raw = s.slice(bodyStart, end).trim();
  return JSON.parse(raw);
}

/**
 * Formats one concise summary line per OS.
 */
export function formatOsSummaryLine(result) {
  const label = `${result.os}:`.padEnd(9);
  const status = result.ok ? 'PASS' : 'FAIL';
  const parts = [];

  if (result.suites?.['windows-ci']) {
    const w = result.suites['windows-ci'];
    parts.push(`windows-ci=${w.pass}/${w.pass + w.fail}`);
  }
  if (result.suites?.fast) {
    const f = result.suites.fast;
    parts.push(`fast=${f.pass}/${f.pass + f.fail}`);
  }
  if (result.suites?.['rust-e2e']) {
    const r = result.suites['rust-e2e'];
    parts.push(`rust-e2e=${r.pass}/${r.pass + r.fail}`);
  }
  if (result.suites?.window) {
    const w = result.suites.window;
    parts.push(`window=${w.pass}/${w.pass + w.fail}`);
  }
  if (result.suites?.image) {
    const im = result.suites.image;
    parts.push(`image=${im.pass}/${im.pass + im.fail}`);
  }
  if (result.suites?.conformance) {
    const c = result.suites.conformance;
    const sub = [];
    if (c.bun) sub.push(`bun:${c.bun.pass}/${c.bun.pass + c.bun.fail}`);
    if (c.rust) sub.push(`rust:${c.rust.pass}/${c.rust.pass + c.rust.fail}`);
    if (sub.length > 0) parts.push(`conformance=${sub.join(',')}`);
  }
  if (result.suites?.compares) {
    const cmp = result.suites.compares;
    parts.push(`compares=${cmp.pass}/${cmp.pass + cmp.fail}${cmp.differ ? ` (${cmp.differ} differ)` : ''}`);
  }
  if (result.suites?.play) {
    const p = result.suites.play;
    parts.push(`play=${p.pass}/${p.pass + p.fail}`);
  }
  if (result.suites?.['play-solo']) {
    const ps = result.suites['play-solo'];
    parts.push(`play-solo=${ps.pass}/${ps.pass + ps.fail}`);
  }
  if (result.suites?.examples) {
    const ex = result.suites.examples;
    parts.push(`examples=${ex.pass}/${ex.pass + ex.fail}`);
  }
  if (result.suites?.matrix) {
    const mx = result.suites.matrix;
    parts.push(`matrix=${mx.pass}/${mx.pass + mx.fail}`);
  }
  if (result.suites?.fbin) {
    const fb = result.suites.fbin;
    parts.push(`fbin=${fb.pass}/${fb.pass + fb.fail}`);
  }
  if (result.suites?.['install-no-node']) {
    const nn = result.suites['install-no-node'];
    parts.push(`no-node=${nn.pass}/${nn.pass + nn.fail}`);
  }
  if (result.error && parts.length === 0) {
    parts.push(`error=${result.error}`);
  }

  return `${label} ${status}  ${parts.join('  ')}  (${formatDuration(result.wallMs)})`;
}

/**
 * Computes the slowest N test files across OS results (default 10), including share of test wall time.
 */
export function computeSlowestFiles(results, limit = 10) {
  const entries = [];
  for (const res of results) {
    const files = Array.isArray(res.fileTimes) ? res.fileTimes : [];
    const totalTestMs = files.reduce((acc, f) => acc + (Number(f.ms) || 0), 0) || 1;
    for (const f of files) {
      entries.push({
        os: res.os,
        suite: f.suite,
        file: f.file,
        ms: Number(f.ms) || 0,
        pct: ((Number(f.ms) || 0) / totalTestMs) * 100,
        ok: Boolean(f.ok),
      });
    }
  }
  entries.sort((a, b) => b.ms - a.ms);
  return entries.slice(0, limit);
}

/**
 * Formats the single pasteable overall line for PR bodies.
 */
export function formatPrPreflightLine(results, { headSha = 'HEAD', baseSha = 'main' } = {}) {
  const allOk = results.length > 0 && results.every((r) => r.ok);
  const status = allOk ? 'PASS' : 'FAIL';
  const osName = { macos: 'macOS', linux: 'Linux', windows: 'Windows' };
  const osSummaries = results.map((r) => {
    const name = osName[r.os] || r.os;
    const mark = r.ok ? '✓' : '✗';
    const counts = [];
    if (r.suites?.['windows-ci']) counts.push(`win ${r.suites['windows-ci'].pass}/${r.suites['windows-ci'].pass + r.suites['windows-ci'].fail}`);
    if (r.suites?.fast) counts.push(`fast ${r.suites.fast.pass}/${r.suites.fast.pass + r.suites.fast.fail}`);
    if (r.suites?.['rust-e2e']) counts.push(`rust ${r.suites['rust-e2e'].pass}/${r.suites['rust-e2e'].pass + r.suites['rust-e2e'].fail}`);
    if (r.suites?.window) counts.push(`win-crate ${r.suites.window.pass}/${r.suites.window.pass + r.suites.window.fail}`);
    if (r.suites?.image) counts.push(`image ${r.suites.image.pass}/${r.suites.image.pass + r.suites.image.fail}`);
    if (r.suites?.conformance) {
      const c = r.suites.conformance;
      const totP = (c.bun?.pass || 0) + (c.rust?.pass || 0);
      const totN = totP + (c.bun?.fail || 0) + (c.rust?.fail || 0);
      counts.push(`conf ${totP}/${totN}`);
    }
    if (r.suites?.compares) counts.push(`cmp ${r.suites.compares.pass}/${r.suites.compares.pass + r.suites.compares.fail}${r.suites.compares.differ ? ` (${r.suites.compares.differ} differ)` : ''}`);
    if (r.suites?.play) counts.push(`play ${r.suites.play.pass}/${r.suites.play.pass + r.suites.play.fail}`);
    if (r.suites?.['play-solo']) counts.push(`play-solo ${r.suites['play-solo'].pass}/${r.suites['play-solo'].pass + r.suites['play-solo'].fail}`);
    if (r.suites?.examples) counts.push(`ex ${r.suites.examples.pass}/${r.suites.examples.pass + r.suites.examples.fail}`);
    if (r.suites?.matrix) counts.push(`mx ${r.suites.matrix.pass}/${r.suites.matrix.pass + r.suites.matrix.fail}`);
    if (r.suites?.fbin) counts.push(`fbin ${r.suites.fbin.pass}/${r.suites.fbin.pass + r.suites.fbin.fail}`);
    if (r.suites?.['install-no-node']) {
      const nn = r.suites['install-no-node'];
      counts.push(`no-node ${nn.pass}/${nn.pass + nn.fail}`);
    }
    const detail = counts.length > 0 ? ` ${counts.join(', ')}` : '';
    return `${name} ${mark} (${formatDuration(r.wallMs)}${detail})`;
  });
  return `Preflight: ${status} — ${osSummaries.join(' | ')} [${headSha} vs ${baseSha}]`;
}

export const SLEEP_JUMP_THRESHOLD_MS = 60_000;

/**
 * Parses `pmset -g batt` stdout on macOS to determine whether the machine is on battery power.
 */
export function parsePmsetBatteryOutput(text) {
  const s = String(text || '');
  const m = /Now drawing from '([^']+)'/.exec(s);
  if (!m) return { onBattery: false, source: null };
  const source = m[1];
  return { onBattery: source === 'Battery Power', source };
}

/**
 * Detects machine sleep during a preflight run by comparing wall-clock elapsed time
 * against monotonic elapsed time. No timer is used, so blocked synchronous calls never
 * trigger false positives and short naps accumulate naturally.
 */
export function createSleepMonitor({
  wallNow = () => Date.now(),
  monoNow = () => performance.now(),
  thresholdMs = SLEEP_JUMP_THRESHOLD_MS,
} = {}) {
  const startWall = wallNow();
  const startMono = monoNow();
  let sleptMs = 0;

  const measure = () => {
    const diff = (wallNow() - startWall) - (monoNow() - startMono);
    sleptMs = diff > thresholdMs ? Math.round(diff) : 0;
    return sleptMs;
  };

  const sleptMinutes = () => (sleptMs > 0 ? Math.max(1, Math.round(sleptMs / 60_000)) : 0);

  const formatVoidMessage = () => {
    if (sleptMs <= 0) return null;
    return `the machine slept ${sleptMinutes()} min: this run is void`;
  };

  return {
    get totalSleepMs() {
      return sleptMs;
    },
    measure,
    sleptMinutes,
    formatVoidMessage,
  };
}

/**
 * Parses CLI flags for `scripts/preflight/run.mjs`.
 */
export function parsePreflightArgs(argv) {
  const opts = {
    oses: [...ALL_OSES],
    suites: [...ALL_SUITES],
    baseRef: 'origin/main',
    image: 'fnet-preflight:bun1.5.0',
    vm: 'Windows 11',
    strictCompares: false,
    buildImage: false,
    keepCache: false,
    keepTemp: false,
    skipWindows: false,
    onBattery: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') {
      opts.help = true;
    } else if (a === '--os' && argv[i + 1]) {
      opts.oses = argv[++i].split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    } else if (a.startsWith('--os=')) {
      opts.oses = a.slice(5).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    } else if (a === '--suites' && argv[i + 1]) {
      opts.suites = argv[++i].split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    } else if (a.startsWith('--suites=')) {
      opts.suites = a.slice(9).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    } else if (a === '--base' && argv[i + 1]) {
      opts.baseRef = argv[++i];
    } else if (a.startsWith('--base=')) {
      opts.baseRef = a.slice(7);
    } else if (a === '--image' && argv[i + 1]) {
      opts.image = argv[++i];
    } else if (a.startsWith('--image=')) {
      opts.image = a.slice(8);
    } else if (a === '--vm' && argv[i + 1]) {
      opts.vm = argv[++i];
    } else if (a.startsWith('--vm=')) {
      opts.vm = a.slice(5);
    } else if (a === '--strict-compares') {
      opts.strictCompares = true;
    } else if (a === '--build-image') {
      opts.buildImage = true;
    } else if (a === '--keep-cache') {
      opts.keepCache = true;
    } else if (a === '--keep-temp') {
      opts.keepTemp = true;
    } else if (a === '--skip-windows') {
      opts.skipWindows = true;
    } else if (a === '--on-battery') {
      opts.onBattery = true;
    } else if (a === '--json') {
      opts.json = true;
    } else {
      throw new Error(`Unknown preflight argument: ${a}`);
    }
  }

  if (opts.skipWindows) {
    opts.oses = opts.oses.filter((o) => o !== 'windows');
  }
  for (const o of opts.oses) {
    if (!ALL_OSES.includes(o)) {
      throw new Error(`Unknown OS '${o}'. Expected one of: ${ALL_OSES.join(', ')}`);
    }
  }
  for (const s of opts.suites) {
    if (!KNOWN_SUITES.includes(s)) {
      throw new Error(`Unknown suite '${s}'. Expected one of: ${KNOWN_SUITES.join(', ')}`);
    }
  }
  return opts;
}

const NON_PROFILE_DIRS = new Set(['build', 'deps', 'examples', 'incremental', '.fingerprint', 'tmp']);
const normPosix = (p) => path.posix.normalize(String(p || '')).replace(/\/+$/, '');
const listEnts = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } };
const isTopBin = (e) => e.isFile() && !e.name.endsWith('.d') && !e.name.startsWith('.');
const inoKey = (p) => { try { const s = fs.lstatSync(p); return s.ino ? `${s.dev}:${s.ino}` : ''; } catch { return ''; } };

// Parses Cargo dep-info (`.d`) source paths; returns null when empty/unreadable.
export function parseDepInfoSources(text) {
  const out = [];
  for (const raw of String(text || '').replace(/\\\r?\n/g, ' ').split(/\r?\n/)) {
    const line = raw.trim();
    const sep = line.indexOf(': ');
    if (sep === -1) continue;
    for (const m of line.slice(sep + 2).matchAll(/(?:\\ |\S)+/g)) out.push(m[0].replace(/\\ /g, ' '));
  }
  return out.length > 0 ? out : null;
}

function excludedCargoPrefixes({ cargoHome, rustupHome, realHome, emptyHome } = {}) {
  const dirs = [
    ...[cargoHome, realHome && path.join(realHome, '.cargo'), emptyHome && path.join(emptyHome, '.cargo')].filter(Boolean).flatMap((c) => [path.join(c, 'registry'), path.join(c, 'git')]),
    ...[rustupHome, realHome && path.join(realHome, '.rustup'), emptyHome && path.join(emptyHome, '.rustup')].filter(Boolean),
  ];
  const out = new Set();
  for (const d of dirs) { out.add(normPosix(d)); try { out.add(normPosix(fs.realpathSync(d))); } catch {} }
  return [...out].filter(Boolean);
}

function isExcludedPath(p, excluded) {
  const hit = (x) => { const n = normPosix(x); return excluded.some((pre) => n === pre || n.startsWith(`${pre}/`)); };
  if (hit(p)) return true;
  try { return hit(fs.realpathSync(p)); } catch { return false; }
}

function listCargoProfiles(targetDir) {
  const out = [];
  const add = (d) => { if (fs.existsSync(path.join(d, 'build'))) out.push(d); };
  for (const e of listEnts(targetDir).filter((x) => x.isDirectory())) {
    if (e.name === 'debug' || e.name === 'release') add(path.join(targetDir, e.name));
    else if (!NON_PROFILE_DIRS.has(e.name)) { add(path.join(targetDir, e.name, 'debug')); add(path.join(targetDir, e.name, 'release')); }
  }
  return out;
}

function dirBytes(dir) {
  let total = 0;
  for (const e of listEnts(dir)) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += dirBytes(p);
    else if (e.isFile()) { try { total += fs.lstatSync(p).size; } catch {} }
  }
  return total;
}

function depFileIsLocal(df, excluded) {
  try { const srcs = parseDepInfoSources(fs.readFileSync(df, 'utf8')); return Boolean(srcs) && srcs.every((s) => !isExcludedPath(s, excluded)); }
  catch { return false; }
}

// Snapshots Cargo 1.101+ `<profile>/build/<crate>/<hash>` dirs (Linux container).
export function snapshotCargoTarget(targetDir) {
  const snap = new Map();
  for (const profile of listCargoProfiles(targetDir)) {
    const buildDir = path.join(profile, 'build');
    const hashes = new Set();
    for (const c of listEnts(buildDir).filter((e) => e.isDirectory())) {
      for (const h of listEnts(path.join(buildDir, c.name)).filter((e) => e.isDirectory())) hashes.add(`${c.name}/${h.name}`);
    }
    snap.set(profile, hashes);
  }
  return snap;
}

// Removes newly added `<profile>/build/<crate>/<hash>` dirs (and hard-linked top-level bins)
// whose dep-info sources lie strictly outside registry/git/rustup. Returns freed bytes.
export function cleanLocalCargoCrates(targetDir, before, opts = {}) {
  const excluded = excludedCargoPrefixes(opts);
  let freed = 0;
  for (const profile of listCargoProfiles(targetDir)) {
    const prev = before?.get(profile) || new Set();
    const binsByIno = new Map();
    for (const e of listEnts(profile).filter(isTopBin)) {
      const k = inoKey(path.join(profile, e.name));
      if (k) binsByIno.set(k, [...(binsByIno.get(k) || []), e.name]);
    }
    const buildDir = path.join(profile, 'build');
    for (const c of listEnts(buildDir).filter((e) => e.isDirectory())) {
      const crateDir = path.join(buildDir, c.name);
      for (const h of listEnts(crateDir).filter((e) => e.isDirectory() && !prev.has(`${c.name}/${e.name}`))) {
        const hashDir = path.join(crateDir, h.name);
        const depFiles = [];
        const matchedBins = new Set();
        for (const o of listEnts(path.join(hashDir, 'out')).filter((e) => e.isFile())) {
          const op = path.join(hashDir, 'out', o.name);
          if (o.name.endsWith('.d')) depFiles.push(op);
          else for (const bn of binsByIno.get(inoKey(op)) || []) {
            matchedBins.add(bn);
            if (fs.existsSync(path.join(profile, `${bn}.d`))) depFiles.push(path.join(profile, `${bn}.d`));
          }
        }
        if (depFiles.length === 0 || !depFiles.every((df) => depFileIsLocal(df, excluded))) continue;
        freed += dirBytes(hashDir);
        for (const bn of matchedBins) { try { fs.unlinkSync(path.join(profile, bn)); } catch {} try { fs.unlinkSync(path.join(profile, `${bn}.d`)); } catch {} }
        try { fs.rmSync(hashDir, { recursive: true, force: true }); } catch {}
      }
      try { if (listEnts(crateDir).length === 0) fs.rmdirSync(crateDir); } catch {}
    }
  }
  return freed;
}
