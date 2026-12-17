#!/usr/bin/env bun
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const ZERO_SHA = '0000000000000000000000000000000000000000';

export const FAST_LEGS = ['unit', 'matrix-doc'];
export const FAST_COMPARE_LEGS = ['compare-generated-rust', 'compare-generated-python'];
export const FULL_LEGS = [
  'play',
  'fnode-reference',
  'runtime-matrix',
  'unit-rust',
  'unit-python',
  'install-no-node',
  'fbin',
];
export const FULL_COMPARE_LEGS = ['generated', 'generated-node'];

export const ALL_CI_LEGS = [
  ...FAST_LEGS,
  ...FAST_COMPARE_LEGS,
  ...FULL_LEGS,
  ...FULL_COMPARE_LEGS,
];

/**
 * Returns true if a repo-relative path is documentation-only and safe to skip
 * code/runtime tests for on pull_request.
 */
export function isDocOnlyPath(filePath) {
  const normalized = String(filePath || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
  if (!normalized) return false;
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

/**
 * Compute the CI execution plan for a workflow run.
 * - pull_request + docs-only => tier='docs', run_fast=false, run_full=false
 * - pull_request + code      => tier='fast', run_fast=true,  run_full=false
 * - merge_group / push / schedule / workflow_dispatch => tier='full', run_fast=true, run_full=true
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
        base_sha: baseSha,
        has_base_sha: hasBaseSha ? 'true' : 'false',
      };
    }
    return {
      tier: 'fast',
      docs_only: 'false',
      run_fast: 'true',
      run_full: 'false',
      base_sha: baseSha,
      has_base_sha: hasBaseSha ? 'true' : 'false',
    };
  }

  return {
    tier: 'full',
    docs_only: 'false',
    run_fast: 'true',
    run_full: 'true',
    base_sha: baseSha,
    has_base_sha: hasBaseSha ? 'true' : 'false',
  };
}

/**
 * Strict aggregator check for the required `ci` job (`if: always()`).
 * Fails unless `plan` succeeded and every expected leg is `success`.
 * A leg may be `skipped` ONLY when the plan explicitly excluded it; any
 * `failure` or `cancelled` result always fails `ci`.
 */
export function evaluateCiNeeds(needs = {}) {
  const failures = [];
  const summaryRows = [];

  const plan = needs.plan;
  if (!plan || plan.result !== 'success') {
    failures.push(`plan job did not succeed (result=${plan?.result ?? 'missing'})`);
    return { ok: false, failures, summaryRows };
  }

  const out = plan.outputs || {};
  const runFast = out.run_fast === 'true';
  const runFull = out.run_full === 'true';
  const hasBaseSha = out.has_base_sha === 'true';

  const expected = new Map();
  for (const leg of FAST_LEGS) expected.set(leg, runFast ? 'success' : 'skipped');
  for (const leg of FAST_COMPARE_LEGS) expected.set(leg, runFast && hasBaseSha ? 'success' : 'skipped');
  for (const leg of FULL_LEGS) expected.set(leg, runFull ? 'success' : 'skipped');
  for (const leg of FULL_COMPARE_LEGS) expected.set(leg, runFull && hasBaseSha ? 'success' : 'skipped');

  for (const leg of ALL_CI_LEGS) {
    const actual = needs[leg]?.result ?? 'missing';
    const want = expected.get(leg);
    summaryRows.push({ leg, expected: want, actual, ok: actual === want });
    if (actual === 'failure' || actual === 'cancelled') {
      failures.push(`${leg}: ${actual}`);
    } else if (actual !== want) {
      failures.push(`${leg}: expected ${want}, got ${actual}`);
    }
  }

  // Catch any unexpected extra need that failed or was cancelled
  for (const [name, entry] of Object.entries(needs)) {
    if (name === 'plan' || expected.has(name)) continue;
    if (entry?.result === 'failure' || entry?.result === 'cancelled') {
      failures.push(`${name}: ${entry.result}`);
    }
  }

  return { ok: failures.length === 0, failures, summaryRows, tier: out.tier || 'unknown' };
}

function readChangedPathsForPr() {
  try {
    // On GitHub Actions pull_request (merge commit with fetch-depth: 2), HEAD^1 is the base
    // commit and HEAD is the merged PR tree.
    const out = execFileSync('git', ['diff', '--name-only', 'HEAD^1', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  } catch {
    const baseSha = process.env.PR_BASE_SHA || '';
    if (baseSha) {
      try {
        const out = execFileSync('git', ['diff', '--name-only', baseSha, 'HEAD'], {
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
    const result = evaluateCiNeeds(needs);
    const md = [
      `### CI Summary (tier: \`${result.tier ?? 'unknown'}\`)`,
      '',
      '| Leg | Expected | Actual | Status |',
      '| --- | --- | --- | --- |',
      ...result.summaryRows.map((r) => `| \`${r.leg}\` | \`${r.expected}\` | \`${r.actual}\` | ${r.ok ? 'pass' : 'FAIL'} |`),
    ].join('\n');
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
