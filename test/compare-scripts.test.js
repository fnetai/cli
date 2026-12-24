import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const COMPARE_IR = path.join(REPO_ROOT, '.github', 'scripts', 'compare-rust-flow-ir.mjs');
const COMPARE_FLOWS = path.join(REPO_ROOT, '.github', 'scripts', 'compare-generated-rust-flows.sh');
const COMPARE_BUN_FLOWS = path.join(REPO_ROOT, '.github', 'scripts', 'compare-generated.sh');
const IS_WIN = process.platform === 'win32';
const TMP_DIRS = [];

function makeTempDir(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_DIRS.push(d);
  return d;
}

/**
 * Creates minimal mock `base` and `pr` CLI roots with a fake `src/fnet-cli/index.js`
 * that succeeds/fails based on `behavior(tag)` and writes deterministic `.workspace/` files.
 */
function makeMockRepos({ baseFailTags = [], prFailTags = [] }) {
  const root = makeTempDir('fnet-compare-unit-');
  const baseDir = path.join(root, 'base');
  const prDir = path.join(root, 'pr');

  const pureFlows = [
    'assign/01.yml',
    'assign/06.yml',
    'enabled/01.yml',
    'if/01.yml',
    'next/01.yml',
    'return/05.yml',
    'try/01.yml',
  ];

  const writeFakeCli = (dir, failSet) => {
    fs.mkdirSync(path.join(dir, 'src', 'fnet-cli'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'fnet-reference', 'fnet'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'fnet-reference', 'fnet.yml'),
      't::rust-01::flows: g::file://./fnet/rust/01.yml\nt::rust-99::flows: g::file://./fnet/rust/99.yml\n',
      'utf8'
    );
    for (const rel of pureFlows) {
      const p = path.join(dir, 'fnet-reference', 'fnet', rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, 'main:\n  steps:\n    - ok:\n        return: 1\n', 'utf8');
    }
    const cliSrc = `
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const idx = args.indexOf('--ftag');
const tag = idx >= 0 ? args[idx + 1] : 'pure';
const failSet = new Set(${JSON.stringify(failSet)});
if (failSet.has(tag)) process.exit(1);
fs.mkdirSync(path.join(process.cwd(), '.workspace', 'rust', 'src', 'flows'), { recursive: true });
fs.writeFileSync(path.join(process.cwd(), '.workspace', 'rust', 'Cargo.toml'), '[package]\\nname = "mock"\\n');
fs.writeFileSync(path.join(process.cwd(), '.workspace', 'rust', 'src', 'flows', 'mod.rs'), 'pub mod b_0;\\n');
if (args.includes('--bpmn')) {
  fs.mkdirSync(path.join(process.cwd(), 'fnet'), { recursive: true });
  fs.writeFileSync(path.join(process.cwd(), 'fnet', 'flows.bpmn'), '<bpmn/>\\n');
}
`;
    fs.writeFileSync(path.join(dir, 'src', 'fnet-cli', 'index.js'), cliSrc, 'utf8');
  };

  writeFakeCli(baseDir, baseFailTags);
  writeFakeCli(prDir, prFailTags);
  return { baseDir, prDir };
}

describe('compare-rust-flow-ir.mjs and compare-generated-rust-flows.sh exit semantics (#882)', () => {
  afterAll(() => {
    for (const d of TMP_DIRS) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
    }
  });

  test('compare-rust-flow-ir.mjs: base-fail/PR-pass (1/0) is informational exit 0 even with --strict; 0/1 and 1/1 fail', () => {
    // 1. Newly buildable (base fails, PR builds) -> exit 0 even under --strict
    const { baseDir: b1, prDir: p1 } = makeMockRepos({ baseFailTags: ['rust-99'], prFailTags: [] });
    const r1 = spawnSync(process.execPath, [COMPARE_IR, '--strict', b1, p1], { encoding: 'utf8', timeout: 30_000 });
    expect(r1.status).toBe(0);
    expect(r1.stdout).toContain('Newly buildable on this PR (base/pr): rust-99(1/0)');
    expect(r1.stdout).not.toContain('Build exit mismatch');

    // 2. Regression (base builds, PR fails) -> exit 1
    const { baseDir: b2, prDir: p2 } = makeMockRepos({ baseFailTags: [], prFailTags: ['rust-01'] });
    const r2 = spawnSync(process.execPath, [COMPARE_IR, b2, p2], { encoding: 'utf8', timeout: 30_000 });
    expect(r2.status).toBe(1);
    expect(r2.stdout).toContain('Build exit mismatch (base/pr): rust-01(0/1)');

    // 3. Both fail (1/1) -> exit 1
    const { baseDir: b3, prDir: p3 } = makeMockRepos({ baseFailTags: ['rust-01'], prFailTags: ['rust-01'] });
    const r3 = spawnSync(process.execPath, [COMPARE_IR, b3, p3], { encoding: 'utf8', timeout: 30_000 });
    expect(r3.status).toBe(1);
    expect(r3.stdout).toContain('Build failed on both sides (base/pr): rust-01(1/1)');
  }, 60_000);

  test.if(!IS_WIN)('compare-generated-rust-flows.sh: base-fail/PR-pass (1/0) is informational exit 0 even with --strict; 0/1 and 1/1 fail', () => {
    // 1. Newly buildable (base fails, PR builds) -> exit 0 even under --strict (no "only in pr" diff failure)
    const { baseDir: b1, prDir: p1 } = makeMockRepos({ baseFailTags: ['rust-99'], prFailTags: [] });
    const r1 = spawnSync('bash', [COMPARE_FLOWS, '--strict', b1, p1], { encoding: 'utf8', timeout: 30_000 });
    expect(r1.status).toBe(0);
    expect(r1.stdout).toContain('Newly buildable on this PR (base/pr): rust-99(1/0)');
    expect(r1.stdout).toContain('No generated file differs.');

    // 2. Regression (base builds, PR fails) -> exit 1
    const { baseDir: b2, prDir: p2 } = makeMockRepos({ baseFailTags: [], prFailTags: ['rust-01'] });
    const r2 = spawnSync('bash', [COMPARE_FLOWS, b2, p2], { encoding: 'utf8', timeout: 30_000 });
    expect(r2.status).toBe(1);
    expect(r2.stdout).toContain('A build ended otherwise in the two (base/pr): rust-01(0/1)');

    // 3. Both fail (1/1) -> exit 1
    const { baseDir: b3, prDir: p3 } = makeMockRepos({ baseFailTags: ['rust-01'], prFailTags: ['rust-01'] });
    const r3 = spawnSync('bash', [COMPARE_FLOWS, b3, p3], { encoding: 'utf8', timeout: 30_000 });
    expect(r3.status).toBe(1);
    expect(r3.stdout).toContain('Build failed on both sides (base/pr): rust-01(1/1)');
  }, 60_000);

  test.if(!IS_WIN)('compare-generated.sh: reports differences by default, fails on them with --strict, and never calls an unbuilt example equal', () => {
    const run = (...args) => spawnSync('bash', [COMPARE_BUN_FLOWS, ...args], { encoding: 'utf8', timeout: 30_000 });

    const same = makeMockRepos({});
    expect(run('--strict', same.baseDir, same.prDir).stdout).toContain('No generated file differs.');
    expect(run('--strict', same.baseDir, same.prDir).status).toBe(0);

    const other = makeMockRepos({});
    const cli = path.join(other.prDir, 'src', 'fnet-cli', 'index.js');
    fs.writeFileSync(cli, fs.readFileSync(cli, 'utf8').replace('pub mod b_0;', 'pub  mod b_0;'));
    const loose = run(other.baseDir, other.prDir);
    expect(loose.status).toBe(0);
    expect(loose.stdout).toContain('Files that differ');
    expect(run('--strict', other.baseDir, other.prDir).status).toBe(1);

    const neither = makeMockRepos({ baseFailTags: ['rust-01'], prFailTags: ['rust-01'] });
    const r = run('--strict', neither.baseDir, neither.prDir);
    expect(r.stdout).toContain('Built with neither CLI, so not compared (base/pr): rust-01(1/1)');
    expect(r.status).toBe(1);
  }, 60_000);
});
