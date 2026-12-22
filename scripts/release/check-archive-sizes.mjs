#!/usr/bin/env node
/**
 * Release archive size guard (#477).
 *
 * Compares every `.tar.gz` and `.zip` asset staged for upload against the previous
 * published GitHub release. Prints a Markdown summary table (and appends it to
 * `GITHUB_STEP_SUMMARY` when set). Fails with exit code 1 if any asset with baseline
 * size >= `minBaselineBytes` grows by more than `maxGrowthPercent`% without a matching
 * allowance in `scripts/release/size-allowance.json` or the release PR body.
 *
 * Runs cleanly under both `node` and `bun` with zero external dependencies.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const DEFAULT_MAX_GROWTH_PERCENT = 10;
export const DEFAULT_MIN_BASELINE_BYTES = 1_000_000;
const ARCHIVE_RE = /\.(?:tar\.gz|zip)$/i;

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (Math.abs(n) >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(1)} MB`;
  }
  return `${(n / 1_000).toFixed(1)} KB`;
}

export function globToRegExp(pattern) {
  const escaped = String(pattern || '')
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

/**
 * Extracts per-release allowance entries from PR body lines of the form:
 *   `size-allowance: <glob-or-asset> — <reason>`
 * (accepts `—`, `--`, `-`, or `:` as separator).
 */
export function parsePrBodyAllowances(text) {
  const s = String(text || '');
  const out = [];
  const re = /^size-allowance:\s*(\S+)\s*(?:—|--|-|:)\s*(.+)$/gim;
  let m;
  while ((m = re.exec(s)) !== null) {
    const pattern = m[1].trim();
    const reason = m[2].trim();
    if (pattern && reason) {
      out.push({ pattern, reason, source: 'pr-body' });
    }
  }
  return out;
}

export function findMatchingAllowance(assetName, tag, allowances = []) {
  for (const entry of allowances || []) {
    if (!entry || typeof entry !== 'object') continue;
    const pattern = String(entry.pattern || '').trim();
    const reason = String(entry.reason || '').trim();
    if (!pattern || !reason) continue;
    if (entry.tag && tag && entry.tag !== tag) continue;
    if (entry.tag && !tag) continue;
    if (globToRegExp(pattern).test(assetName)) {
      return { pattern, reason, tag: entry.tag || null, source: entry.source || 'size-allowance.json' };
    }
  }
  return null;
}

export function evaluateArchiveSizes({
  currentAssets = [],
  previousAssets = [],
  previousTag = null,
  currentTag = null,
  maxGrowthPercent = DEFAULT_MAX_GROWTH_PERCENT,
  minBaselineBytes = DEFAULT_MIN_BASELINE_BYTES,
  allowances = [],
}) {
  const prevMap = new Map(
    (previousAssets || [])
      .filter((a) => a && typeof a.name === 'string' && ARCHIVE_RE.test(a.name))
      .map((a) => [a.name, Number(a.size) || 0])
  );
  const sortedCurrent = (currentAssets || [])
    .filter((a) => a && typeof a.name === 'string' && ARCHIVE_RE.test(a.name))
    .map((a) => ({ name: a.name, size: Number(a.size) || 0 }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const currNames = new Set(sortedCurrent.map((a) => a.name));

  const rows = [];
  const failures = [];
  const allowed = [];
  const missing = [];
  let totalPrev = 0;
  let totalCurr = 0;
  let matchedCount = 0;

  if (sortedCurrent.length === 0) {
    failures.push({ name: '(none)', reason: 'no .tar.gz or .zip archives found in release directory', deltaPct: null, prevBytes: null, currBytes: 0 });
  }

  for (const asset of sortedCurrent) {
    const currBytes = asset.size;
    totalCurr += currBytes;
    if (!prevMap.has(asset.name)) {
      rows.push({
        name: asset.name,
        prevBytes: null,
        currBytes,
        deltaBytes: null,
        deltaPct: null,
        status: 'new',
        reason: null,
      });
      continue;
    }

    const prevBytes = prevMap.get(asset.name);
    totalPrev += prevBytes;
    matchedCount += 1;
    const deltaBytes = currBytes - prevBytes;
    const deltaPct = prevBytes > 0 ? (deltaBytes / prevBytes) * 100 : null;

    let status = 'ok';
    let reason = null;
    if (prevBytes >= minBaselineBytes && deltaPct !== null && deltaPct > maxGrowthPercent) {
      const match = findMatchingAllowance(asset.name, currentTag, allowances);
      if (match) {
        status = 'allowed';
        reason = `${match.reason} (${match.source})`;
        allowed.push({ name: asset.name, deltaPct, prevBytes, currBytes, reason: match.reason, source: match.source });
      } else {
        status = 'fail';
        failures.push({ name: asset.name, deltaPct, prevBytes, currBytes });
      }
    }

    rows.push({
      name: asset.name,
      prevBytes,
      currBytes,
      deltaBytes,
      deltaPct,
      status,
      reason,
    });
  }

  // Flag any archive that existed in the previous release and disappeared in this one.
  const sortedPrevMissing = [...prevMap.entries()]
    .filter(([name]) => !currNames.has(name))
    .sort((a, b) => a[0].localeCompare(b[0]));
  for (const [name, prevBytes] of sortedPrevMissing) {
    totalPrev += prevBytes;
    const match = findMatchingAllowance(name, currentTag, allowances);
    if (match) {
      allowed.push({ name, deltaPct: -100, prevBytes, currBytes: 0, reason: `removed: ${match.reason}`, source: match.source });
      rows.push({ name, prevBytes, currBytes: null, deltaBytes: -prevBytes, deltaPct: -100, status: 'allowed', reason: `removed: ${match.reason} (${match.source})` });
    } else {
      missing.push({ name, prevBytes });
      failures.push({ name, reason: 'missing (present in previous release)', deltaPct: -100, prevBytes, currBytes: 0 });
      rows.push({ name, prevBytes, currBytes: null, deltaBytes: -prevBytes, deltaPct: -100, status: 'missing', reason: null });
    }
  }

  const totalDeltaBytes = matchedCount > 0 || missing.length > 0 ? totalCurr - totalPrev : null;
  const totalDeltaPct = totalPrev > 0 ? ((totalCurr - totalPrev) / totalPrev) * 100 : null;

  return {
    ok: failures.length === 0,
    rows,
    failures,
    allowed,
    missing,
    totals: {
      prevBytes: matchedCount > 0 || missing.length > 0 ? totalPrev : null,
      currBytes: totalCurr,
      deltaBytes: totalDeltaBytes,
      deltaPct: totalDeltaPct,
    },
    previousTag,
    currentTag,
    maxGrowthPercent,
    minBaselineBytes,
  };
}

function formatDelta(row) {
  if (row.deltaBytes === null || row.deltaPct === null) return '—';
  const sign = row.deltaBytes >= 0 ? '+' : '';
  return `${sign}${formatBytes(row.deltaBytes)} (${sign}${row.deltaPct.toFixed(1)}%)`;
}

export function formatSizeTable(report) {
  const prevLabel = report.previousTag ? `Previous (${report.previousTag})` : 'Previous (none)';
  const currLabel = report.currentTag ? `Current (${report.currentTag})` : 'Current';
  const lines = [
    `### Release Archive Sizes (limit: +${report.maxGrowthPercent}% vs ${report.previousTag || 'none'})`,
    '',
    `| Asset | ${prevLabel} | ${currLabel} | Delta | Status |`,
    '| --- | ---: | ---: | ---: | --- |',
  ];

  for (const row of report.rows) {
    const prevCell = row.prevBytes === null ? '—' : formatBytes(row.prevBytes);
    const currCell = row.currBytes === null ? '—' : formatBytes(row.currBytes);
    const deltaCell = row.status === 'missing' ? '—' : formatDelta(row);
    const statusCell =
      row.status === 'fail'
        ? `FAIL (> +${report.maxGrowthPercent}%)`
        : row.status === 'missing'
          ? 'FAIL (MISSING)'
          : row.status === 'allowed'
            ? `ALLOWED: ${row.reason}`
            : row.status === 'new'
              ? 'NEW'
              : 'OK';
    lines.push(`| \`${row.name}\` | ${prevCell} | ${currCell} | ${deltaCell} | ${statusCell} |`);
  }

  const totalPrevCell = report.totals.prevBytes === null ? '—' : formatBytes(report.totals.prevBytes);
  const totalDeltaCell = formatDelta({
    deltaBytes: report.totals.deltaBytes,
    deltaPct: report.totals.deltaPct,
  });
  lines.push(
    `| **Total** | **${totalPrevCell}** | **${formatBytes(report.totals.currBytes)}** | **${totalDeltaCell}** | **${report.ok ? 'PASS' : 'FAIL'}** |`
  );

  if (report.allowed.length > 0) {
    lines.push('');
    lines.push('**Download size allowances applied:**');
    for (const entry of report.allowed) {
      lines.push(`- \`${entry.name}\` (+${entry.deltaPct.toFixed(1)}%): ${entry.reason}`);
    }
  }

  if (report.failures.length > 0) {
    lines.push('');
    lines.push(`**Download size guard failed (${report.failures.length} issue(s)):**`);
    for (const f of report.failures) {
      if (f.reason) {
        lines.push(`- \`${f.name}\`: ${f.reason}`);
      } else {
        lines.push(`- \`${f.name}\`: ${formatBytes(f.prevBytes)} → ${formatBytes(f.currBytes)} (+${f.deltaPct.toFixed(1)}%)`);
      }
    }
    lines.push('');
    lines.push('To allow intentional growth or removal, add either:');
    lines.push('- an entry in `scripts/release/size-allowance.json` under `allow` (`{ "tag": "<tag>", "pattern": "<glob>", "reason": "<why>" }`), or');
    lines.push('- a line in the release PR body: `size-allowance: <glob> — <why>`.');
  }

  return lines.join('\n') + '\n';
}

export function parseArgs(argv) {
  const opts = {
    dir: 'release',
    repo: process.env.GITHUB_REPOSITORY || '',
    tag: '',
    allowance: 'scripts/release/size-allowance.json',
    baselineJson: '',
    prBodyFile: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dir' && argv[i + 1]) opts.dir = argv[++i];
    else if (a.startsWith('--dir=')) opts.dir = a.slice(6);
    else if (a === '--repo' && argv[i + 1]) opts.repo = argv[++i];
    else if (a.startsWith('--repo=')) opts.repo = a.slice(7);
    else if (a === '--tag' && argv[i + 1]) opts.tag = argv[++i];
    else if (a.startsWith('--tag=')) opts.tag = a.slice(6);
    else if (a === '--allowance' && argv[i + 1]) opts.allowance = argv[++i];
    else if (a.startsWith('--allowance=')) opts.allowance = a.slice(12);
    else if (a === '--baseline-json' && argv[i + 1]) opts.baselineJson = argv[++i];
    else if (a.startsWith('--baseline-json=')) opts.baselineJson = a.slice(16);
    else if (a === '--pr-body-file' && argv[i + 1]) opts.prBodyFile = argv[++i];
    else if (a.startsWith('--pr-body-file=')) opts.prBodyFile = a.slice(15);
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

function readLocalArchives(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && ARCHIVE_RE.test(e.name))
    .map((e) => ({
      name: e.name,
      size: fs.statSync(path.join(dir, e.name)).size,
    }));
}

function runGhJson(args) {
  const raw = execFileSync('gh', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  return raw ? JSON.parse(raw) : null;
}

function loadPreviousRelease({ repo, currentTag, baselineJson, runGh = runGhJson }) {
  if (baselineJson) {
    const parsed = JSON.parse(fs.readFileSync(baselineJson, 'utf8'));
    return {
      previousTag: parsed.tagName || null,
      previousAssets: Array.isArray(parsed.assets) ? parsed.assets : [],
    };
  }
  if (!repo) {
    throw new Error('Cannot determine previous release for size comparison: missing --repo (and no --baseline-json).');
  }

  // Fail closed on API/auth errors (e.g. 401): only proceed without a baseline when
  // `gh release list` succeeds and reports zero prior published releases.
  const list = runGh([
    'release', 'list',
    '--repo', repo,
    '--exclude-drafts',
    '--exclude-pre-releases',
    '--limit', '10',
    '--json', 'tagName',
  ]);
  if (!Array.isArray(list)) {
    throw new Error(`Unexpected response from gh release list for ${repo}.`);
  }
  const prevTag = list.map((r) => r?.tagName).find((t) => t && t !== currentTag);
  if (!prevTag) {
    return { previousTag: null, previousAssets: [] };
  }
  const prev = runGh(['release', 'view', prevTag, '--repo', repo, '--json', 'tagName,assets']);
  if (!prev || !Array.isArray(prev.assets)) {
    throw new Error(`Unexpected response from gh release view ${prevTag} for ${repo}.`);
  }
  return {
    previousTag: prev.tagName || prevTag,
    previousAssets: prev.assets,
  };
}

export { loadPreviousRelease };

function loadPrBodyText({ repo, currentTag, prBodyFile }) {
  if (prBodyFile && fs.existsSync(prBodyFile)) {
    return fs.readFileSync(prBodyFile, 'utf8');
  }
  if (!repo || !currentTag) return '';
  try {
    const ver = currentTag.replace(/^v/, '');
    const prs = runGhJson([
      'pr', 'list',
      '--repo', repo,
      '--state', 'merged',
      '--search', `release ${ver}`,
      '--limit', '1',
      '--json', 'body',
    ]);
    return prs?.[0]?.body || '';
  } catch {
    return '';
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const currentAssets = readLocalArchives(opts.dir);

  let maxGrowthPercent = DEFAULT_MAX_GROWTH_PERCENT;
  let minBaselineBytes = DEFAULT_MIN_BASELINE_BYTES;
  const allowances = [];

  if (opts.allowance && fs.existsSync(opts.allowance)) {
    const cfg = JSON.parse(fs.readFileSync(opts.allowance, 'utf8'));
    if (typeof cfg.maxGrowthPercent === 'number' && Number.isFinite(cfg.maxGrowthPercent)) {
      maxGrowthPercent = cfg.maxGrowthPercent;
    }
    if (typeof cfg.minBaselineBytes === 'number' && Number.isFinite(cfg.minBaselineBytes)) {
      minBaselineBytes = cfg.minBaselineBytes;
    }
    if (Array.isArray(cfg.allow)) {
      allowances.push(...cfg.allow);
    }
  }

  const prBody = loadPrBodyText({ repo: opts.repo, currentTag: opts.tag, prBodyFile: opts.prBodyFile });
  if (prBody) {
    allowances.push(...parsePrBodyAllowances(prBody));
  }

  const { previousTag, previousAssets } = loadPreviousRelease({
    repo: opts.repo,
    currentTag: opts.tag,
    baselineJson: opts.baselineJson,
  });

  const report = evaluateArchiveSizes({
    currentAssets,
    previousAssets,
    previousTag,
    currentTag: opts.tag || null,
    maxGrowthPercent,
    minBaselineBytes,
    allowances,
  });

  const table = formatSizeTable(report);
  process.stdout.write(table);

  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${table}\n`, 'utf8');
  }

  if (!report.ok) {
    process.exit(1);
  }
}

const isEntry =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  main();
}
