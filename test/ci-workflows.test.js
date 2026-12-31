import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, test, expect } from 'bun:test';
import YAML from 'yaml';
import {
  ALL_CI_LEGS,
  FAST_LEGS,
  FAST_COMPARE_LEGS,
  FULL_LEGS,
  FULL_COMPARE_LEGS,
  CONFORMANCE_LEGS,
  isDocOnlyPath,
  isDocsOnlyChange,
  isConformancePath,
  computePlan,
  evaluateCiNeeds,
  readChangedPathsForPr,
} from '../scripts/ci/tier.mjs';
import {
  computeNextVersion,
  evaluateNextRelease,
} from '../scripts/release/next-due.mjs';
import {
  extractReleasePrInfo,
  classifyReleasePrRuns,
  formatManualApproveNotice,
  approveReleasePrCi,
} from '../scripts/ci/approve-release-pr-ci.mjs';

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

  test('RT1–RT4: regression.yml triggers, tiered legs, ci aggregator (if: always()), non-gating fbin, and main-red isolation', () => {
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
    expect(hasKey(jobs, 'fbin')).toBe(true);

    // plan uses fetch-depth: 2 and local scripts/ci/tier.mjs (no third-party paths-filter)
    const planSteps = jobs.plan.steps || [];
    const checkout = planSteps.find((s) => String(s.uses || '').startsWith('actions/checkout@'));
    expect(checkout?.with?.['fetch-depth']).toBe(2);
    expect(planSteps.some((s) => String(s.run || '').includes('scripts/ci/tier.mjs plan'))).toBe(true);
    expect(raw).not.toContain('paths-filter');

    // ci aggregator: exact name, if: always(), depends on plan + EVERY fast and full leg,
    // and intentionally does NOT depend on fbin (macOS lane never gates merge_group).
    expect(jobs.ci.name).toBe('ci');
    expect(String(jobs.ci.if || '').trim()).toBe('always()');
    const ciNeeds = new Set(Array.isArray(jobs.ci.needs) ? jobs.ci.needs : [jobs.ci.needs]);
    expect(ciNeeds.has('plan')).toBe(true);
    expect(ciNeeds.has('fbin')).toBe(false);
    for (const leg of ALL_CI_LEGS) {
      expect(hasKey(jobs, leg)).toBe(true);
      expect(ciNeeds.has(leg)).toBe(true);
    }
    const ciStep = jobs.ci.steps.find((s) => String(s.run || '').includes('scripts/ci/tier.mjs check-ci'));
    expect(ciStep).toBeDefined();
    expect(ciStep.env?.GITHUB_EVENT_NAME).toBe('${{ github.event_name }}');

    // Fast-tier legs gate on run_fast (and has_base_sha + summary outputs for rust compares)
    for (const leg of FAST_LEGS) {
      expect(String(jobs[leg].if || '')).toContain("needs.plan.outputs.run_fast == 'true'");
      expect(String(jobs[leg].if || '')).not.toContain('run_full');
    }
    for (const leg of FAST_COMPARE_LEGS) {
      expect(String(jobs[leg].if || '')).toContain("needs.plan.outputs.run_fast == 'true'");
      expect(String(jobs[leg].if || '')).toContain("needs.plan.outputs.has_base_sha == 'true'");
      expect(hasKey(jobs[leg].outputs, 'summary')).toBe(true);
    }

    // Full-tier legs gate strictly on run_full (never run on pull_request)
    for (const leg of [...FULL_LEGS, ...FULL_COMPARE_LEGS]) {
      expect(String(jobs[leg].if || '')).toContain("needs.plan.outputs.run_full == 'true'");
    }
    for (const leg of CONFORMANCE_LEGS) {
      expect(String(jobs[leg].if || '')).toContain("needs.plan.outputs.run_conformance == 'true'");
    }
    expect(jobs.play.strategy.matrix.group).toEqual(['all', 'probes', 'a2a', 'mcp', 'form']);

    // unit splits into 2 parallel shards (fail-fast: false, 20m limit)
    expect(jobs.unit.name).toBe('unit tests (${{ matrix.shard }}/2)');
    expect(jobs.unit['timeout-minutes']).toBe(20);
    expect(jobs.unit.strategy?.['fail-fast']).toBe(false);
    expect(jobs.unit.strategy?.matrix?.shard).toEqual([1, 2]);
    const unitRun = (jobs.unit.steps || []).map((s) => String(s.run || '')).join('\n');
    expect(unitRun).toContain('--shard=${{ matrix.shard }}/2');

    // unit-call-bin-windows splits into 2 parallel shards (fail-fast: false, 20m limit)
    expect(jobs['unit-call-bin-windows'].name).toBe('call-bin (windows ${{ matrix.shard }}/2)');
    expect(jobs['unit-call-bin-windows']['timeout-minutes']).toBe(20);
    expect(jobs['unit-call-bin-windows'].strategy?.['fail-fast']).toBe(false);
    expect(jobs['unit-call-bin-windows'].strategy?.matrix?.shard).toEqual([1, 2]);
    const winRun = (jobs['unit-call-bin-windows'].steps || []).map((s) => String(s.run || '')).join('\n');
    expect(winRun).toContain('test/rust-boxes-binary-650.test.js');
    expect(winRun).toContain('--shard=${{ matrix.shard }}/2');

    // unit-rust splits into 4 parallel shards and installs WebKitGTK 4.1 with --no-install-recommends
    expect(jobs['unit-rust'].name).toBe('unit tests (rust e2e ${{ matrix.shard }}/4)');
    expect(jobs['unit-rust'].strategy?.matrix?.shard).toEqual([1, 2, 3, 4]);
    expect(jobs['unit-rust']['timeout-minutes']).toBe(30);
    const rustRun = (jobs['unit-rust'].steps || []).map((s) => String(s.run || '')).join('\n');
    expect(rustRun).toContain('--shard=${{ matrix.shard }}/4');
    const wkStep = (jobs['unit-rust'].steps || []).find((s) => s.name === 'Install WebKitGTK 4.1');
    expect(wkStep).toBeDefined();
    expect(String(wkStep?.run || '')).toContain('--no-install-recommends');
    for (const pkg of ['pkg-config', 'libwebkit2gtk-4.1-dev', 'libgtk-3-dev', 'libayatana-appindicator3-dev', 'librsvg2-dev']) {
      expect(String(wkStep?.run || '')).toContain(pkg);
    }

    // fbin runs on main push and nightly schedule ONLY (never merge_group or pull_request in regression.yml)
    expect(jobs.fbin.uses).toBe('./.github/workflows/fbin.yml');
    const fbinIf = String(jobs.fbin.if || '');
    expect(fbinIf).toContain("github.ref == 'refs/heads/main'");
    expect(fbinIf).toContain("github.event_name == 'push'");
    expect(fbinIf).toContain("github.event_name == 'schedule'");
    expect(fbinIf).not.toContain('merge_group');
    expect(fbinIf).not.toContain('pull_request');

    // main-red runs ONLY on refs/heads/main for schedule, workflow_dispatch, or push — NEVER pull_request, merge_group, or feature branches
    const mainRedIf = String(jobs['main-red'].if || '');
    expect(mainRedIf).toContain("github.ref == 'refs/heads/main'");
    expect(mainRedIf).toContain("needs.ci.result != 'success'");
    expect(mainRedIf).toContain("github.event_name == 'schedule'");
    expect(mainRedIf).toContain("github.event_name == 'workflow_dispatch'");
    expect(mainRedIf).toContain("github.event_name == 'push'");
    expect(mainRedIf).not.toContain('pull_request');
    expect(mainRedIf).not.toContain('merge_group');
    expect(jobs['main-red'].permissions?.issues).toBe('write');
  });

  test('RT3: fbin.yml supports workflow_call, bounds lifecycle with timeout-minutes, and does not gate merge_group', () => {
    const { doc } = readWorkflow('fbin.yml');
    expect(hasKey(doc.on, 'workflow_call')).toBe(true);
    expect(hasKey(doc.on, 'workflow_dispatch')).toBe(true);
    expect(hasKey(doc.on, 'pull_request')).toBe(true);
    expect(hasKey(doc.on, 'merge_group')).toBe(false);

    expect(typeof doc.jobs.lifecycle['timeout-minutes']).toBe('number');
    expect(doc.jobs.lifecycle['timeout-minutes']).toBeGreaterThan(0);
    expect(doc.jobs.lifecycle['timeout-minutes']).toBeLessThanOrEqual(45);

    const runsOn = String(doc.jobs.lifecycle['runs-on'] || '');
    expect(runsOn).toContain('vars.RUNNER_MACOS');
    expect(runsOn).not.toContain('merge_group');
  });

  test('RT7: nightly-next.yml runs on schedule/dispatch on refs/heads/main only, uses next-due.mjs, publishes npm next only, and opens main-red on failure', () => {
    const { doc, raw } = readWorkflow('nightly-next.yml');

    // Credential-bearing workflow must NEVER trigger on pull_request or push
    expect(hasKey(doc.on, 'schedule')).toBe(true);
    expect(hasKey(doc.on, 'workflow_dispatch')).toBe(true);
    expect(hasKey(doc.on, 'pull_request')).toBe(false);
    expect(hasKey(doc.on, 'push')).toBe(false);

    // Concurrency prevents overlapping nightly runs
    expect(hasKey(doc, 'concurrency')).toBe(true);
    expect(doc.concurrency['cancel-in-progress']).toBe(false);

    // Feature-branch guard: check, publish-next, and main-red all require refs/heads/main
    expect(String(doc.jobs.check.if || '')).toContain("github.ref == 'refs/heads/main'");
    expect(String(doc.jobs['publish-next'].if || '')).toContain("github.ref == 'refs/heads/main'");
    expect(String(doc.jobs['main-red'].if || '')).toContain("github.ref == 'refs/heads/main'");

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

    const red = doc.jobs['main-red'];
    expect(String(red.if || '')).toContain("needs.check.outputs.status == 'main-red'");
    expect(red.permissions?.issues).toBe('write');
    expect(red.steps.some((s) => String(s.run || '').includes('scripts/ci/report-main-red.mjs'))).toBe(true);
  });

  test('RT8–RT10: release-please@v5 uses GITHUB_TOKEN (no App token), approves Release PR action_required ci run, single workflow_call publish path, draft->undraft release, and concurrency', () => {
    const { doc: rpDoc, raw: rpRaw } = readWorkflow('release-please.yml');
    expect(hasKey(rpDoc.on, 'push')).toBe(true);
    expect(rpDoc.on.push.branches).toContain('main');
    expect(rpDoc.on.push.paths).toContain('.release-please-manifest.json');
    expect(hasKey(rpDoc.on, 'schedule')).toBe(false);
    expect(hasKey(rpDoc.on, 'workflow_dispatch')).toBe(true);
    expect(hasKey(rpDoc.on, 'pull_request')).toBe(false);

    // Concurrency on release-please
    expect(hasKey(rpDoc, 'concurrency')).toBe(true);
    expect(rpDoc.concurrency['cancel-in-progress']).toBe(false);

    // Least-privilege permissions: actions: read (approval uses scoped RELEASE_CI_APPROVE_TOKEN)
    expect(rpDoc.permissions?.contents).toBe('write');
    expect(rpDoc.permissions?.['pull-requests']).toBe('write');
    expect(rpDoc.permissions?.issues).toBe('write');
    expect(rpDoc.permissions?.actions).toBe('read');

    // Uses release-please-action@v5 with secrets.GITHUB_TOKEN (no GitHub App token, keeping single publish path)
    // and refreshes the Release PR only on workflow_dispatch (skipping PR updates on push to main).
    const rpJob = rpDoc.jobs['release-please'];
    expect(String(rpJob.if || '')).toContain("github.ref == 'refs/heads/main'");
    const rpActionStep = rpJob.steps.find((s) => String(s.uses || '').startsWith('googleapis/release-please-action@'));
    expect(rpActionStep?.uses).toBe('googleapis/release-please-action@v5');
    expect(rpActionStep?.with?.token).toBe('${{ secrets.GITHUB_TOKEN }}');
    expect(String(rpActionStep?.with?.['skip-github-pull-request'] || '')).toContain("github.event_name == 'push'");
    expect(rpRaw).not.toContain('create-github-app-token');
    expect(rpRaw).not.toMatch(/RELEASE_PLEASE_TOKEN|APP_PRIVATE_KEY/);

    // Approves the native pull_request regression.yml run on the Release PR head SHA (#361)
    // instead of dispatching an unused workflow_dispatch run that GitHub ignores for PR checks.
    expect(rpRaw).not.toContain('gh workflow run regression.yml');
    const approveStep = rpJob.steps.find((s) => String(s.run || '').includes('scripts/ci/approve-release-pr-ci.mjs'));
    expect(approveStep).toBeDefined();
    expect(String(approveStep.if || '')).toContain("steps.release.outputs.pr != ''");
    expect(approveStep.env?.RELEASE_CI_APPROVE_TOKEN).toBe('${{ secrets.RELEASE_CI_APPROVE_TOKEN }}');
    expect(approveStep.env?.GH_TOKEN).toBe('${{ secrets.GITHUB_TOKEN }}');

    // Exactly ONE publish path from release-please.yml: workflow_call to release-binaries.yml
    const reusableCalls = Object.values(rpDoc.jobs).filter((j) => Boolean(j.uses));
    expect(reusableCalls.length).toBe(1);
    const callJob = rpDoc.jobs['release-binaries'];
    expect(callJob.uses).toBe('./.github/workflows/release-binaries.yml');
    expect(String(callJob.if || '')).toContain("needs.release-please.outputs.release_created == 'true'");
    expect(String(callJob.with?.tag || '')).toContain('needs.release-please.outputs.tag_name');
    expect(callJob.secrets).toBe('inherit');

    // release-binaries.yml: concurrency, workflow_call + v* tag push, draft upload then un-draft
    const { doc: rbDoc, raw: rbRaw } = readWorkflow('release-binaries.yml');
    expect(hasKey(rbDoc.on, 'pull_request')).toBe(false);
    expect(hasKey(rbDoc, 'concurrency')).toBe(true);
    expect(rbDoc.concurrency['cancel-in-progress']).toBe(false);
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

    // Draft release uploaded first, then un-drafted only after assets succeed;
    // size guard (#477) runs strictly before upload.
    const releaseSteps = rbDoc.jobs.release.steps || [];
    const sizeIdx = releaseSteps.findIndex((s) => String(s.run || '').includes('scripts/release/check-archive-sizes.mjs'));
    const uploadIdx = releaseSteps.findIndex((s) => String(s.uses || '').startsWith('softprops/action-gh-release@'));
    const undraftIdx = releaseSteps.findIndex((s) => String(s.run || '').includes('gh release edit') && String(s.run || '').includes('--draft=false'));
    expect(sizeIdx).toBeGreaterThanOrEqual(0);
    expect(uploadIdx).toBeGreaterThan(sizeIdx);
    expect(releaseSteps[uploadIdx].with?.draft).toBe(true);
    expect(undraftIdx).toBeGreaterThan(uploadIdx);

    // release-please-config.json and .release-please-manifest.json
    const rpConfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'release-please-config.json'), 'utf8'));
    const rpManifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.release-please-manifest.json'), 'utf8'));
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));

    expect(rpConfig['release-type']).toBe('node');
    expect(rpConfig.draft).toBe(true);
    expect(rpConfig['force-tag-creation']).toBe(true);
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

    const sectionTypes = (rpConfig['changelog-sections'] || []).map((s) => s.type);
    expect(sectionTypes).toContain('feat');
    expect(sectionTypes).toContain('fix');
    expect(sectionTypes).toContain('perf');
    expect(sectionTypes).toContain('docs');
  });

  test('release-binaries.yml bounds every job with timeout-minutes, routes only npm/bun macOS verifies to RUNNER_MACOS, builds every target on a machine of its own, and packages templates once on linux-arm64', () => {
    const { doc } = readWorkflow('release-binaries.yml');
    const jobs = doc.jobs || {};
    expect(Object.keys(jobs).length).toBeGreaterThanOrEqual(9);

    for (const [jobId, job] of Object.entries(jobs)) {
      expect(typeof job['timeout-minutes'], `job '${jobId}' missing timeout-minutes`).toBe('number');
      expect(job['timeout-minutes'], `job '${jobId}' timeout-minutes must be > 0`).toBeGreaterThan(0);
      expect(job['timeout-minutes'], `job '${jobId}' timeout-minutes must be <= 60`).toBeLessThanOrEqual(60);
    }

    // `--aot` cannot compile for another system (#611): a target on the wrong machine stops.
    expect(Object.fromEntries(jobs.build.strategy.matrix.include.map((m) => [m.target, m.runner]))).toEqual({
      'bun-darwin-arm64': 'macos-latest',
      'bun-darwin-x64': 'macos-15-intel',
      'bun-linux-x64': 'ubuntu-latest',
      'bun-linux-arm64': 'ubuntu-24.04-arm',
      'bun-windows-x64': 'windows-latest',
    });
    expect(jobs.build.defaults.run.shell).toBe('bash');
    const compileStep = jobs.build.steps.find((s) => s.name === 'Compile binaries');
    expect(String(compileStep?.run || '')).toContain('process.arch');
    expect(String(compileStep?.run || '')).toContain('exit 1');
    expect(String(compileStep?.run || '')).not.toContain('--target');
    const stepNames = jobs.build.steps.map((s) => s.name);
    expect(stepNames.indexOf('Run every binary')).toBeGreaterThan(stepNames.indexOf('Sign and verify macOS binaries'));
    expect(stepNames.indexOf('Run every binary')).toBeLessThan(stepNames.indexOf('Package binaries (tar.gz)'));

    const tplStep = jobs.build.steps.find((s) => String(s.name || '').startsWith('Package templates'));
    expect(String(tplStep?.if || '')).toContain("steps.platform.outputs.os == 'linux'");
    expect(String(tplStep?.if || '')).toContain("steps.platform.outputs.arch == 'arm64'");

    expect(jobs['install-verify-brew']['runs-on']).toBe('macos-latest');

    for (const jobId of ['install-verify-npm', 'install-verify-bun']) {
      expect(String(jobs[jobId]['runs-on'] || '')).toBe(
        "${{ matrix.os == 'macos-latest' && vars.RUNNER_MACOS || matrix.os }}"
      );
    }
  });

  test('security: no credential-bearing workflow can trigger on pull_request', () => {
    for (const f of ['release-binaries.yml', 'release-please.yml', 'nightly-next.yml', 'expert.yml']) {
      const { doc } = readWorkflow(f);
      expect(hasKey(doc.on, 'pull_request')).toBe(false);
      expect(hasKey(doc.on, 'pull_request_target')).toBe(false);
    }
  });

  test('every workflow run: step piping to tee enables pipefail', () => {
    const files = fs.readdirSync(WORKFLOWS_DIR).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'));
    for (const f of files) {
      const { doc } = readWorkflow(f);
      for (const [jobId, job] of Object.entries(doc.jobs || {})) {
        for (const step of job.steps || []) {
          const run = String(step.run || '');
          if (/\|\s*tee\b/.test(run)) {
            expect(run, `${f} job '${jobId}' step '${step.name || '(unnamed)'}' pipes to tee without pipefail`).toMatch(/\bset\s+-[a-zA-Z]*o\s+pipefail\b/);
          }
        }
      }
    }
  });
});

describe('scripts/ci/tier.mjs unit tests (RT1–RT3)', () => {
  test('isDocOnlyPath treats generated runtime-feature-matrix.md as code and fails closed on empty list', () => {
    expect(isDocOnlyPath('.justai/expert.md')).toBe(true);
    expect(isDocOnlyPath('.justai/expert/how-the-flownet-cli-is-released.md')).toBe(true);
    expect(isDocOnlyPath('docs/guide.txt')).toBe(true);
    expect(isDocOnlyPath('README.md')).toBe(true);
    expect(isDocOnlyPath('CHANGELOG.md')).toBe(true);
    expect(isDocOnlyPath('nested/dir/NOTES.md')).toBe(true);
    expect(isDocOnlyPath('LICENSE')).toBe(true);

    // Generated matrix doc is checked by matrix-doc -> counts as code, not docs-only
    expect(isDocOnlyPath('.justai/expert/reference/runtime-feature-matrix.md')).toBe(false);

    expect(isDocOnlyPath('src/fnode-cli/index.js')).toBe(false);
    expect(isDocOnlyPath('.github/workflows/regression.yml')).toBe(false);
    expect(isDocOnlyPath('matrix/runtime-features.yml')).toBe(false);
    expect(isDocOnlyPath('package.json')).toBe(false);

    expect(isDocsOnlyChange(['.justai/expert.md', 'README.md', 'docs/a.md'])).toBe(true);
    expect(isDocsOnlyChange(['.justai/expert/reference/runtime-feature-matrix.md'])).toBe(false);
    expect(isDocsOnlyChange(['.justai/expert.md', 'src/index.js'])).toBe(false);
    expect(isDocsOnlyChange([])).toBe(false);
  });

  test('readChangedPathsForPr uses --no-renames so `git mv src/util.js docs/util.md` plans fast, not docs', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-tier-rename-'));
    const git = (args) => execFileSync('git', args, { cwd: tmp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      git(['init', '-b', 'main']);
      git(['config', 'user.email', 'test@example.com']);
      git(['config', 'user.name', 'Test']);
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'src', 'util.js'), 'export const x = 42;\nexport const y = 99;\n');
      git(['add', '.']);
      git(['commit', '-m', 'base']);

      // Simulate a PR moving a code file into docs/
      git(['mv', 'src/util.js', 'docs/util.md']);
      git(['commit', '-m', 'move util to docs']);

      const changed = readChangedPathsForPr({ cwd: tmp });
      expect(changed).toContain('src/util.js');
      expect(changed).toContain('docs/util.md');

      const plan = computePlan({ eventName: 'pull_request', changedPaths: changed, prBaseSha: 'abc1234' });
      expect(plan.tier).toBe('fast');
      expect(plan.docs_only).toBe('false');
      expect(plan.run_fast).toBe('true');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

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
      run_conformance: 'false',
      base_sha: 'abc1234',
      has_base_sha: 'true',
    });

    const confPrPlan = computePlan({
      eventName: 'pull_request',
      changedPaths: ['conformance/deviations.yml'],
      prBaseSha: 'abc1234',
    });
    expect(confPrPlan.tier).toBe('fast');
    expect(confPrPlan.run_fast).toBe('true');
    expect(confPrPlan.run_full).toBe('false');
    expect(confPrPlan.run_conformance).toBe('true');
    expect(isConformancePath('scripts/conformance/run.mjs')).toBe(true);
    expect(isConformancePath('src/fnode-cli/index.js')).toBe(false);

    const matrixDocPlan = computePlan({
      eventName: 'pull_request',
      changedPaths: ['.justai/expert/reference/runtime-feature-matrix.md'],
      prBaseSha: 'abc1234',
    });
    expect(matrixDocPlan.tier).toBe('fast');
    expect(matrixDocPlan.run_fast).toBe('true');

    const fastPlan = computePlan({
      eventName: 'pull_request',
      changedPaths: ['src/builder/runtimes/rust/api/init-features.js', '.justai/expert.md'],
      prBaseSha: 'abc1234',
    });
    expect(fastPlan.tier).toBe('fast');
    expect(fastPlan.run_fast).toBe('true');
    expect(fastPlan.run_full).toBe('false');
    expect(fastPlan.run_conformance).toBe('false');
    expect(fastPlan.has_base_sha).toBe('true');

    const mqPlan = computePlan({
      eventName: 'merge_group',
      changedPaths: ['.justai/expert.md'],
      mergeGroupBaseSha: 'def5678',
    });
    expect(mqPlan.tier).toBe('full');
    expect(mqPlan.run_fast).toBe('true');
    expect(mqPlan.run_full).toBe('true');
    expect(mqPlan.run_conformance).toBe('true');
    expect(mqPlan.base_sha).toBe('def5678');

    const schedPlan = computePlan({ eventName: 'schedule' });
    expect(schedPlan.tier).toBe('full');
    expect(schedPlan.run_fast).toBe('true');
    expect(schedPlan.run_full).toBe('true');
    expect(schedPlan.has_base_sha).toBe('false');
  });

  test('evaluateCiNeeds fails closed on missing/inconsistent plan outputs and enforces strict pass/skip/fail/cancel semantics', () => {
    function makeNeeds(planOutputs, overrides = {}) {
      const needs = { plan: { result: 'success', outputs: planOutputs } };
      const runFast = planOutputs.run_fast === 'true';
      const runFull = planOutputs.run_full === 'true';
      const runConformance = planOutputs.run_conformance === 'true';
      const hasBase = planOutputs.has_base_sha === 'true';
      for (const leg of FAST_LEGS) needs[leg] = { result: runFast ? 'success' : 'skipped' };
      for (const leg of FAST_COMPARE_LEGS) {
        needs[leg] = {
          result: runFast && hasBase ? 'success' : 'skipped',
          ...(runFast && hasBase ? { outputs: { summary: `${leg}: 0 diffs` } } : {}),
        };
      }
      for (const leg of FULL_LEGS) needs[leg] = { result: runFull ? 'success' : 'skipped' };
      for (const leg of FULL_COMPARE_LEGS) needs[leg] = { result: runFull && hasBase ? 'success' : 'skipped' };
      for (const leg of CONFORMANCE_LEGS) needs[leg] = { result: runConformance ? 'success' : 'skipped' };
      for (const [k, v] of Object.entries(overrides)) needs[k] = v;
      return needs;
    }

    // Docs-only PR: all legs skipped -> PASS
    const docsPlan = computePlan({ eventName: 'pull_request', changedPaths: ['README.md'], prBaseSha: 'aaa' });
    expect(evaluateCiNeeds(makeNeeds(docsPlan), { eventName: 'pull_request' }).ok).toBe(true);

    // Code PR (fast tier): fast legs success + compare summaries captured, full legs skipped -> PASS
    const fastPlan = computePlan({ eventName: 'pull_request', changedPaths: ['src/a.js'], prBaseSha: 'aaa' });
    const fastRes = evaluateCiNeeds(makeNeeds(fastPlan), { eventName: 'pull_request' });
    expect(fastRes.ok).toBe(true);
    expect(fastRes.compareSummaries.length).toBe(FAST_COMPARE_LEGS.length);

    // Code PR with a cancelled or unexpectedly skipped fast leg -> FAIL
    expect(evaluateCiNeeds(makeNeeds(fastPlan, { unit: { result: 'cancelled' } }), { eventName: 'pull_request' }).ok).toBe(false);
    expect(evaluateCiNeeds(makeNeeds(fastPlan, { unit: { result: 'skipped' } }), { eventName: 'pull_request' }).ok).toBe(false);
    expect(evaluateCiNeeds(makeNeeds(fastPlan, { 'matrix-doc': { result: 'failure' } }), { eventName: 'pull_request' }).ok).toBe(false);

    // Merge queue (full tier): all legs success -> PASS; cancelled full leg -> FAIL
    const mqPlan = computePlan({ eventName: 'merge_group', mergeGroupBaseSha: 'bbb' });
    expect(evaluateCiNeeds(makeNeeds(mqPlan), { eventName: 'merge_group' }).ok).toBe(true);
    expect(evaluateCiNeeds(makeNeeds(mqPlan, { play: { result: 'cancelled' } }), { eventName: 'merge_group' }).ok).toBe(false);

    // Scheduled nightly (no base_sha): compare legs skipped, all other legs success -> PASS
    const schedPlan = computePlan({ eventName: 'schedule' });
    expect(evaluateCiNeeds(makeNeeds(schedPlan), { eventName: 'schedule' }).ok).toBe(true);

    // Fail closed: plan succeeded but outputs are missing / empty / invalid tier
    expect(evaluateCiNeeds({ plan: { result: 'success' } }, { eventName: 'pull_request' }).ok).toBe(false);
    expect(evaluateCiNeeds({ plan: { result: 'success', outputs: {} } }, { eventName: 'pull_request' }).ok).toBe(false);
    expect(evaluateCiNeeds({ plan: { result: 'success', outputs: { tier: 'bogus' } } }, { eventName: 'pull_request' }).ok).toBe(false);

    // Fail closed: event/tier mismatch (e.g. merge_group claiming tier=docs or pull_request claiming tier=full)
    expect(evaluateCiNeeds(makeNeeds(docsPlan), { eventName: 'merge_group' }).ok).toBe(false);
    expect(evaluateCiNeeds(makeNeeds(fastPlan), { eventName: 'push' }).ok).toBe(false);
    expect(evaluateCiNeeds(makeNeeds(mqPlan), { eventName: 'pull_request' }).ok).toBe(false);

    // Failed plan -> always FAIL
    expect(evaluateCiNeeds({ plan: { result: 'failure', outputs: {} } }, { eventName: 'pull_request' }).ok).toBe(false);
  });
});

describe('scripts/release/next-due.mjs unit tests (RT7)', () => {
  test('computeNextVersion bumps patch and handles same-day collisions', () => {
    const d = new Date('2026-12-17T03:00:00Z');
    expect(computeNextVersion('1.66.0', d, [])).toBe('1.66.1-next.20261217');
    expect(computeNextVersion('1.66.0', d, ['1.66.1-next.20261217'])).toBe('1.66.1-next.20261217.1');
    expect(computeNextVersion('1.66.0', d, ['1.66.1-next.20261217', '1.66.1-next.20261217.1'])).toBe('1.66.1-next.20261217.2');
  });

  test('evaluateNextRelease decides on newest completed full-tier run and handles publish/up-to-date/main-red/pending', () => {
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
      workflowRuns: [
        { head_sha: head, event: 'schedule', status: 'completed', conclusion: 'success', created_at: '2026-12-17T02:00:00Z' },
      ],
    });
    expect(pub.status).toBe('publish');
    expect(pub.version).toBe('1.66.1-next.20261217');

    // Older green merge_group run MUST NOT outweigh a newer red schedule run -> main-red!
    const newerRed = evaluateNextRelease({
      headSha: head,
      latestTagSha: prev,
      npmNextGitHead: prev,
      pkgVersion: '1.66.0',
      utcDate,
      workflowRuns: [
        { head_sha: head, event: 'merge_group', status: 'completed', conclusion: 'success', created_at: '2026-12-16T18:00:00Z', html_url: 'https://example/run/10' },
        { head_sha: head, event: 'schedule', status: 'completed', conclusion: 'failure', created_at: '2026-12-17T02:00:00Z', html_url: 'https://example/run/11' },
      ],
    });
    expect(newerRed.status).toBe('main-red');
    expect(newerRed.failingRunUrl).toBe('https://example/run/11');

    // Older red push run outweighed by a newer green workflow_dispatch re-run -> publish!
    const newerGreen = evaluateNextRelease({
      headSha: head,
      latestTagSha: prev,
      npmNextGitHead: prev,
      pkgVersion: '1.66.0',
      utcDate,
      workflowRuns: [
        { head_sha: head, event: 'push', status: 'completed', conclusion: 'failure', created_at: '2026-12-16T20:00:00Z', html_url: 'https://example/run/12' },
        { head_sha: head, event: 'workflow_dispatch', status: 'completed', conclusion: 'success', created_at: '2026-12-17T02:30:00Z', html_url: 'https://example/run/13' },
      ],
    });
    expect(newerGreen.status).toBe('publish');
    expect(newerGreen.version).toBe('1.66.1-next.20261217');

    // Already tagged at HEAD -> up-to-date
    const tagged = evaluateNextRelease({
      headSha: head,
      latestTagSha: head,
      npmNextGitHead: prev,
      pkgVersion: '1.66.0',
      utcDate,
      workflowRuns: [{ head_sha: head, event: 'push', status: 'completed', conclusion: 'success', created_at: '2026-12-17T01:00:00Z' }],
    });
    expect(tagged.status).toBe('up-to-date');

    // Already published to npm next at HEAD -> up-to-date (unless force=true)
    const alreadyNext = evaluateNextRelease({
      headSha: head,
      latestTagSha: prev,
      npmNextGitHead: head,
      pkgVersion: '1.66.0',
      utcDate,
      workflowRuns: [{ head_sha: head, event: 'push', status: 'completed', conclusion: 'success', created_at: '2026-12-17T01:00:00Z' }],
    });
    expect(alreadyNext.status).toBe('up-to-date');

    const forced = evaluateNextRelease({
      headSha: head,
      latestTagSha: prev,
      npmNextGitHead: head,
      pkgVersion: '1.66.0',
      utcDate,
      workflowRuns: [{ head_sha: head, event: 'push', status: 'completed', conclusion: 'success', created_at: '2026-12-17T01:00:00Z' }],
      force: true,
    });
    expect(forced.status).toBe('publish');

    // Only a pull_request green run exists -> pending (never counts as full tier)
    const prOnly = evaluateNextRelease({
      headSha: head,
      latestTagSha: prev,
      npmNextGitHead: prev,
      pkgVersion: '1.66.0',
      utcDate,
      workflowRuns: [{ head_sha: head, event: 'pull_request', status: 'completed', conclusion: 'success', created_at: '2026-12-17T02:00:00Z' }],
    });
    expect(prOnly.status).toBe('pending');
  });
});

describe('scripts/ci/approve-release-pr-ci.mjs unit tests (#361)', () => {
  test('extractReleasePrInfo parses PR number and branch name safely', () => {
    expect(extractReleasePrInfo('{"number":362,"headBranchName":"release-please--branches--main"}')).toEqual({
      number: 362,
      branch: 'release-please--branches--main',
    });
    expect(extractReleasePrInfo('{"headRefName":"release-please--main"}')).toEqual({
      number: null,
      branch: 'release-please--main',
    });
    expect(extractReleasePrInfo('not-json')).toEqual({ number: null, branch: '' });
  });

  test('classifyReleasePrRuns detects completed+action_required, status=action_required, and active/passed precedence', () => {
    // GitHub API shape observed on PR #362 (run 50473820332)
    expect(
      classifyReleasePrRuns([{ id: 101, status: 'completed', conclusion: 'action_required' }]),
    ).toEqual({
      state: 'needs_approval',
      run: { id: 101, status: 'completed', conclusion: 'action_required' },
    });

    // Alternate status === 'action_required' representation
    expect(
      classifyReleasePrRuns([{ id: 102, status: 'action_required', conclusion: null }]),
    ).toEqual({
      state: 'needs_approval',
      run: { id: 102, status: 'action_required', conclusion: null },
    });

    // Active or already-passed run takes precedence over an older action_required run
    expect(
      classifyReleasePrRuns([
        { id: 103, status: 'completed', conclusion: 'action_required' },
        { id: 104, status: 'in_progress', conclusion: null },
      ]),
    ).toEqual({
      state: 'already_active',
      run: { id: 104, status: 'in_progress', conclusion: null },
    });

    expect(classifyReleasePrRuns([])).toEqual({ state: 'not_found', run: null });
  });

  test('approveReleasePrCi polls, approves action_required run using approveToken only, and degrades gracefully without secret', async () => {
    const calls = [];
    const logs = [];
    let pollCount = 0;

    const fakeGh = (args, opts) => {
      calls.push({ args, token: opts?.token });
      if (args[0] === 'pr') {
        return JSON.stringify({
          number: 362,
          headRefOid: '984a95e0704359b9d5e6ed7375e4801eba7ca40d',
          headRefName: 'release-please--branches--main--components--cli',
        });
      }
      if (args[0] === 'api' && args[1]?.includes('/runs?')) {
        pollCount++;
        if (pollCount === 1) return JSON.stringify({ workflow_runs: [] });
        return JSON.stringify({
          workflow_runs: [{ id: 50473820332, status: 'completed', conclusion: 'action_required' }],
        });
      }
      if (args[0] === 'api' && args[1] === '-X' && args[2] === 'POST') {
        return '';
      }
      throw new Error(`Unexpected gh call: ${args.join(' ')}`);
    };

    const approved = await approveReleasePrCi({
      repo: 'fnetai/cli',
      prJson: JSON.stringify({ number: 362 }),
      readToken: 'gh-read-token',
      approveToken: 'pat-approve-token',
      maxAttempts: 3,
      pollIntervalMs: 0,
      runGh: fakeGh,
      wait: async () => {},
      log: (msg) => logs.push(msg),
    });

    expect(approved).toEqual({
      action: 'approved',
      runId: 50473820332,
      headSha: '984a95e0704359b9d5e6ed7375e4801eba7ca40d',
    });
    // Read calls used readToken; only the POST approve call used approveToken
    expect(calls[0].token).toBe('gh-read-token');
    expect(calls[1].token).toBe('gh-read-token');
    expect(calls[2].token).toBe('gh-read-token');
    expect(calls[3]).toEqual({
      args: ['api', '-X', 'POST', 'repos/fnetai/cli/actions/runs/50473820332/approve'],
      token: 'pat-approve-token',
    });

    // Without approveToken: logs clear manual notice and exits without POST
    const manualLogs = [];
    const manualCalls = [];
    const manual = await approveReleasePrCi({
      repo: 'fnetai/cli',
      prJson: JSON.stringify({ number: 362 }),
      readToken: 'gh-read-token',
      approveToken: '',
      maxAttempts: 2,
      pollIntervalMs: 0,
      runGh: (args, opts) => {
        manualCalls.push(args);
        if (args[0] === 'pr') {
          return JSON.stringify({ number: 362, headRefOid: 'd0efc418eb558bf491f8b66e9ce601e8c2a7634d' });
        }
        return JSON.stringify({
          workflow_runs: [{ id: 50476303936, status: 'completed', conclusion: 'action_required' }],
        });
      },
      wait: async () => {},
      log: (msg) => manualLogs.push(msg),
    });
    expect(manual.action).toBe('manual_notice');
    expect(manualCalls.some((a) => a.includes('POST'))).toBe(false);
    expect(manualLogs[0]).toBe(
      formatManualApproveNotice({
        repo: 'fnetai/cli',
        prNumber: 362,
        headSha: 'd0efc418eb558bf491f8b66e9ce601e8c2a7634d',
        runId: 50476303936,
      }),
    );
    expect(manualLogs[0]).toContain('No one needs to act before a release');
    expect(manualLogs[0]).toContain('maintainer agent approves this single run as part of releasing');
    expect(manualLogs[0]).toContain('gh api -X POST repos/fnetai/cli/actions/runs/50476303936/approve');
  });
});
