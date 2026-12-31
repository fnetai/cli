import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { runDeployTargets } from '../src/builder/deploy/deploy-to/index.js';
import { resolveAllTargetSecrets } from '../src/builder/common/deploy-secret.js';
import { isTargetDryRun } from '../src/builder/common/deploy-dry-run.js';

const SPELLINGS = [
  ['target.dryRun', (params) => ({ dryRun: true, params })],
  ['target.dry_run', (params) => ({ dry_run: true, params })],
  ['params.dryRun', (params) => ({ params: { ...params, dryRun: true } })],
  ['params.dry_run', (params) => ({ params: { ...params, dry_run: true } })],
];

function startHttpServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((res) => server.close(res)),
      });
    });
  });
}

function makeFakeBin(root) {
  const binDir = path.join(root, 'fake-bin');
  fs.mkdirSync(binDir, { recursive: true });
  const recorder = path.join(binDir, 'fake-tool.mjs');
  fs.writeFileSync(
    recorder,
    [
      `import fs from 'node:fs';`,
      `import path from 'node:path';`,
      `const logPath = process.env.FAKE_LOG_PATH;`,
      `const tool = process.argv[2];`,
      `const argv = process.argv.slice(3);`,
      `fs.appendFileSync(logPath, JSON.stringify({ tool, argv, cwd: process.cwd() }) + '\\n', 'utf8');`,
      `if (tool === 'bun' && argv[0] === 'build') {`,
      `  const outIdx = argv.indexOf('--outfile');`,
      `  if (outIdx !== -1 && argv[outIdx + 1]) {`,
      `    const out = argv[outIdx + 1];`,
      `    fs.mkdirSync(path.dirname(out), { recursive: true });`,
      `    fs.writeFileSync(out, 'fake-bin');`,
      `  }`,
      `}`,
      `if (tool === 'bun' && argv[0] === 'pm' && argv[1] === 'pack') {`,
      `  const destIdx = argv.indexOf('--destination');`,
      `  const dest = destIdx !== -1 ? argv[destIdx + 1] : process.cwd();`,
      `  fs.mkdirSync(dest, { recursive: true });`,
      `  fs.writeFileSync(path.join(dest, 'fake-0.1.1.tgz'), 'fake-tgz');`,
      `  process.stdout.write('fake-0.1.1.tgz\\n');`,
      `}`,
      `if (tool === 'rustc') {`,
      `  if (argv.includes('-vV')) process.stdout.write('host: x86_64-unknown-linux-gnu\\n');`,
      `  else process.stdout.write('rustc 1.80.0\\n');`,
      `  process.exit(0);`,
      `}`,
      `if (tool === 'cargo' && argv[0] === 'build') {`,
      `  const out = path.join(process.cwd(), 'target', 'bin-demo');`,
      `  fs.mkdirSync(path.dirname(out), { recursive: true });`,
      `  fs.writeFileSync(out, 'fake-bin');`,
      `  process.stdout.write(JSON.stringify({ reason: 'compiler-artifact', target: { name: 'bin-demo', kind: ['bin'] }, executable: out }) + '\\n');`,
      `}`,
      `if (tool === 'cargo' && argv[0] === 'package') {`,
      `  if (argv.includes('--list')) {`,
      `    process.stdout.write('Cargo.toml\\nsrc/lib.rs\\n');`,
      `  } else {`,
      `    const tdIdx = argv.indexOf('--target-dir');`,
      `    const td = tdIdx !== -1 ? argv[tdIdx + 1] : path.join(process.cwd(), 'target');`,
      `    const pkgDir = path.join(td, 'package');`,
      `    fs.mkdirSync(pkgDir, { recursive: true });`,
      `    fs.writeFileSync(path.join(pkgDir, 'demo_crate-0.1.1.crate'), 'fake-crate');`,
      `  }`,
      `}`,
      `if (tool === 'cargo' && argv[0] === 'publish' && !argv.includes('--dry-run')) {`,
      `  process.stderr.write('LIVE PUBLISH FORBIDDEN IN DRY RUN TEST\\n');`,
      `  process.exit(99);`,
      `}`,
      `if (tool === 'docker' && argv[0] === 'build') {`,
      `  process.exit(0);`,
      `}`,
      `if (tool === 'docker' && argv[0] === 'push') {`,
      `  process.stderr.write('LIVE PUSH FORBIDDEN IN DRY RUN TEST\\n');`,
      `  process.exit(99);`,
      `}`,
      `process.exit(0);`,
      '',
    ].join('\n'),
    'utf8'
  );

  for (const name of ['bun', 'cargo', 'rustc', 'docker', 'fnet-files-to-gcs']) {
    if (process.platform === 'win32') {
      fs.writeFileSync(
        path.join(binDir, `${name}.cmd`),
        `@echo off\r\n"${process.execPath}" "${recorder}" ${name} %*\r\n`,
        'utf8'
      );
    } else {
      const sh = path.join(binDir, name);
      fs.writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${recorder}" ${name} "$@"\n`, 'utf8');
      fs.chmodSync(sh, 0o755);
    }
  }
  return binDir;
}

function makeProjectDir(root, name, files) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

function makeDeploymentProject(targetName, targetObj) {
  const yamlMap = new Map();
  let setCalls = 0;
  yamlMap.set(targetName, {
    set() {
      setCalls += 1;
    },
  });
  return {
    doc: { [targetName]: targetObj },
    isDirty: false,
    yamlDocument: yamlMap,
    get setCalls() {
      return setCalls;
    },
    async save() {
      throw new Error('deploymentProject.save() must not be called on dry run');
    },
  };
}

async function captureLogs(fn) {
  const origLog = console.log;
  const origWarn = console.warn;
  const logs = [];
  const warns = [];
  console.log = (...args) => logs.push(args.join(' '));
  console.warn = (...args) => warns.push(args.join(' '));
  try {
    await fn();
    return { logs, warns };
  } finally {
    console.log = origLog;
    console.warn = origWarn;
  }
}

async function withFakeTools(fn) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-dry-run-unified-')));
  const binDir = makeFakeBin(root);
  const logPath = path.join(root, 'calls.json');
  const origPath = process.env.PATH;
  const origLog = process.env.FAKE_LOG_PATH;
  const origHome = process.env.HOME;
  const sep = process.platform === 'win32' ? ';' : ':';
  const readLog = () => (fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const resetLog = () => { if (fs.existsSync(logPath)) fs.rmSync(logPath, { force: true }); };
  try {
    process.env.PATH = `${binDir}${sep}${origPath}`;
    process.env.FAKE_LOG_PATH = logPath;
    process.env.HOME = path.join(root, 'empty-home');
    await fn({ root, readLog, resetLog });
  } finally {
    process.env.PATH = origPath;
    if (origLog === undefined) delete process.env.FAKE_LOG_PATH; else process.env.FAKE_LOG_PATH = origLog;
    if (origHome === undefined) delete process.env.HOME; else process.env.HOME = origHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('unified dryRun / dry_run in deploy-to across all 6 target types', () => {
  test('isTargetDryRun matches all four spellings and rejects false/undefined', () => {
    expect(isTargetDryRun({ dryRun: true })).toBe(true);
    expect(isTargetDryRun({ dry_run: true })).toBe(true);
    expect(isTargetDryRun({ params: { dryRun: true } })).toBe(true);
    expect(isTargetDryRun({ params: { dry_run: true } })).toBe(true);
    expect(isTargetDryRun({ dryRun: false, dry_run: 'true', params: { dryRun: 1 } })).toBe(false);
    expect(isTargetDryRun({})).toBe(false);
  });

  test('resolveAllTargetSecrets warns (never throws) for missing secret on npm and crates across all four spellings', async () => {
    for (const [label, apply] of SPELLINGS) {
      const warnings = [];
      const res = await resolveAllTargetSecrets(
        {
          n: { type: 'npm', enabled: true, token: 'secret:missing_npm', ...apply({}) },
          c: { type: 'crates', enabled: true, token: 'secret:missing_crates', ...apply({}) },
        },
        {
          projectDir: os.tmpdir(),
          env: {},
          warn: (msg) => warnings.push(msg),
        }
      );
      expect(warnings.length, label).toBe(2);
      expect(res.get('n')?.missing, label).toBe(true);
      expect(res.get('c')?.missing, label).toBe(true);
    }
  });

  test('all 6 deploy target types honor all 4 dry-run spellings without publishing, pushing, or bumping version', async () => {
    await withFakeTools(async ({ root, readLog, resetLog }) => {
      const atomRequests = [];
      const fakeAtom = await startHttpServer((req, res) => {
        req.resume();
        req.on('end', () => {
          atomRequests.push({ method: req.method, url: req.url });
          if (req.url.includes('/can')) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ publish: true }));
            return;
          }
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'unexpected write in dry run' }));
        });
      });

      try {
        for (const [label, apply] of SPELLINGS) {
          // 1. npm
          resetLog();
          {
            const projRoot = makeProjectDir(root, `npm-${label.replace('.', '-')}`, {
              'package.json': JSON.stringify({ name: 'demo', version: '0.1.0' }),
              'dist/index.js': 'export default () => 1;\n',
            });
            const dp = makeDeploymentProject('pkg', {
              type: 'npm',
              enabled: true,
              version: '0.1.0',
              ...apply({ name: '@demo/pkg' }),
            });
            const { logs } = await captureLogs(() =>
              runDeployTargets({
                deploymentProject: dp,
                apiContext: {
                  atom: { type: 'node', doc: { name: 'demo', features: { runtime: { type: 'bun' } } } },
                  setProgress: async () => {},
                  context: { projectDir: projRoot, project: { projectDir: projRoot }, tags: [] },
                },
                runtime: 'bun',
                kind: 'node',
                projectRoot: projRoot,
              })
            );
            expect(readLog(), `npm ${label}`).toEqual([]);
            expect(fs.existsSync(path.join(projRoot, '.npmrc')), `npm ${label} .npmrc`).toBe(false);
            expect(dp.isDirty, `npm ${label} isDirty`).toBe(false);
            expect(dp.setCalls, `npm ${label} setCalls`).toBe(0);
            expect(dp.doc.pkg.version, `npm ${label} version`).toBe('0.1.0');
            expect(logs.some((l) => l.includes('Dry run')), `npm ${label} log`).toBe(true);
          }

          // 2. crates
          resetLog();
          {
            const projRoot = makeProjectDir(root, `crates-${label.replace('.', '-')}`, {
              'src/index.rs': 'pub fn default(_i: serde_json::Value) -> serde_json::Value { _i }\n',
              '.workspace/rust/.fnet-workspace.json': '{"formatVersion":1}\n',
              '.workspace/rust/Cargo.toml': '[package]\nname = "demo_crate"\nversion = "0.1.0"\nedition = "2021"\n',
              '.workspace/rust/src/lib.rs': 'pub fn default(v: serde_json::Value) -> serde_json::Value { v }\n',
            });
            const wsDir = path.join(projRoot, '.workspace', 'rust');
            const dp = makeDeploymentProject('cr', {
              type: 'crates',
              enabled: true,
              version: '0.1.0',
              ...apply({ name: 'demo_crate' }),
            });
            const { logs } = await captureLogs(() =>
              runDeployTargets({
                deploymentProject: dp,
                apiContext: {
                  atom: {
                    type: 'node',
                    coreFilePath: path.join(projRoot, 'src', 'index.rs'),
                    doc: { name: 'demo_crate', description: 'Demo crate', license: 'MIT', features: { runtime: { type: 'rust' } } },
                  },
                  setProgress: async () => {},
                  context: { projectDir: wsDir, project: { projectDir: projRoot }, tags: [] },
                },
                runtime: 'rust',
                kind: 'node',
                projectRoot: projRoot,
              })
            );
            const calls = readLog();
            expect(calls.some((c) => c.tool === 'cargo' && c.argv[0] === 'publish' && c.argv.includes('--dry-run')), `crates ${label}`).toBe(true);
            expect(calls.some((c) => c.tool === 'cargo' && c.argv[0] === 'publish' && !c.argv.includes('--dry-run')), `crates ${label} live`).toBe(false);
            expect(dp.isDirty, `crates ${label} isDirty`).toBe(false);
            expect(dp.setCalls, `crates ${label} setCalls`).toBe(0);
            expect(dp.doc.cr.version, `crates ${label} version`).toBe('0.1.0');
            expect(logs.some((l) => l.includes('Dry run')), `crates ${label} log`).toBe(true);
          }

          // 3. atom
          resetLog();
          atomRequests.length = 0;
          {
            const projRoot = makeProjectDir(root, `atom-${label.replace('.', '-')}`, {
              'package.json': JSON.stringify({ name: 'atom-demo', version: '0.1.0', files: ['index.js'] }),
              'index.js': 'export default 1;\n',
              '.fnet/secrets.fnet': 'atom_tok: "tok_dry_run_12345"\n',
            });
            const dp = makeDeploymentProject('at', {
              type: 'atom',
              enabled: true,
              token: 'secret:atom_tok',
              version: '0.1.0',
              ...apply({ name: '@demo/atom-demo', url: fakeAtom.url }),
            });
            const { logs } = await captureLogs(() =>
              runDeployTargets({
                deploymentProject: dp,
                apiContext: {
                  atom: { type: 'node', doc: { name: 'atom-demo', features: { runtime: { type: 'bun' } } } },
                  setProgress: async () => {},
                  context: { projectDir: projRoot, project: { projectDir: projRoot }, tags: [] },
                },
                runtime: 'bun',
                kind: 'node',
                projectRoot: projRoot,
              })
            );
            expect(atomRequests.some((r) => r.url.includes('/can')), `atom ${label} can`).toBe(true);
            expect(atomRequests.some((r) => r.url.includes('/publish') || r.method === 'PUT'), `atom ${label} write`).toBe(false);
            expect(dp.isDirty, `atom ${label} isDirty`).toBe(false);
            expect(dp.setCalls, `atom ${label} setCalls`).toBe(0);
            expect(dp.doc.at.version, `atom ${label} version`).toBe('0.1.0');
            expect(logs.some((l) => l.includes('Dry run')), `atom ${label} log`).toBe(true);
          }

          // 4. binary (Rust with fake cargo/rustc so dry-run avoids downloading/compiling real Bun runtimes)
          resetLog();
          {
            const projRoot = makeProjectDir(root, `bin-${label.replace('.', '-')}`, {
              'src/index.rs': 'pub fn default(_i: serde_json::Value) -> serde_json::Value { _i }\n',
              '.workspace/rust/.fnet-workspace.json': '{"formatVersion":1}\n',
              '.workspace/rust/Cargo.toml': '[package]\nname = "bin_demo"\nversion = "0.1.0"\nedition = "2021"\n\n[[bin]]\nname = "bin-demo"\npath = "src/bin/cli.rs"\n',
              '.workspace/rust/src/lib.rs': 'pub fn default(v: serde_json::Value) -> serde_json::Value { v }\n',
              '.workspace/rust/src/bin/cli.rs': 'fn main() {}\n',
            });
            const wsDir = path.join(projRoot, '.workspace', 'rust');
            const dp = makeDeploymentProject('bn', {
              type: 'binary',
              enabled: true,
              version: '0.1.0',
              ...apply({ name: 'bin-demo', targets: ['linux-x64'] }),
            });
            const { logs } = await captureLogs(() =>
              runDeployTargets({
                deploymentProject: dp,
                apiContext: {
                  atom: {
                    type: 'node',
                    coreFilePath: path.join(projRoot, 'src', 'index.rs'),
                    doc: {
                      name: 'bin-demo',
                      features: {
                        runtime: { type: 'rust' },
                        rust: { crateName: 'bin_demo', binName: 'bin-demo' },
                        cli: { enabled: true },
                      },
                    },
                  },
                  setProgress: async () => {},
                  context: { projectDir: wsDir, project: { projectDir: projRoot }, tags: [] },
                },
                runtime: 'rust',
                kind: 'node',
                projectRoot: projRoot,
              })
            );
            const calls = readLog();
            expect(calls.some((c) => c.tool === 'cargo' && c.argv[0] === 'build'), `binary ${label} cargo build`).toBe(true);
            expect(dp.isDirty, `binary ${label} isDirty`).toBe(false);
            expect(dp.setCalls, `binary ${label} setCalls`).toBe(0);
            expect(dp.doc.bn.version, `binary ${label} version`).toBe('0.1.0');
            expect(logs.some((l) => l.includes('Dry run')), `binary ${label} log`).toBe(true);
          }

          // 5. image
          resetLog();
          {
            const projRoot = makeProjectDir(root, `img-${label.replace('.', '-')}`, {
              'package.json': JSON.stringify({ name: 'img-demo', version: '0.1.0' }),
              'dist/cli/esm/index.js': 'console.log("hi");\n',
            });
            const hostPlatform = `linux/${process.arch === 'arm64' ? 'arm64' : 'amd64'}`;
            const dp = makeDeploymentProject('im', {
              type: 'image',
              enabled: true,
              version: '0.1.0',
              ...apply({ name: 'img-demo', push: true, aot: false, platforms: [hostPlatform] }),
            });
            const { logs } = await captureLogs(() =>
              runDeployTargets({
                deploymentProject: dp,
                apiContext: {
                  atom: { type: 'node', doc: { name: 'img-demo', features: { runtime: { type: 'bun' }, cli: { enabled: true } } } },
                  setProgress: async () => {},
                  context: { projectDir: projRoot, project: { projectDir: projRoot }, tags: [] },
                },
                runtime: 'bun',
                kind: 'node',
                projectRoot: projRoot,
              })
            );
            const calls = readLog();
            expect(calls.some((c) => c.tool === 'docker' && c.argv[0] === 'build'), `image ${label} build`).toBe(true);
            expect(calls.some((c) => c.tool === 'docker' && c.argv[0] === 'push'), `image ${label} push`).toBe(false);
            expect(dp.isDirty, `image ${label} isDirty`).toBe(false);
            expect(dp.setCalls, `image ${label} setCalls`).toBe(0);
            expect(dp.doc.im.version, `image ${label} version`).toBe('0.1.0');
            expect(logs.some((l) => l.includes('Dry run')), `image ${label} log`).toBe(true);
          }

          // 6. gcs
          resetLog();
          {
            const projRoot = makeProjectDir(root, `gcs-${label.replace('.', '-')}`, {
              'package.json': JSON.stringify({ name: 'gcs-demo', version: '0.1.0' }),
              'dist/app/esm/index.html': '<h1>ok</h1>\n',
              '.fnet/gcs.fnet': 'env:\n  GCS_PROJECT_ID: demo-proj\n  GCS_BUCKET_NAME: demo-bucket\n  GCS_UPLOADER_KEY_FILE: key.json\n',
            });
            const dp = makeDeploymentProject('gc', {
              type: 'gcs',
              enabled: true,
              version: '0.1.0',
              ...apply({ name: '@demo/gcs-demo' }),
            });
            const { logs } = await captureLogs(() =>
              runDeployTargets({
                deploymentProject: dp,
                apiContext: {
                  atom: { type: 'node', doc: { name: 'gcs-demo', features: { runtime: { type: 'bun' } } } },
                  setProgress: async () => {},
                  context: { projectDir: projRoot, project: { projectDir: projRoot }, tags: [] },
                },
                runtime: 'bun',
                kind: 'node',
                projectRoot: projRoot,
              })
            );
            const calls = readLog();
            expect(calls.some((c) => c.tool === 'fnet-files-to-gcs' && c.argv.includes('--dryRun')), `gcs ${label}`).toBe(true);
            expect(dp.isDirty, `gcs ${label} isDirty`).toBe(false);
            expect(dp.setCalls, `gcs ${label} setCalls`).toBe(0);
            expect(dp.doc.gc.version, `gcs ${label} version`).toBe('0.1.0');
            expect(logs.some((l) => l.includes('Dry run')), `gcs ${label} log`).toBe(true);
          }
        }
      } finally {
        await fakeAtom.close();
      }
    });
  }, 60_000);
});
