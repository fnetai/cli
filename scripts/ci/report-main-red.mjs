#!/usr/bin/env bun
import { execFileSync } from 'node:child_process';

function gh(args, { allowFail = false } = {}) {
  try {
    return execFileSync('gh', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    }).trim();
  } catch (err) {
    if (allowFail) return '';
    const stderr = err?.stderr ? String(err.stderr).trim() : err.message;
    throw new Error(`gh ${args.join(' ')} failed: ${stderr}`);
  }
}

const repo = process.env.GITHUB_REPOSITORY || 'fnetai/cli';
const sha = (process.env.HEAD_SHA || process.env.GITHUB_SHA || '').trim();
const shortSha = sha ? sha.slice(0, 7) : 'unknown';
const runUrl = (process.env.RUN_URL || '').trim();
const source = (process.env.REPORT_SOURCE || 'regression').trim();
const reason = (process.env.FAILURE_REASON || 'Full-tier CI failed on main.').trim();

// Ensure the `main-red` label exists (idempotent; ignore error if already present).
gh([
  'label', 'create', 'main-red',
  '--repo', repo,
  '--color', 'B60205',
  '--description', 'Full-tier CI failed on main',
  '--force',
], { allowFail: true });

const existingJson = gh([
  'issue', 'list',
  '--repo', repo,
  '--label', 'main-red',
  '--state', 'open',
  '--json', 'number,title,url',
  '--limit', '1',
]);

const existing = existingJson ? JSON.parse(existingJson) : [];
const bodyLines = [
  `Full-tier CI is red on \`main\` (\`${shortSha}\`, detected by \`${source}\`).`,
  '',
  `- **Commit:** \`${sha || 'unknown'}\``,
  ...(runUrl ? [`- **Run:** ${runUrl}`] : []),
  `- **Detail:** ${reason}`,
  '',
  'Nightly `next` publishes are paused until `main` is green again. Close this issue once a fix or revert lands and passes the full tier.',
];
const body = bodyLines.join('\n');

if (existing.length > 0) {
  const num = String(existing[0].number);
  gh(['issue', 'comment', num, '--repo', repo, '--body', body]);
  console.log(`Updated existing main-red issue #${num} (${existing[0].url})`);
} else {
  const created = gh([
    'issue', 'create',
    '--repo', repo,
    '--label', 'main-red',
    '--title', `main is red (${shortSha})`,
    '--body', body,
  ]);
  console.log(`Opened main-red issue: ${created}`);
}
