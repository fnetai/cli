#!/usr/bin/env bun
/**
 * Generates `.justai/expert/reference/runtime-feature-matrix.md` from `matrix/runtime-features.yml`.
 *
 * Usage:
 *   bun scripts/matrix/generate-doc.mjs          # write the markdown file
 *   bun scripts/matrix/generate-doc.mjs --check  # exit 1 if committed file is out of sync
 */

import fs from 'node:fs';
import path from 'node:path';

const CLI_ROOT = path.resolve(import.meta.dir, '..', '..');
const MATRIX_PATH = path.join(CLI_ROOT, 'matrix', 'runtime-features.yml');
const DOC_PATH = path.join(CLI_ROOT, '.justai', 'expert', 'reference', 'runtime-feature-matrix.md');

const STATUS_BADGE = {
  yes: '**yes**',
  partial: 'partial',
  no: 'no',
  'n/a': 'n/a',
};

export function renderMatrixDoc(matrix) {
  const runtimes = matrix.runtimes;
  const runtimeIds = runtimes.map((r) => r.id);

  const counts = {};
  for (const rt of runtimeIds) {
    counts[rt] = { yes: 0, partial: 0, no: 0, 'n/a': 0, run: 0, file: 0 };
  }
  for (const feat of matrix.features) {
    for (const rt of runtimeIds) {
      const cell = feat.cells[rt];
      counts[rt][cell.status] = (counts[rt][cell.status] || 0) + 1;
      if (cell.level === 'run') counts[rt].run++;
      if (cell.level === 'file') counts[rt].file++;
    }
  }

  const groups = [];
  const byGroup = new Map();
  for (const feat of matrix.features) {
    if (!byGroup.has(feat.group)) {
      byGroup.set(feat.group, []);
      groups.push(feat.group);
    }
    byGroup.get(feat.group).push(feat);
  }

  const lastVerified = matrix.last_verified
    ? `${matrix.last_verified.date} (\`${matrix.last_verified.commit}\`)`
    : 'unrecorded';

  const lines = [];
  lines.push('---');
  lines.push('tags:');
  lines.push('  - flownet');
  lines.push('  - runtime');
  lines.push('  - bun');
  lines.push('  - rust');
  lines.push('  - python');
  lines.push('  - matrix');
  lines.push('  - parity');
  lines.push('  - reference');
  lines.push('');
  lines.push('summary: |');
  lines.push('  The permanent, CI-verified Runtime x Feature Matrix for `@fnet/cli` across Bun, Rust,');
  lines.push('  Python, and Node (deprecated). Generated directly from `matrix/runtime-features.yml` and');
  lines.push('  checked on every pull request by `scripts/matrix/run.mjs` using shared per-feature');
  lines.push('  behavioural probes parameterised by runtime so no cell can go stale. Covers the');
  lines.push('  runtime-isolation principle (Bun, Rust, and Python do not mix in-process; cross-runtime');
  lines.push('  composition happens through process orchestration), per-cell verification level (run vs');
  lines.push('  file), and how to run the matrix probes locally.');
  lines.push('');
  lines.push('queries:');
  lines.push('  # Questions');
  lines.push('  - "What features does the Rust runtime support in Flownet?"');
  lines.push('  - "What features does the Python runtime support in Flownet?"');
  lines.push('  - "Does a Rust node support HTTP, MCP, webhook, or secrets?"');
  lines.push('  - "Can I build a flow project (fnet) in Rust or Python?"');
  lines.push('  - "Why are UI and browser features n/a for Python?"');
  lines.push('  - "Can a Bun flow call a Rust node?"');
  lines.push('  - "How does Flownet keep the runtime feature matrix accurate?"');
  lines.push('');
  lines.push('  # Noun/keyword phrases');
  lines.push('  - "runtime feature matrix"');
  lines.push('  - "Bun Rust Python parity"');
  lines.push('  - "isolated runtimes principle"');
  lines.push('  - "matrix/runtime-features.yml"');
  lines.push('');
  lines.push('  # Imperative/task forms');
  lines.push('  - "Check which runtime supports a Flownet feature"');
  lines.push('  - "Run the Flownet runtime feature matrix probes"');
  lines.push('---');
  lines.push('');
  lines.push('<!-- Generated from matrix/runtime-features.yml by scripts/matrix/generate-doc.mjs. Do not edit by hand. -->');
  lines.push('');
  lines.push('# Runtime × Feature Matrix');
  lines.push('');
  lines.push(`Last verified baseline: **${lastVerified}** (re-verified on every push and pull request by the \`runtime x feature matrix\` CI job).`);
  lines.push('');
  lines.push('Flownet treats each runtime (**Bun**, **Rust**, **Python**, and the deprecated **Node** runtime) as an **isolated space**:');
  lines.push('');
  lines.push('- A Bun flow cannot import a Rust or Python node in-process; cross-runtime orchestration happens only across a process boundary (a compiled/installed binary invoked via `pipeline:` or `shell:`).');
  lines.push('- **Bun** and **Rust** target full parity inside their own spaces.');
  lines.push('- **Python** targets full parity for every non-UX capability (browser/React/form features are `n/a` by design).');
  lines.push('- **Node** is deprecated (`fnetai/cli#196`) and kept for backward-compatibility maintenance only (checked offline at the generated-file level).');
  lines.push('');
  lines.push('Every feature row has **one shared behavioural probe** parameterised by runtime (`scripts/matrix/run.mjs`):');
  lines.push('if a `yes`/`partial` probe fails, or a `no` probe starts passing, CI fails until `matrix/runtime-features.yml` and this page are updated together.');
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push('| Runtime | Role | yes | partial | no | n/a | run-checked | file-checked |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const rt of runtimes) {
    const c = counts[rt.id];
    lines.push(`| **${rt.label}** | ${rt.role} | ${c.yes} | ${c.partial} | ${c.no} | ${c['n/a']} | ${c.run} | ${c.file} |`);
  }
  lines.push('');
  lines.push('Legend: **yes** = works end-to-end (probe must pass) · `partial` = subset works, see note (probe must pass) · `no` = absent/refused/broken today (probe must fail) · `n/a` = intentionally out of scope · `*(run)*` = verified by live execution · `*(file)*` = verified from generated workspace files without executing.');
  lines.push('');

  for (const group of groups) {
    lines.push(`## ${group}`);
    lines.push('');
    lines.push('| Feature | Probe | Bun | Rust | Python | Node (deprecated) | Notes |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- |');
    for (const feat of byGroup.get(group)) {
      const cells = runtimeIds.map((rt) => {
        const cell = feat.cells[rt];
        const badge = STATUS_BADGE[cell.status] || cell.status;
        if (cell.status === 'n/a') return badge;
        const lvl = cell.level || 'run';
        return `${badge} *(${lvl})*`;
      });
      const notes = runtimeIds
        .map((rt) => {
          const n = feat.cells[rt].note;
          if (!n) return null;
          const label = rt === 'python' ? 'Py' : rt[0].toUpperCase() + rt.slice(1);
          return `**${label}:** ${n}`;
        })
        .filter(Boolean)
        .join(' · ');
      lines.push(`| ${feat.feature} | \`${feat.probe}\` | ${cells.join(' | ')} | ${notes} |`);
    }
    lines.push('');
  }

  lines.push('## Running and updating the matrix');
  lines.push('');
  lines.push('```bash');
  lines.push('# Verify all runtimes against matrix/runtime-features.yml');
  lines.push('bun scripts/matrix/run.mjs');
  lines.push('');
  lines.push('# Verify a single runtime or feature (or via frun inside fnode-reference/)');
  lines.push('bun scripts/matrix/run.mjs --runtime rust');
  lines.push('bun scripts/matrix/run.mjs --feature cli-mode-http');
  lines.push('cd fnode-reference && frun matrix-rust');
  lines.push('');
  lines.push('# Regenerate this page after editing matrix/runtime-features.yml');
  lines.push('bun scripts/matrix/generate-doc.mjs');
  lines.push('bun scripts/matrix/generate-doc.mjs --check');
  lines.push('```');
  lines.push('');
  lines.push('## Related');
  lines.push('');
  lines.push('- `reference/rust.md`');
  lines.push('- `reference/program.md`');
  lines.push('- `reference/deploy.md`');
  lines.push('- `which-runtimes-does-flownet-support.md`');
  lines.push('');

  return lines.join('\n');
}

function main() {
  const check = process.argv.includes('--check');
  const matrix = Bun.YAML.parse(fs.readFileSync(MATRIX_PATH, 'utf8'));
  const rendered = renderMatrixDoc(matrix);

  if (check) {
    if (!fs.existsSync(DOC_PATH)) {
      console.error(`Missing generated doc: ${DOC_PATH}\nRun: bun scripts/matrix/generate-doc.mjs`);
      process.exit(1);
    }
    const existing = fs.readFileSync(DOC_PATH, 'utf8');
    if (existing !== rendered) {
      console.error(`Out-of-sync generated doc: ${DOC_PATH}\nRun: bun scripts/matrix/generate-doc.mjs`);
      process.exit(1);
    }
    console.log(`✓ ${path.relative(CLI_ROOT, DOC_PATH)} is in sync with ${path.relative(CLI_ROOT, MATRIX_PATH)}`);
    return;
  }

  fs.mkdirSync(path.dirname(DOC_PATH), { recursive: true });
  fs.writeFileSync(DOC_PATH, rendered, 'utf8');
  console.log(`Generated ${path.relative(CLI_ROOT, DOC_PATH)} (${matrix.features.length} features x ${matrix.runtimes.length} runtimes).`);
}

if (import.meta.main) {
  main();
}
