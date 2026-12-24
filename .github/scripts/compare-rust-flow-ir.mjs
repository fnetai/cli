#!/usr/bin/env bun
/**
 * compare-rust-flow-ir.mjs [--strict] <base> <pr>
 *
 * Compares the exact Rust source files (`src/flows/mod.rs` and `src/flows/*.rs`) emitted by
 * `generateRustFlowsFromIR` across the Rust flow reference corpus (`fnet-reference/fnet/rust/*.yml`
 * plus pure `fnet-reference` flows) between `<base>` and `<pr>`. Used as the Step 8 golden proof.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
let strict = false;
if (args[0] === '--strict') {
  strict = true;
  args.shift();
}
if (args.length < 2) {
  console.error('Usage: bun .github/scripts/compare-rust-flow-ir.mjs [--strict] <base> <pr>');
  process.exit(2);
}

const baseRoot = path.resolve(args[0]);
const prRoot = path.resolve(args[1]);
const fnetRefDir = path.join(prRoot, 'fnet-reference');
const fnetYmlPath = path.join(fnetRefDir, 'fnet.yml');

const rustTags = [...new Set(
  fs.readFileSync(fnetYmlPath, 'utf8')
    .split('\n')
    .map((l) => l.match(/^t::(rust-[a-z0-9-]+)::flows/)?.[1])
    .filter(Boolean)
)].sort();

const pureRelFlows = [
  'assign/01.yml',
  'assign/06.yml',
  'enabled/01.yml',
  'if/01.yml',
  'next/01.yml',
  'return/05.yml',
  'try/01.yml',
];

function collectFlows(workspaceDir) {
  const flowsDir = path.join(workspaceDir, 'src', 'flows');
  const out = {};
  if (!fs.existsSync(flowsDir)) return out;
  for (const name of fs.readdirSync(flowsDir).sort()) {
    const full = path.join(flowsDir, name);
    if (fs.statSync(full).isFile()) {
      out[name] = fs.readFileSync(full);
    }
  }
  return out;
}

function buffersEqual(a, b) {
  return Buffer.isBuffer(a) && Buffer.isBuffer(b) && a.equals(b);
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-ir-compare-'));
const diffs = [];
const exitMismatches = [];
const bothFailed = [];
const newlyBuildable = [];

try {
  // 1. All fnet-reference rust-* tags
  const workA = path.join(work, 'ref-a');
  const workB = path.join(work, 'ref-b');
  fs.cpSync(fnetRefDir, workA, { recursive: true, filter: (s) => !s.includes(`${path.sep}.workspace`) });
  fs.cpSync(fnetRefDir, workB, { recursive: true, filter: (s) => !s.includes(`${path.sep}.workspace`) });

  for (const tag of rustTags) {
    fs.rmSync(path.join(workA, '.workspace'), { recursive: true, force: true });
    fs.rmSync(path.join(workB, '.workspace'), { recursive: true, force: true });
    const ra = spawnSync(process.execPath, [path.join(baseRoot, 'src/fnet-cli/index.js'), 'build', '--ftag', tag, '--mode', 'file'], { cwd: workA, encoding: 'utf8' });
    const rb = spawnSync(process.execPath, [path.join(prRoot, 'src/fnet-cli/index.js'), 'build', '--ftag', tag, '--mode', 'file'], { cwd: workB, encoding: 'utf8' });
    if (ra.status !== rb.status) {
      if (ra.status !== 0 && rb.status === 0) {
        newlyBuildable.push(`${tag}(${ra.status}/${rb.status})`);
      } else {
        exitMismatches.push(`${tag}(${ra.status}/${rb.status})`);
      }
      continue;
    }
    if (ra.status !== 0) {
      bothFailed.push(`${tag}(${ra.status}/${rb.status})`);
      continue;
    }
    const wsDirOf = (root) => {
      for (const rt of ['rust', 'bun']) {
        const nested = path.join(root, '.workspace', rt);
        if (fs.existsSync(nested)) return nested;
      }
      return path.join(root, '.workspace');
    };
    const fa = collectFlows(wsDirOf(workA));
    const fb = collectFlows(wsDirOf(workB));
    const allKeys = [...new Set([...Object.keys(fa), ...Object.keys(fb)])].sort();
    for (const k of allKeys) {
      if (!buffersEqual(fa[k], fb[k])) diffs.push(`${tag}: src/flows/${k}`);
    }
  }

  // 2. Pure fnet-reference YAML flows compiled on Rust
  for (const rel of pureRelFlows) {
    const label = rel.replace(/\.yml$/, '').replace('/', '-');
    const dirA = path.join(work, `pure-a-${label}`);
    const dirB = path.join(work, `pure-b-${label}`);
    const flowText = fs.readFileSync(path.join(fnetRefDir, 'fnet', rel), 'utf8');
    const yml = `name: ir-${label}\nfeatures:\n  print_steps: false\n  runtime:\n    type: rust\n  app: false\n`;
    for (const d of [dirA, dirB]) {
      fs.mkdirSync(path.join(d, 'fnet'), { recursive: true });
      fs.writeFileSync(path.join(d, 'fnet.yml'), yml, 'utf8');
      fs.writeFileSync(path.join(d, 'fnet', 'flows.yaml'), flowText, 'utf8');
    }
    const ra = spawnSync(process.execPath, [path.join(baseRoot, 'src/fnet-cli/index.js'), 'build', '--mode', 'file'], { cwd: dirA, encoding: 'utf8' });
    const rb = spawnSync(process.execPath, [path.join(prRoot, 'src/fnet-cli/index.js'), 'build', '--mode', 'file'], { cwd: dirB, encoding: 'utf8' });
    if (ra.status !== rb.status) {
      if (ra.status !== 0 && rb.status === 0) {
        newlyBuildable.push(`${label}(${ra.status}/${rb.status})`);
      } else {
        exitMismatches.push(`${label}(${ra.status}/${rb.status})`);
      }
      continue;
    }
    if (ra.status !== 0) {
      bothFailed.push(`${label}(${ra.status}/${rb.status})`);
      continue;
    }
    const wsDirOf = (root) => {
      for (const rt of ['rust', 'bun']) {
        const nested = path.join(root, '.workspace', rt);
        if (fs.existsSync(nested)) return nested;
      }
      return path.join(root, '.workspace');
    };
    const fa = collectFlows(wsDirOf(dirA));
    const fb = collectFlows(wsDirOf(dirB));
    const allKeys = [...new Set([...Object.keys(fa), ...Object.keys(fb)])].sort();
    for (const k of allKeys) {
      if (!buffersEqual(fa[k], fb[k])) diffs.push(`${label}: src/flows/${k}`);
    }
  }
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}

const total = rustTags.length + pureRelFlows.length;
console.log('### Rust flow IR codegen (`src/flows/*.rs`), against the base of the pull request\n');
console.log(`${total} Rust flow corpus entries (${rustTags.length} fnet-reference rust-* tags + ${pureRelFlows.length} pure flows) built with both CLIs.\n`);
if (diffs.length > 0) {
  console.log('Files that differ:\n```');
  for (const d of diffs.slice(0, 40)) console.log(d);
  console.log('```');
} else {
  console.log('No generated src/flows/*.rs file differs.');
}
if (newlyBuildable.length > 0) {
  console.log(`\nNewly buildable on this PR (base/pr): ${newlyBuildable.join(' ')}`);
}
if (bothFailed.length > 0) {
  console.log(`\nBuild failed on both sides (base/pr): ${bothFailed.join(' ')}`);
}
if (exitMismatches.length > 0) {
  console.log(`\nBuild exit mismatch (base/pr): ${exitMismatches.join(' ')}`);
}
if (exitMismatches.length > 0 || bothFailed.length > 0 || (strict && diffs.length > 0)) {
  process.exit(1);
}
