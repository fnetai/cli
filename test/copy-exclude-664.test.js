import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import deployToGcs from '../src/builder/deploy/gcs/index.js';
import { start, stop, ask } from './helpers/page-contract.js';

const FNET_BIN = path.resolve(import.meta.dir, '..', 'dist', 'fnet', 'index.js');
const FNODE_BIN = path.resolve(import.meta.dir, '..', 'dist', 'fnode', 'index.js');
const IS_WIN = process.platform === 'win32';

function makeIsolatedEnv(root) {
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    NO_COLOR: '1',
    PORT: '',
  };
}

function listFiles(dir, base = dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(p, base));
    else out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out;
}

function makeBunProject(root, name, { kind, app, targets, extraFeatures = '' }) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'assets', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'assets', 'ok.txt'), 'ok\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'assets', 'no.txt'), 'no\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'assets', '.env'), 'SECRET=1\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'assets', 'sub', 'no.txt'), 'subno\n', 'utf8');

  const ymlFile = kind === 'flow' ? 'fnet.yml' : 'fnode.yml';
  if (kind === 'flow') {
    fs.writeFileSync(
      path.join(dir, 'src', 'index.yml'),
      'main:\n  steps:\n    - d:\n        return: ok\napp:\n  steps:\n    - d:\n        return: ok\n',
      'utf8'
    );
  } else {
    fs.writeFileSync(path.join(dir, 'src', 'index.js'), 'export default async () => "ok";\n', 'utf8');
  }

  const dest = app && kind === 'flow' ? './dist/app/esm/copied' : './dist/copied';
  const targetLines = (targets || [
    { src: ['./assets', '!./assets/no.txt', '!assets/sub/*', '!./assets/.env'], dest },
  ]).map((t) => {
    const srcJson = JSON.stringify(t.src);
    return `        - src: ${srcJson}\n          dest: ${JSON.stringify(t.dest)}`;
  }).join('\n');

  fs.writeFileSync(
    path.join(dir, ymlFile),
    `name: excl-${name}\nversion: 1.0.0\nfeatures:\n  runtime:\n    type: bun\n  cli:\n    enabled: true\n    app:\n      enabled: ${app}\n${extraFeatures}  copy:\n    enabled: true\n    options:\n      targets:\n${targetLines}\n`,
    'utf8'
  );

  return { dir, dest, bin: kind === 'flow' ? FNET_BIN : FNODE_BIN, ymlFile };
}

function createFakeGcsBin(root) {
  const fakeDir = path.join(root, 'fake-bin');
  fs.mkdirSync(fakeDir, { recursive: true });
  const recorder = path.join(fakeDir, 'record.mjs');
  const logFile = path.join(root, 'gcs-calls.json');
  fs.writeFileSync(
    recorder,
    [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      'const logFile = process.env.FAKE_GCS_LOG;',
      "const dirArg = process.argv.find((a) => a.startsWith('--dir='));",
      "const dir = dirArg ? dirArg.slice('--dir='.length) : '';",
      'function walk(d, b = d) {',
      '  if (!fs.existsSync(d)) return [];',
      '  const o = [];',
      '  for (const e of fs.readdirSync(d, { withFileTypes: true })) {',
      '    const p = path.join(d, e.name);',
      '    if (e.isDirectory()) o.push(...walk(p, b));',
      "    else o.push(path.relative(b, p).split(path.sep).join('/'));",
      '  }',
      '  return o.sort();',
      '}',
      'const rows = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, "utf8")) : [];',
      'rows.push({ argv: process.argv.slice(2), distFiles: walk(path.join(dir, "dist")) });',
      'fs.writeFileSync(logFile, JSON.stringify(rows, null, 2));',
    ].join('\n'),
    'utf8'
  );
  if (IS_WIN) {
    fs.writeFileSync(
      path.join(fakeDir, 'fnet-files-to-gcs.cmd'),
      `@echo off\r\n"${process.execPath}" "${recorder}" %*\r\n`,
      'utf8'
    );
  } else {
    const sh = path.join(fakeDir, 'fnet-files-to-gcs');
    fs.writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${recorder}" "$@"\n`, 'utf8');
    fs.chmodSync(sh, 0o755);
  }
  return { fakeDir, logFile };
}

function makeAlias(realDir, aliasDir) {
  if (IS_WIN) {
    const res = spawnSync('cmd', ['/c', 'mklink', '/J', aliasDir, realDir], { encoding: 'utf8' });
    if (res.status !== 0) throw new Error(`mklink /J failed: ${res.stderr || res.stdout}`);
    return () => {
      try { spawnSync('cmd', ['/c', 'rmdir', aliasDir], { stdio: 'ignore' }); } catch {}
    };
  }
  fs.symlinkSync(realDir, aliasDir);
  return () => {
    try { fs.unlinkSync(aliasDir); } catch {}
  };
}

describe('Bun features.copy ! exclusion and gcs outgoing-file guard (#664)', () => {
  test('every Bun build (node, flow without page, flow with page) excludes ! entries inside a copied folder', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-664-bun-'));
    const env = makeIsolatedEnv(root);
    try {
      for (const [name, kind, app] of [
        ['nb', 'node', false],
        ['fb', 'flow', false],
        ['fba', 'flow', true],
      ]) {
        const proj = makeBunProject(root, name, { kind, app });
        const res = spawnSync(process.execPath, [proj.bin, 'build'], { cwd: proj.dir, env, encoding: 'utf8' });
        expect({ name, status: res.status, stderr: res.stderr.slice(-500) }).toMatchObject({ name, status: 0 });
        const outDir = path.join(proj.dir, '.workspace', 'bun', proj.dest.replace(/^\.\//, ''));
        expect(listFiles(outDir), name).toEqual(['assets/ok.txt']);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);

  test('Bun build with copy + dts + host does not hit duplicate node:path import collision', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-664-imports-'));
    const env = makeIsolatedEnv(root);
    try {
      const proj = makeBunProject(root, 'node-dts-host', {
        kind: 'node',
        app: false,
        extraFeatures: '  dts:\n    enabled: true\n  host:\n    enabled: true\n',
      });
      const res = spawnSync(process.execPath, [proj.bin, 'build'], { cwd: proj.dir, env, encoding: 'utf8' });
      expect({ status: res.status, stderr: res.stderr.slice(-600) }).toMatchObject({ status: 0 });
      const outDir = path.join(proj.dir, '.workspace', 'bun', 'dist', 'copied');
      expect(listFiles(outDir)).toEqual(['assets/ok.txt']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test('project opened via symlink/junction excludes ! .env from dist and from --cli-mode app', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-664-alias-'));
    const env = makeIsolatedEnv(root);
    const aliasDir = path.join(root, 'alias-proj');
    let removeAlias = () => {};
    try {
      const proj = makeBunProject(root, 'real-proj', { kind: 'flow', app: true });
      removeAlias = makeAlias(proj.dir, aliasDir);

      const res = spawnSync(process.execPath, [proj.bin, 'build'], { cwd: aliasDir, env, encoding: 'utf8' });
      expect({ status: res.status, stderr: res.stderr.slice(-600) }).toMatchObject({ status: 0 });
      const outDir = path.join(proj.dir, '.workspace', 'bun', 'dist', 'app', 'esm', 'copied');
      expect(listFiles(outDir)).toEqual(['assets/ok.txt']);

      const entry = path.join(proj.dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');
      const p = await start([process.execPath, entry], ['--cli-port', '0'], { cwd: aliasDir, env });
      try {
        expect(p.port).toBeNumber();
        const okRes = await ask(p.port, { method: 'GET', target: '/copied/assets/ok.txt' });
        const envRes = await ask(p.port, { method: 'GET', target: '/copied/assets/.env' });
        expect(okRes.status).toBe(200);
        expect(envRes.status).toBe(404);
      } finally {
        await stop(p);
      }
    } finally {
      removeAlias();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test('build without ! patterns keeps copying every file, and adding ! removes it on next Bun rebuild', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-664-compat-'));
    const env = makeIsolatedEnv(root);
    try {
      const proj = makeBunProject(root, 'compat', {
        kind: 'flow',
        app: false,
        targets: [{ src: ['./assets'], dest: './dist/copied' }],
      });
      const r1 = spawnSync(process.execPath, [proj.bin, 'build'], { cwd: proj.dir, env, encoding: 'utf8' });
      expect(r1.status).toBe(0);
      const outDir = path.join(proj.dir, '.workspace', 'bun', 'dist', 'copied');
      expect(listFiles(outDir)).toEqual(['assets/.env', 'assets/no.txt', 'assets/ok.txt', 'assets/sub/no.txt']);

      const ymlPath = path.join(proj.dir, proj.ymlFile);
      fs.writeFileSync(
        ymlPath,
        fs.readFileSync(ymlPath, 'utf8').replace('["./assets"]', '["./assets","!./assets/.env"]'),
        'utf8'
      );
      const r2 = spawnSync(process.execPath, [proj.bin, 'build'], { cwd: proj.dir, env, encoding: 'utf8' });
      expect(r2.status).toBe(0);
      expect(listFiles(outDir)).toEqual(['assets/no.txt', 'assets/ok.txt', 'assets/sub/no.txt']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test('gcs on Bun inspects outgoing build output and refuses stale secret files even when ! pattern matches them', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-664-gcs-'));
    const env = makeIsolatedEnv(root);
    const { fakeDir, logFile } = createFakeGcsBin(root);
    const origPath = process.env.PATH;
    const origLog = process.env.FAKE_GCS_LOG;
    const sep = IS_WIN ? ';' : ':';

    try {
      const proj = makeBunProject(root, 'gcs-bun', { kind: 'flow', app: false });
      const build = spawnSync(process.execPath, [proj.bin, 'build'], { cwd: proj.dir, env, encoding: 'utf8' });
      expect(build.status).toBe(0);

      const ws = path.join(proj.dir, '.workspace', 'bun');
      const pkgPath = path.join(ws, 'package.json');
      const origPkg = fs.readFileSync(pkgPath, 'utf8');
      fs.mkdirSync(path.join(proj.dir, '.fnet'), { recursive: true });
      fs.writeFileSync(path.join(proj.dir, '.fnet', 'key.json'), '{}', 'utf8');
      fs.writeFileSync(
        path.join(proj.dir, '.fnet', 'gcs.fnet'),
        'env:\n  GCS_PROJECT_ID: demo-p\n  GCS_BUCKET_NAME: demo-b\n  GCS_UPLOADER_KEY_FILE: ./key.json\n',
        'utf8'
      );

      process.env.PATH = `${fakeDir}${sep}${origPath || ''}`;
      process.env.FAKE_GCS_LOG = logFile;

      const copyTargets = [{ src: ['./assets', '!./assets/no.txt', '!assets/sub/*', '!./assets/.env'], dest: './dist/copied' }];
      const runDeploy = () => deployToGcs({
        atom: { doc: { features: { runtime: { type: 'bun' }, copy_enabled: true, copy_targets: copyTargets } } },
        setProgress: async () => {},
        context: { projectDir: ws, project: { projectDir: proj.dir }, tags: [] },
        deploymentProject: { isDirty: false },
        deploymentProjectTarget: { name: 'site', version: '0.1.0', dryRun: true, params: { name: 'excl-gcs' } },
        yamlTarget: { set() {} },
        dryRun: true,
      });

      // Clean build passes and does not contain excluded files.
      await runDeploy();
      const okRows = JSON.parse(fs.readFileSync(logFile, 'utf8'));
      expect(okRows.length).toBe(1);
      expect(okRows[0].distFiles.some((f) => f.includes('.env'))).toBe(false);

      // .env.example is allowed.
      const outAssets = path.join(ws, 'dist', 'copied', 'assets');
      fs.writeFileSync(path.join(outAssets, '.env.example'), 'EXAMPLE=1\n', 'utf8');
      await runDeploy();
      expect(JSON.parse(fs.readFileSync(logFile, 'utf8')).length).toBe(2);
      fs.rmSync(path.join(outAssets, '.env.example'), { force: true });

      // Stale/leaked secret files and metadata directories are refused before mutating package.json or calling fnet-files-to-gcs.
      for (const [entryName, isDir] of [
        ['.env', false],
        ['.env.local', false],
        ['prod.fnet', false],
        ['.npmrc', false],
        ['.git', true],
      ]) {
        const leakPath = path.join(outAssets, entryName);
        if (isDir) fs.mkdirSync(leakPath, { recursive: true });
        else fs.writeFileSync(leakPath, 'SECRET=1\n', 'utf8');
        try {
          let err;
          try {
            await runDeploy();
          } catch (e) {
            err = e;
          }
          expect(err, `expected gcs refusal for ${entryName}`).toBeDefined();
          expect(err.message).toContain(`assets/${entryName}`);
          expect(err.message).toContain('earlier build');
          expect(fs.readFileSync(pkgPath, 'utf8')).toBe(origPkg);
          expect(JSON.parse(fs.readFileSync(logFile, 'utf8')).length).toBe(2);
        } finally {
          fs.rmSync(leakPath, { recursive: true, force: true });
        }
      }

      // Files outside dist/bin/test are never uploaded by gcs on Bun, so dest: '.' with
      // node_modules/x/.npmrc and dest: './other' with .env must NOT be refused.
      fs.mkdirSync(path.join(ws, 'node_modules', 'some-pkg'), { recursive: true });
      fs.writeFileSync(path.join(ws, 'node_modules', 'some-pkg', '.npmrc'), '//token\n', 'utf8');
      fs.mkdirSync(path.join(ws, 'other'), { recursive: true });
      fs.writeFileSync(path.join(ws, 'other', '.env'), 'LOCAL_ONLY=1\n', 'utf8');
      const deployOutside = (targets) => deployToGcs({
        atom: { doc: { features: { runtime: { type: 'bun' }, copy_enabled: true, copy_targets: targets } } },
        setProgress: async () => {},
        context: { projectDir: ws, project: { projectDir: proj.dir }, tags: [] },
        deploymentProject: { isDirty: false },
        deploymentProjectTarget: { name: 'site', version: '0.1.0', dryRun: true, params: { name: 'excl-gcs' } },
        yamlTarget: { set() {} },
        dryRun: true,
      });
      await deployOutside([{ src: ['./assets', '!./assets/.env'], dest: '.' }]);
      await deployOutside([{ src: ['./assets', '!./assets/.env'], dest: './other' }]);
      expect(JSON.parse(fs.readFileSync(logFile, 'utf8')).length).toBe(4);
      fs.rmSync(path.join(ws, 'node_modules', 'some-pkg'), { recursive: true, force: true });
      fs.rmSync(path.join(ws, 'other'), { recursive: true, force: true });

      // Stale .env inside ./dist/x is still refused.
      fs.mkdirSync(path.join(ws, 'dist', 'x'), { recursive: true });
      fs.writeFileSync(path.join(ws, 'dist', 'x', '.env'), 'SECRET=1\n', 'utf8');
      let distXErr;
      try {
        await deployOutside([{ src: ['./assets', '!./assets/.env'], dest: './dist/x' }]);
      } catch (e) {
        distXErr = e;
      }
      expect(distXErr).toBeDefined();
      expect(distXErr.message).toContain('dist/x/.env');
      fs.rmSync(path.join(ws, 'dist', 'x'), { recursive: true, force: true });
    } finally {
      process.env.PATH = origPath;
      if (origLog === undefined) delete process.env.FAKE_GCS_LOG;
      else process.env.FAKE_GCS_LOG = origLog;
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});
