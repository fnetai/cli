import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import which from '../src/builder/common/which.js';
import deployToGcs from '../src/builder/deploy/gcs/index.js';
import deployToNpm from '../src/builder/deploy/npm/index.js';

function createFakeBinDir(root) {
  const fakeBinDir = path.join(root, 'fake-bin');
  fs.mkdirSync(fakeBinDir, { recursive: true });

  const recorderPath = path.join(fakeBinDir, 'record.mjs');
  fs.writeFileSync(
    recorderPath,
    [
      `import fs from 'node:fs';`,
      `import path from 'node:path';`,
      `const logPath = process.env.FAKE_LOG_PATH;`,
      `const cwd = fs.realpathSync(process.cwd());`,
      `const tool = process.argv[2];`,
      `const argv = process.argv.slice(3);`,
      `const pkgPath = path.join(cwd, 'package.json');`,
      `const npmrcPath = path.join(cwd, '.npmrc');`,
      `let packageJson = null;`,
      `if (fs.existsSync(pkgPath)) packageJson = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));`,
      `let npmrc = null;`,
      `if (fs.existsSync(npmrcPath)) npmrc = fs.readFileSync(npmrcPath, 'utf8');`,
      `// For gcs, --dir points to the workspace even if cwd is elsewhere.`,
      `const dirArg = argv.find((a) => a.startsWith('--dir='));`,
      `if (dirArg) {`,
      `  const wsPkg = path.join(dirArg.slice('--dir='.length), 'package.json');`,
      `  if (fs.existsSync(wsPkg)) packageJson = JSON.parse(fs.readFileSync(wsPkg, 'utf8'));`,
      `}`,
      `const entries = fs.existsSync(logPath) ? JSON.parse(fs.readFileSync(logPath, 'utf8')) : [];`,
      `entries.push({ tool, argv, cwd, packageJson, npmrc, npmTokenEnv: process.env.FNET_DEPLOY_NPM_TOKEN ?? null });`,
      `fs.writeFileSync(logPath, JSON.stringify(entries, null, 2), 'utf8');`,
      `process.exit(Number(process.env.FAKE_EXIT_CODE || 0));`,
      '',
    ].join('\n'),
    'utf8'
  );

  for (const name of ['fnet-files-to-gcs', 'bun']) {
    if (process.platform === 'win32') {
      const cmdPath = path.join(fakeBinDir, `${name}.cmd`);
      fs.writeFileSync(
        cmdPath,
        `@echo off\r\n"${process.execPath}" "${recorderPath}" ${name} %*\r\n`,
        'utf8'
      );
    } else {
      const shPath = path.join(fakeBinDir, name);
      fs.writeFileSync(
        shPath,
        `#!/bin/sh\nexec "${process.execPath}" "${recorderPath}" ${name} "$@"\n`,
        'utf8'
      );
      fs.chmodSync(shPath, 0o755);
    }
  }

  return fakeBinDir;
}

async function withFakeEnv(fn) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-fake-deploy-')));
  const fakeBinDir = createFakeBinDir(root);
  const logPath = path.join(root, 'invocations.json');
  const origPath = process.env.PATH;
  const origLog = process.env.FAKE_LOG_PATH;
  const origExit = process.env.FAKE_EXIT_CODE;
  const sep = process.platform === 'win32' ? ';' : ':';

  const assertFakeTool = (toolName) => {
    const resolved = which(toolName);
    if (!resolved) {
      throw new Error(`Safety stop: fake tool '${toolName}' did not resolve on PATH.`);
    }
    const realFakeDir = fs.realpathSync(fakeBinDir);
    const realResolved = fs.realpathSync(resolved);
    if (!realResolved.startsWith(realFakeDir + path.sep)) {
      throw new Error(
        `Safety stop: '${toolName}' resolved to '${realResolved}' instead of inside '${realFakeDir}'. ` +
        `Refusing to invoke real tool.`
      );
    }
    return realResolved;
  };

  const readLog = () => (fs.existsSync(logPath) ? JSON.parse(fs.readFileSync(logPath, 'utf8')) : []);
  const resetLog = () => {
    if (fs.existsSync(logPath)) fs.rmSync(logPath, { force: true });
  };
  const withExitCode = async (code, run) => {
    const prev = process.env.FAKE_EXIT_CODE;
    try {
      process.env.FAKE_EXIT_CODE = String(code);
      return await run();
    } finally {
      if (prev === undefined) delete process.env.FAKE_EXIT_CODE;
      else process.env.FAKE_EXIT_CODE = prev;
    }
  };

  try {
    process.env.PATH = `${fakeBinDir}${sep}${origPath || ''}`;
    process.env.FAKE_LOG_PATH = logPath;
    delete process.env.FAKE_EXIT_CODE;
    await fn({ root, fakeBinDir, assertFakeTool, readLog, resetLog, withExitCode });
  } finally {
    process.env.PATH = origPath;
    if (origLog === undefined) delete process.env.FAKE_LOG_PATH;
    else process.env.FAKE_LOG_PATH = origLog;
    if (origExit === undefined) delete process.env.FAKE_EXIT_CODE;
    else process.env.FAKE_EXIT_CODE = origExit;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function makeYamlTargetSpy() {
  const calls = [];
  return {
    calls,
    set(key, value) {
      calls.push([key, value]);
    },
  };
}

function setupWorkspace(root, { name, pkg }) {
  const projRoot = path.join(root, name);
  const ws = path.join(projRoot, '.workspace', 'bun');
  fs.mkdirSync(path.join(projRoot, '.fnet'), { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  const initialPkgText = JSON.stringify(pkg, null, 2);
  fs.writeFileSync(path.join(ws, 'package.json'), initialPkgText, 'utf8');
  return { projRoot, ws, initialPkgText };
}

describe('critical deploy targets via fake tools (no real bucket or registry)', () => {
  test('gcs: full arg list, dryRun vs dry_run, package.json restore, version write-back, and tool failure', async () => {
    await withFakeEnv(async ({ root, assertFakeTool, readLog, resetLog, withExitCode }) => {
      assertFakeTool('fnet-files-to-gcs');

      const { projRoot, ws, initialPkgText } = setupWorkspace(root, {
        name: 'gcs-proj',
        pkg: {
          name: 'orig-gcs',
          version: '0.1.0',
          scripts: { build: 'bun run build.js' },
          devDependencies: { typescript: '5.9.3' },
        },
      });
      const configPath = path.join(projRoot, '.fnet', 'gcs.fnet');
      fs.writeFileSync(
        configPath,
        [
          'env:',
          '  GCS_PROJECT_ID: fake-proj-id',
          '  GCS_BUCKET_NAME: fake-bucket',
          '  GCS_UPLOADER_KEY_FILE: ./keys/sa.json',
          '  DOMAIN: cdn.example.test',
          '',
        ].join('\n'),
        'utf8'
      );

      const expectedKeyFile = path.resolve(path.dirname(configPath), './keys/sa.json');
      const expectedBaseArgs = [
        '--projectId=fake-proj-id',
        '--bucketName=fake-bucket',
        `--keyFilename=${expectedKeyFile}`,
        `--dir=${ws}`,
        '--pattern=dist/**/**',
        '--pattern=bin/**/**',
        '--pattern=test/**/**',
        '--pattern=*.html',
        '--destDir=@demo/gcs-pkg/1.2.4',
        '--metadata.cacheControl=public, max-age=31536000, immutable',
        '--domain=cdn.example.test',
      ];

      // 1. Plain live mode
      const target1 = { name: 'gcs', version: '1.2.3', params: { name: '@demo/gcs-pkg' } };
      const dp1 = { isDirty: false };
      const yt1 = makeYamlTargetSpy();
      await deployToGcs({
        setProgress: async () => {},
        context: { projectDir: ws, project: { projectDir: projRoot }, tags: [] },
        deploymentProject: dp1,
        deploymentProjectTarget: target1,
        yamlTarget: yt1,
      });

      const log1 = readLog();
      expect(log1).toHaveLength(1);
      expect(log1[0].tool).toBe('fnet-files-to-gcs');
      expect(log1[0].argv).toEqual(expectedBaseArgs);
      expect(log1[0].packageJson.name).toBe('@demo/gcs-pkg');
      expect(log1[0].packageJson.version).toBe('1.2.4');
      expect(log1[0].packageJson.scripts).toBeUndefined();
      expect(log1[0].packageJson.devDependencies).toBeUndefined();
      expect(fs.readFileSync(path.join(ws, 'package.json'), 'utf8')).toBe(initialPkgText);
      expect(dp1.isDirty).toBe(true);
      expect(target1.version).toBe('1.2.4');
      expect(yt1.calls).toEqual([['version', '1.2.4']]);

      // 2. dryRun: true (unified dry-run switch: still spawns fnet-files-to-gcs with --dryRun, skips version bump)
      resetLog();
      const target2 = { name: 'gcs', version: '1.2.3', dryRun: true, params: { name: '@demo/gcs-pkg' } };
      const dp2 = { isDirty: false };
      const yt2 = makeYamlTargetSpy();
      await deployToGcs({
        setProgress: async () => {},
        context: { projectDir: ws, project: { projectDir: projRoot }, tags: [] },
        deploymentProject: dp2,
        deploymentProjectTarget: target2,
        yamlTarget: yt2,
      });

      const log2 = readLog();
      expect(log2).toHaveLength(1);
      expect(log2[0].argv).toEqual([...expectedBaseArgs, '--dryRun']);
      expect(fs.readFileSync(path.join(ws, 'package.json'), 'utf8')).toBe(initialPkgText);
      expect(dp2.isDirty).toBe(false);
      expect(target2.version).toBe('1.2.3');
      expect(yt2.calls).toEqual([]);

      // 3. target.dry_run: true and params.dry_run: true also pass --dryRun and do NOT bump version
      for (const t of [
        { name: 'gcs', version: '1.2.3', dry_run: true, params: { name: '@demo/gcs-pkg' } },
        { name: 'gcs', version: '1.2.3', params: { name: '@demo/gcs-pkg', dry_run: true } },
        { name: 'gcs', version: '1.2.3', params: { name: '@demo/gcs-pkg', dryRun: true } },
      ]) {
        resetLog();
        const dpDry = { isDirty: false };
        const ytDry = makeYamlTargetSpy();
        await deployToGcs({
          setProgress: async () => {},
          context: { projectDir: ws, project: { projectDir: projRoot }, tags: [] },
          deploymentProject: dpDry,
          deploymentProjectTarget: t,
          yamlTarget: ytDry,
        });
        const log3 = readLog();
        expect(log3).toHaveLength(1);
        expect(log3[0].argv).toEqual([...expectedBaseArgs, '--dryRun']);
        expect(fs.readFileSync(path.join(ws, 'package.json'), 'utf8')).toBe(initialPkgText);
        expect(dpDry.isDirty).toBe(false);
        expect(t.version).toBe('1.2.3');
        expect(ytDry.calls).toEqual([]);
      }

      // 4. Tool failure propagates, restores package.json, and leaves version/dirty untouched
      resetLog();
      const target4 = { name: 'gcs', version: '1.2.3', params: { name: '@demo/gcs-pkg' } };
      const dp4 = { isDirty: false };
      const yt4 = makeYamlTargetSpy();
      await withExitCode(1, async () => {
        await expect(
          deployToGcs({
            setProgress: async () => {},
            context: { projectDir: ws, project: { projectDir: projRoot }, tags: [] },
            deploymentProject: dp4,
            deploymentProjectTarget: target4,
            yamlTarget: yt4,
          })
        ).rejects.toThrow();
      });
      expect(fs.readFileSync(path.join(ws, 'package.json'), 'utf8')).toBe(initialPkgText);
      expect(dp4.isDirty).toBe(false);
      expect(target4.version).toBe('1.2.3');
      expect(yt4.calls).toEqual([]);
    });
  });

  test('gcs (Rust flow): uploads .page/dist/app + safe copied files, honors dryRun, refuses missing page and secret folders', async () => {
    await withFakeEnv(async ({ root, assertFakeTool, readLog, resetLog }) => {
      assertFakeTool('fnet-files-to-gcs');

      const projRoot = path.join(root, 'rust-gcs-proj');
      const ws = path.join(projRoot, '.workspace', 'rust');
      fs.mkdirSync(path.join(projRoot, '.fnet'), { recursive: true });
      fs.mkdirSync(path.join(ws, '.page', 'dist', 'app', 'esm'), { recursive: true });
      fs.writeFileSync(path.join(ws, '.page', 'dist', 'app', 'esm', 'index.html'), '<h1>rust page</h1>', 'utf8');
      fs.mkdirSync(path.join(projRoot, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(projRoot, 'assets', 'data.json'), '{"ok":true}', 'utf8');

      const configPath = path.join(projRoot, '.fnet', 'gcs.fnet');
      fs.writeFileSync(
        configPath,
        [
          'env:',
          '  GCS_PROJECT_ID: fake-proj-id',
          '  GCS_BUCKET_NAME: fake-bucket',
          '  GCS_UPLOADER_KEY_FILE: ./keys/sa.json',
          '  DOMAIN: cdn.example.test',
          '',
        ].join('\n'),
        'utf8'
      );

      // Update fake recorder to snapshot files present in --dir so we can assert staged contents.
      const recorderPath = path.join(path.dirname(assertFakeTool('fnet-files-to-gcs')), 'record.mjs');
      const origRecorder = fs.readFileSync(recorderPath, 'utf8');
      fs.writeFileSync(
        recorderPath,
        origRecorder.replace(
          'entries.push({ tool, argv, cwd, packageJson, npmrc, npmTokenEnv: process.env.FNET_DEPLOY_NPM_TOKEN ?? null });',
          `let stagedFiles = [];\n` +
          `if (dirArg) {\n` +
          `  const d = dirArg.slice('--dir='.length);\n` +
          `  const walk = (cur) => {\n` +
          `    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {\n` +
          `      const full = path.join(cur, ent.name);\n` +
          `      if (ent.isDirectory()) walk(full);\n` +
          `      else if (ent.isFile()) stagedFiles.push(path.relative(d, full).split(path.sep).join('/'));\n` +
          `    }\n` +
          `  };\n` +
          `  if (fs.existsSync(d)) walk(d);\n` +
          `  stagedFiles.sort();\n` +
          `}\n` +
          `entries.push({ tool, argv, cwd, packageJson, npmrc, stagedFiles, npmTokenEnv: process.env.FNET_DEPLOY_NPM_TOKEN ?? null });`
        ),
        'utf8'
      );

      const expectedKeyFile = path.resolve(path.dirname(configPath), './keys/sa.json');
      const rustAtom = {
        doc: {
          features: {
            runtime: { type: 'rust' },
            copy_enabled: true,
            copy_targets: [{ src: path.join(projRoot, 'assets', 'data.json'), dest: 'static' }],
          },
        },
      };

      // 1. Rust flow dryRun: true passes --dryRun, stages dist/app/esm/index.html + static/data.json, does not bump version
      const targetDry = { name: 'gcs-rust', version: '1.2.3', dryRun: true, params: { name: '@demo/rust-gcs' } };
      const dpDry = { isDirty: false };
      const ytDry = makeYamlTargetSpy();
      await deployToGcs({
        atom: rustAtom,
        setProgress: async () => {},
        context: { projectDir: ws, project: { projectDir: projRoot }, tags: [] },
        deploymentProject: dpDry,
        deploymentProjectTarget: targetDry,
        yamlTarget: ytDry,
      });

      const logDry = readLog();
      expect(logDry).toHaveLength(1);
      expect(logDry[0].tool).toBe('fnet-files-to-gcs');
      expect(logDry[0].argv).toContain('--projectId=fake-proj-id');
      expect(logDry[0].argv).toContain('--bucketName=fake-bucket');
      expect(logDry[0].argv).toContain(`--keyFilename=${expectedKeyFile}`);
      expect(logDry[0].argv).toContain('--pattern=**/**');
      expect(logDry[0].argv).not.toContain('--pattern=static/data.json');
      expect(logDry[0].argv).toContain('--destDir=@demo/rust-gcs/1.2.4');
      expect(logDry[0].argv).toContain('--domain=cdn.example.test');
      expect(logDry[0].argv).toContain('--dryRun');
      expect(logDry[0].stagedFiles).toEqual(['dist/app/esm/index.html', 'static/data.json']);
      const dirArgDry = logDry[0].argv.find((a) => a.startsWith('--dir=')).slice('--dir='.length);
      expect(fs.existsSync(dirArgDry)).toBe(false);
      expect(dpDry.isDirty).toBe(false);
      expect(targetDry.version).toBe('1.2.3');
      expect(ytDry.calls).toEqual([]);

      // 2. Rust flow live run bumps version and cleans temp stage dir
      resetLog();
      const targetLive = { name: 'gcs-rust', version: '1.2.3', params: { name: '@demo/rust-gcs' } };
      const dpLive = { isDirty: false };
      const ytLive = makeYamlTargetSpy();
      await deployToGcs({
        atom: rustAtom,
        setProgress: async () => {},
        context: { projectDir: ws, project: { projectDir: projRoot }, tags: [] },
        deploymentProject: dpLive,
        deploymentProjectTarget: targetLive,
        yamlTarget: ytLive,
      });
      const logLive = readLog();
      expect(logLive).toHaveLength(1);
      expect(logLive[0].argv).not.toContain('--dryRun');
      expect(dpLive.isDirty).toBe(true);
      expect(targetLive.version).toBe('1.2.4');
      expect(ytLive.calls).toEqual([['version', '1.2.4']]);

      // 3. Rust flow with secret file (.env / *.fnet) inside copied folder is refused before calling fnet-files-to-gcs
      resetLog();
      fs.writeFileSync(path.join(projRoot, 'assets', '.env'), 'SECRET=1\n', 'utf8');
      const secretAtom = {
        doc: {
          features: {
            runtime: { type: 'rust' },
            copy_enabled: true,
            copy_targets: [{ src: path.join(projRoot, 'assets', '*'), dest: 'static', dot: true }],
          },
        },
      };
      await expect(
        deployToGcs({
          atom: secretAtom,
          setProgress: async () => {},
          context: { projectDir: ws, project: { projectDir: projRoot }, tags: [] },
          deploymentProject: { isDirty: false },
          deploymentProjectTarget: { name: 'gcs-secret', version: '1.2.3', params: { name: '@demo/rust-gcs' } },
          yamlTarget: makeYamlTargetSpy(),
        })
      ).rejects.toThrow(/\.env/);
      expect(readLog()).toEqual([]);

      // 4. Rust flow with no built page refuses clearly without calling fnet-files-to-gcs
      resetLog();
      const wsNoPage = path.join(projRoot, '.workspace', 'rust-no-page');
      fs.mkdirSync(wsNoPage, { recursive: true });
      await expect(
        deployToGcs({
          atom: { doc: { features: { runtime: { type: 'rust' } } } },
          setProgress: async () => {},
          context: { projectDir: wsNoPage, project: { projectDir: projRoot }, tags: [] },
          deploymentProject: { isDirty: false },
          deploymentProjectTarget: { name: 'gcs-nopage', version: '1.2.3', params: { name: '@demo/rust-gcs' } },
          yamlTarget: makeYamlTargetSpy(),
        })
      ).rejects.toThrow(/gcs-nopage.*no built page/i);
      expect(readLog()).toEqual([]);

      // 5. #3003 #3: Rust flow stages metacharacter names ([id].json, {x,y}.txt) and hidden dirs (.hidden/c.json) under single --pattern=**/**
      resetLog();
      fs.rmSync(path.join(projRoot, 'assets', '.env'), { force: true });
      fs.mkdirSync(path.join(projRoot, 'meta', 'data'), { recursive: true });
      fs.mkdirSync(path.join(projRoot, 'meta', '.hidden'), { recursive: true });
      fs.writeFileSync(path.join(projRoot, 'meta', 'data', '[id].json'), '{"id":1}', 'utf8');
      fs.writeFileSync(path.join(projRoot, 'meta', 'data', '{x,y}.txt'), 'braces', 'utf8');
      fs.writeFileSync(path.join(projRoot, 'meta', '.hidden', 'c.json'), '{"h":true}', 'utf8');
      const metaAtom = {
        doc: {
          features: {
            runtime: { type: 'rust' },
            copy_enabled: true,
            copy_targets: [
              { src: path.join(projRoot, 'meta', 'data'), dest: '.' },
              { src: path.join(projRoot, 'meta', '.hidden'), dest: '.' },
            ],
          },
        },
      };
      await deployToGcs({
        atom: metaAtom,
        setProgress: async () => {},
        context: { projectDir: ws, project: { projectDir: projRoot }, tags: [] },
        deploymentProject: { isDirty: false },
        deploymentProjectTarget: { name: 'gcs-meta', version: '1.2.3', dryRun: true, params: { name: '@demo/rust-gcs' } },
        yamlTarget: makeYamlTargetSpy(),
      });
      const logMeta = readLog();
      expect(logMeta).toHaveLength(1);
      expect(logMeta[0].argv.filter((a) => a.startsWith('--pattern='))).toEqual(['--pattern=**/**']);
      expect(logMeta[0].stagedFiles).toEqual([
        '.hidden/c.json',
        'data/[id].json',
        'data/{x,y}.txt',
        'dist/app/esm/index.html',
      ]);

      // 6. #3003 #1: page copy target containing .env or *.fnet is refused BEFORE upload on BOTH Rust and Bun
      resetLog();
      const pageDirSecret = path.join(projRoot, 'page-assets');
      fs.mkdirSync(pageDirSecret, { recursive: true });
      fs.writeFileSync(path.join(pageDirSecret, '.env'), 'LEAK=1\n', 'utf8');
      const pageSecretAtom = {
        doc: {
          features: {
            runtime: { type: 'rust' },
            app: { dir: './dist/app/esm' },
            copy_enabled: true,
            copy_targets: [{ src: path.join(pageDirSecret, '*'), dest: './dist/app/esm', dot: true }],
          },
        },
      };
      await expect(
        deployToGcs({
          atom: pageSecretAtom,
          setProgress: async () => {},
          context: { projectDir: ws, project: { projectDir: projRoot }, tags: [] },
          deploymentProject: { isDirty: false },
          deploymentProjectTarget: { name: 'gcs-page-secret-rust', version: '1.2.3', params: { name: '@demo/rust-gcs' } },
          yamlTarget: makeYamlTargetSpy(),
        })
      ).rejects.toThrow(/\.env/);
      expect(readLog()).toEqual([]);

      // Bun page copy secret refusal before mutating package.json or spawning fnet-files-to-gcs
      const bunWs = path.join(projRoot, '.workspace', 'bun-gcs-sec');
      fs.mkdirSync(bunWs, { recursive: true });
      const bunPkgPath = path.join(bunWs, 'package.json');
      const bunPkgText = JSON.stringify({ name: 'bun-sec', version: '0.1.0' }, null, 2);
      fs.writeFileSync(bunPkgPath, bunPkgText, 'utf8');
      await expect(
        deployToGcs({
          atom: {
            doc: {
              features: {
                runtime: { type: 'bun' },
                app: { dir: './dist/app/esm' },
                copy_enabled: true,
                copy_targets: [{ src: path.join(pageDirSecret, '*'), dest: './dist/app/esm', dot: true }],
              },
            },
          },
          setProgress: async () => {},
          context: { projectDir: bunWs, project: { projectDir: projRoot }, tags: [] },
          deploymentProject: { isDirty: false },
          deploymentProjectTarget: { name: 'gcs-page-secret-bun', version: '1.2.3', params: { name: '@demo/bun-gcs' } },
          yamlTarget: makeYamlTargetSpy(),
        })
      ).rejects.toThrow(/\.env/);
      expect(fs.readFileSync(bunPkgPath, 'utf8')).toBe(bunPkgText);
      expect(readLog()).toEqual([]);

      // 7. #3003 #2: Rust gcs dereferences in-project symlink in .page/dist/app and refuses escaping symlink by path
      resetLog();
      const wsLink = path.join(projRoot, '.workspace', 'rust-link');
      const wsLinkApp = path.join(wsLink, '.page', 'dist', 'app', 'esm');
      fs.mkdirSync(wsLinkApp, { recursive: true });
      fs.writeFileSync(path.join(wsLinkApp, 'index.html'), '<h1>link</h1>', 'utf8');
      const realTarget = path.join(projRoot, 'real-in-proj.txt');
      fs.writeFileSync(realTarget, 'inside-target', 'utf8');
      fs.symlinkSync(realTarget, path.join(wsLinkApp, 'linked.txt'));
      await deployToGcs({
        atom: { doc: { features: { runtime: { type: 'rust' } } } },
        setProgress: async () => {},
        context: { projectDir: wsLink, project: { projectDir: projRoot }, tags: [] },
        deploymentProject: { isDirty: false },
        deploymentProjectTarget: { name: 'gcs-link-ok', version: '1.2.3', dryRun: true, params: { name: '@demo/rust-gcs' } },
        yamlTarget: makeYamlTargetSpy(),
      });
      const logLink = readLog();
      expect(logLink).toHaveLength(1);
      expect(logLink[0].stagedFiles).toEqual(['dist/app/esm/index.html', 'dist/app/esm/linked.txt']);

      resetLog();
      const outsideFile = path.join(root, 'outside-secret.txt');
      fs.writeFileSync(outsideFile, 'outside', 'utf8');
      fs.symlinkSync(outsideFile, path.join(wsLinkApp, 'escape.txt'));
      await expect(
        deployToGcs({
          atom: { doc: { features: { runtime: { type: 'rust' } } } },
          setProgress: async () => {},
          context: { projectDir: wsLink, project: { projectDir: projRoot }, tags: [] },
          deploymentProject: { isDirty: false },
          deploymentProjectTarget: { name: 'gcs-link-esc', version: '1.2.3', dryRun: true, params: { name: '@demo/rust-gcs' } },
          yamlTarget: makeYamlTargetSpy(),
        })
      ).rejects.toThrow(/escape\.txt.*outside/i);
      expect(readLog()).toEqual([]);
    });
  });

  test('npm: fake bun publish checks cwd, argv, package.json, bin, .npmrc, restore, version write-back, dryRun, and failure', async () => {
    await withFakeEnv(async ({ root, assertFakeTool, readLog, resetLog, withExitCode }) => {
      assertFakeTool('bun');

      const { projRoot, ws, initialPkgText } = setupWorkspace(root, {
        name: 'npm-proj',
        pkg: {
          name: 'orig-npm',
          version: '0.1.0',
          scripts: { test: 'bun test' },
          devDependencies: { typescript: '5.9.3' },
        },
      });
      fs.writeFileSync(path.join(projRoot, '.fnet', 'npm.fnet'), 'env:\n  NPM_TOKEN: fake-npm-token\n', 'utf8');

      const atom = { doc: { features: { runtime: { type: 'bun' } } } };

      // 1. Live publish through fake bun
      const target1 = { name: 'npm', version: '0.4.1', params: { name: '@demo/npm-pkg', bin: 'my-tool' } };
      const dp1 = { isDirty: false };
      const yt1 = makeYamlTargetSpy();
      await deployToNpm({
        atom,
        setProgress: async () => {},
        context: { projectDir: ws, project: { projectDir: projRoot }, tags: [] },
        deploymentProject: dp1,
        deploymentProjectTarget: target1,
        yamlTarget: yt1,
      });

      const log1 = readLog();
      expect(log1).toHaveLength(1);
      expect(log1[0].tool).toBe('bun');
      expect(log1[0].argv).toEqual(['publish', '--access', 'public']);
      const normPath = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
      expect(normPath(log1[0].cwd)).toBe(normPath(fs.realpathSync(ws)));
      expect(log1[0].packageJson).toEqual({
        name: '@demo/npm-pkg',
        version: '0.4.2',
        bin: { 'my-tool': 'dist/cli/esm/index.js' },
        scripts: { serve: 'bunx serve .' },
      });
      expect(log1[0].npmrc).toBe('//registry.npmjs.org/:_authToken=${FNET_DEPLOY_NPM_TOKEN}\n');
      expect(log1[0].npmTokenEnv).toBe('fake-npm-token');
      expect(fs.readFileSync(path.join(ws, 'package.json'), 'utf8')).toBe(initialPkgText);
      expect(dp1.isDirty).toBe(true);
      expect(target1.version).toBe('0.4.2');
      expect(yt1.calls).toEqual([['version', '0.4.2']]);

      // 2. dryRun: true never calls bun publish, never writes .npmrc, and leaves version/dirty untouched
      resetLog();
      fs.rmSync(path.join(ws, '.npmrc'), { force: true });
      const target2 = { name: 'npm', version: '0.4.1', dryRun: true, params: { name: '@demo/npm-pkg', bin: 'my-tool' } };
      const dp2 = { isDirty: false };
      const yt2 = makeYamlTargetSpy();
      await deployToNpm({
        atom,
        setProgress: async () => {},
        context: { projectDir: ws, project: { projectDir: projRoot }, tags: [] },
        deploymentProject: dp2,
        deploymentProjectTarget: target2,
        yamlTarget: yt2,
      });
      expect(readLog()).toEqual([]);
      expect(fs.existsSync(path.join(ws, '.npmrc'))).toBe(false);
      expect(dp2.isDirty).toBe(false);
      expect(target2.version).toBe('0.4.1');
      expect(yt2.calls).toEqual([]);

      // 3. Tool failure rejects cleanly and leaves version/dirty untouched
      resetLog();
      fs.writeFileSync(path.join(ws, 'package.json'), initialPkgText, 'utf8');
      const target3 = { name: 'npm', version: '0.4.1', params: { name: '@demo/npm-pkg', bin: 'my-tool' } };
      const dp3 = { isDirty: false };
      const yt3 = makeYamlTargetSpy();
      await withExitCode(1, async () => {
        await expect(
          deployToNpm({
            atom,
            setProgress: async () => {},
            context: { projectDir: ws, project: { projectDir: projRoot }, tags: [] },
            deploymentProject: dp3,
            deploymentProjectTarget: target3,
            yamlTarget: yt3,
          })
        ).rejects.toThrow('Couldnt publish to npm');
      });
      expect(dp3.isDirty).toBe(false);
      expect(target3.version).toBe('0.4.1');
      expect(yt3.calls).toEqual([]);
    });
  });
});
