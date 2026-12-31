#!/usr/bin/env bun
/**
 * `bun run preflight`: local 3-OS preflight harness (macOS host + Linux Docker + Windows 11 Parallels VM).
 *
 * Mirrors the full `.github/workflows/regression.yml` and `.github/workflows/fbin.yml` suites
 * (`fast`, `rust-e2e`, `conformance` Bun+Rust, `compares` against the merge-base with `origin/main`,
 * `play`, `examples`, `matrix`, `fbin`, and `install-no-node`), running every suite with an empty
 * temporary `HOME` across two parallel lanes per Unix OS (with a barrier keeping `play` and
 * `rust-e2e` off port 8791 at the same time). Prints per-OS summaries, any >70% CI timeout warnings,
 * slowest 10 entries, system load averages, and a single pasteable line for PR bodies. Exits non-zero
 * on any failure.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  ALL_OSES,
  ALL_SUITES,
  DOCKER_LABEL,
  SHARED_CACHE_VOLUMES,
  computeTimeoutWarnings,
  createSleepMonitor,
  encodePowerShellCommand,
  extractPreflightJson,
  formatDuration,
  formatOsSummaryLine,
  formatPrPreflightLine,
  formatSkippedTestLines,
  formatSoloPlaySummaryLines,
  computeSlowestFiles,
  needsTwoLanes,
  parsePmsetBatteryOutput,
  parsePreflightArgs,
  parseWorkflowJobShardCounts,
  parseWorkflowJobTimeouts,
  requiredDockerFreeSpaceMb,
  selectLeftoverPreflightVolumes,
  selectStaleStageDirs,
  selectStaleTmpFnetDirs,
  parseGitWorktreePaths,
  shouldClearCargoCache,
  DEFAULT_CARGO_CACHE_CAP_BYTES,
} from './lib.mjs';

const REPO_ROOT = path.resolve(import.meta.dir, '..', '..');

function printHelp() {
  console.log(`Usage: bun run preflight [options]

Options:
  --os <list>           Comma-separated OSes to run (default: ${ALL_OSES.join(',')})
  --suites <list>       Comma-separated suites (default: ${ALL_SUITES.join(',')})
  --base <ref>          Git ref for compares against main (default: origin/main)
  --image <name>        Docker image (default: fnet-preflight:bun1.5.0)
  --vm <name>           Parallels Windows VM name (default: Windows 11)
  --build-image         Build Docker image from scripts/preflight/Dockerfile before running
  --keep-cache          Keep labelled Linux Docker cache volumes after the run (default: remove volumes at end of run)
  --strict-compares     Fail when generated code differs from the base (default: say so in the summary)
  --skip-windows        Convenience alias to omit windows from --os
  --on-battery          Allow starting on battery power on macOS
  --keep-temp           Keep temporary staging directories for debugging
  --json                Also print raw JSON report at the end
  -h, --help            Show this help

Notes:
  Snapshots include tracked and non-ignored working-tree files (excluding node_modules and .workspace).
  The staged git index tracks git-cached files (tracked.list from 'git ls-files --cached') so repo guards
  match CI, and every OS installs dependencies cleanly with 'bun install --frozen-lockfile --ignore-scripts'.
`);
}

function runSyncChecked(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, ...opts });
  if (r.status !== 0 || r.error) {
    throw new Error(
      `${cmd} ${args.join(' ')} failed (${r.status}): ${r.stderr || r.stdout || r.error?.message || ''}`
    );
  }
  return r.stdout;
}

function measureDirSizeBytes(dirPath) {
  const du = spawnSync('du', ['-sk', dirPath], { encoding: 'utf8', timeout: 30_000 });
  if (du.status === 0 && du.stdout) {
    const kb = Number(du.stdout.trim().split(/\s+/)[0]);
    if (Number.isFinite(kb) && kb >= 0) return kb * 1024;
  }
  let total = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop();
    let list;
    try { list = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const ent of list) {
      const full = path.join(cur, ent.name);
      try {
        if (ent.isSymbolicLink()) continue;
        if (ent.isDirectory()) stack.push(full);
        else total += fs.statSync(full).size;
      } catch {}
    }
  }
  return total;
}

function newestDirMtimeMs(dirPath, rootMtimeMs) {
  let newest = rootMtimeMs;
  let children;
  try {
    children = fs.readdirSync(dirPath);
  } catch {
    return newest;
  }
  for (const name of children) {
    try {
      const st = fs.lstatSync(path.join(dirPath, name));
      if (Number.isFinite(st.mtimeMs) && st.mtimeMs > newest) newest = st.mtimeMs;
    } catch {}
  }
  return newest;
}

function hasLinkedGitFile(dirPath) {
  try {
    return fs.lstatSync(path.join(dirPath, '.git')).isFile();
  } catch {
    return false;
  }
}

export function sweepStaleTmpFnetDirs({ dryRun = false } = {}) {
  if (process.platform === 'win32') return [];
  // Fail closed: skip the sweep if ANY protection probe fails.
  const psRes = spawnSync('ps', ['-axo', 'args='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 10_000 });
  if (psRes.status !== 0 || psRes.error) return [];
  const lsofRes = spawnSync('lsof', ['-d', 'cwd', '-Fn'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 10_000 });
  if (lsofRes.status !== 0 || lsofRes.error) return [];
  const wtRes = spawnSync('git', ['worktree', 'list', '--porcelain'], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 10_000 });
  if (wtRes.status !== 0 || wtRes.error) return [];

  const activeProcessLines = String(psRes.stdout || '').split(/\r?\n/).filter(Boolean);
  for (const line of String(lsofRes.stdout || '').split(/\r?\n/)) {
    if (line.startsWith('n/')) activeProcessLines.push(line.slice(1));
  }

  const registeredWorktrees = new Set();
  for (const wt of parseGitWorktreePaths(wtRes.stdout || '')) {
    registeredWorktrees.add(wt);
    try { registeredWorktrees.add(fs.realpathSync(wt)); } catch {}
  }

  const tmpRoot = os.tmpdir();
  let names;
  try { names = fs.readdirSync(tmpRoot); } catch { return []; }
  const entries = [];
  for (const name of names) {
    if (!name.startsWith('fnet-')) continue;
    const fullPath = path.join(tmpRoot, name);
    try {
      const st = fs.lstatSync(fullPath);
      if (!st.isDirectory()) continue;
      let realPath = fullPath;
      try { realPath = fs.realpathSync(fullPath); } catch {}
      entries.push({
        name,
        fullPath,
        realPath,
        mtimeMs: st.mtimeMs,
        newestMtimeMs: newestDirMtimeMs(fullPath, st.mtimeMs),
        hasDotGitFile: hasLinkedGitFile(fullPath),
      });
    } catch {}
  }

  const stale = selectStaleTmpFnetDirs(entries, {
    nowMs: Date.now(),
    registeredWorktrees,
    activeProcessLines,
    excludedNames: new Set(['fnet-preflight-macos-cargo-target']),
  });
  if (dryRun) return stale.map((ent) => ent.fullPath);

  const removed = [];
  for (const ent of stale) {
    try {
      fs.rmSync(ent.fullPath, { recursive: true, force: true });
      removed.push(ent.fullPath);
    } catch {}
  }
  if (removed.length > 0) {
    process.stderr.write(`[preflight] swept ${removed.length} stale fnet-* temp dir(s) older than 1 day from ${tmpRoot}.\n`);
  }
  return removed;
}

function spawnAsync(cmd, args, { cwd, env = process.env, streamStderrPrefix = null, stdinFile = null, timeoutMs = 60 * 60 * 1000 } = {}) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const child = spawn(cmd, args, { cwd, env, stdio: [stdinFile ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    if (stdinFile && child.stdin) {
      child.stdin.on('error', () => {});
      const rs = fs.createReadStream(stdinFile);
      rs.on('error', () => { try { child.stdin.end(); } catch {} });
      rs.pipe(child.stdin);
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);

    child.stdout.on('data', (c) => {
      stdout += c.toString('utf8');
    });
    child.stderr.on('data', (c) => {
      const s = c.toString('utf8');
      stderr += s;
      if (streamStderrPrefix) {
        for (const line of s.split('\n')) {
          if (line.trim()) process.stderr.write(`${line}\n`);
        }
      }
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ status: 1, stdout, stderr: `${stderr}\n${err.message}`, ms: Math.round(performance.now() - t0), timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        status: timedOut ? 124 : (code ?? 1),
        stdout,
        stderr,
        ms: Math.round(performance.now() - t0),
        timedOut,
      });
    });
  });
}

function resolveGitSha(ref) {
  const r = spawnSync('git', ['rev-parse', '--short', ref], { cwd: REPO_ROOT, encoding: 'utf8' });
  if (r.status === 0) return r.stdout.trim();
  return null;
}

function resolveBaseRef(requested) {
  if (resolveGitSha(requested)) return requested;
  if (requested === 'origin/main' && resolveGitSha('main')) return 'main';
  throw new Error(`Cannot resolve git base ref '${requested}'. Run 'git fetch origin main' or pass --base <ref>.`);
}

function resolveMergeBase(ref) {
  const r = spawnSync('git', ['merge-base', 'HEAD', ref], { cwd: REPO_ROOT, encoding: 'utf8' });
  if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  return ref;
}

/**
 * Exports a clean snapshot of the current repo working tree (tracked + non-ignored untracked files,
 * excluding node_modules/.workspace/target/.git) into `destDir` AND a `.tar` archive at `tarPath`.
 */
function exportWorkingTreeSnapshot(destDir, tarPath, trackedListPath) {
  fs.mkdirSync(destDir, { recursive: true });
  const listOut = runSyncChecked(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    { cwd: REPO_ROOT }
  );
  const files = listOut
    .split('\0')
    .filter(Boolean)
    .filter((rel) => {
      if (rel === 'node_modules' || rel.startsWith('node_modules/')) return false;
      if (rel.includes('/.workspace/') || rel.startsWith('.workspace/')) return false;
      return fs.existsSync(path.join(REPO_ROOT, rel));
    });

  const trackedOut = runSyncChecked('git', ['ls-files', '--cached', '-z'], { cwd: REPO_ROOT });
  const trackedFiles = trackedOut
    .split('\0')
    .filter(Boolean)
    .filter((rel) => fs.existsSync(path.join(REPO_ROOT, rel)));
  fs.writeFileSync(trackedListPath, trackedFiles.join('\0'), 'utf8');

  const fileListPath = `${tarPath}.files`;
  fs.writeFileSync(fileListPath, files.join('\0'), 'utf8');
  const tarEnv = { ...process.env, COPYFILE_DISABLE: '1' };
  const darwinTarFlags = process.platform === 'darwin' ? ['--no-mac-metadata', '--no-xattrs'] : [];
  try {
    runSyncChecked('tar', [...darwinTarFlags, '-cf', tarPath, '--null', '-T', fileListPath], {
      cwd: REPO_ROOT,
      env: tarEnv,
    });
    runSyncChecked('tar', ['-xf', tarPath, '-C', destDir], { env: tarEnv });
  } finally {
    try { fs.unlinkSync(fileListPath); } catch {}
  }
}

function exportGitRefSnapshot(ref, destDir, tarPath) {
  fs.mkdirSync(destDir, { recursive: true });
  runSyncChecked('git', ['archive', '--format=tar', '-o', tarPath, ref], { cwd: REPO_ROOT });
  runSyncChecked('tar', ['-xf', tarPath, '-C', destDir]);
}

const DOCKERFILE_SHA_LABEL = 'com.fnet.preflight.dockerfile-sha';

function computeDockerfileSha() {
  const content = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'preflight', 'Dockerfile'));
  return crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
}

function ensureDockerImage(image, buildImage) {
  const expectedSha = computeDockerfileSha();
  if (!buildImage) {
    const chk = spawnSync(
      'docker',
      ['image', 'inspect', '--format', `{{index .Config.Labels "${DOCKERFILE_SHA_LABEL}"}}`, image],
      { encoding: 'utf8', timeout: 15_000 }
    );
    if (chk.status === 0 && String(chk.stdout || '').trim() === expectedSha) return;
  }
  const dockerfileDir = path.join(REPO_ROOT, 'scripts', 'preflight');
  process.stderr.write(`[preflight:linux] building Docker image ${image} from scripts/preflight/Dockerfile...\n`);
  runSyncChecked(
    'docker',
    ['build', '--label', DOCKER_LABEL, '--label', `${DOCKERFILE_SHA_LABEL}=${expectedSha}`, '-t', image, dockerfileDir],
    {
      cwd: REPO_ROOT,
      stdio: 'inherit',
    }
  );
  // Prune only dangling images carrying our own label (never -a, never unfiltered).
  spawnSync('docker', ['image', 'prune', '-f', '--filter', `label=${DOCKER_LABEL}`], {
    encoding: 'utf8',
    timeout: 30_000,
  });
}

function checkDockerFreeSpaceMb(image) {
  const r = spawnSync(
    'docker',
    ['run', '--rm', '--label', DOCKER_LABEL, '--entrypoint', 'sh', image, '-c', "df -Pm / | awk 'NR==2{print $4}'"],
    { encoding: 'utf8', timeout: 20_000 }
  );
  if (r.status !== 0) return null;
  const mb = Number(String(r.stdout || '').trim());
  return Number.isFinite(mb) ? mb : null;
}

function cleanupLeftoverPreflightVolumes({ keepCache = false } = {}) {
  const labelledRes = spawnSync(
    'docker',
    ['volume', 'ls', '-q', '--filter', `label=${DOCKER_LABEL}`],
    { encoding: 'utf8', timeout: 15_000 }
  );
  const found = labelledRes.status === 0
    ? String(labelledRes.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean)
    : [];

  let candidates = selectLeftoverPreflightVolumes(found, { keepCache });
  if (!keepCache) {
    // Only remove exact matches of our legacy unlabelled shared cache volumes if they exist.
    const allRes = spawnSync('docker', ['volume', 'ls', '--format', '{{.Name}}'], {
      encoding: 'utf8',
      timeout: 15_000,
    });
    const existing = new Set(
      allRes.status === 0
        ? String(allRes.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean)
        : []
    );
    candidates = candidates.filter((vol) => existing.has(vol));
  }

  let removed = 0;
  for (const vol of candidates) {
    const rmRes = spawnSync('docker', ['volume', 'rm', vol], { encoding: 'utf8', timeout: 15_000 });
    if (rmRes.status === 0) removed++;
  }
  if (removed > 0) {
    process.stderr.write(`[preflight:linux] removed ${removed} leftover preflight Docker volume(s).\n`);
  }
}

function createPreflightVolumes(names) {
  for (const name of names) {
    runSyncChecked('docker', ['volume', 'create', '--label', DOCKER_LABEL, name], {
      cwd: REPO_ROOT,
    });
  }
}

function removePreflightVolumes(names) {
  for (const name of names) {
    spawnSync('docker', ['volume', 'rm', name], { encoding: 'utf8', timeout: 15_000 });
  }
}

function checkParallelsVmRunning(vmName) {
  const r = spawnSync('prlctl', ['list', '-a', '-o', 'status,name'], { encoding: 'utf8', timeout: 15_000 });
  if (r.status !== 0) {
    return { available: false, reason: `prlctl failed: ${r.stderr || r.stdout || r.error?.message}` };
  }
  const lines = r.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    const m = line.match(/^(\S+)\s+(.+)$/);
    if (m && m[2].trim() === vmName) {
      const status = m[1].toLowerCase();
      return {
        available: status === 'running',
        status,
        reason: status === 'running' ? null : `VM '${vmName}' status is '${status}' (start it with: prlctl start "${vmName}")`,
      };
    }
  }
  return { available: false, reason: `Parallels VM '${vmName}' not found` };
}

async function runMacOs(opts, stageDir, { skipSoloPlay = false } = {}) {
  const t0 = performance.now();
  const prDir = path.join(stageDir, 'macos-pr');
  const baseDir = path.join(stageDir, 'macos-base');
  fs.cpSync(path.join(stageDir, 'pr'), prDir, { recursive: true });
  runSyncChecked('git', ['init', '-q'], { cwd: prDir });
  runSyncChecked('git', ['add', '--pathspec-from-file', path.join(stageDir, 'tracked.list'), '--pathspec-file-nul'], { cwd: prDir });
  runSyncChecked(process.execPath, ['install', '--frozen-lockfile', '--ignore-scripts'], { cwd: prDir });
  runSyncChecked(process.execPath, ['run', 'build'], { cwd: prDir });
  const twoLanes = needsTwoLanes(opts.suites);
  const prBunDir = path.join(stageDir, 'macos-pr-bun');
  if (twoLanes) {
    runSyncChecked('cp', ['-a', prDir, prBunDir]);
  }
  if (opts.suites.includes('compares')) {
    fs.cpSync(path.join(stageDir, 'base'), baseDir, { recursive: true });
    runSyncChecked(process.execPath, ['install', '--frozen-lockfile', '--ignore-scripts'], { cwd: baseDir });
  }

  const sharedCargoTarget = path.join(os.tmpdir(), 'fnet-preflight-macos-cargo-target');
  if (fs.existsSync(sharedCargoTarget)) {
    const cacheBytes = measureDirSizeBytes(sharedCargoTarget);
    if (shouldClearCargoCache(cacheBytes)) {
      const gib = (cacheBytes / (1024 * 1024 * 1024)).toFixed(1);
      const capGib = (DEFAULT_CARGO_CACHE_CAP_BYTES / (1024 * 1024 * 1024)).toFixed(0);
      try {
        fs.rmSync(sharedCargoTarget, { recursive: true, force: true });
        process.stderr.write(
          `[preflight:macos] cleared oversized Cargo target cache (${gib} GiB > ${capGib} GiB cap).\n`
        );
      } catch {}
    }
  }
  try { fs.rmSync(path.join(sharedCargoTarget, 'debug', 'incremental'), { recursive: true, force: true }); } catch {}
  const args = [
    path.join(prDir, 'scripts', 'preflight', 'inner.mjs'),
    '--os', 'macos',
    '--repo-dir', prDir,
    ...(twoLanes ? ['--bun-repo-dir', prBunDir] : []),
    '--suites', opts.suites.join(','),
  ];
  if (opts.suites.includes('compares')) args.push('--base-dir', baseDir);
  if (opts.strictCompares) args.push('--strict-compares');
  if (skipSoloPlay) args.push('--skip-solo-play');

  const env = {
    ...process.env,
    CARGO_TARGET_DIR: sharedCargoTarget,
    FNET_TEST_CARGO_TARGET_DIR: sharedCargoTarget,
    CARGO_INCREMENTAL: '0',
    CARGO_PROFILE_DEV_DEBUG: '0',
  };
  const res = await spawnAsync(process.execPath, args, {
    cwd: prDir,
    env,
    streamStderrPrefix: 'macos',
  });

  const parsed = extractPreflightJson(res.stdout);
  if (parsed) return parsed;
  return {
    os: 'macos',
    ok: false,
    wallMs: Math.round(performance.now() - t0),
    suites: {},
    fileTimes: [],
    error: `inner runner exited ${res.status} without JSON report`,
    failures: [{ suite: 'runner', target: 'macos', tail: `${res.stdout}\n${res.stderr}`.slice(-2000) }],
  };
}

async function runMacOsSoloPlay(opts, stageDir) {
  const t0 = performance.now();
  const prBunDir = path.join(stageDir, 'macos-pr-bun');
  const prDir = fs.existsSync(prBunDir) ? prBunDir : path.join(stageDir, 'macos-pr');
  const args = [
    path.join(prDir, 'scripts', 'preflight', 'inner.mjs'),
    '--os', 'macos',
    '--repo-dir', prDir,
    '--solo-play-only',
  ];
  const res = await spawnAsync(process.execPath, args, {
    cwd: prDir,
    env: process.env,
    streamStderrPrefix: 'macos',
  });
  const parsed = extractPreflightJson(res.stdout);
  if (parsed) return parsed;
  return {
    os: 'macos',
    ok: false,
    wallMs: Math.round(performance.now() - t0),
    suites: { 'play-solo': { pass: 0, fail: 1, results: [], ms: Math.round(performance.now() - t0), ok: false } },
    fileTimes: [],
    error: `solo play runner exited ${res.status} without JSON report`,
    failures: [{ suite: 'play-solo', target: 'mcp-15 (solo)', tail: `${res.stdout}\n${res.stderr}`.slice(-2000) }],
  };
}

async function runLinuxInstallNoNode(opts, stageDir) {
  const t0 = performance.now();
  const prSrc = path.join(stageDir, 'pr');
  const packDir = path.join(stageDir, 'no-node-pack');
  const compiledDir = path.join(stageDir, 'no-node-compiled');
  fs.mkdirSync(packDir, { recursive: true });
  fs.mkdirSync(compiledDir, { recursive: true });

  const pkg = JSON.parse(fs.readFileSync(path.join(prSrc, 'package.json'), 'utf8'));
  const expectedVersion = pkg.version;
  const fileTimes = [];
  const failures = [];
  let pass = 0;
  let fail = 0;

  // 1. Pack tarball and compile trimmed standalone binaries inside the preflight image.
  process.stderr.write('[preflight:linux] install-no-node: packing tarball & compiling binaries...\n');
  const buildSh = [
    'set -e',
    'mkdir -p /work/pr',
    'cp -a /src/pr/. /work/pr/',
    'cd /work/pr',
    'bun install --frozen-lockfile --ignore-scripts >/dev/null 2>&1',
    'bun run build',
    'bun pm pack --destination /out-pack',
    'bun scripts/release/compile-binaries.mjs --outdir /out-compiled',
  ].join(' && ');
  const rBuild = await spawnAsync('docker', [
    'run', '--rm', '--init', '--label', DOCKER_LABEL,
    '-v', `${prSrc}:/src/pr:ro`,
    '-v', `${packDir}:/out-pack`,
    '-v', `${compiledDir}:/out-compiled`,
    opts.image,
    'bash', '-lc', buildSh,
  ], { cwd: REPO_ROOT, streamStderrPrefix: 'linux' });
  fileTimes.push({ suite: 'install-no-node', file: 'install-no-node (pack+compile)', ms: rBuild.ms, pass: rBuild.status === 0 ? 1 : 0, fail: rBuild.status === 0 ? 0 : 1, ok: rBuild.status === 0 });
  if (rBuild.status !== 0) {
    fail += 1;
    failures.push({ suite: 'install-no-node', target: 'pack+compile', tail: `${rBuild.stdout}\n${rBuild.stderr}`.slice(-2000) });
    return { suite: { pass, fail, ms: Math.round(performance.now() - t0), ok: false }, fileTimes, failures };
  }
  pass += 1;

  // 2. Mirror regression.yml oven/bun:1.5.0 leg (bun, no node).
  process.stderr.write('[preflight:linux] install-no-node: verifying oven/bun:1.5.0 (no node)...\n');
  const bunNoNodeSh = `
set -euo pipefail
# oven/bun ships a node fallback symlink; remove every node on PATH so nothing can hide behind it
while NODE_BIN=$(command -v node 2>/dev/null); do rm -f "$NODE_BIN"; done
if command -v node >/dev/null 2>&1; then
  echo "✗ node must not be present in oven/bun container"
  exit 1
fi
TGZ=$(ls /opt/fnet-pack/*.tgz | head -n1)
bun install -g "$TGZ"
export PATH="$HOME/.bun/bin:$PATH"
FIRST_LINE=$(head -n 1 "$(command -v fnet)")
if [ "$FIRST_LINE" != "#!/usr/bin/env bun" ]; then
  echo "✗ expected #!/usr/bin/env bun shebang on fnet, got: $FIRST_LINE"
  exit 1
fi
for CLI in frun fbin fservice fnode fnet; do
  ACTUAL=$($CLI --version 2>&1 | tr -d '[:space:]')
  if [ "$ACTUAL" != "$EXPECTED" ]; then
    echo "✗ $CLI: expected $EXPECTED, got $ACTUAL"
    exit 1
  fi
done
mkdir -p /tmp/demo
printf 'name: demo-no-node\\nfeatures:\\n  print_steps: false\\n  runtime:\\n    type: bun\\n  cli:\\n    enabled: true\\nflows: g::file://./flows.yml\\n' > /tmp/demo/fnet.yml
printf 'main:\\n  steps:\\n    - hi:\\n        return: { ok: true, runtime: bun }\\n' > /tmp/demo/flows.yml
cd /tmp/demo
fnet build
OUT=$(fnet cli --stdout-format json)
bun -e 'const o = JSON.parse(process.argv[1]); if (o.ok !== true || o.runtime !== "bun") process.exit(1);' "$OUT"
mkdir -p /tmp/trim-smoke/flow/fnet /tmp/trim-smoke/node/src
printf "name: trim-flow\\nfeatures:\\n  app: false\\n  s::runtime.type: bun\\ninput:\\n  type: object\\n  required: [name]\\n  properties:\\n    name:\\n      type: string\\n" > /tmp/trim-smoke/flow/fnet.yml
printf "main:\\n  steps:\\n    - hi:\\n        return: { ok: true, name: e::params.name }\\n" > /tmp/trim-smoke/flow/fnet/flows.yaml
(cd /tmp/trim-smoke/flow && /opt/fnet-bin/fnet build --mode file --bpmn && test -f .workspace/bun/build.js && test -f fnet/flows.bpmn)
printf "name: trim-node\\nfeatures:\\n  app: false\\n  s::runtime.type: bun\\n" > /tmp/trim-smoke/node/fnode.yml
printf "export default async ({ x = 1 } = {}) => ({ x });\\n" > /tmp/trim-smoke/node/src/index.js
(cd /tmp/trim-smoke/node && /opt/fnet-bin/fnode build --mode file && test -f .workspace/bun/build.js)
`;
  const rBun = await spawnAsync('docker', [
    'run', '--rm', '--label', DOCKER_LABEL,
    '-e', `EXPECTED=${expectedVersion}`,
    '-v', `${packDir}:/opt/fnet-pack:ro`,
    '-v', `${compiledDir}:/opt/fnet-bin:ro`,
    '-v', `${path.join(prSrc, 'template')}:/opt/template:ro`,
    'oven/bun:1.5.0',
    'bash', '-c', bunNoNodeSh,
  ], { cwd: REPO_ROOT, streamStderrPrefix: 'linux' });
  fileTimes.push({ suite: 'install-no-node', file: 'install-no-node (oven/bun)', ms: rBun.ms, pass: rBun.status === 0 ? 1 : 0, fail: rBun.status === 0 ? 0 : 1, ok: rBun.status === 0 });
  if (rBun.status === 0) {
    pass += 1;
  } else {
    fail += 1;
    failures.push({ suite: 'install-no-node', target: 'oven/bun:1.5.0', tail: `${rBun.stdout}\n${rBun.stderr}`.slice(-2000) });
  }

  // 3. Mirror regression.yml debian:bookworm-slim leg (neither node nor bun; fresh /root).
  process.stderr.write('[preflight:linux] install-no-node: verifying debian:bookworm-slim (no node, no bun)...\n');
  const slimSh = `
set -euo pipefail
if command -v node >/dev/null 2>&1 || command -v bun >/dev/null 2>&1; then
  echo "✗ neither node nor bun may be present in debian-slim container"
  exit 1
fi
export PATH="/opt/fnet-bin:$PATH"
for CLI in frun fbin fservice fnode fnet; do
  ACTUAL=$($CLI --version 2>&1 | tr -d '[:space:]')
  if [ "$ACTUAL" != "$EXPECTED" ]; then
    echo "✗ compiled $CLI: expected $EXPECTED, got $ACTUAL"
    exit 1
  fi
  $CLI --help >/dev/null
done
fbin list >/dev/null
`;
  const rSlim = await spawnAsync('docker', [
    'run', '--rm', '--label', DOCKER_LABEL,
    '-e', `EXPECTED=${expectedVersion}`,
    '-v', `${compiledDir}:/opt/fnet-bin:ro`,
    'debian:bookworm-slim',
    'bash', '-c', slimSh,
  ], { cwd: REPO_ROOT, streamStderrPrefix: 'linux' });
  fileTimes.push({ suite: 'install-no-node', file: 'install-no-node (debian-slim)', ms: rSlim.ms, pass: rSlim.status === 0 ? 1 : 0, fail: rSlim.status === 0 ? 0 : 1, ok: rSlim.status === 0 });
  if (rSlim.status === 0) {
    pass += 1;
  } else {
    fail += 1;
    failures.push({ suite: 'install-no-node', target: 'debian:bookworm-slim', tail: `${rSlim.stdout}\n${rSlim.stderr}`.slice(-2000) });
  }

  // 4. Mirror regression.yml scripts/postinstall.js syntax check under Node 22 (no Bun).
  process.stderr.write('[preflight:linux] install-no-node: verifying scripts/postinstall.js under node:22-slim (no bun)...\n');
  const nodeSh = `
set -euo pipefail
if command -v bun >/dev/null 2>&1; then
  echo "✗ bun must not be present in node-slim container"
  exit 1
fi
node --check /scripts/postinstall.js
`;
  const rNode = await spawnAsync('docker', [
    'run', '--rm', '--label', DOCKER_LABEL,
    '-v', `${path.join(prSrc, 'scripts')}:/scripts:ro`,
    'node:22-slim',
    'bash', '-c', nodeSh,
  ], { cwd: REPO_ROOT, streamStderrPrefix: 'linux' });
  fileTimes.push({ suite: 'install-no-node', file: 'install-no-node (node:22-slim postinstall)', ms: rNode.ms, pass: rNode.status === 0 ? 1 : 0, fail: rNode.status === 0 ? 0 : 1, ok: rNode.status === 0 });
  if (rNode.status === 0) {
    pass += 1;
  } else {
    fail += 1;
    failures.push({ suite: 'install-no-node', target: 'node:22-slim', tail: `${rNode.stdout}\n${rNode.stderr}`.slice(-2000) });
  }

  const ok = fail === 0;
  return { suite: { pass, fail, ms: Math.round(performance.now() - t0), ok }, fileTimes, failures };
}

async function runLinuxDocker(opts, stageDir, runId) {
  const t0 = performance.now();
  try {
    ensureDockerImage(opts.image, opts.buildImage);
  } catch (err) {
    return {
      os: 'linux',
      ok: false,
      wallMs: Math.round(performance.now() - t0),
      suites: {},
      fileTimes: [],
      error: err.message,
      failures: [{ suite: 'docker', target: opts.image, tail: err.message }],
    };
  }

  cleanupLeftoverPreflightVolumes({ keepCache: opts.keepCache });

  const minFreeMb = requiredDockerFreeSpaceMb(opts.suites);
  const freeMb = checkDockerFreeSpaceMb(opts.image);
  if (freeMb !== null && freeMb < minFreeMb) {
    const msg = `Docker VM disk full (${freeMb} MB free, need >= ${minFreeMb} MB; check 'docker system df')`;
    return {
      os: 'linux',
      ok: false,
      wallMs: Math.round(performance.now() - t0),
      suites: {},
      fileTimes: [],
      error: msg,
      failures: [{ suite: 'docker', target: 'disk-space', tail: msg }],
    };
  }

  const innerSuites = opts.suites.filter((s) => s !== 'install-no-node');
  const wantsNoNode = opts.suites.includes('install-no-node');
  let report = {
    os: 'linux',
    ok: true,
    wallMs: 0,
    suites: {},
    fileTimes: [],
    failures: [],
  };

  if (innerSuites.length > 0) {
    const prSrc = path.join(stageDir, 'pr');
    const baseSrc = path.join(stageDir, 'base');
    const suitesArg = innerSuites.join(',');
    const strictFlag = opts.strictCompares ? '--strict-compares' : '';
    const hasCompares = innerSuites.includes('compares');
    const twoLanes = needsTwoLanes(innerSuites);
    const cargoVol = opts.keepCache ? SHARED_CACHE_VOLUMES[0] : `${SHARED_CACHE_VOLUMES[0]}-${runId}`;
    const bunVol = opts.keepCache ? SHARED_CACHE_VOLUMES[1] : `${SHARED_CACHE_VOLUMES[1]}-${runId}`;

    const innerSh = [
      'set -e',
      'export BUN_INSTALL_CACHE_DIR=/bun-cache',
      'export CARGO_TARGET_DIR=/cargo-target',
      'export FNET_TEST_CARGO_TARGET_DIR=/cargo-target',
      'export CARGO_INCREMENTAL=0',
      'export CARGO_PROFILE_DEV_DEBUG=0',
      'mkdir -p /work/pr /bun-cache /cargo-target',
      'rm -rf /cargo-target/debug/incremental',
      'find /cargo-target/debug -maxdepth 1 -type f -perm -111 -delete 2>/dev/null || true',
      'if [ "$(du -sm /cargo-target 2>/dev/null | cut -f1)" -gt 6144 ] 2>/dev/null; then rm -rf /cargo-target/*; fi',
      'cp -a /src/pr/. /work/pr/',
      'cd /work/pr',
      'git init -q && git add --pathspec-from-file=/src/tracked.list --pathspec-file-nul',
      'bun install --frozen-lockfile --ignore-scripts >/dev/null 2>&1',
      'bun run build >/dev/null 2>&1',
      twoLanes ? 'cp -a /work/pr /work/pr-bun' : 'true',
      hasCompares
        ? 'mkdir -p /work/base && cp -a /src/base/. /work/base/ && (cd /work/base && bun install --frozen-lockfile --ignore-scripts >/dev/null 2>&1)'
        : 'true',
      `bun scripts/preflight/inner.mjs --os linux --repo-dir /work/pr ${twoLanes ? '--bun-repo-dir /work/pr-bun' : ''} ${hasCompares ? '--base-dir /work/base' : ''} --suites ${suitesArg} ${strictFlag}`,
    ].join(' && ');

    const dockerArgs = [
      'run', '--rm', '--init', '--label', DOCKER_LABEL,
      '-v', `${prSrc}:/src/pr:ro`,
      '-v', `${path.join(stageDir, 'tracked.list')}:/src/tracked.list:ro`,
      ...(hasCompares ? ['-v', `${baseSrc}:/src/base:ro`] : []),
      '-v', `${cargoVol}:/cargo-target`,
      '-v', `${bunVol}:/bun-cache`,
      opts.image,
      'bash', '-lc', innerSh,
    ];

    let res;
    try {
      createPreflightVolumes([cargoVol, bunVol]);
      res = await spawnAsync('docker', dockerArgs, {
        cwd: REPO_ROOT,
        streamStderrPrefix: 'linux',
      });
    } catch (err) {
      return {
        os: 'linux',
        ok: false,
        wallMs: Math.round(performance.now() - t0),
        suites: {},
        fileTimes: [],
        error: err.message,
        failures: [{ suite: 'docker', target: 'volumes', tail: err.message }],
      };
    } finally {
      if (!opts.keepCache) {
        removePreflightVolumes([cargoVol, bunVol]);
      }
    }

    const parsed = extractPreflightJson(res.stdout);
    if (!parsed) {
      return {
        os: 'linux',
        ok: false,
        wallMs: Math.round(performance.now() - t0),
        suites: {},
        fileTimes: [],
        error: `docker exited ${res.status} without JSON report`,
        failures: [{ suite: 'docker', target: 'linux', tail: `${res.stdout}\n${res.stderr}`.slice(-2000) }],
      };
    }
    report = parsed;
  }

  if (wantsNoNode) {
    const nn = await runLinuxInstallNoNode(opts, stageDir);
    report.suites = { ...(report.suites || {}), 'install-no-node': nn.suite };
    report.fileTimes = [...(report.fileTimes || []), ...nn.fileTimes];
    report.failures = [...(report.failures || []), ...nn.failures];
    report.ok = Boolean(report.ok && nn.suite.ok);
  }

  report.wallMs = Math.round(performance.now() - t0);
  return report;
}

function isTransientPrlctlError(stderr) {
  const s = String(stderr || '');
  return (
    s.includes('Unable to open new session') ||
    s.includes('PrlJob_GetResult') ||
    s.includes('GetRetCode: Invalid argument')
  );
}

async function runPrlctlWithRetry(vmName, psCmdArgs, opts = {}) {
  let res = null;
  for (let attempt = 1; attempt <= 4; attempt++) {
    res = await spawnAsync('prlctl', ['exec', vmName, ...psCmdArgs], opts);
    if (res.status === 0 || !isTransientPrlctlError(res.stderr) || attempt === 4) {
      return res;
    }
    process.stderr.write(`[preflight:windows] transient prlctl error (attempt ${attempt}/4), retrying...\n`);
    await Bun.sleep(attempt * 2000);
  }
  return res;
}

async function runWindowsVm(opts, stageDir, runId) {
  const t0 = performance.now();
  const vmCheck = checkParallelsVmRunning(opts.vm);
  if (!vmCheck.available) {
    return {
      os: 'windows',
      ok: false,
      wallMs: Math.round(performance.now() - t0),
      suites: {},
      fileTimes: [],
      error: vmCheck.reason,
      failures: [{ suite: 'vm', target: opts.vm, tail: vmCheck.reason }],
    };
  }

  const winWork = `C:\\preflight\\fnet\\run-${runId}`;

  // Write the full PowerShell script into a small tar bundle (pr.tar + tracked.list + run-win.ps1)
  // streamed over `prlctl exec` stdin so we do not depend on Parallels Shared Folders or long argv.
  const psScript = `
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
$env:PATH = "C:\\WINDOWS\\system32\\config\\systemprofile\\.bun\\bin;C:\\WINDOWS\\system32\\config\\systemprofile\\.cargo\\bin;C:\\Program Files\\nodejs;C:\\Program Files\\Git\\cmd;C:\\Program Files\\Git\\bin;C:\\Program Files\\LLVM\\bin;C:\\Program Files (x86)\\Microsoft Visual Studio\\2022\\BuildTools\\VC\\Tools\\Llvm\\ARM64\\bin;$env:PATH"
$root = "C:\\preflight\\fnet"
$env:RUSTUP_HOME = "C:\\WINDOWS\\system32\\config\\systemprofile\\.rustup"
$env:CARGO_HOME = "C:\\WINDOWS\\system32\\config\\systemprofile\\.cargo"
$env:BUN_INSTALL_CACHE_DIR = "$root\\bun-cache"
$env:CARGO_TARGET_DIR = "$root\\cargo-target"
$env:FNET_TEST_CARGO_TARGET_DIR = "$root\\cargo-target"
$env:CARGO_INCREMENTAL = "0"
$env:CARGO_PROFILE_DEV_DEBUG = "0"
$bun = "C:\\WINDOWS\\system32\\config\\systemprofile\\.bun\\bin\\bun.exe"
if (-not (Test-Path $bun)) { throw "bun.exe not found at $bun" }
if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) { throw "cargo not found in PATH" }

$lockScript = "C:\\preflight\\lock.ps1"
$lockAcquired = $false
if (Test-Path $lockScript) {
  $deadline = (Get-Date).AddMinutes(15)
  while ($true) {
    $lockOut = (& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $lockScript acquire -Owner fnet 2>&1) -join " "
    if ($LASTEXITCODE -eq 0 -and $lockOut -match "acquired") {
      $lockAcquired = $true
      break
    }
    if ((Get-Date) -gt $deadline) {
      $lockStatus = (& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $lockScript status 2>&1) -join " "
      throw "Timed out waiting for C:\\preflight\\lock.ps1 (holder: $lockStatus; last acquire: $lockOut)"
    }
    [Console]::Error.WriteLine("[preflight:windows] waiting for VM lock ($lockOut)...")
    Start-Sleep -Seconds 5
  }
}

$work = "${winWork}"
$prDir = Join-Path $work "pr"
New-Item -ItemType Directory -Force -Path $prDir | Out-Null
New-Item -ItemType Directory -Force -Path $env:BUN_INSTALL_CACHE_DIR | Out-Null
New-Item -ItemType Directory -Force -Path $env:CARGO_TARGET_DIR | Out-Null
try {
  & tar.exe -xf (Join-Path $work "pr.tar") -C $prDir
  if ($LASTEXITCODE -ne 0) { throw "tar extract pr.tar failed ($LASTEXITCODE)" }
  Push-Location $prDir
  try {
    $trackedList = Join-Path $work "tracked.list"
    & git init -q
    & git config core.autocrlf false
    & git add "--pathspec-from-file=$trackedList" --pathspec-file-nul
    if ($LASTEXITCODE -ne 0) { throw "git add tracked.list failed ($LASTEXITCODE)" }
    & $bun install --frozen-lockfile --ignore-scripts | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "bun install failed ($LASTEXITCODE)" }
    & $bun run build | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "bun run build failed ($LASTEXITCODE)" }
    & $bun (Join-Path $prDir "scripts\\preflight\\inner.mjs") --os windows --repo-dir $prDir --suites "${opts.suites.join(',')}"
    $exitCode = $LASTEXITCODE
  } finally {
    Pop-Location
  }
  exit $exitCode
} finally {
  if (${opts.keepTemp ? '$false' : '$true'}) {
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $work
  }
  if ($lockAcquired) {
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $lockScript release -Owner fnet 2>$null | Out-Null
  }
}
`;
  fs.writeFileSync(path.join(stageDir, 'run-win.ps1'), psScript, 'utf8');
  const winBundleTar = path.join(stageDir, 'win-bundle.tar');
  const tarEnv = { ...process.env, COPYFILE_DISABLE: '1' };
  const darwinTarFlags = process.platform === 'darwin' ? ['--no-mac-metadata', '--no-xattrs'] : [];
  runSyncChecked('tar', [...darwinTarFlags, '-cf', winBundleTar, '-C', stageDir, 'pr.tar', 'tracked.list', 'run-win.ps1'], {
    env: tarEnv,
  });

  // Stage 1: upload and unpack win-bundle.tar into C:\preflight\fnet\run-<id> via binary-clean stdin.
  const uploadCmd = encodePowerShellCommand(
    `$ProgressPreference='SilentlyContinue'; $ErrorActionPreference='Stop'; ` +
    `$d='${winWork}'; New-Item -ItemType Directory -Force -Path $d | Out-Null; ` +
    `$p=Join-Path $d 'bundle.tar'; $s=[Console]::OpenStandardInput(); ` +
    `$f=[IO.File]::Create($p); $s.CopyTo($f); $f.Close(); ` +
    `& tar.exe -xf $p -C $d; $rc=$LASTEXITCODE; Remove-Item -Force -ErrorAction SilentlyContinue $p; exit $rc`
  );
  const upRes = await runPrlctlWithRetry(
    opts.vm,
    ['powershell.exe', '-NoProfile', '-NonInteractive', '-EncodedCommand', uploadCmd],
    { cwd: REPO_ROOT, stdinFile: winBundleTar, timeoutMs: 5 * 60 * 1000 }
  );
  if (upRes.status !== 0) {
    return {
      os: 'windows',
      ok: false,
      wallMs: Math.round(performance.now() - t0),
      suites: {},
      fileTimes: [],
      error: `windows VM upload failed (${upRes.status})`,
      failures: [{ suite: 'vm', target: 'upload', tail: `${upRes.stdout}\n${upRes.stderr}`.slice(-2000) }],
    };
  }

  // Stage 2: run the staged script via a tiny launcher.
  const launcher = encodePowerShellCommand(
    `$ProgressPreference='SilentlyContinue'; & powershell.exe -NoProfile -ExecutionPolicy Bypass -File '${winWork}\\run-win.ps1'; exit $LASTEXITCODE`
  );
  const res = await runPrlctlWithRetry(
    opts.vm,
    ['powershell.exe', '-NoProfile', '-NonInteractive', '-EncodedCommand', launcher],
    { cwd: REPO_ROOT, streamStderrPrefix: 'windows' }
  );
  const parsed = extractPreflightJson(res.stdout);
  if (parsed) return parsed;

  return {
    os: 'windows',
    ok: false,
    wallMs: Math.round(performance.now() - t0),
    suites: {},
    fileTimes: [],
    error: `windows VM exited ${res?.status ?? 1} without JSON report`,
    failures: [{ suite: 'vm', target: 'windows', tail: `${res?.stdout || ''}\n${res?.stderr || ''}`.slice(-2000) }],
  };
}

async function main() {
  let opts;
  try {
    opts = parsePreflightArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  if (process.platform === 'darwin' && !opts.onBattery) {
    const battRes = spawnSync('pmset', ['-g', 'batt'], { encoding: 'utf8', timeout: 5_000 });
    if (battRes.status === 0 && parsePmsetBatteryOutput(battRes.stdout).onBattery) {
      process.stderr.write(
        '[preflight] Refusing to start on battery power (macOS may sleep even under caffeinate). Plug in AC power or pass --on-battery to override.\n'
      );
      process.exit(2);
    }
  }

  let caffeinateChild = null;
  if (process.platform === 'darwin') {
    try {
      caffeinateChild = spawn('caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
      caffeinateChild.on('error', () => {});
      if (typeof caffeinateChild.unref === 'function') caffeinateChild.unref();
    } catch {}
  }

  const headSha = resolveGitSha('HEAD') || 'HEAD';
  const baseRef = opts.suites.includes('compares') ? resolveMergeBase(resolveBaseRef(opts.baseRef)) : opts.baseRef;
  const baseSha = resolveGitSha(baseRef) || baseRef;

  const runId = `${Date.now()}-${process.pid}`;
  // Stage under ~/.cache/fnet-preflight/ so both macOS/Docker AND Parallels \\Mac\Home share the same snapshot.
  const cacheRoot = path.join(os.homedir(), '.cache', 'fnet-preflight');
  const currentRunDir = `run-${runId}`;
  const stageDir = path.join(cacheRoot, currentRunDir);
  fs.mkdirSync(stageDir, { recursive: true });
  if (!opts.keepTemp) {
    sweepStaleTmpFnetDirs();
    try {
      const stale = selectStaleStageDirs(fs.readdirSync(cacheRoot), { currentRunDir });
      let removed = 0;
      for (const name of stale) {
        try {
          fs.rmSync(path.join(cacheRoot, name), { recursive: true, force: true });
          removed += 1;
        } catch {}
      }
      if (removed > 0) {
        process.stderr.write(`[preflight] removed ${removed} stale staging dir(s) under ${cacheRoot}.\n`);
      }
    } catch {}
  }

  const overallStart = performance.now();
  const sleepMonitor = process.platform === 'darwin' ? createSleepMonitor() : null;
  let exitCode = 1;
  try {
    process.stderr.write(
      `[preflight] staging clean snapshot (${headSha} vs ${baseSha}) for OSes: ${opts.oses.join(', ')}...\n`
    );
    exportWorkingTreeSnapshot(
      path.join(stageDir, 'pr'),
      path.join(stageDir, 'pr.tar'),
      path.join(stageDir, 'tracked.list')
    );
    if (opts.suites.includes('compares')) {
      exportGitRefSnapshot(baseRef, path.join(stageDir, 'base'), path.join(stageDir, 'base.tar'));
    }

    // Launch all selected OSes in parallel (macOS + Linux Docker + Windows VM).
    let hostPeakLoad1m = os.loadavg()[0];
    const hostLoadTimer = setInterval(() => {
      const l = os.loadavg()[0];
      if (l > hostPeakLoad1m) hostPeakLoad1m = l;
    }, 5000);
    if (typeof hostLoadTimer.unref === 'function') hostLoadTimer.unref();

    const deferMacOsSoloPlay =
      opts.oses.includes('macos') && opts.suites.includes('play') && opts.oses.length > 1;
    let results;
    try {
      const tasks = opts.oses.map((osName) => {
        if (osName === 'macos') return runMacOs(opts, stageDir, { skipSoloPlay: deferMacOsSoloPlay });
        if (osName === 'linux') return runLinuxDocker(opts, stageDir, runId);
        if (osName === 'windows') return runWindowsVm(opts, stageDir, runId);
        throw new Error(`Unsupported OS: ${osName}`);
      });
      results = await Promise.all(tasks);
      if (deferMacOsSoloPlay) {
        const solo = await runMacOsSoloPlay(opts, stageDir);
        const macRes = results.find((r) => r.os === 'macos');
        if (macRes) {
          if (solo.suites?.['play-solo']) macRes.suites['play-solo'] = solo.suites['play-solo'];
          macRes.ok = macRes.ok && solo.ok;
          macRes.wallMs = (Number(macRes.wallMs) || 0) + (Number(solo.wallMs) || 0);
          macRes.fileTimes = [...(macRes.fileTimes || []), ...(solo.fileTimes || [])];
          macRes.failures = [...(macRes.failures || []), ...(solo.failures || [])];
          macRes.warnings = [...(macRes.warnings || []), ...(solo.warnings || [])];
        }
      }
    } finally {
      clearInterval(hostLoadTimer);
      sleepMonitor?.measure();
    }

    const sleepVoidMsg = sleepMonitor?.formatVoidMessage() || null;
    if (sleepVoidMsg) {
      console.log(`\n${sleepVoidMsg}`);
      if (opts.json) {
        console.log(
          '\n' +
            JSON.stringify(
              {
                ok: false,
                void: true,
                reason: sleepVoidMsg,
                sleptMs: sleepMonitor.totalSleepMs,
              },
              null,
              2
            )
        );
      }
      exitCode = 1;
    } else {
      const [hostEnd1m, hostEnd5m, hostEnd15m] = os.loadavg();
      const hostLoad = {
        peak1m: Number(hostPeakLoad1m.toFixed(2)),
        end1m: Number(hostEnd1m.toFixed(2)),
        end5m: Number(hostEnd5m.toFixed(2)),
        end15m: Number(hostEnd15m.toFixed(2)),
        cpus: os.cpus().length,
      };
      const totalWallMs = Math.round(performance.now() - overallStart);

      const regPath = path.join(REPO_ROOT, '.github', 'workflows', 'regression.yml');
      const fbinPath = path.join(REPO_ROOT, '.github', 'workflows', 'fbin.yml');
      const regText = fs.existsSync(regPath) ? fs.readFileSync(regPath, 'utf8') : '';
      const jobTimeouts = regText
        ? parseWorkflowJobTimeouts(
            regText,
            fs.existsSync(fbinPath) ? fs.readFileSync(fbinPath, 'utf8') : ''
          )
        : {};
      const jobShardCounts = regText ? parseWorkflowJobShardCounts(regText) : {};
      const timeoutWarnings = computeTimeoutWarnings(results, jobTimeouts, 0.7, jobShardCounts);

      console.log('\n=== Preflight Summary ===');
      for (const res of results) {
        console.log(formatOsSummaryLine(res));
      }
      for (const line of formatSoloPlaySummaryLines(results)) {
        console.log(line);
      }

      const skippedLines = formatSkippedTestLines(results);
      if (skippedLines.length > 0) {
        console.log('\n=== Skipped Tests ===');
        for (const line of skippedLines) {
          console.log(line);
        }
      }

      if (timeoutWarnings.length > 0) {
        console.log('\n=== Timeout Warnings (>70% of CI limit) ===');
        for (const w of timeoutWarnings) {
          const perShard = w.shardCount > 1 ? ` (~${formatDuration(w.ms)}/shard of ${w.shardCount}, total ${formatDuration(w.totalMs)})` : '';
          console.log(
            `  WARN [${w.os.padEnd(7)}] ${w.target} (${w.jobId}): ${perShard ? perShard.trim() : formatDuration(w.ms)} / ${w.timeoutMinutes}m (${w.pct.toFixed(1)}%)`
          );
        }
      }

      const slowest = computeSlowestFiles(results, 10);
      if (slowest.length > 0) {
        console.log('\n=== Slowest 10 Test Files ===');
        for (let i = 0; i < slowest.length; i++) {
          const s = slowest[i];
          const rank = String(i + 1).padStart(2);
          const mark = s.ok ? '✓' : '✗';
          console.log(
            `  ${rank}. ${mark} [${s.os.padEnd(7)}] ${formatDuration(s.ms).padStart(7)} (${s.pct.toFixed(1).padStart(4)}%)  ${s.file}`
          );
        }
      }

      const allFailures = results.flatMap((r) => (r.failures || []).map((f) => ({ os: r.os, ...f })));
      if (allFailures.length > 0) {
        console.log('\n=== Failures ===');
        for (const f of allFailures) {
          console.log(`\n--- [${f.os}] ${f.suite}: ${f.target} ---`);
          console.log(f.tail);
        }
      }

      const processWarnings = results.flatMap((r) => (r.warnings || []).map((w) => ({ os: r.os, ...w })));
      if (processWarnings.length > 0) {
        console.log('\n=== Leftover Process Warnings ===');
        for (const w of processWarnings) {
          console.log(
            `  WARN [${w.os.padEnd(7)}] ${w.suite}: ${w.target} exited ${w.status} but left a program holding output open`
          );
        }
      }

      const prLine = formatPrPreflightLine(results, { headSha, baseSha });
      console.log(`\nTotal wall time: ${formatDuration(totalWallMs)}`);
      console.log(`Host load (1m): peak ${hostLoad.peak1m.toFixed(2)}, end ${hostLoad.end1m.toFixed(2)} (${hostLoad.cpus} CPUs)`);
      for (const res of results) {
        if (res.load && typeof res.load.peak1m === 'number') {
          console.log(
            `  ${res.os} load (1m): peak ${res.load.peak1m.toFixed(2)}, end ${res.load.end1m.toFixed(2)} (${res.load.cpus} CPUs)`
          );
        }
      }
      console.log('\nPaste into PR body:');
      console.log(prLine);

      if (opts.json) {
        console.log(
          '\n' +
            JSON.stringify(
              {
                ok: results.every((r) => r.ok),
                totalWallMs,
                hostLoad,
                timeoutWarnings,
                processWarnings,
                prLine,
                results,
                slowest,
              },
              null,
              2
            )
        );
      }

      exitCode = results.every((r) => r.ok) ? 0 : 1;
    }
  } finally {
    if (caffeinateChild) {
      try { caffeinateChild.kill(); } catch {}
    }
    if (!opts.keepTemp) {
      try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
    } else {
      process.stderr.write(`[preflight] kept staging dir: ${stageDir}\n`);
    }
  }
  process.exit(exitCode);
}

await main();
