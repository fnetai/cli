#!/usr/bin/env bun
/**
 * Compiles the five Flownet CLIs twice on this machine, with a JIT (`--no-aot`) and ahead of
 * time (`--aot`, as they are released), and compares the two: size, what they print, the files `fnet build`
 * writes, and time (fnetai/cli#611). It publishes nothing and leaves nothing behind.
 *
 *   bun run build && bun scripts/release/try-aot.mjs
 *
 * Exit code 1 when a binary does not compile, does not run, or writes other files. Times are
 * only shown: a machine of GitHub is shared. With GITHUB_STEP_SUMMARY set, the report goes
 * there as well.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { RELEASE_CLIS } from './compile-binaries.mjs';

const REPO_ROOT = path.resolve(import.meta.dir, '..', '..');
const EXT = process.platform === 'win32' ? '.exe' : '';
const KINDS = ['jit', 'aot'];
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-try-aot-'));
const faults = [];
const lines = [];
const say = (line = '') => { console.log(line); lines.push(line); };

const run = (cmd, args, opts = {}) => {
  const started = performance.now();
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 60_000, ...opts });
  return { ms: performance.now() - started, ok: r.status === 0, out: r.stdout ?? '', err: `${r.stderr ?? ''}${r.error ? ` ${r.error.message}` : ''}`, status: r.status };
};
const check = (r, what) => { if (!r.ok) faults.push(`${what}: exit ${r.status} ${(r.out + r.err).trim().slice(-600)}`); return r.ok; };
const median = (list) => [...list].sort((a, b) => a - b)[list.length >> 1];
const bin = (kind, cli) => path.join(work, kind, `${cli}${EXT}`);
const mb = (file) => (fs.existsSync(file) ? `${(fs.statSync(file).size / 1e6).toFixed(1)} MB` : '-');

function flow(steps) {
  const one = [
    (i) => `      - s${i}:\n          assign:\n            - v${i}: e::${i}+1\n`,
    (i) => `      - s${i}:\n          switch:\n            - condition: e::${i}>2\n              steps:\n                - q${i}: { assign: [ { w${i}: 1 } ] }\n`,
    (i) => `      - s${i}:\n          for:\n            as: x${i}\n            in: e::[1,2]\n            steps:\n              - r${i}: { assign: [ { z${i}: e::x${i} } ] }\n`,
  ];
  const body = Array.from({ length: steps }, (_, i) => one[i % 3](i)).join('');
  return `name: try-aot\nfeatures: { s::runtime.type: bun, app: false }\nflows:\n  main:\n    steps:\n${body}`;
}

function filesOf(dir) {
  const root = path.join(dir, '.workspace');
  if (!fs.existsSync(root)) return new Map();
  return new Map(fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name))
    .map((f) => [path.relative(root, f), Bun.hash(fs.readFileSync(f)).toString()]));
}

try {
  say(`### ${process.platform} ${process.arch}, Bun ${Bun.version}`);
  say();

  // Beside the binaries, where they look for the templates.
  fs.cpSync(path.join(REPO_ROOT, 'template'), path.join(work, 'template'), { recursive: true });

  const compiled = {};
  for (const kind of KINDS) {
    // A process of its own with a limit: a compile that hangs is a result, not the end of the job.
    const r = run(process.execPath, ['scripts/release/compile-binaries.mjs', '--outdir', path.join(work, kind), kind === 'aot' ? '--aot' : '--no-aot'], { cwd: REPO_ROOT, timeout: 10 * 60_000 });
    compiled[kind] = check(r, `compile ${kind}`);
    say(`- compile of the five, ${kind}: ${compiled[kind] ? `${(r.ms / 1000).toFixed(1)} s` : 'FAILED'}`);
  }

  // As the release signs them: Apple silicon kills a binary whose signature does not match.
  if (process.platform === 'darwin' && compiled.aot) {
    for (const cli of RELEASE_CLIS) {
      check(run('codesign', ['--force', '--sign', '-', bin('aot', cli)]), `codesign ${cli}`);
      check(run('codesign', ['--verify', '--strict', bin('aot', cli)]), `codesign --verify ${cli}`);
    }
  }

  say();
  say('| | jit | aot |');
  say('| --- | --- | --- |');
  // What a user downloads; `check-archive-sizes.mjs` stops a release that grows by more than 10%.
  const zipped = (file) => (fs.existsSync(file) ? gzipSync(fs.readFileSync(file)).length : 0);
  for (const cli of RELEASE_CLIS) {
    const [jit, aot] = KINDS.map((kind) => zipped(bin(kind, cli)));
    say(`| download of \`${cli}\` | ${(jit / 1e6).toFixed(1)} MB | ${(aot / 1e6).toFixed(1)} MB (${((aot / jit - 1) * 100).toFixed(1)}%) |`);
  }
  for (const cli of RELEASE_CLIS) say(`| size of \`${cli}\` | ${mb(bin('jit', cli))} | ${mb(bin('aot', cli))} |`);

  if (KINDS.every((kind) => compiled[kind])) {
    for (const cli of RELEASE_CLIS) {
      for (const flag of ['--version', '--help']) {
        const [jit, aot] = KINDS.map((kind) => run(bin(kind, cli), [flag]));
        check(jit, `jit ${cli} ${flag}`);
        if (check(aot, `aot ${cli} ${flag}`) && jit.out !== aot.out) faults.push(`${cli} ${flag} prints something else with --aot`);
      }
    }

    const jobs = [
      ['`frun --version`', 'frun', ['--version'], 11, null],
      ['`fnode --help`', 'fnode', ['--help'], 11, null],
      ['`fnet build --mode file`, 3 steps', 'fnet', ['build', '--mode', 'file'], 7, 3],
      ['`fnet build --mode file`, 300 steps', 'fnet', ['build', '--mode', 'file'], 3, 300],
    ];
    for (const [name, cli, args, count, steps] of jobs) {
      const dirs = Object.fromEntries(KINDS.map((kind) => [kind, path.join(work, `${kind}-${steps ?? 'none'}`)]));
      for (const dir of Object.values(dirs)) {
        fs.mkdirSync(dir, { recursive: true });
        if (steps) fs.writeFileSync(path.join(dir, 'fnet.yml'), flow(steps));
      }
      const times = { jit: [], aot: [] };
      for (let i = 0; i < count; i++) {
        for (const kind of i % 2 ? KINDS : KINDS.toReversed()) {
          const r = run(bin(kind, cli), args, { cwd: dirs[kind] });
          if (check(r, `${kind} ${name}`)) times[kind].push(r.ms);
        }
      }
      say(`| ${name} | ${KINDS.map((kind) => (times[kind].length ? `${median(times[kind]).toFixed(0)} ms` : 'FAILED')).join(' | ')} |`);
      if (steps) {
        const [jit, aot] = KINDS.map((kind) => filesOf(dirs[kind]));
        const other = [...new Set([...jit.keys(), ...aot.keys()])].filter((f) => jit.get(f) !== aot.get(f));
        if (jit.size === 0) faults.push(`${name}: no files were written`);
        if (other.length) faults.push(`${name}: ${other.length} files differ: ${other.slice(0, 5).join(', ')}`);
        else say(`| files written | ${jit.size} | the same |`);
      }
    }
  }
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

say();
say(faults.length ? `**FAILED**\n\n${[...new Set(faults)].map((f) => `- ${f}`).join('\n')}` : '**All good.**');
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
process.exit(faults.length ? 1 : 0);
