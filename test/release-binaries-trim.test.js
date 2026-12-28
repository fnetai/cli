import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  RELEASE_CLIS,
  RELEASE_TRIM,
  RELEASE_TRIM_ALLOW,
  RELEASE_AOT,
  buildReleaseCompileOptions,
  parseCompileArgs,
  compileReleaseBinaries,
} from '../scripts/release/compile-binaries.mjs';
import { linkRepoNodeModules, unlinkRepoNodeModules } from './helpers/bun-workspace.js';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const TMP_DIRS = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_DIRS.push(dir);
  return dir;
}

const CLEANUP_TIMEOUT_MS = 180_000;
afterAll(() => {
  for (const dir of TMP_DIRS) {
    try { unlinkRepoNodeModules(dir); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}, CLEANUP_TIMEOUT_MS);

describe('release binary trimming (#478 step 1)', () => {
  test('constants, compile option builder, arg parsing, and workflow wiring', () => {
    expect(RELEASE_CLIS).toEqual(['frun', 'fbin', 'fservice', 'fnode', 'fnet']);
    expect(RELEASE_TRIM).toBe(true);
    expect(Array.isArray(RELEASE_TRIM_ALLOW)).toBe(true);

    expect(
      buildReleaseCompileOptions({ entry: '/a/index.js', outfile: '/b/fnet', target: 'bun-linux-x64', trim: true, allow: ['sqlite'], aot: false })
    ).toEqual({
      entrypoints: ['/a/index.js'],
      compile: {
        outfile: '/b/fnet',
        target: 'bun-linux-x64',
        trim: { allow: ['sqlite'] },
      },
    });

    expect(
      buildReleaseCompileOptions({ entry: '/a/index.js', outfile: '/b/fnet', trim: false, aot: false })
    ).toEqual({
      entrypoints: ['/a/index.js'],
      compile: { outfile: '/b/fnet' },
    });

    const parsed = parseCompileArgs(['--outdir', 'out', '--dist-dir=d', '--target', 'bun-linux-x64', '--clis=fbin,fnet', '--no-trim', '--no-aot'], {});
    expect(parsed).toEqual({
      distDir: 'd',
      outdir: 'out',
      target: 'bun-linux-x64',
      clis: ['fbin', 'fnet'],
      trim: false,
      aot: false,
    });
    expect(parseCompileArgs([], { FNET_RELEASE_TRIM: '0' }).trim).toBe(false);
    expect(parseCompileArgs(['--trim'], { FNET_RELEASE_TRIM: '0' }).trim).toBe(true);

    // --aot (#611): on by default, and only for the system it runs on.
    expect(RELEASE_AOT).toBe(true);
    expect(parseCompileArgs([], {}).aot).toBe(true);
    expect(() => parseCompileArgs(['--target', 'bun-linux-x64'], {})).toThrow('--no-aot');
    expect(parseCompileArgs(['--aot', '--no-aot'], {}).aot).toBe(false);
    expect(() => parseCompileArgs(['--aot', '--target', 'bun-linux-x64'], {})).toThrow('--target');
    expect(buildReleaseCompileOptions({ entry: '/a/index.js', outfile: '/b/fnet', trim: false, aot: true })).toEqual({
      entrypoints: ['/a/index.js'],
      compile: { outfile: '/b/fnet', aot: true, autoloadDotenv: true },
    });

    const releaseWf = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/release-binaries.yml'), 'utf8');
    expect(releaseWf).toContain('bun scripts/release/compile-binaries.mjs --outdir release');

    const regWf = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/regression.yml'), 'utf8');
    expect(regWf).toContain('bun scripts/release/compile-binaries.mjs --outdir /tmp/fnet-compiled');
  });

  test('trimmed fbin, fnet and frun binaries stay small, run real builds without ERR_FEATURE_REMOVED, and frun hands .env to its commands', async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    const externals = [
      ...Object.keys(pkg.dependencies || {}),
      ...Object.keys(pkg.devDependencies || {}),
    ];

    const work = makeTempDir('fnet-478-release-trim-');
    linkRepoNodeModules(work);
    const distDir = path.join(work, 'dist');
    const binDir = path.join(work, 'bin');
    const templateDir = path.join(work, 'template');

    // Bundle only fbin, fnet and frun into temp distDir (never mutate repo dist/).
    for (const { name, entry } of [
      { name: 'fbin', entry: path.join(REPO_ROOT, 'src/fbin-cli/index.js') },
      { name: 'fnet', entry: path.join(REPO_ROOT, 'src/fnet-cli/index.js') },
      { name: 'frun', entry: path.join(REPO_ROOT, 'src/frun-cli/index.js') },
    ]) {
      const outdir = path.join(distDir, name);
      const res = await Bun.build({
        entrypoints: [entry],
        outdir,
        target: 'bun',
        format: 'esm',
        splitting: true,
        minify: true,
        sourcemap: 'none',
        external: externals,
        naming: { entry: 'index.js', chunk: 'index.[hash].js' },
        define: {
          'process.env.NODE_ENV': JSON.stringify('production'),
          'process.env.FNET_CLI_VERSION': JSON.stringify(pkg.version),
        },
      });
      expect(res.success, res.logs.map((l) => l.message || String(l)).join('\n')).toBe(true);
    }

    const compiled = await compileReleaseBinaries({
      rootDir: REPO_ROOT,
      distDir,
      outdir: binDir,
      clis: ['fbin', 'fnet', 'frun'],
    });
    expect(compiled).toHaveLength(3);

    // Copy templates beside binDir so resolveTemplatePath finds `<work>/template`.
    fs.cpSync(path.join(REPO_ROOT, 'template'), templateDir, { recursive: true });

    const maxBytes = 105 * 1024 * 1024;
    for (const item of compiled) {
      expect(item.trim).toBe(true);
      expect(item.size).toBeLessThan(maxBytes);

      const ver = spawnSync(item.outfile, ['--version'], { encoding: 'utf8', timeout: 30_000 });
      expect(ver.status, ver.stderr).toBe(0);
      expect(ver.stdout.trim()).toBe(pkg.version);
      expect(ver.stderr).not.toContain('ERR_FEATURE_REMOVED');

      const help = spawnSync(item.outfile, ['--help'], { encoding: 'utf8', timeout: 30_000 });
      expect(help.status, help.stderr).toBe(0);
      expect(help.stderr).not.toContain('ERR_FEATURE_REMOVED');
    }

    // Smoke-test trimmed fnet on a real Bun flow project with input: schema (exercises Ajv/eval, Nunjucks, BPMN moddle/dagre).
    const projDir = path.join(work, 'proj');
    fs.mkdirSync(path.join(projDir, 'fnet'), { recursive: true });
    fs.writeFileSync(
      path.join(projDir, 'fnet.yml'),
      [
        'name: trim-smoke',
        'features:',
        '  app: false',
        '  s::runtime.type: bun',
        'input:',
        '  type: object',
        '  required: [name]',
        '  properties:',
        '    name:',
        '      type: string',
        '',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(projDir, 'fnet', 'flows.yaml'),
      'main:\n  steps:\n    - greet:\n        return: { ok: true, name: e::params.name }\n',
      'utf8'
    );

    const fnetBin = compiled.find((c) => c.cli === 'fnet').outfile;
    const rFile = spawnSync(fnetBin, ['build', '--mode', 'file'], {
      cwd: projDir,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(rFile.status, `${rFile.stdout}\n${rFile.stderr}`).toBe(0);
    expect(rFile.stderr).not.toContain('ERR_FEATURE_REMOVED');
    expect(fs.existsSync(path.join(projDir, '.workspace', 'bun', 'build.js'))).toBe(true);

    const rBpmn = spawnSync(fnetBin, ['build', '--mode', 'file', '--bpmn'], {
      cwd: projDir,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(rBpmn.status, `${rBpmn.stdout}\n${rBpmn.stderr}`).toBe(0);
    expect(rBpmn.stderr).not.toContain('ERR_FEATURE_REMOVED');
    expect(fs.existsSync(path.join(projDir, 'fnet', 'flows.bpmn'))).toBe(true);

    // `--aot` leaves `.env` alone unless it is told to load it (#611).
    const envDir = path.join(work, 'dotenv');
    fs.mkdirSync(envDir);
    fs.writeFileSync(path.join(envDir, '.env'), 'FNET_611_DOTENV=from-dotenv\n', 'utf8');
    fs.writeFileSync(path.join(envDir, 'show.js'), 'console.log(`got=${process.env.FNET_611_DOTENV}`);\n', 'utf8');
    fs.writeFileSync(path.join(envDir, 'fnet.yml'), 'name: dotenv\ncommands:\n  show: bun --no-env-file show.js\n', 'utf8');
    const rEnv = spawnSync(compiled.find((c) => c.cli === 'frun').outfile, ['show'], {
      cwd: envDir,
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(rEnv.status, `${rEnv.stdout}\n${rEnv.stderr}`).toBe(0);
    expect(rEnv.stdout).toContain('got=from-dotenv');

    // Verify `fbin list` on a fresh machine (no ~/.fnet/bin or metadata file) exits 0 cleanly.
    const freshHome = makeTempDir('fnet-478-fresh-home-');
    const freshEnv = { ...process.env, HOME: freshHome, USERPROFILE: freshHome };
    delete freshEnv.HOMEDRIVE;
    delete freshEnv.HOMEPATH;
    const fbinBin = compiled.find((c) => c.cli === 'fbin').outfile;
    const fbinEntry = path.join(REPO_ROOT, 'src', 'fbin-cli', 'index.js');

    for (const [cmd, args] of [
      [process.execPath, [fbinEntry, 'list']],
      [fbinBin, ['list']],
    ]) {
      const rList = spawnSync(cmd, args, { encoding: 'utf8', env: freshEnv, timeout: 30_000 });
      expect(rList.status, `${rList.stdout}\n${rList.stderr}`).toBe(0);
      expect(rList.stdout).toContain('No binaries installed.');
      expect(rList.stdout).toContain('Run fbin setup to add ~/.fnet/bin to your PATH.');

      const rJson = spawnSync(cmd, [...args, '--json'], { encoding: 'utf8', env: freshEnv, timeout: 30_000 });
      expect(rJson.status, `${rJson.stdout}\n${rJson.stderr}`).toBe(0);
      expect(JSON.parse(rJson.stdout)).toEqual({});
    }

    // Smoke-test install/list/uninstall on the trimmed compiled fbin to prove bun:sqlite is not stripped.
    const dummyBin = path.join(work, process.platform === 'win32' ? 'trimcheck-src.exe' : 'trimcheck-src');
    fs.writeFileSync(dummyBin, 'trimmed-sqlite-check');
    const installedName = process.platform === 'win32' ? 'trimcheck.exe' : 'trimcheck';
    const rInst = spawnSync(fbinBin, ['install', dummyBin, '--name', 'trimcheck', '--yes'], {
      encoding: 'utf8',
      env: freshEnv,
      timeout: 30_000,
    });
    expect(rInst.status, `${rInst.stdout}\n${rInst.stderr}`).toBe(0);
    expect(rInst.stderr).not.toContain('ERR_FEATURE_REMOVED');

    const rAfterList = spawnSync(fbinBin, ['list', '--json'], {
      encoding: 'utf8',
      env: freshEnv,
      timeout: 30_000,
    });
    expect(rAfterList.status, `${rAfterList.stdout}\n${rAfterList.stderr}`).toBe(0);
    expect(JSON.parse(rAfterList.stdout)[installedName]?.state).toBe('ok');

    const rUninst = spawnSync(fbinBin, ['uninstall', installedName, '--yes', '--force'], {
      encoding: 'utf8',
      env: freshEnv,
      timeout: 30_000,
    });
    expect(rUninst.status, `${rUninst.stdout}\n${rUninst.stderr}`).toBe(0);
    expect(rUninst.stderr).not.toContain('ERR_FEATURE_REMOVED');
  }, 180_000);
});
