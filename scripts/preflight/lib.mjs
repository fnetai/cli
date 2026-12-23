/**
 * Shared pure helpers for `bun run preflight` (formatting, output parsing, PowerShell encoding).
 */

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

export const ALL_SUITES = ['fast', 'rust-e2e', 'conformance', 'compares', 'install-no-node'];
export const DOCKER_LABEL = 'com.fnet.preflight=1';
export const SHARED_CACHE_VOLUMES = [
  'fnet-preflight-linux-cargo-target',
  'fnet-preflight-linux-bun-cache',
];

/**
 * Minimum free disk space (MB) required in Docker before starting the Linux leg.
 */
export function requiredDockerFreeSpaceMb(suites = []) {
  return Array.isArray(suites) && suites.includes('rust-e2e') ? 6144 : 2048;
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
    if (r.suites?.conformance) {
      const c = r.suites.conformance;
      const totP = (c.bun?.pass || 0) + (c.rust?.pass || 0);
      const totN = totP + (c.bun?.fail || 0) + (c.rust?.fail || 0);
      counts.push(`conf ${totP}/${totN}`);
    }
    if (r.suites?.compares) counts.push(`cmp ${r.suites.compares.pass}/${r.suites.compares.pass + r.suites.compares.fail}${r.suites.compares.differ ? ` (${r.suites.compares.differ} differ)` : ''}`);
    if (r.suites?.['install-no-node']) {
      const nn = r.suites['install-no-node'];
      counts.push(`no-node ${nn.pass}/${nn.pass + nn.fail}`);
    }
    const detail = counts.length > 0 ? ` ${counts.join(', ')}` : '';
    return `${name} ${mark} (${formatDuration(r.wallMs)}${detail})`;
  });
  return `Preflight: ${status} — ${osSummaries.join(' | ')} [${headSha} vs ${baseSha}]`;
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
    if (!ALL_SUITES.includes(s)) {
      throw new Error(`Unknown suite '${s}'. Expected one of: ${ALL_SUITES.join(', ')}`);
    }
  }
  return opts;
}
