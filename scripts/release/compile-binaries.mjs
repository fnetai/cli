#!/usr/bin/env bun
/**
 * Compiles the five Flownet CLI standalone release executables (`frun`, `fbin`,
 * `fservice`, `fnode`, `fnet`) via `Bun.build({ compile: { trim: { allow } } })`.
 *
 * Flipping `RELEASE_TRIM` to `false` (or passing `--no-trim` / setting
 * `FNET_RELEASE_TRIM=0`) is the one-line switch back to untrimmed release binaries
 * while Bun's `--trim` remains experimental (fnetai/cli#478).
 *
 * `RELEASE_AOT` is the same switch for `--aot` (machine code at build time, no JIT in the
 * binary; fnetai/cli#611). Bun compiles it only for the system it runs on: for another
 * `--target` add `--no-aot`.
 */
import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dir, '..', '..');

export const RELEASE_CLIS = ['frun', 'fbin', 'fservice', 'fnode', 'fnet'];

// One-line switch back to untrimmed release binaries (#478).
export const RELEASE_TRIM = true;

// One-line switch back to release binaries with a JIT while Bun's `--aot` remains
// experimental (#611).
export const RELEASE_AOT = true;

// Explicit compile.trim.allow list (verified via `bun check --aot --explain=trim`).
// Empty because none of the five CLIs call the trimmed APIs (sqlite, sql, worker,
// vm, v8, repl, http2/http3, node:zlib ZIP, bun:jsc, Bun's own CLI/bundler).
export const RELEASE_TRIM_ALLOW = [];

/**
 * Builds the `Bun.build(...)` configuration for compiling one release binary.
 */
export function buildReleaseCompileOptions({
  entry,
  outfile,
  target = null,
  trim = RELEASE_TRIM,
  allow = RELEASE_TRIM_ALLOW,
  aot = RELEASE_AOT,
}) {
  const compile = { outfile };
  if (target) compile.target = target;
  if (aot) {
    compile.aot = true;
    // Off by default with `aot`, on without it. `frun` hands the `.env` of the folder it runs
    // in to the commands it starts, so it has to stay on.
    compile.autoloadDotenv = true;
  }
  if (trim) compile.trim = { allow: [...allow] };
  return {
    entrypoints: [entry],
    compile,
  };
}

/**
 * Parses CLI flags for `scripts/release/compile-binaries.mjs`.
 */
export function parseCompileArgs(argv = [], env = process.env) {
  const opts = {
    distDir: 'dist',
    outdir: 'release',
    target: null,
    clis: [...RELEASE_CLIS],
    trim: env.FNET_RELEASE_TRIM === '0' ? false : RELEASE_TRIM,
    aot: RELEASE_AOT,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--outdir' && argv[i + 1]) {
      opts.outdir = argv[++i];
    } else if (a.startsWith('--outdir=')) {
      opts.outdir = a.slice('--outdir='.length);
    } else if (a === '--dist-dir' && argv[i + 1]) {
      opts.distDir = argv[++i];
    } else if (a.startsWith('--dist-dir=')) {
      opts.distDir = a.slice('--dist-dir='.length);
    } else if (a === '--target' && argv[i + 1]) {
      opts.target = argv[++i];
    } else if (a.startsWith('--target=')) {
      opts.target = a.slice('--target='.length);
    } else if (a === '--clis' && argv[i + 1]) {
      opts.clis = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    } else if (a.startsWith('--clis=')) {
      opts.clis = a.slice('--clis='.length).split(',').map((s) => s.trim()).filter(Boolean);
    } else if (a === '--no-trim') {
      opts.trim = false;
    } else if (a === '--trim') {
      opts.trim = true;
    } else if (a === '--aot') {
      opts.aot = true;
    } else if (a === '--no-aot') {
      opts.aot = false;
    } else {
      throw new Error(`Unknown compile-binaries argument: ${a}`);
    }
  }

  if (opts.clis.length === 0) {
    throw new Error('Expected at least one CLI name in --clis.');
  }
  if (opts.aot && opts.target) {
    throw new Error('--aot compiles only for the system it runs on; leave out --target, or add --no-aot.');
  }
  return opts;
}

/**
 * Compiles the specified Flownet CLIs into standalone executables using `Bun.build`.
 */
export async function compileReleaseBinaries({
  rootDir = REPO_ROOT,
  distDir = path.join(rootDir, 'dist'),
  outdir = path.join(rootDir, 'release'),
  target = null,
  clis = RELEASE_CLIS,
  trim = RELEASE_TRIM,
  allow = RELEASE_TRIM_ALLOW,
  aot = RELEASE_AOT,
} = {}) {
  const isWindowsTarget = target ? target.includes('windows') : process.platform === 'win32';
  const ext = isWindowsTarget ? '.exe' : '';
  const absDistDir = path.resolve(rootDir, distDir);
  const absOutdir = path.resolve(rootDir, outdir);
  fs.mkdirSync(absOutdir, { recursive: true });

  const results = [];
  for (const cli of clis) {
    const entry = path.join(absDistDir, cli, 'index.js');
    if (!fs.existsSync(entry)) {
      throw new Error(`CLI bundle not found for '${cli}': ${entry}. Run 'bun run build' first.`);
    }
    const outfile = path.join(absOutdir, `${cli}${ext}`);
    fs.rmSync(outfile, { force: true });

    const buildOpts = buildReleaseCompileOptions({ entry, outfile, target, trim, allow, aot });
    const res = await Bun.build(buildOpts);
    if (!res.success) {
      const detail = (res.logs || []).map((l) => l.message || String(l)).join('\n');
      throw new Error(`Failed to compile ${cli} (${target || 'host'}): ${detail || 'unknown error'}`);
    }

    if (!isWindowsTarget && process.platform !== 'win32') {
      fs.chmodSync(outfile, 0o755);
    }
    results.push({
      cli,
      outfile,
      size: fs.statSync(outfile).size,
      trim,
      aot,
    });
  }
  return results;
}

if (import.meta.main) {
  const opts = parseCompileArgs(process.argv.slice(2));
  const results = await compileReleaseBinaries({
    rootDir: process.cwd(),
    distDir: opts.distDir,
    outdir: opts.outdir,
    target: opts.target,
    clis: opts.clis,
    trim: opts.trim,
    aot: opts.aot,
  });
  for (const r of results) {
    const mb = (r.size / (1024 * 1024)).toFixed(1);
    console.log(
      `✓ ${r.cli} (${opts.target || 'host'}, trim=${r.trim ? 'on' : 'off'}, aot=${r.aot ? 'on' : 'off'}) -> ${path.relative(process.cwd(), r.outfile)} (${mb} MB)`
    );
  }
}
