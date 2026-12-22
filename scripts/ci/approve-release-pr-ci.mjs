#!/usr/bin/env node
/**
 * Approve the `action_required` `pull_request` run of `regression.yml` for a
 * `release-please` Release PR (#361).
 *
 * Why: `release-please-action@v5` runs with `GITHUB_TOKEN` (keeping RT8's single
 * `workflow_call` publish path without double-triggering `v*` tag pushes). When
 * `GITHUB_TOKEN` creates or updates a PR, GitHub creates the `pull_request`
 * `regression.yml` run in `action_required` (`status: "completed"`,
 * `conclusion: "action_required"`). A `workflow_dispatch` run cannot satisfy a
 * PR's required `ci` check in GitHub's branch protection / merge queue, and
 * `GITHUB_TOKEN` itself cannot call `POST /actions/runs/{id}/approve`.
 *
 * When `RELEASE_CI_APPROVE_TOKEN` (a least-privilege fine-grained PAT scoped to
 * this repo with `Actions: write` only) is provided, this script approves that
 * exact `pull_request` run on the Release PR's head SHA so the fast tier runs
 * and reports `ci` directly to the PR. When the secret is unset, it prints a
 * clear notice with the manual `gh api` approval command and exits 0.
 */

import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export function extractReleasePrInfo(prJson) {
  let pr;
  try {
    pr = JSON.parse(prJson || '{}');
  } catch {
    return { number: null, branch: '' };
  }
  const num = Number(pr?.number);
  const number = Number.isInteger(num) && num > 0 ? num : null;
  const branch = String(pr?.headBranchName || pr?.headRefName || '').trim();
  return { number, branch };
}

export function classifyReleasePrRuns(runs) {
  const list = Array.isArray(runs) ? runs : [];
  const active = list.find(
    (r) =>
      r?.status === 'queued' ||
      r?.status === 'in_progress' ||
      r?.conclusion === 'success',
  );
  if (active) {
    return { state: 'already_active', run: active };
  }
  const pending = list.find(
    (r) => r?.status === 'action_required' || r?.conclusion === 'action_required',
  );
  if (pending) {
    return { state: 'needs_approval', run: pending };
  }
  return { state: 'not_found', run: null };
}

export function formatManualApproveNotice({ repo, prNumber, headSha, runId }) {
  const shortSha = String(headSha || '').slice(0, 7) || 'unknown';
  const prLabel = prNumber ? `Release PR #${prNumber}` : 'Release PR';
  return (
    `::notice::${prLabel} ci run ${runId} on ${shortSha} is the bot-updated Release PR's regression.yml check awaiting approval. ` +
    `No one needs to act before a release; the maintainer agent approves this single run as part of releasing with: ` +
    `gh api -X POST repos/${repo}/actions/runs/${runId}/approve ` +
    `(or set optional repo secret RELEASE_CI_APPROVE_TOKEN with Actions: write only to auto-approve).`
  );
}

function gh(args, { token } = {}) {
  const env = { ...process.env };
  if (token) env.GH_TOKEN = token;
  return execFileSync('gh', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  }).trim();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function approveReleasePrCi({
  repo = process.env.GITHUB_REPOSITORY || 'fnetai/cli',
  prJson = process.env.PR_JSON || '',
  readToken = process.env.GH_TOKEN || '',
  approveToken = process.env.RELEASE_CI_APPROVE_TOKEN || '',
  maxAttempts = 10,
  pollIntervalMs = 3000,
  runGh = gh,
  wait = sleep,
  log = console.log,
} = {}) {
  const { number, branch } = extractReleasePrInfo(prJson);
  if (!number && !branch) {
    throw new Error('Could not determine Release PR number or branch from PR_JSON');
  }

  const prRef = number ? String(number) : branch;
  const prViewRaw = runGh(
    ['pr', 'view', prRef, '--repo', repo, '--json', 'number,headRefOid,headRefName'],
    { token: readToken },
  );
  const prView = JSON.parse(prViewRaw || '{}');
  const prNumber = prView.number || number;
  const headSha = String(prView.headRefOid || '').trim();
  if (!headSha) {
    throw new Error(`Could not determine head SHA for Release PR ${prRef}`);
  }

  let classified = { state: 'not_found', run: null };
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const runsRaw = runGh(
      [
        'api',
        `repos/${repo}/actions/workflows/regression.yml/runs?event=pull_request&head_sha=${headSha}&per_page=10`,
      ],
      { token: readToken },
    );
    const parsed = JSON.parse(runsRaw || '{}');
    classified = classifyReleasePrRuns(parsed.workflow_runs);
    if (classified.state !== 'not_found') break;
    if (attempt < maxAttempts) await wait(pollIntervalMs);
  }

  if (classified.state === 'already_active') {
    log(
      `Release PR #${prNumber} ci run ${classified.run.id} on ${headSha.slice(0, 7)} is already ${classified.run.conclusion || classified.run.status}.`,
    );
    return { action: 'already_active', runId: classified.run.id, headSha };
  }

  if (classified.state === 'not_found') {
    log(
      `::notice::No action_required pull_request run of regression.yml appeared for Release PR #${prNumber} on ${headSha.slice(0, 7)} after ${maxAttempts} checks.`,
    );
    return { action: 'not_found', runId: null, headSha };
  }

  const runId = classified.run.id;
  if (!approveToken) {
    log(formatManualApproveNotice({ repo, prNumber, headSha, runId }));
    return { action: 'manual_notice', runId, headSha };
  }

  runGh(['api', '-X', 'POST', `repos/${repo}/actions/runs/${runId}/approve`], {
    token: approveToken,
  });
  log(`Approved Release PR #${prNumber} ci run ${runId} on ${headSha.slice(0, 7)}.`);
  return { action: 'approved', runId, headSha };
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  approveReleasePrCi().catch((err) => {
    console.error(err?.message || String(err));
    process.exit(1);
  });
}
