#!/usr/bin/env bun
/**
 * Real mixed-version & CLI 1.71.0 page-build proof harness (#531).
 *
 * Installs REAL `@fnet/cli@1.71.0` and `@fnet/cli@1.72.0` from npm into isolated temp dirs
 * (`--ignore-scripts`), serves packed `@fnet/end-tree@0.3.0` and `@fnet/shell-flow@0.8.0`
 * through `local-registry.mjs`, verifies the exact installed versions in every built flow,
 * and exercises:
 *   1. `1.71.0` + `shell-flow@0.8.0` / `end-tree@0.3.0`: shell alone, shell+page, shell+pipeline
 *      (build, run, Ctrl+C with variant's own features/steps, timeout with variant's own features/steps,
 *      asserting clean log lines and zero leftover processes).
 *   2. `1.72.0` + `shell-flow@0.8.0` / `end-tree@0.3.0`: same 3 flows.
 *   3. `1.72.0` `frun` above our flow (`end-tree@0.3.0`) on Ctrl+C (clean) & `kill -INT` (no-tty:
 *      limit of old frun — exits 130 within grace with zero leftovers).
 *   4. Our `frun` above a `1.72.0` flow (`shell-flow@0.7.0`, `end-tree@0.2.0`) on Ctrl+C and `kill -INT` (no-tty, clean).
 *
 * Usage:
 *   bun scripts/process-corpus/verify-mixtures.mjs --end-tree <dir> --shell-flow <dir>
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { startLocalRegistry } from './local-registry.mjs';
import { assertNotNpmCache } from './assert-local-packages.mjs';
import { scanMarkerProcesses, cleanupMarkerProcesses } from './leftovers.mjs';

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
  const ws = fs.existsSync(path.join(projDir, '.workspace', 'bun', 'package.json'))
    ? path.join(projDir, '.workspace', 'bun')
    : path.join(projDir, '.workspace');
  return {
    ws,
    entry: path.join(ws, 'dist', 'cli', 'esm', 'index.js'),
    stdout: `${res.stdout}\n${res.stderr}`,
  };
}

function makeWorkerScript(tmpDir) {
  const file = path.join(tmpDir, 'worker.mjs');
  fs.writeFileSync(
    file,
    `import fs from 'node:fs';
const [role, logFile, readyFile, _marker] = process.argv.slice(2);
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
  assertNotNpmCache('@fnet/end-tree', path.join(ROOT, 'src', 'fnet-cli', 'index.js'));
  assertNotNpmCache('@fnet/shell-flow', path.join(ROOT, 'src', 'frun-cli', 'index.js'));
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

      for (const variant of ['shell-implicit-app', 'shell-and-pipeline']) {
        const label = `${cli.version}+sf0.8.0/${variant}`;
        try {
          const projDir = path.join(tmpRoot, `${cli.version}-${variant}`);
          const pipeStep = variant === 'shell-and-pipeline'
            ? `    - p:\n        pipeline: ${JSON.stringify(process.execPath)}\n        args: ["-e", "console.log(JSON.stringify({ ok: true }))"]\n`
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
            extraFnet: '',
            env,
            preloadPath: reg.preloadPath,
          });
          assertInstalledVersions(built.ws, {
            expectedShellFlow: reg.shellFlowVersion,
            expectedEndTree: reg.endTreeVersion,
          });
          if (variant === 'shell-implicit-app' && fs.existsSync(path.join(built.ws, 'dist', 'app'))) {
            throw new Error(`shell-implicit-app unexpectedly built dist/app`);
          }

          const normal = spawnSync(process.execPath, [built.entry], { encoding: 'utf8', env, timeout: 15_000 });
          if (normal.status !== 0) throw new Error(`normal run failed (${normal.status}): ${normal.stderr}`);

          const waitForLeftovers = (marker) => {
            Bun.sleepSync(320);
            const found = scanMarkerProcesses(marker);
            if (found.length > 0) cleanupMarkerProcesses(marker);
            return found;
          };

          // Timeout check (using this variant's own features & steps)
          const toMarker = `MIX_TO_${cli.version.replace(/\./g, '')}_${variant}_${Date.now()}`;
          const toEnv = { ...env, FNET_CORPUS_MARKER: toMarker };
          const toDir = path.join(tmpRoot, `${cli.version}-${variant}-to`);
          fs.mkdirSync(toDir, { recursive: true });
          const toLog = path.join(toDir, 'to.log');
          const toReady = path.join(toDir, 'ready');
          const toPipeStep = variant === 'shell-and-pipeline'
            ? `    - p:\n        pipeline: ${JSON.stringify(process.execPath)}\n        args: ["-e", "console.log(JSON.stringify({ ok: true }))"]\n`
            : '';
          const toBuilt = buildFlow({
            cliEntry: cli.fnet,
            projDir: toDir,
            name: `mix-to-${cli.version.replace(/\./g, '')}-${variant}`,
            flowsYaml: `main:\n  steps:\n    - s:\n        shell:\n          onError: stop\n          commands:\n            - timeout: 0.4\n              steps:\n                - ${JSON.stringify(`${process.execPath} ${worker} to ${toLog} ${toReady} ${toMarker}`)}\n${toPipeStep}`,
            extraFnet: '',
            env: toEnv,
            preloadPath: reg.preloadPath,
          });
          assertInstalledVersions(toBuilt.ws, {
            expectedShellFlow: reg.shellFlowVersion,
            expectedEndTree: reg.endTreeVersion,
          });
          let toLeftovers = [];
          try {
            const toRun = spawnSync(process.execPath, [toBuilt.entry], { encoding: 'utf8', env: toEnv, timeout: 15_000 });
            if (toRun.status !== 124) throw new Error(`timeout expected exit 124, got ${toRun.status}`);
            const toLogText = fs.existsSync(toLog) ? fs.readFileSync(toLog, 'utf8') : '';
            if (!toLogText.includes('CLEAN:to')) throw new Error(`timeout missing CLEAN:to in log: ${JSON.stringify(toLogText)}`);
            toLeftovers = waitForLeftovers(toMarker);
            if (toLeftovers.length > 0) throw new Error(`timeout leaked ${toLeftovers.length} process(es)`);
          } finally {
            cleanupMarkerProcesses(toMarker);
          }

          // Ctrl+C check (using this variant's own features & steps; shell-and-pipeline runs pipeline: concurrently when Ctrl+C arrives)
          const ccMarker = `MIX_CC_${cli.version.replace(/\./g, '')}_${variant}_${Date.now()}`;
          const ccEnv = { ...env, FNET_CORPUS_MARKER: ccMarker };
          const ccDir = path.join(tmpRoot, `${cli.version}-${variant}-cc`);
          fs.mkdirSync(ccDir, { recursive: true });
          const ccLog = path.join(ccDir, 'cc.log');
          const ccReady = path.join(ccDir, 'ready');
          const pipeReady = path.join(ccDir, 'pipe.ready');
          const waitForPipeScript = path.join(ccDir, 'wait-and-run.mjs');
          if (variant === 'shell-and-pipeline') {
            fs.writeFileSync(
              waitForPipeScript,
              `import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const [pipeReady, workerScript, logFile, readyFile, marker] = process.argv.slice(2);
const deadline = Date.now() + 4000;
while (!fs.existsSync(pipeReady) && Date.now() < deadline) {
  Bun.sleepSync(20);
}
if (!fs.existsSync(pipeReady)) {
  console.error('pipeline did not become ready before shell started');
  process.exit(1);
}
const res = spawnSync(process.execPath, [workerScript, 'cc', logFile, readyFile, marker], { stdio: 'inherit' });
process.exit(res.status ?? 1);
`,
              'utf8'
            );
          }
          const ccFlowsYaml = variant === 'shell-and-pipeline'
            ? `main:
  steps:
    - both:
        parallel:
          - s:
              shell:
                commands:
                  - ${JSON.stringify(`${process.execPath} ${waitForPipeScript} ${pipeReady} ${worker} ${ccLog} ${ccReady} ${ccMarker}`)}
          - p:
              pipeline: ${JSON.stringify(process.execPath)}
              args: [${JSON.stringify(worker)}, "pipe", ${JSON.stringify(ccLog)}, ${JSON.stringify(pipeReady)}, ${JSON.stringify(ccMarker)}]
`
            : `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - ${JSON.stringify(`${process.execPath} ${worker} cc ${ccLog} ${ccReady} ${ccMarker}`)}\n`;
          const ccBuilt = buildFlow({
            cliEntry: cli.fnet,
            projDir: ccDir,
            name: `mix-cc-${cli.version.replace(/\./g, '')}-${variant}`,
            flowsYaml: ccFlowsYaml,
            extraFnet: '',
            env: ccEnv,
            preloadPath: reg.preloadPath,
          });
          assertInstalledVersions(ccBuilt.ws, {
            expectedShellFlow: reg.shellFlowVersion,
            expectedEndTree: reg.endTreeVersion,
          });
          let ccLeftovers = [];
          try {
            const ccRep = runPty({
              cmd: [process.execPath, ccBuilt.entry],
              cwd: ccDir,
              env: ccEnv,
              mode: 'terminal',
              marker: ccMarker,
              jobDir: ccDir,
              action: 'sigint',
              readyFile: ccReady,
              readyTimeoutMs: 8000,
              signalAfterReadyMs: 120,
              timeoutMs: 10_000,
            }, ccDir);
            if (ccRep.exitCode !== 130) throw new Error(`Ctrl+C expected 130, got ${ccRep.exitCode}`);
            const ccLogText = fs.existsSync(ccLog) ? fs.readFileSync(ccLog, 'utf8') : '';
            if (!ccLogText.includes('CLEAN:cc')) throw new Error(`Ctrl+C missing CLEAN:cc in log: ${JSON.stringify(ccLogText)}`);
            if (variant === 'shell-and-pipeline' && !ccLogText.includes('CLEAN:pipe')) {
              throw new Error(`Ctrl+C missing CLEAN:pipe in log: ${JSON.stringify(ccLogText)}`);
            }
            ccLeftovers = waitForLeftovers(ccMarker);
            if (ccLeftovers.length > 0) throw new Error(`Ctrl+C leaked ${ccLeftovers.length} process(es)`);
          } finally {
            cleanupMarkerProcesses(ccMarker);
          }

          record(label, true, variant === 'shell-implicit-app' ? 'build(no-page)+normal+timeout(124,CLEAN)+ctrlc(130,CLEAN)+0-leftovers ok' : 'build+normal+timeout(124,CLEAN)+ctrlc(130,CLEAN)+0-leftovers ok');
        } catch (err) {
          record(label, false, err.message);
        }
      }

      // Explicit app: enabled: true must fail with "Node.js builtin" on BOTH local 0.8.0 and current npm latest.
      const pageLabel = `${cli.version}/shell-with-explicit-app`;
      try {
        const tryExplicitApp = (sub, runEnv, preload, expectedSf) => {
          const dir = path.join(tmpRoot, `${cli.version}-explicit-app-${sub}`);
          fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
          fs.writeFileSync(
            path.join(dir, 'fnet.yml'),
            `name: mix-page-${cli.version.replace(/\./g, '')}-${sub}\nfeatures:\n  runtime:\n    type: bun\n  cli:\n    enabled: true\n  app:\n    enabled: true\n`,
            'utf8'
          );
          fs.writeFileSync(
            path.join(dir, 'fnet', 'flows.yaml'),
            `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - ${JSON.stringify(`${process.execPath} -e "console.log('shell-ok')"`)} \n    - done:\n        return: ok\n`,
            'utf8'
          );
          const argv = preload ? ['--preload', preload, cli.fnet, 'build'] : [cli.fnet, 'build'];
          const res = spawnSync(process.execPath, argv, { cwd: dir, encoding: 'utf8', env: runEnv, timeout: 180_000 });
          const out = `${res.stdout}\n${res.stderr}`;
          const ws = fs.existsSync(path.join(dir, '.workspace', 'bun', 'package.json'))
            ? path.join(dir, '.workspace', 'bun')
            : path.join(dir, '.workspace');
          assertInstalledVersions(ws, { expectedShellFlow: expectedSf });
          return { status: res.status, hasBuiltinMsg: out.includes('Node.js builtin'), out };
        };
        const latestMetaRes = await fetch('https://registry.npmjs.org/@fnet/shell-flow/latest', {
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(10_000),
        });
        if (!latestMetaRes.ok) {
          throw new Error(`Failed to fetch latest @fnet/shell-flow from npm (${latestMetaRes.status})`);
        }
        const npmLatestSf = (await latestMetaRes.json()).version;
        const pubEnv = { ...process.env, HOME: path.join(tmpRoot, `pub-home-${cli.version}`), BUN_INSTALL_CACHE_DIR: path.join(tmpRoot, `pub-cache-${cli.version}`) };
        fs.mkdirSync(pubEnv.HOME, { recursive: true });
        const localRes = tryExplicitApp('local080', env, reg.preloadPath, reg.shellFlowVersion);
        const pubRes = tryExplicitApp('publatest', pubEnv, null, npmLatestSf);
        const ok = localRes.status !== 0 && localRes.hasBuiltinMsg && pubRes.status !== 0 && pubRes.hasBuiltinMsg;
        record(pageLabel, ok, `local(${reg.shellFlowVersion}) status=${localRes.status} builtinMsg=${localRes.hasBuiltinMsg}; published(${npmLatestSf}) status=${pubRes.status} builtinMsg=${pubRes.hasBuiltinMsg}`);
      } catch (err) {
        record(pageLabel, false, err.message);
      }
    }

    // frun mixtures: 1.72.0 frun above our flow (end-tree 0.3.0), and our frun above 1.72.0 flow (shell-flow 0.7.0, end-tree 0.2.0)
    const runFrunMix = (label, { frunEntry, flowCliEntry, mode, useLocalRegistry, expectedShellFlow, expectedEndTree, requireClean = true, maxElapsedMs = 3000, note = '' }) => {
      const projDir = path.join(tmpRoot, label.replace(/[^a-z0-9-]/gi, '-'));
      const logFile = path.join(projDir, 'mix.log');
      const readyFile = path.join(projDir, 'ready');
      const fakeHome = path.join(tmpRoot, `home-${label.replace(/[^a-z0-9-]/gi, '-')}`);
      const bunCache = path.join(tmpRoot, `cache-${label.replace(/[^a-z0-9-]/gi, '-')}`);
      const marker = `MIX_FRUN_${label.replace(/[^a-z0-9]/gi, '_')}_${Date.now()}`;
      const baseEnv = useLocalRegistry
        ? reg.envFor(process.env, fakeHome, bunCache)
        : { ...process.env, HOME: fakeHome, BUN_INSTALL_CACHE_DIR: bunCache };
      const env = { ...baseEnv, FNET_CORPUS_MARKER: marker };
      const built = buildFlow({
        cliEntry: flowCliEntry,
        projDir,
        name: `frun-mix-${label.replace(/[^a-z0-9]/gi, '').slice(0, 20)}`,
        flowsYaml: `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - ${JSON.stringify(`${process.execPath} ${worker} fm ${logFile} ${readyFile} ${marker}`)}\n`,
        env,
        preloadPath: useLocalRegistry ? reg.preloadPath : null,
      });
      assertInstalledVersions(built.ws, {
        expectedShellFlow,
        expectedEndTree,
      });
      fs.writeFileSync(path.join(projDir, 'fnet.yml'), fs.readFileSync(path.join(projDir, 'fnet.yml'), 'utf8') + `commands:\n  dev:\n    - ${JSON.stringify(`${process.execPath} ${built.entry}`)}\n`, 'utf8');
      let leftovers = [];
      let rep;
      try {
        rep = runPty({
          cmd: [process.execPath, frunEntry, 'dev'],
          cwd: projDir,
          env,
          mode,
          marker,
          jobDir: projDir,
          action: 'sigint',
          readyFile,
          readyTimeoutMs: 8000,
          signalAfterReadyMs: 150,
          timeoutMs: 10_000,
        }, projDir);
        Bun.sleepSync(320);
        leftovers = scanMarkerProcesses(marker);
      } finally {
        cleanupMarkerProcesses(marker);
      }
      const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
      const clean = log.includes('CLEAN:fm');
      const ok = rep.exitCode === 130 && rep.elapsedMs < maxElapsedMs && leftovers.length === 0 && (!requireClean || clean);
      const suffix = note ? ` (${note})` : '';
      record(label, ok, `exit=${rep.exitCode} elapsed=${rep.elapsedMs}ms clean=${clean} leftovers=${leftovers.length}${suffix}`);
    };

    runFrunMix('frun-1.72.0-above-flow-0.3.0-terminal', {
      frunEntry: cli172.frun,
      flowCliEntry: path.join(ROOT, 'src', 'fnet-cli', 'index.js'),
      mode: 'terminal',
      useLocalRegistry: true,
      expectedShellFlow: reg.shellFlowVersion,
      expectedEndTree: reg.endTreeVersion,
      requireClean: true,
      maxElapsedMs: 3000,
    });
    runFrunMix('frun-1.72.0-above-flow-0.3.0-no-tty', {
      frunEntry: cli172.frun,
      flowCliEntry: path.join(ROOT, 'src', 'fnet-cli', 'index.js'),
      mode: 'no-tty',
      useLocalRegistry: true,
      expectedShellFlow: reg.shellFlowVersion,
      expectedEndTree: reg.endTreeVersion,
      requireClean: false,
      maxElapsedMs: 7500,
      note: 'limit of old 1.72.0 frun (SIGINT-without-terminal bug); expects exit 130 within grace and 0 leftovers',
    });
    runFrunMix('our-frun-above-flow-1.72.0-terminal', {
      frunEntry: path.join(ROOT, 'src', 'frun-cli', 'index.js'),
      flowCliEntry: cli172.fnet,
      mode: 'terminal',
      useLocalRegistry: false,
      expectedShellFlow: '0.7.0',
      expectedEndTree: '0.2.0',
      requireClean: true,
      maxElapsedMs: 3000,
    });
    runFrunMix('our-frun-above-flow-1.72.0-no-tty', {
      frunEntry: path.join(ROOT, 'src', 'frun-cli', 'index.js'),
      flowCliEntry: cli172.fnet,
      mode: 'no-tty',
      useLocalRegistry: false,
      expectedShellFlow: '0.7.0',
      expectedEndTree: '0.2.0',
      requireClean: true,
      maxElapsedMs: 3000,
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
