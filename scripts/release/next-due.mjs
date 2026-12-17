#!/usr/bin/env bun
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const FULL_TIER_EVENTS = new Set(['push', 'merge_group', 'schedule', 'workflow_dispatch']);

/**
 * Compute the next nightly prerelease version (`X.Y.(Z+1)-next.YYYYMMDD`).
 * Bumping patch ensures semver ordering: current latest (X.Y.Z) < X.Y.(Z+1)-next.YYYYMMDD < next release.
 * If the exact date version already exists on npm (e.g. a second manual dispatch on the same UTC date
 * after a new commit), appends `.1`, `.2`, etc.
 */
export function computeNextVersion(pkgVersion, utcDate = new Date(), existingVersions = []) {
  const clean = String(pkgVersion || '').trim().replace(/^v/, '');
  const match = clean.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) {
    throw new Error(`Invalid package.json version: ${JSON.stringify(pkgVersion)}`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]) + 1;

  const d = utcDate instanceof Date ? utcDate : new Date(utcDate);
  const yyyy = String(d.getUTCFullYear());
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const base = `${major}.${minor}.${patch}-next.${yyyy}${mm}${dd}`;

  const existing = new Set(existingVersions || []);
  if (!existing.has(base)) return base;

  for (let i = 1; i < 100; i++) {
    const candidate = `${base}.${i}`;
    if (!existing.has(candidate)) return candidate;
  }
  throw new Error(`Too many prereleases already published for ${base}`);
}

/**
 * Decide whether the nightly `next` publish should run, skip, or report `main-red`.
 *
 * Returns `{ status, reason, version, failingRunUrl }`:
 * - `publish`: main moved (or force=true) AND at least one completed full-tier run on headSha succeeded.
 * - `main-red`: no passing full-tier run on headSha AND at least one completed full-tier run failed/cancelled.
 * - `up-to-date`: full-tier is green, and main has not moved since the latest v* tag or npm `next` gitHead.
 * - `pending`: no completed full-tier run exists for headSha yet (do not publish and do not open main-red).
 */
export function evaluateNextRelease({
  headSha,
  latestTagSha = '',
  npmNextGitHead = '',
  pkgVersion,
  utcDate = new Date(),
  existingVersions = [],
  workflowRuns = [],
  force = false,
} = {}) {
  const fullRuns = (workflowRuns || []).filter(
    (r) => r && r.head_sha === headSha && FULL_TIER_EVENTS.has(r.event) && r.status === 'completed'
  );

  const passing = fullRuns.find((r) => r.conclusion === 'success');
  if (!passing) {
    const failing = fullRuns.find((r) => r.conclusion === 'failure' || r.conclusion === 'cancelled' || r.conclusion === 'timed_out');
    if (failing) {
      return {
        status: 'main-red',
        reason: `Full-tier regression run failed on ${headSha.slice(0, 7)} (${failing.conclusion})`,
        version: '',
        failingRunUrl: failing.html_url || '',
      };
    }
    return {
      status: 'pending',
      reason: `No completed full-tier regression run found yet for ${headSha.slice(0, 7)}`,
      version: '',
      failingRunUrl: '',
    };
  }

  const movedSinceTag = !latestTagSha || latestTagSha !== headSha;
  const movedSinceNext = !npmNextGitHead || npmNextGitHead !== headSha;

  if (!force && (!movedSinceTag || !movedSinceNext)) {
    const why = !movedSinceTag
      ? `HEAD ${headSha.slice(0, 7)} is already tagged as a release`
      : `HEAD ${headSha.slice(0, 7)} is already published on npm dist-tag next`;
    return {
      status: 'up-to-date',
      reason: why,
      version: '',
      failingRunUrl: '',
    };
  }

  const version = computeNextVersion(pkgVersion, utcDate, existingVersions);
  return {
    status: 'publish',
    reason: force
      ? `Forced nightly publish of ${version} for ${headSha.slice(0, 7)}`
      : `Main moved to ${headSha.slice(0, 7)} and full-tier CI is green`,
    version,
    failingRunUrl: '',
  };
}

function gitOut(args) {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch {
    return '';
  }
}

async function fetchNpmPackageMeta(pkgName) {
  const encoded = encodeURIComponent(pkgName);
  const res = await fetch(`https://registry.npmjs.org/${encoded}`, {
    headers: { Accept: 'application/json' },
  });
  if (res.status === 404) {
    return { npmNextGitHead: '', existingVersions: [] };
  }
  if (!res.ok) {
    throw new Error(`Failed to fetch npm metadata for ${pkgName}: HTTP ${res.status}`);
  }
  const data = await res.json();
  const nextVer = data?.['dist-tags']?.next || '';
  const npmNextGitHead = nextVer ? (data?.versions?.[nextVer]?.gitHead || '') : '';
  const existingVersions = Object.keys(data?.versions || {});
  return { npmNextGitHead, existingVersions };
}

async function fetchRegressionRuns(repo, headSha, token) {
  const url = `https://api.github.com/repos/${repo}/actions/workflows/regression.yml/runs?head_sha=${encodeURIComponent(headSha)}&per_page=20`;
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'fnet-cli-nightly-next',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, { headers });
  if (!res.ok) {
    throw new Error(`Failed to query workflow runs for ${repo}@${headSha}: HTTP ${res.status}`);
  }
  const data = await res.json();
  return Array.isArray(data?.workflow_runs) ? data.workflow_runs : [];
}

function writeGithubOutput(record) {
  const outPath = process.env.GITHUB_OUTPUT;
  const lines = Object.entries(record).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
  if (outPath) {
    fs.appendFileSync(outPath, lines, 'utf8');
  }
}

if (import.meta.main) {
  const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  const headSha = process.env.HEAD_SHA || gitOut(['rev-parse', 'HEAD']);
  const latestTag = gitOut(['describe', '--tags', '--match', 'v*', '--abbrev=0']);
  const latestTagSha = latestTag ? gitOut(['rev-list', '-n', '1', latestTag]) : '';
  const repo = process.env.GITHUB_REPOSITORY || 'fnetai/cli';
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '';
  const force = process.env.FORCE_PUBLISH === 'true';

  const [{ npmNextGitHead, existingVersions }, workflowRuns] = await Promise.all([
    fetchNpmPackageMeta(pkg.name),
    fetchRegressionRuns(repo, headSha, token),
  ]);

  const decision = evaluateNextRelease({
    headSha,
    latestTagSha,
    npmNextGitHead,
    pkgVersion: pkg.version,
    utcDate: new Date(),
    existingVersions,
    workflowRuns,
    force,
  });

  writeGithubOutput({
    status: decision.status,
    version: decision.version,
    reason: decision.reason,
    head_sha: headSha,
    failing_run_url: decision.failingRunUrl,
  });
  console.log(JSON.stringify({ headSha, latestTag, latestTagSha, npmNextGitHead, decision }, null, 2));
}
