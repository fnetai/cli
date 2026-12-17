import fs from 'node:fs';
import path from 'node:path';
import { describe, test, expect } from 'bun:test';
import YAML from 'yaml';
import {
  ALL_CI_LEGS,
  FAST_LEGS,
  FAST_COMPARE_LEGS,
  FULL_LEGS,
  FULL_COMPARE_LEGS,
  isDocOnlyPath,
  isDocsOnlyChange,
  computePlan,
  evaluateCiNeeds,
} from '../scripts/ci/tier.mjs';
import {
  computeNextVersion,
  evaluateNextRelease,
} from '../scripts/release/next-due.mjs';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const WORKFLOWS_DIR = path.join(REPO_ROOT, '.github', 'workflows');

function readWorkflow(filename) {
  const fullPath = path.join(WORKFLOWS_DIR, filename);
  const raw = fs.readFileSync(fullPath, 'utf8');
  return { raw, doc: YAML.parse(raw) };
}

function hasKey(obj, key) {
  return Boolean(obj && typeof obj === 'object' && Object.hasOwn(obj, key));
}

describe('Release trains workflow contract (RT1–RT12)', () => {
  test('every workflow YAML under .github/workflows parses cleanly', () => {
    const files = fs.readdirSync(WORKFLOWS_DIR).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'));
    expect(files.length).toBeGreaterThanOrEqual(6);
    for (const f of files) {
      const { doc } = readWorkflow(f);
      expect(doc && typeof doc === 'object').toBe(true);
      expect(hasKey(doc, 'on')).toBe(true);
      expect(hasKey(doc, 'jobs')).toBe(true);
    }
  });

  test('RT1–RT4: regression.yml triggers, tiered legs, ci aggregator (if: always()), and main-red isolation', () => {
    const { doc, raw } = readWorkflow('regression.yml');
    const on = doc.on;

    // Triggers: pull_request, merge_group, push (main), schedule, workflow_dispatch
    expect(hasKey(on, 'pull_request')).toBe(true);
    expect(hasKey(on, 'merge_group')).toBe(true);
    expect(hasKey(on, 'push')).toBe(true);
    expect(on.push.branches).toContain('main');
    expect(hasKey(on, 'schedule')).toBe(true);
    expect(hasKey(on, 'workflow_dispatch')).toBe(true);

    // Concurrency must never cancel merge_group or push to main
    expect(String(doc.concurrency?.['cancel-in-progress'] || '')).toContain("github.event_name == 'pull_request'");

    const jobs = doc.jobs;
    expect(hasKey(jobs, 'plan')).toBe(true);
    expect(hasKey(jobs, 'ci')).toBe(true);
    expect(hasKey(jobs, 'main-red')).toBe(true);

    // plan uses fetch-depth: 2 and local scripts/ci/tier.mjs (no third-party paths-filter)
    const planSteps = jobs.plan.steps || [];
    const checkout = planSteps.find((s) => String(s.uses || '').startsWith('actions/checkout@'));
    expect(checkout?.with?.['fetch-depth']).toBe(2);
    expect(planSteps.some((s) => String(s.run || '').includes('scripts/ci/tier.mjs plan'))).toBe(true);
    expect(raw).not.toContain('paths-filter');

    // ci aggregator: exact name, if: always(), depends on plan + EVERY fast and full leg
    expect(jobs.ci.name).toBe('ci');
    expect(String(jobs.ci.if || '').trim()).toBe('always()');
    const ciNeeds = new Set(Array.isArray(jobs.ci.needs) ? jobs.ci.needs : [jobs.ci.needs]);
    expect(ciNeeds.has('plan')).toBe(true);
    for (const leg of ALL_CI_LEGS) {
      expect(hasKey(jobs, leg)).toBe(true);
      expect(ciNeeds.has(leg)).toBe(true);
    }
    expect(jobs.ci.steps.some((s) => String(s.run || '').includes('scripts/ci/tier.mjs check-ci'))).toBe(true);

    // Fast-tier legs gate on run_fast (and has_base_sha for rust/python compares)
    for (const leg of FAST_LEGS) {
      expect(String(jobs[leg].if || '')).toContain("needs.plan.outputs.run_fast == 'true'");
      expect(String(jobs[leg].if || '')).not.toContain('run_full');
    }
    for (const leg of FAST_COMPARE_LEGS) {
      expect(String(jobs[leg].if || '')).toContain("needs.plan.outputs.run_fast == 'true'");
      expect(String(jobs[leg].if || '')).toContain("needs.plan.outputs.has_base_sha == 'true'");
    }

    // Full-tier legs gate strictly on run_full (never run on pull_request)
    for (const leg of [...FULL_LEGS, ...FULL_COMPARE_LEGS]) {
      expect(String(jobs[leg].if || '')).toContain("needs.plan.outputs.run_full == 'true'");
    }
    // 5 play groups preserved
    expect(jobs.play.strategy.matrix.group).toEqual(['all', 'probes', 'a2a', 'mcp', 'form']);
    // fbin called via reusable workflow
    expect(jobs.fbin.uses).toBe('./.github/workflows/fbin.yml');

    // main-red runs ONLY on schedule, workflow_dispatch, or push to main — NEVER pull_request or merge_group
    const mainRedIf = String(jobs['main-red'].if || '');
    expect(mainRedIf).toContain("needs.ci.result != 'success'");
    expect(mainRedIf).toContain("github.event_name == 'schedule'");
    expect(mainRedIf).toContain("github.event_name == 'workflow_dispatch'");
    expect(mainRedIf).toContain("github.event_name == 'push'");
    expect(mainRedIf).not.toContain('pull_request');
    expect(mainRedIf).not.toContain('merge_group');
    expect(jobs['main-red'].permissions?.issues).toBe('write');
  });

  test('RT3: fbin.yml supports workflow_call and admits merge_group on macOS runner lane', () => {
    const { doc } = readWorkflow('fbin.yml');
    expect(hasKey(doc.on, 'workflow_call')).toBe(true);
    expect(hasKey(doc.on, 'workflow_dispatch')).toBe(true);
    expect(hasKey(doc.on, 'pull_request')).toBe(true);
    // Avoid duplicate standalone merge_group run (regression.yml invokes fbin via workflow_call)
    expect(hasKey(doc.on, 'merge_group')).toBe(false);

    const runsOn = String(doc.jobs.lifecycle['runs-on'] || '');
    expect(runsOn).toContain('merge_group');
    expect(runsOn).toContain('vars.RUNNER_MACOS');
  });

  test('RT7: nightly-next.yml runs on schedule/dispatch only, uses next-due.mjs, publishes npm next only, and opens main-red on failure', () => {
    const { doc, raw } = readWorkflow('nightly-next.yml');

    // Credential-bearing workflow must NEVER trigger on pull_request or push
    expect(hasKey(doc.on, 'schedule')).toBe(true);
    expect(hasKey(doc.on, 'workflow_dispatch')).toBe(true);
    expect(hasKey(doc.on, 'pull_request')).toBe(false);
    expect(hasKey(doc.on, 'push')).toBe(false);

    expect(doc.jobs.check.steps.some((s) => String(s.run || '').includes('scripts/release/next-due.mjs'))).toBe(true);

    const pub = doc.jobs['publish-next'];
    expect(String(pub.if || '')).toContain("needs.check.outputs.status == 'publish'");
    const pubStepsText = (pub.steps || []).map((s) => String(s.run || '')).join('\n');
    expect(pubStepsText).toContain('bun install --frozen-lockfile --ignore-scripts');
    expect(pubStepsText).toContain('bun run build.js');
    expect(pubStepsText).toContain('#!/usr/bin/env bun');
    expect(pubStepsText).toContain('npm publish --access public --tag next --ignore-scripts');
    // npm only: no binaries upload, no Homebrew tap update
    expect(raw).not.toContain('homebrew-tap');
    expect(raw).not.toContain('action-gh-release');

    // main-red job present when main is red
    const red = doc.jobs['main-red'];
    expect(String(red.if || '')).toContain("needs.check.outputs.status == 'main-red'");
    expect(red.permissions?.issues).toBe('write');
    expect(red.steps.some((s) => String(s.run || '').includes('scripts/ci/report-main-red.mjs'))).toBe(true);
  });

  test('RT8–RT10: release-please.yml, config, manifest, .justai markers, and release-binaries.yml workflow_call + tag push', () => {
    const { doc: rpDoc } = readWorkflow('release-please.yml');
    expect(hasKey(rpDoc.on, 'push')).toBe(true);
    expect(rpDoc.on.push.branches).toContain('main');
    expect(hasKey(rpDoc.on, 'workflow_dispatch')).toBe(true);
    expect(hasKey(rpDoc.on, 'pull_request')).toBe(false);

    const rpJob = rpDoc.jobs['release-please'];
    expect(rpJob.steps.some((s) => String(s.uses || '').startsWith('googleapis/release-please-action@'))).toBe(true);

    const callJob = rpDoc.jobs['release-binaries'];
    expect(callJob.uses).toBe('./.github/workflows/release-binaries.yml');
    expect(String(callJob.if || '')).toContain("needs.release-please.outputs.release_created == 'true'");
    expect(String(callJob.with?.tag || '')).toContain('needs.release-please.outputs.tag_name');
    expect(callJob.secrets).toBe('inherit');

    // release-binaries.yml accepts BOTH workflow_call (with tag) and push tags v* (manual escape hatch)
    const { doc: rbDoc, raw: rbRaw } = readWorkflow('release-binaries.yml');
    expect(hasKey(rbDoc.on, 'pull_request')).toBe(false);
    expect(hasKey(rbDoc.on, 'workflow_call')).toBe(true);
    expect(hasKey(rbDoc.on.workflow_call.inputs, 'tag')).toBe(true);
    expect(rbDoc.on.workflow_call.inputs.tag.required).toBe(true);
    expect(hasKey(rbDoc.on, 'push')).toBe(true);
    expect(rbDoc.on.push.tags).toContain('v*');
    expect(hasKey(rbDoc.on, 'workflow_dispatch')).toBe(true);

    // Ensure workflow_call works regardless of caller's github.event_name (push or workflow_dispatch)
    expect(String(rbDoc.jobs.build.if || '')).toContain("inputs.tag != ''");
    expect(rbRaw).toContain('tag_name: ${{ inputs.tag || github.ref_name }}');
    expect(rbRaw).toContain("generate_release_notes: ${{ inputs.tag == '' }}");
    expect(rbRaw).toContain('ref: ${{ inputs.tag || github.ref }}');

    // release-please-config.json and .release-please-manifest.json
    const rpConfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'release-please-config.json'), 'utf8'));
    const rpManifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.release-please-manifest.json'), 'utf8'));
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));

    expect(rpConfig['release-type']).toBe('node');
    expect(rpConfig.packages['.']['release-type']).toBe('node');
    expect(rpManifest['.']).toBe(pkg.version);

    const extraPaths = (rpConfig.packages['.']['extra-files'] || []).map((e) => e.path);
    expect(extraPaths).toContain('.justai/expert.md');
    expect(extraPaths).toContain('.justai/expert/check-and-update-the-flownet-cli.md');

    // Both .justai files have the x-release-please-version marker on the version line
    for (const rel of extraPaths) {
      const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      const markedLine = content.split(/\r?\n/).find((l) => l.includes('x-release-please-version'));
      expect(markedLine).toBeDefined();
      expect(markedLine).toContain(pkg.version);
    }

    // Changelog sections map Conventional Commit types
    const sectionTypes = (rpConfig['changelog-sections'] || []).map((s) => s.type);
    expect(sectionTypes).toContain('feat');
    expect(sectionTypes).toContain('fix');
    expect(sectionTypes).toContain('perf');
    expect(sectionTypes).toContain('docs');
  });

  test('security: no credential-bearing workflow can trigger on pull_request', () => {
    for (const f of ['release-binaries.yml', 'release-please.yml', 'nightly-next.yml', 'expert.yml']) {
      const { doc } = readWorkflow(f);
      expect(hasKey(doc.on, 'pull_request')).toBe(false);
      expect(hasKey(doc.on, 'pull_request_target')).toBe(false);
    }
  });
});

describe('scripts/ci/tier.mjs unit tests (RT1–RT3)', () => {
  test('isDocOnlyPath and isDocsOnlyChange classify docs vs code paths and fail closed on empty list', () => {
    expect(isDocOnlyPath('.justai/expert.md')).toBe(true);
    expect(isDocOnlyPath('.justai/expert/how-the-flownet-cli-is-released.md')).toBe(true);
    expect(isDocOnlyPath('docs/guide.txt')).toBe(true);
    expect(isDocOnlyPath('README.md')).toBe(true);
    expect(isDocOnlyPath('CHANGELOG.md')).toBe(true);
    expect(isDocOnlyPath('nested/dir/NOTES.md')).toBe(true);
    expect(isDocOnlyPath('LICENSE')).toBe(true);

    expect(isDocOnlyPath('src/fnode-cli/index.js')).toBe(false);
    expect(isDocOnlyPath('.github/workflows/regression.yml')).toBe(false);
    expect(isDocOnlyPath('matrix/runtime-features.yml')).toBe(false);
    expect(isDocOnlyPath('package.json')).toBe(false);

    expect(isDocsOnlyChange(['.justai/expert.md', 'README.md', 'docs/a.md'])).toBe(true);
    expect(isDocsOnlyChange(['.justai/expert.md', 'src/index.js'])).toBe(false);
    expect(isDocsOnlyChange([])).toBe(false);
  });

  test('computePlan selects docs, fast, and full tiers accurately across events', () => {
    const docsPlan = computePlan({
      eventName: 'pull_request',
      changedPaths: ['.justai/expert/foo.md', 'README.md'],
      prBaseSha: 'abc1234',
    });
    expect(docsPlan).toEqual({
      tier: 'docs',
      docs_only: 'true',
      run_fast: 'false',
      run_full: 'false',
      base_sha: 'abc1234',
      has_base_sha: 'true',
    });

    const fastPlan = computePlan({
      eventName: 'pull_request',
      changedPaths: ['src/builder/api/init-features/python.js', '.justai/expert.md'],
      prBaseSha: 'abc1234',
    });
    expect(fastPlan.tier).toBe('fast');
    expect(fastPlan.run_fast).toBe('true');
    expect(fastPlan.run_full).toBe('false');
    expect(fastPlan.has_base_sha).toBe('true');

    const mqPlan = computePlan({
      eventName: 'merge_group',
      changedPaths: ['.justai/expert.md'], // ignored on merge_group: always full!
      mergeGroupBaseSha: 'def5678',
    });
    expect(mqPlan.tier).toBe('full');
    expect(mqPlan.run_fast).toBe('true');
    expect(mqPlan.run_full).toBe('true');
    expect(mqPlan.base_sha).toBe('def5678');

    const schedPlan = computePlan({ eventName: 'schedule' });
    expect(schedPlan.tier).toBe('full');
    expect(schedPlan.run_fast).toBe('true');
    expect(schedPlan.run_full).toBe('true');
    expect(schedPlan.has_base_sha).toBe('false');
  });

  test('evaluateCiNeeds enforces strict pass/skip/fail/cancel semantics', () => {
    function makeNeeds(planOutputs, overrides = {}) {
      const needs = { plan: { result: 'success', outputs: planOutputs } };
      const runFast = planOutputs.run_fast === 'true';
      const runFull = planOutputs.run_full === 'true';
      const hasBase = planOutputs.has_base_sha === 'true';
      for (const leg of FAST_LEGS) needs[leg] = { result: runFast ? 'success' : 'skipped' };
      for (const leg of FAST_COMPARE_LEGS) needs[leg] = { result: runFast && hasBase ? 'success' : 'skipped' };
      for (const leg of FULL_LEGS) needs[leg] = { result: runFull ? 'success' : 'skipped' };
      for (const leg of FULL_COMPARE_LEGS) needs[leg] = { result: runFull && hasBase ? 'success' : 'skipped' };
      for (const [k, v] of Object.entries(overrides)) needs[k] = v;
      return needs;
    }

    // Docs-only PR: all legs skipped -> PASS
    const docsPlan = computePlan({ eventName: 'pull_request', changedPaths: ['README.md'], prBaseSha: 'aaa' });
    expect(evaluateCiNeeds(makeNeeds(docsPlan)).ok).toBe(true);

    // Code PR (fast tier): fast legs success, full legs skipped -> PASS
    const fastPlan = computePlan({ eventName: 'pull_request', changedPaths: ['src/a.js'], prBaseSha: 'aaa' });
    expect(evaluateCiNeeds(makeNeeds(fastPlan)).ok).toBe(true);

    // Code PR with a cancelled or unexpectedly skipped fast leg -> FAIL
    expect(evaluateCiNeeds(makeNeeds(fastPlan, { unit: { result: 'cancelled' } })).ok).toBe(false);
    expect(evaluateCiNeeds(makeNeeds(fastPlan, { unit: { result: 'skipped' } })).ok).toBe(false);
    expect(evaluateCiNeeds(makeNeeds(fastPlan, { 'matrix-doc': { result: 'failure' } })).ok).toBe(false);

    // Merge queue (full tier): all legs success -> PASS; cancelled full leg -> FAIL
    const mqPlan = computePlan({ eventName: 'merge_group', mergeGroupBaseSha: 'bbb' });
    expect(evaluateCiNeeds(makeNeeds(mqPlan)).ok).toBe(true);
    expect(evaluateCiNeeds(makeNeeds(mqPlan, { play: { result: 'cancelled' } })).ok).toBe(false);
    expect(evaluateCiNeeds(makeNeeds(mqPlan, { fbin: { result: 'skipped' } })).ok).toBe(false);

    // Scheduled nightly (no base_sha): compare legs skipped, all other legs success -> PASS
    const schedPlan = computePlan({ eventName: 'schedule' });
    expect(evaluateCiNeeds(makeNeeds(schedPlan)).ok).toBe(true);

    // Failed plan -> always FAIL
    expect(evaluateCiNeeds({ plan: { result: 'failure', outputs: {} } }).ok).toBe(false);
  });
});

describe('scripts/release/next-due.mjs unit tests (RT7)', () => {
  test('computeNextVersion bumps patch and handles same-day collisions', () => {
    const d = new Date('2026-12-17T03:00:00Z');
    expect(computeNextVersion('1.66.0', d, [])).toBe('1.66.1-next.20261217');
    expect(computeNextVersion('1.66.0', d, ['1.66.1-next.20261217'])).toBe('1.66.1-next.20261217.1');
    expect(computeNextVersion('1.66.0', d, ['1.66.1-next.20261217', '1.66.1-next.20261217.1'])).toBe('1.66.1-next.20261217.2');
  });

  test('evaluateNextRelease handles publish, up-to-date, main-red, pending, and ignores pull_request runs', () => {
    const head = '1111111111111111111111111111111111111111';
    const prev = '2222222222222222222222222222222222222222';
    const utcDate = new Date('2026-12-17T03:00:00Z');

    // Moved + green full-tier run -> publish
    const pub = evaluateNextRelease({
      headSha: head,
      latestTagSha: prev,
      npmNextGitHead: prev,
      pkgVersion: '1.66.0',
      utcDate,
      workflowRuns: [{ head_sha: head, event: 'schedule', status: 'completed', conclusion: 'success' }],
    });
    expect(pub.status).toBe('publish');
    expect(pub.version).toBe('1.66.1-next.20261217');

    // Already tagged at HEAD -> up-to-date
    const tagged = evaluateNextRelease({
      headSha: head,
      latestTagSha: head,
      npmNextGitHead: prev,
      pkgVersion: '1.66.0',
      utcDate,
      workflowRuns: [{ head_sha: head, event: 'push', status: 'completed', conclusion: 'success' }],
    });
    expect(tagged.status).toBe('up-to-date');

    // Already published to npm next at HEAD -> up-to-date (unless force=true)
    const alreadyNext = evaluateNextRelease({
      headSha: head,
      latestTagSha: prev,
      npmNextGitHead: head,
      pkgVersion: '1.66.0',
      utcDate,
      workflowRuns: [{ head_sha: head, event: 'push', status: 'completed', conclusion: 'success' }],
    });
    expect(alreadyNext.status).toBe('up-to-date');

    const forced = evaluateNextRelease({
      headSha: head,
      latestTagSha: prev,
      npmNextGitHead: head,
      pkgVersion: '1.66.0',
      utcDate,
      workflowRuns: [{ head_sha: head, event: 'push', status: 'completed', conclusion: 'success' }],
      force: true,
    });
    expect(forced.status).toBe('publish');

    // Failing full-tier run -> main-red (never publish)
    const red = evaluateNextRelease({
      headSha: head,
      latestTagSha: prev,
      npmNextGitHead: prev,
      pkgVersion: '1.66.0',
      utcDate,
      workflowRuns: [{ head_sha: head, event: 'schedule', status: 'completed', conclusion: 'failure', html_url: 'https://example/run/1' }],
    });
    expect(red.status).toBe('main-red');
    expect(red.failingRunUrl).toBe('https://example/run/1');

    // Only a pull_request green run exists -> pending (never counts as full tier)
    const prOnly = evaluateNextRelease({
      headSha: head,
      latestTagSha: prev,
      npmNextGitHead: prev,
      pkgVersion: '1.66.0',
      utcDate,
      workflowRuns: [{ head_sha: head, event: 'pull_request', status: 'completed', conclusion: 'success' }],
    });
    expect(prOnly.status).toBe('pending');
  });
});
