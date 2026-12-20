#!/usr/bin/env bun
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const ZERO_SHA = '0000000000000000000000000000000000000000';
const GENERATED_DOC_PATHS = new Set([
  '.justai/expert/reference/runtime-feature-matrix.md',
]);

export const FAST_LEGS = ['unit', 'unit-call-bin-windows', 'matrix-doc'];
export const FAST_COMPARE_LEGS = [
  'compare-generated-rust',
  'compare-generated-rust-flows',
  'compare-rust-flow-ir',
];
// Note: `fbin` (macOS/Ubuntu/Windows) intentionally does NOT gate `ci` / `merge_group` so a
// self-hosted macOS lane outage cannot stall the merge queue; it runs on main push & nightly.
export const FULL_LEGS = [
  'play',
  'fnode-reference',
  'runtime-matrix',
  'unit-rust',
  'install-no-node',
];
export const FULL_COMPARE_LEGS = ['generated', 'generated-node'];
export const CONFORMANCE_LEGS = ['conformance'];

export const ALL_CI_LEGS = [
  ...FAST_LEGS,
  ...FAST_COMPARE_LEGS,
  ...FULL_LEGS,
  ...FULL_COMPARE_LEGS,
  ...CONFORMANCE_LEGS,
];

const VALID_TIERS = new Set(['docs', 'fast', 'full']);
const FULL_EVENTS = new Set(['merge_group', 'push', 'schedule', 'workflow_dispatch']);

/**
 * Returns true if a repo-relative path is documentation-only and safe to skip
 * code/runtime tests for on pull_request.
 * Generated docs checked by CI (e.g. runtime-feature-matrix.md) count as code.
 */
export function isDocOnlyPath(filePath) {
  const normalized = String(filePath || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
  if (!normalized) return false;
  if (GENERATED_DOC_PATHS.has(normalized)) return false;
  if (normalized.startsWith('.justai/')) return true;
  if (normalized.startsWith('docs/')) return true;
  if (normalized === 'LICENSE') return true;
  if (/(^|\/)[^/]+\.md$/i.test(normalized)) return true;
  return false;
}

/**
 * Fail-closed docs-only check: empty path lists are never treated as docs-only.
 */
export function isDocsOnlyChange(paths) {
  if (!Array.isArray(paths) || paths.length === 0) return false;
  return paths.every((p) => isDocOnlyPath(p));
}

export function resolveBaseSha({
  eventName,
  prBaseSha = '',
  mergeGroupBaseSha = '',
  pushBefore = '',
} = {}) {
  if (eventName === 'pull_request') {
    const sha = String(prBaseSha || '').trim();
    return sha && sha !== ZERO_SHA ? sha : '';
  }
  if (eventName === 'merge_group') {
    const sha = String(mergeGroupBaseSha || '').trim();
    return sha && sha !== ZERO_SHA ? sha : '';
  }
  if (eventName === 'push') {
    const sha = String(pushBefore || '').trim();
    return sha && sha !== ZERO_SHA ? sha : '';
  }
  return '';
}

export function isConformancePath(filePath) {
  const normalized = String(filePath || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
  return normalized.startsWith('conformance/') || normalized.startsWith('scripts/conformance/');
}

/**
 * Compute the CI execution plan for a workflow run.
 * - pull_request + docs-only => tier='docs', run_fast=false, run_full=false, run_conformance=false
 * - pull_request + code      => tier='fast', run_fast=true,  run_full=false, run_conformance=(touches conformance/** or scripts/conformance/**)
 * - merge_group / push / schedule / workflow_dispatch => tier='full', run_fast=true, run_full=true, run_conformance=true
 */
export function computePlan({
  eventName,
  changedPaths = [],
  prBaseSha = '',
  mergeGroupBaseSha = '',
  pushBefore = '',
} = {}) {
  const baseSha = resolveBaseSha({ eventName, prBaseSha, mergeGroupBaseSha, pushBefore });
  const hasBaseSha = Boolean(baseSha);

  if (eventName === 'pull_request') {
    const docsOnly = isDocsOnlyChange(changedPaths);
    if (docsOnly) {
      return {
        tier: 'docs',
        docs_only: 'true',
        run_fast: 'false',
        run_full: 'false',
        run_conformance: 'false',
        base_sha: baseSha,
        has_base_sha: hasBaseSha ? 'true' : 'false',
      };
    }
    const runConformance = Array.isArray(changedPaths) && changedPaths.some(isConformancePath);
    return {
      tier: 'fast',
      docs_only: 'false',
      run_fast: 'true',
      run_full: 'false',
      run_conformance: runConformance ? 'true' : 'false',
      base_sha: baseSha,
      has_base_sha: hasBaseSha ? 'true' : 'false',
    };
  }

  return {
    tier: 'full',
    docs_only: 'false',
    run_fast: 'true',
    run_full: 'true',
    run_conformance: 'true',
    base_sha: baseSha,
    has_base_sha: hasBaseSha ? 'true' : 'false',
  };
}

/**
 * Strict aggregator check for the required `ci` job (`if: always()`).
 * Fails closed if `plan` did not succeed, has missing/invalid outputs, or its tier
 * contradicts `eventName`. Fails unless every expected leg is `success`. A leg may
 * be `skipped` ONLY when the plan explicitly excluded it; any `failure` or `cancelled`
 * result always fails `ci`.
 */
export function evaluateCiNeeds(needs = {}, { eventName = '' } = {}) {
  const failures = [];
  const summaryRows = [];
  const compareSummaries = [];

  const plan = needs.plan;
  if (!plan || plan.result !== 'success') {
    failures.push(`plan job did not succeed (result=${plan?.result ?? 'missing'})`);
    return { ok: false, failures, summaryRows, compareSummaries, tier: 'missing' };
  }

  const out = plan.outputs;
  if (!out || typeof out !== 'object' || !VALID_TIERS.has(out.tier)) {
    failures.push(`plan job produced missing or invalid tier output (tier=${JSON.stringify(out?.tier)})`);
    return { ok: false, failures, summaryRows, compareSummaries, tier: out?.tier ?? 'missing' };
  }

  const tier = out.tier;
  const docsOnly = out.docs_only === 'true';
  const runFast = out.run_fast === 'true';
  const runFull = out.run_full === 'true';
  const runConformance = out.run_conformance === 'true';
  const hasBaseSha = out.has_base_sha === 'true';

  // Verify tier flags are internally consistent
  if (tier === 'docs' && (!docsOnly || runFast || runFull || runConformance)) {
    failures.push(`inconsistent plan outputs for tier=docs (docs_only=${out.docs_only}, run_fast=${out.run_fast}, run_full=${out.run_full}, run_conformance=${out.run_conformance})`);
  } else if (tier === 'fast' && (docsOnly || !runFast || runFull)) {
    failures.push(`inconsistent plan outputs for tier=fast (docs_only=${out.docs_only}, run_fast=${out.run_fast}, run_full=${out.run_full})`);
  } else if (tier === 'full' && (docsOnly || !runFast || !runFull || !runConformance)) {
    failures.push(`inconsistent plan outputs for tier=full (docs_only=${out.docs_only}, run_fast=${out.run_fast}, run_full=${out.run_full}, run_conformance=${out.run_conformance})`);
  }

  // Verify tier is consistent with the triggering GitHub event
  if (eventName === 'pull_request' && tier === 'full') {
    failures.push('pull_request event must plan docs or fast tier, not full');
  } else if (FULL_EVENTS.has(eventName) && tier !== 'full') {
    failures.push(`${eventName} event must plan full tier, got ${tier}`);
  }

  const expected = new Map();
  for (const leg of FAST_LEGS) expected.set(leg, runFast ? 'success' : 'skipped');
  for (const leg of FAST_COMPARE_LEGS) expected.set(leg, runFast && hasBaseSha ? 'success' : 'skipped');
  for (const leg of FULL_LEGS) expected.set(leg, runFull ? 'success' : 'skipped');
  for (const leg of FULL_COMPARE_LEGS) expected.set(leg, runFull && hasBaseSha ? 'success' : 'skipped');
  for (const leg of CONFORMANCE_LEGS) expected.set(leg, runConformance ? 'success' : 'skipped');

  for (const leg of ALL_CI_LEGS) {
    const actual = needs[leg]?.result ?? 'missing';
    const want = expected.get(leg);
    summaryRows.push({ leg, expected: want, actual, ok: actual === want });
    if (actual === 'failure' || actual === 'cancelled') {
      failures.push(`${leg}: ${actual}`);
    } else if (actual !== want) {
      failures.push(`${leg}: expected ${want}, got ${actual}`);
    }
    const legSummary = needs[leg]?.outputs?.summary;
    if (legSummary) {
      compareSummaries.push({ leg, summary: String(legSummary) });
    }
  }

  // Catch any unexpected extra need that failed or was cancelled
  for (const [name, entry] of Object.entries(needs)) {
    if (name === 'plan' || expected.has(name)) continue;
    if (entry?.result === 'failure' || entry?.result === 'cancelled') {
      failures.push(`${name}: ${entry.result}`);
    }
  }

  return { ok: failures.length === 0, failures, summaryRows, compareSummaries, tier };
}

/**
 * Read changed paths for a pull_request merge commit using `--no-renames` so a move
 * like `git mv src/util.js docs/util.md` reports both `src/util.js` (deleted) and
 * `docs/util.md` (added) instead of appearing docs-only.
 */
export function readChangedPathsForPr({ cwd = process.cwd(), baseSha = process.env.PR_BASE_SHA || '' } = {}) {
  try {
    const out = execFileSync('git', ['diff', '--name-only', '--no-renames', 'HEAD^1', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  } catch {
    if (baseSha) {
      try {
        const out = execFileSync('git', ['diff', '--name-only', '--no-renames', baseSha, 'HEAD'], {
          cwd,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        return out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      } catch {
        return [];
      }
    }
    return [];
  }
}

function writeGithubOutput(record) {
  const outPath = process.env.GITHUB_OUTPUT;
  const lines = Object.entries(record).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
  if (outPath) {
    fs.appendFileSync(outPath, lines, 'utf8');
  }
}

function writeGithubSummary(markdown) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    fs.appendFileSync(summaryPath, `${markdown}\n`, 'utf8');
  }
}

if (import.meta.main) {
  const cmd = process.argv[2] || 'plan';

  if (cmd === 'plan') {
    const eventName = process.env.GITHUB_EVENT_NAME || '';
    const changedPaths = eventName === 'pull_request' ? readChangedPathsForPr() : [];
    const plan = computePlan({
      eventName,
      changedPaths,
      prBaseSha: process.env.PR_BASE_SHA || '',
      mergeGroupBaseSha: process.env.MERGE_GROUP_BASE_SHA || '',
      pushBefore: process.env.PUSH_BEFORE_SHA || '',
    });
    writeGithubOutput(plan);
    console.log(JSON.stringify({ eventName, changedCount: changedPaths.length, plan }, null, 2));
    process.exit(0);
  }

  if (cmd === 'check-ci') {
    let needs = {};
    try {
      needs = JSON.parse(process.env.NEEDS_JSON || '{}');
    } catch (err) {
      console.error(`Failed to parse NEEDS_JSON: ${err.message}`);
      process.exit(1);
    }
    const eventName = process.env.GITHUB_EVENT_NAME || '';
    const result = evaluateCiNeeds(needs, { eventName });
    const lines = [
      `### CI Summary (event: \`${eventName || 'unknown'}\`, tier: \`${result.tier ?? 'unknown'}\`)`,
      '',
      '| Leg | Expected | Actual | Status |',
      '| --- | --- | --- | --- |',
      ...result.summaryRows.map((r) => `| \`${r.leg}\` | \`${r.expected}\` | \`${r.actual}\` | ${r.ok ? 'pass' : 'FAIL'} |`),
    ];
    if (result.compareSummaries.length > 0) {
      lines.push('', '#### Generated code comparison (PR fast tier)');
      for (const item of result.compareSummaries) {
        lines.push(`- **\`${item.leg}\`**: ${item.summary}`);
      }
    }
    const md = lines.join('\n');
    writeGithubSummary(md);
    console.log(md);
    if (!result.ok) {
      console.error('\nCI aggregator failed:');
      for (const f of result.failures) console.error(`  - ${f}`);
      process.exit(1);
    }
    process.exit(0);
  }

  console.error(`Unknown subcommand: ${cmd}`);
  process.exit(1);
}
