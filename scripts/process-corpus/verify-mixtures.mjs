#!/usr/bin/env bun
/**
 * Real mixed-version & CLI 1.71.0 page-build proof harness (#1175 A, #1162 d, #1177).
 *
 * Installs REAL `@fnet/cli@1.71.0` and `@fnet/cli@1.72.0` from npm into isolated temp dirs
 * (`--ignore-scripts`), serves packed `@fnet/end-tree@0.3.0` and `@fnet/shell-flow@0.8.0`
 * through `local-registry.mjs`, verifies the exact installed versions in every built flow,
 * and exercises:
 *   1. `1.71.0` + `shell-flow@0.8.0` / `end-tree@0.3.0`: shell alone, shell+page, shell+pipeline
 *      (build, run, Ctrl+C, timeout).
 *   2. `1.72.0` + `shell-flow@0.8.0` / `end-tree@0.3.0`: same 3 flows.
 *   3. `1.72.0` `frun` above our flow (`end-tree@0.3.0`) on Ctrl+C & `kill -INT` (no-tty).
 *   4. Our `frun` above a `1.72.0` flow (`end-tree@0.2.0`) on Ctrl+C.
 *
 * Usage:
 *   bun scripts/process-corpus/verify-mixtures.mjs --end-tree <dir> --shell-flow <dir>
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { startLocalRegistry } from './local-registry.mjs';

const ROOT = path.resolve(import.meta.dir, '..', '..');
const PTY_HELPER = path.join(import.meta.dir, 'pty-helper.py');

function parseArgs(argv) {
  const opts = { endTree: '', shellFlow: '' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--end-tree' && argv[i + 1]) opts.endTree = path.resolve(argv[++i]);
    else if (argv[i] === '--shell-flow' && argv[i + 1]) opts.shellFlow = path.resolve(argv[++i]);
  }
  if (!opts.endTree || !opts.shellFlow) {
    throw new Error('Usage: bun scripts/process-corpus/verify-mixtures.mjs --end-tree <dir> --shell-flow <dir>');
  }
  return opts;
}

function installCliVersion(version, baseDir) {
  const dir = path.join(baseDir, `cli-${version}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: `mix-cli-${version}`, private: true }), 'utf8');
  const res = spawnSync(process.execPath, ['add', '--ignore-scripts', `@fnet/cli@${version}`], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 180_000,
  });
  if (res.status !== 0) {
    throw new Error(`Failed to install @fnet/cli@${version}:\n${res.stdout}\n${res.stderr}`);
  }
  const pkgRoot = path.join(dir, 'node_modules', '@fnet', 'cli');
  const installedPkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8'));
  if (installedPkg.version !== version) {
    throw new Error(`Expected @fnet/cli@${version}, got ${installedPkg.version}`);
  }
  return {
    version,
    pkgRoot,
    fnet: path.join(pkgRoot, 'dist', 'fnet', 'index.js'),
    frun: path.join(pkgRoot, 'dist', 'frun', 'index.js'),
  };
}

function assertInstalledVersions(wsDir, { expectedShellFlow = null, expectedEndTree = null }) {
  const sfPkgPath = path.join(wsDir, 'node_modules', '@fnet', 'shell-flow', 'package.json');
  if (expectedShellFlow) {
    if (!fs.existsSync(sfPkgPath)) throw new Error(`Missing ${sfPkgPath}`);
    const sfVer = JSON.parse(fs.readFileSync(sfPkgPath, 'utf8')).version;
    if (sfVer !== expectedShellFlow) {
      throw new Error(`Wrong @fnet/shell-flow in ${wsDir}: expected ${expectedShellFlow}, got ${sfVer}`);
    }
    if (expectedEndTree) {
      const etCandidates = [
        path.join(wsDir, 'node_modules', '@fnet', 'end-tree', 'package.json'),
        path.join(wsDir, 'node_modules', '@fnet', 'shell-flow', 'node_modules', '@fnet', 'end-tree', 'package.json'),
      ];
      const found = etCandidates.find((p) => fs.existsSync(p));
      if (!found) throw new Error(`Missing @fnet/end-tree package.json under ${wsDir}`);
      const etVer = JSON.parse(fs.readFileSync(found, 'utf8')).version;
      if (etVer !== expectedEndTree) {
        throw new Error(`Wrong @fnet/end-tree in ${wsDir}: expected ${expectedEndTree}, got ${etVer}`);
      }
    }
  }
}

function runPty(spec, tmpDir) {
  const specFile = path.join(tmpDir, `pty-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  fs.writeFileSync(specFile, JSON.stringify(spec), 'utf8');
  const res = spawnSync('python3', [PTY_HELPER, specFile], {
    encoding: 'utf8',
    timeout: (spec.timeoutMs || 15_000) + 10_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  try { fs.rmSync(specFile, { force: true }); } catch {}
  if (res.status !== 0 || !res.stdout?.trim()) {
    throw new Error(`pty-helper failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return JSON.parse(res.stdout.trim().split('\n').pop());
}

function buildFlow({ cliEntry, projDir, name, flowsYaml, extraFnet = '', env, preloadPath = null }) {
  fs.mkdirSync(path.join(projDir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(projDir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  runtime:\n    type: bun\n  cli:\n    enabled: true\n${extraFnet}`,
    'utf8'
  );
  fs.writeFileSync(path.join(projDir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  const argv = preloadPath ? ['--preload', preloadPath, cliEntry, 'build'] : [cliEntry, 'build'];
  const res = spawnSync(process.execPath, argv, {
    cwd: projDir,
    encoding: 'utf8',
    env,
    timeout: 180_000,
  });
  if (res.status !== 0) {
    throw new Error(`build failed (${name}):\n${res.stdout}\n${res.stderr}`);
  }
  return {
    ws: path.join(projDir, '.workspace'),
    entry: path.join(projDir, '.workspace', 'dist', 'cli', 'esm', 'index.js'),
    stdout: `${res.stdout}\n${res.stderr}`,
  };
}

function makeWorkerScript(tmpDir) {
  const file = path.join(tmpDir, 'worker.mjs');
  fs.writeFileSync(
    file,
    `import fs from 'node:fs';
const [role, logFile, readyFile] = process.argv.slice(2);
const log = (m) => fs.appendFileSync(logFile, m + '\\n');
let done = false;
const finish = (sig) => {
  log('GOT_' + sig + ':' + role);
  if (done) return;
  done = true;
  setTimeout(() => { log('CLEAN:' + role); process.exit(0); }, 250);
};
process.on('SIGINT', () => finish('SIGINT'));
process.on('SIGTERM', () => finish('SIGTERM'));
if (readyFile) fs.writeFileSync(readyFile, 'ready\\n');
setInterval(() => {}, 1000);
`,
    'utf8'
  );
  return file;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-mixtures-'));
  const reg = await startLocalRegistry({
    endTreeDir: opts.endTree,
    shellFlowDir: opts.shellFlow,
  });
  const results = [];
  const record = (name, ok, detail) => {
    results.push({ name, ok, detail });
    console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}: ${detail}`);
  };

  try {
    const cli171 = installCliVersion('1.71.0', tmpRoot);
    const cli172 = installCliVersion('1.72.0', tmpRoot);
    const worker = makeWorkerScript(tmpRoot);

    for (const cli of [cli171, cli172]) {
      const fakeHome = path.join(tmpRoot, `home-${cli.version}`);
      const bunCache = path.join(tmpRoot, `cache-${cli.version}`);
      const env = reg.envFor(process.env, fakeHome, bunCache);

      for (const variant of ['shell-alone', 'shell-with-page', 'shell-and-pipeline']) {
        const label = `${cli.version}+sf0.8.0/${variant}`;
        try {
          const projDir = path.join(tmpRoot, `${cli.version}-${variant}`);
          const logFile = path.join(projDir, 'run.log');
          const readyFile = path.join(projDir, 'ready');
          const extraFnet = variant === 'shell-with-page' ? '  app:\n    enabled: true\n' : '';
          const pipeStep = variant === 'shell-and-pipeline'
            ? `    - p:\n        pipeline: ${JSON.stringify(process.execPath)}\n        args: ["-e", "console.log('pipe-ok')"]\n`
            : '';
          const flowsYaml = `main:
  steps:
    - s:
        shell:
          commands:
            - ${JSON.stringify(`${process.execPath} -e "console.log('shell-ok')"`)}
        result: r
${pipeStep}    - done:
        return: ok
`;
          const built = buildFlow({
            cliEntry: cli.fnet,
            projDir,
            name: `mix-${cli.version.replace(/\./g, '')}-${variant}`,
            flowsYaml,
            extraFnet,
            env,
            preloadPath: reg.preloadPath,
          });
          assertInstalledVersions(built.ws, {
            expectedShellFlow: reg.shellFlowVersion,
            expectedEndTree: reg.endTreeVersion,
          });

          const normal = spawnSync(process.execPath, [built.entry], { encoding: 'utf8', env, timeout: 15_000 });
          if (normal.status !== 0) throw new Error(`normal run failed (${normal.status}): ${normal.stderr}`);

          // Timeout check
          const toDir = path.join(tmpRoot, `${cli.version}-${variant}-to`);
          const toBuilt = buildFlow({
            cliEntry: cli.fnet,
            projDir: toDir,
            name: `mix-to-${cli.version.replace(/\./g, '')}-${variant}`,
            flowsYaml: `main:\n  steps:\n    - s:\n        shell:\n          onError: stop\n          commands:\n            - timeout: 0.4\n              steps:\n                - ${JSON.stringify(`${process.execPath} ${worker} to ${logFile} ${readyFile}`)}\n`,
            env,
            preloadPath: reg.preloadPath,
          });
          assertInstalledVersions(toBuilt.ws, { expectedShellFlow: reg.shellFlowVersion });
          const toRun = spawnSync(process.execPath, [toBuilt.entry], { encoding: 'utf8', env, timeout: 15_000 });
          if (toRun.status !== 124) throw new Error(`timeout expected exit 124, got ${toRun.status}`);

          // Ctrl+C check
          fs.rmSync(readyFile, { force: true });
          const ccDir = path.join(tmpRoot, `${cli.version}-${variant}-cc`);
          const ccBuilt = buildFlow({
            cliEntry: cli.fnet,
            projDir: ccDir,
            name: `mix-cc-${cli.version.replace(/\./g, '')}-${variant}`,
            flowsYaml: `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - ${JSON.stringify(`${process.execPath} ${worker} cc ${logFile} ${readyFile}`)}\n`,
            env,
            preloadPath: reg.preloadPath,
          });
          assertInstalledVersions(ccBuilt.ws, { expectedShellFlow: reg.shellFlowVersion });
          const ccRep = runPty({
            cmd: [process.execPath, ccBuilt.entry],
            cwd: ccDir,
            env,
            mode: 'terminal',
            marker: `MIX_CC_${Date.now()}`,
            jobDir: ccDir,
            action: 'sigint',
            readyFile,
            readyTimeoutMs: 8000,
            signalAfterReadyMs: 120,
            timeoutMs: 10_000,
          }, ccDir);
          if (ccRep.exitCode !== 130) throw new Error(`Ctrl+C expected 130, got ${ccRep.exitCode}`);

          record(label, true, 'build+normal+timeout(124)+ctrlc(130) ok');
        } catch (err) {
          record(label, false, err.message);
        }
      }
    }

    // frun mixtures (#1177): 1.72.0 frun above our flow (end-tree 0.3.0), and our frun above 1.72.0 flow (end-tree 0.2.0)
    const runFrunMix = (label, { frunEntry, flowCliEntry, mode, useLocalRegistry }) => {
      const projDir = path.join(tmpRoot, label.replace(/[^a-z0-9-]/gi, '-'));
      const logFile = path.join(projDir, 'mix.log');
      const readyFile = path.join(projDir, 'ready');
      const fakeHome = path.join(tmpRoot, `home-${label.replace(/[^a-z0-9-]/gi, '-')}`);
      const bunCache = path.join(tmpRoot, `cache-${label.replace(/[^a-z0-9-]/gi, '-')}`);
      const env = useLocalRegistry ? reg.envFor(process.env, fakeHome, bunCache) : { ...process.env, HOME: fakeHome, BUN_INSTALL_CACHE_DIR: bunCache };
      const built = buildFlow({
        cliEntry: flowCliEntry,
        projDir,
        name: `frun-mix-${label.replace(/[^a-z0-9]/gi, '').slice(0, 20)}`,
        flowsYaml: `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - ${JSON.stringify(`${process.execPath} ${worker} fm ${logFile} ${readyFile}`)}\n`,
        env,
        preloadPath: useLocalRegistry ? reg.preloadPath : null,
      });
      if (useLocalRegistry) {
        assertInstalledVersions(built.ws, {
          expectedShellFlow: reg.shellFlowVersion,
          expectedEndTree: reg.endTreeVersion,
        });
      }
      fs.writeFileSync(path.join(projDir, 'fnet.yml'), fs.readFileSync(path.join(projDir, 'fnet.yml'), 'utf8') + `commands:\n  dev:\n    - ${JSON.stringify(`${process.execPath} ${built.entry}`)}\n`, 'utf8');
      const rep = runPty({
        cmd: [process.execPath, frunEntry, 'dev'],
        cwd: projDir,
        env,
        mode,
        marker: `MIX_FRUN_${Date.now()}`,
        jobDir: projDir,
        action: 'sigint',
        readyFile,
        readyTimeoutMs: 8000,
        signalAfterReadyMs: 150,
        timeoutMs: 10_000,
      }, projDir);
      const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
      const clean = log.includes('CLEAN:fm');
      const ok = rep.exitCode === 130 && clean;
      record(label, ok, `exit=${rep.exitCode} elapsed=${rep.elapsedMs}ms clean=${clean}`);
    };

    runFrunMix('frun-1.72.0-above-flow-0.3.0-terminal', {
      frunEntry: cli172.frun,
      flowCliEntry: path.join(ROOT, 'src', 'fnet-cli', 'index.js'),
      mode: 'terminal',
      useLocalRegistry: true,
    });
    runFrunMix('frun-1.72.0-above-flow-0.3.0-no-tty', {
      frunEntry: cli172.frun,
      flowCliEntry: path.join(ROOT, 'src', 'fnet-cli', 'index.js'),
      mode: 'no-tty',
      useLocalRegistry: true,
    });
    runFrunMix('our-frun-above-flow-1.72.0-terminal', {
      frunEntry: path.join(ROOT, 'src', 'frun-cli', 'index.js'),
      flowCliEntry: cli172.fnet,
      mode: 'terminal',
      useLocalRegistry: false,
    });

    const failed = results.filter((r) => !r.ok);
    console.log(`\nMixtures totals: pass=${results.length - failed.length}, fail=${failed.length}`);
    if (failed.length > 0) process.exitCode = 1;
  } finally {
    await reg.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});
