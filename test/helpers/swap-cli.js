/**
 * Bun test preload that redirects Flownet CLI spawns to compiled binaries in
 * `FNET_TEST_CLI_BIN_DIR` (e.g. AOT release binaries, fnetai/cli#611).
 *
 * Usage:
 *   FNET_TEST_CLI_BIN_DIR=/path/to/bin bun test --preload ./test/helpers/swap-cli.js test/...
 *
 * Off by default: does nothing when `FNET_TEST_CLI_BIN_DIR` is unset.
 * When active, tracks every loaded `.test.*` file via `Bun.plugin` `onLoad`, counts switched
 * spawns per file, records bun-flag-before-CLI skips and unreachable shell/script spawns, and
 * emits the summary in `afterAll` (Bun's `bun test` does not fire `process.on('exit')`).
 */
import { afterAll, mock } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import * as realCp from 'node:child_process';
import { CLI_NAMES, getCliBinDir, resolveCliBinary } from './cli-bin.js';

const BIN_DIR = getCliBinDir();
const ROOT = path.resolve(import.meta.dir, '..', '..');
const REPORT_FILE = process.env.FNET_SWAP_CLI_REPORT || '';

function norm(p) {
  return String(p || '').replace(/\\/g, '/');
}

function canon(p) {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(abs) : fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

const ROOT_CANON = norm(canon(ROOT)).replace(/\/+$/, '');
const SCRIPTS_PREFIX = `${ROOT_CANON}/scripts/`;
const CLI_PATH_TO_NAME = new Map();
for (const name of CLI_NAMES) {
  CLI_PATH_TO_NAME.set(`${ROOT_CANON}/src/${name}-cli/index.js`, name);
  CLI_PATH_TO_NAME.set(`${ROOT_CANON}/dist/${name}/index.js`, name);
  CLI_PATH_TO_NAME.set(`${ROOT_CANON}/bin/${name}`, name);
}

const SHELL_CLI_RE = /(?:src\/(fnet|fnode|frun|fbin|fservice)-cli\/index\.js|dist\/(fnet|fnode|frun|fbin|fservice)\/index\.js|bin\/(fnet|fnode|frun|fbin|fservice)(?:\b|$))/;

function toRepoRel(p) {
  const c = norm(canon(p.replace(/^file:\/\//, '')));
  return c.startsWith(`${ROOT_CANON}/`) ? c.slice(ROOT_CANON.length + 1) : norm(p);
}

function matchRepoCli(arg) {
  if (typeof arg !== 'string' || !arg) return null;
  if (arg.startsWith('-')) return null;
  return CLI_PATH_TO_NAME.get(norm(canon(arg))) || null;
}

function matchRepoScript(arg) {
  if (typeof arg !== 'string' || !arg || arg.startsWith('-')) return null;
  const c = norm(canon(arg));
  return c.startsWith(SCRIPTS_PREFIX) ? c.slice(ROOT_CANON.length + 1) : null;
}

function isRuntimeBinary(file) {
  if (typeof file !== 'string' || !file) return false;
  if (file === process.execPath) return true;
  const base = path.basename(file).toLowerCase();
  return base === 'bun' || base === 'bun.exe' || base === 'node' || base === 'node.exe';
}

function isShellBinary(file) {
  if (typeof file !== 'string' || !file) return false;
  const base = path.basename(file).toLowerCase();
  return base === 'sh' || base === 'bash' || base === 'zsh' || base === 'dash';
}

function callerTestFile() {
  const stack = String(new Error().stack || '').split('\n');
  for (const line of stack) {
    const m = line.match(/([^\s(]+\.test\.(?:js|ts|mjs|cjs))/);
    if (m) return toRepoRel(m[1]);
  }
  return '<unknown>';
}

if (BIN_DIR) {
  const loadedFiles = new Set();
  const switchedByFile = new Map();
  const totalByCli = {};
  const skippedFlags = [];
  const shellCandidates = [];
  const nestedScripts = [];

  Bun.plugin({
    name: 'fnet-swap-cli-track',
    setup(build) {
      build.onLoad({ filter: /\.test\.(?:js|ts|mjs|cjs)$/ }, (args) => {
        loadedFiles.add(toRepoRel(args.path));
        return undefined;
      });
    },
  });

  const bumpSwitched = (name) => {
    const file = callerTestFile();
    let entry = switchedByFile.get(file);
    if (!entry) {
      entry = { count: 0, clis: {} };
      switchedByFile.set(file, entry);
    }
    entry.count++;
    entry.clis[name] = (entry.clis[name] || 0) + 1;
    totalByCli[name] = (totalByCli[name] || 0) + 1;
  };

  const checkShellString = (cmd, source) => {
    if (typeof cmd === 'string' && SHELL_CLI_RE.test(norm(cmd))) {
      shellCandidates.push({ testFile: callerTestFile(), source, command: cmd.slice(0, 160) });
    }
  };

  const checkNestedScript = (file, args) => {
    if (!isRuntimeBinary(file) && !isShellBinary(file)) return;
    for (const a of args) {
      const s = matchRepoScript(a);
      if (s) {
        nestedScripts.push({ testFile: callerTestFile(), script: s });
        break;
      }
    }
  };

  const rewriteInvocation = (file, args, options) => {
    const argList = Array.isArray(args) ? args : [];
    if (options && typeof options === 'object' && options.shell) {
      checkShellString([file, ...argList].join(' '), 'shell-option');
      return { file, args: argList, switched: false };
    }
    // Case 1: direct execution of repo's bin/<cli>
    const directName = matchRepoCli(file);
    if (directName) {
      bumpSwitched(directName);
      return { file: resolveCliBinary(directName), args: argList, switched: true };
    }
    // Case 2: bun/node <entry> ...
    if (isRuntimeBinary(file) && argList.length > 0) {
      const first = argList[0];
      if (typeof first === 'string' && first.startsWith('-')) {
        for (let i = 1; i < argList.length; i++) {
          const laterName = matchRepoCli(argList[i]);
          if (laterName) {
            skippedFlags.push({ testFile: callerTestFile(), flag: first, cli: laterName });
            break;
          }
        }
        checkNestedScript(file, argList);
        return { file, args: argList, switched: false };
      }
      const cliName = matchRepoCli(first);
      if (cliName) {
        bumpSwitched(cliName);
        return { file: resolveCliBinary(cliName), args: argList.slice(1), switched: true };
      }
    }
    checkNestedScript(file, argList);
    return { file, args: argList, switched: false };
  };

  const origCp = { ...realCp };
  const origSpawn = realCp.spawn;
  const origSpawnSync = realCp.spawnSync;
  const origExecFile = realCp.execFile;
  const origExecFileSync = realCp.execFileSync;
  const origExec = realCp.exec;
  const origExecSync = realCp.execSync;

  const wrappedSpawn = function spawn(command, argsOrOptions, ...rest) {
    if (Array.isArray(argsOrOptions)) {
      const r = rewriteInvocation(command, argsOrOptions, rest[0]);
      return origSpawn(r.file, r.args, ...rest);
    }
    const r = rewriteInvocation(command, [], argsOrOptions);
    return argsOrOptions === undefined
      ? origSpawn(r.file)
      : origSpawn(r.file, argsOrOptions, ...rest);
  };

  const wrappedSpawnSync = function spawnSync(command, argsOrOptions, ...rest) {
    if (Array.isArray(argsOrOptions)) {
      const r = rewriteInvocation(command, argsOrOptions, rest[0]);
      return origSpawnSync(r.file, r.args, ...rest);
    }
    const r = rewriteInvocation(command, [], argsOrOptions);
    return argsOrOptions === undefined
      ? origSpawnSync(r.file)
      : origSpawnSync(r.file, argsOrOptions, ...rest);
  };

  const wrappedExecFile = function execFile(file, argsOrOptions, ...rest) {
    if (Array.isArray(argsOrOptions)) {
      const opts = rest[0] && typeof rest[0] === 'object' ? rest[0] : undefined;
      const r = rewriteInvocation(file, argsOrOptions, opts);
      return origExecFile(r.file, r.args, ...rest);
    }
    const opts = argsOrOptions && typeof argsOrOptions === 'object' ? argsOrOptions : undefined;
    const r = rewriteInvocation(file, [], opts);
    return argsOrOptions === undefined
      ? origExecFile(r.file)
      : origExecFile(r.file, argsOrOptions, ...rest);
  };

  const wrappedExecFileSync = function execFileSync(file, argsOrOptions, ...rest) {
    if (Array.isArray(argsOrOptions)) {
      const opts = rest[0] && typeof rest[0] === 'object' ? rest[0] : undefined;
      const r = rewriteInvocation(file, argsOrOptions, opts);
      return origExecFileSync(r.file, r.args, ...rest);
    }
    const opts = argsOrOptions && typeof argsOrOptions === 'object' ? argsOrOptions : undefined;
    const r = rewriteInvocation(file, [], opts);
    return argsOrOptions === undefined
      ? origExecFileSync(r.file)
      : origExecFileSync(r.file, argsOrOptions, ...rest);
  };

  const wrappedExec = function exec(command, ...rest) {
    checkShellString(command, 'exec');
    return origExec(command, ...rest);
  };

  const wrappedExecSync = function execSync(command, ...rest) {
    checkShellString(command, 'execSync');
    return origExecSync(command, ...rest);
  };

  const patched = {
    ...origCp,
    spawn: wrappedSpawn,
    spawnSync: wrappedSpawnSync,
    execFile: wrappedExecFile,
    execFileSync: wrappedExecFileSync,
    exec: wrappedExec,
    execSync: wrappedExecSync,
  };
  patched.default = patched;

  mock.module('node:child_process', () => patched);
  mock.module('child_process', () => patched);

  const origBunSpawn = Bun.spawn.bind(Bun);
  const origBunSpawnSync = Bun.spawnSync.bind(Bun);

  Bun.spawn = function bunSpawn(cmdOrOpts, opts) {
    if (Array.isArray(cmdOrOpts) && cmdOrOpts.length > 0) {
      const r = rewriteInvocation(cmdOrOpts[0], cmdOrOpts.slice(1), opts);
      return origBunSpawn([r.file, ...r.args], opts);
    }
    if (cmdOrOpts && typeof cmdOrOpts === 'object' && Array.isArray(cmdOrOpts.cmd) && cmdOrOpts.cmd.length > 0) {
      const r = rewriteInvocation(cmdOrOpts.cmd[0], cmdOrOpts.cmd.slice(1), cmdOrOpts);
      return origBunSpawn({ ...cmdOrOpts, cmd: [r.file, ...r.args] }, opts);
    }
    return origBunSpawn(cmdOrOpts, opts);
  };

  Bun.spawnSync = function bunSpawnSync(cmdOrOpts, opts) {
    if (Array.isArray(cmdOrOpts) && cmdOrOpts.length > 0) {
      const r = rewriteInvocation(cmdOrOpts[0], cmdOrOpts.slice(1), opts);
      return origBunSpawnSync([r.file, ...r.args], opts);
    }
    if (cmdOrOpts && typeof cmdOrOpts === 'object' && Array.isArray(cmdOrOpts.cmd) && cmdOrOpts.cmd.length > 0) {
      const r = rewriteInvocation(cmdOrOpts.cmd[0], cmdOrOpts.cmd.slice(1), cmdOrOpts);
      return origBunSpawnSync({ ...cmdOrOpts, cmd: [r.file, ...r.args] }, opts);
    }
    return origBunSpawnSync(cmdOrOpts, opts);
  };

  afterAll(() => {
    const files = {};
    let totalSwitched = 0;
    for (const [f, info] of [...switchedByFile.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      files[f] = info;
      totalSwitched += info.count;
    }
    const allLoaded = [...loadedFiles].sort();
    const filesWithZeroSwitches = allLoaded.filter((f) => !switchedByFile.has(f));
    const payload = {
      binDir: BIN_DIR,
      loadedCount: allLoaded.length,
      totalSwitched,
      totalByCli,
      filesSwitched: Object.keys(files).length,
      filesWithZeroSwitchesCount: filesWithZeroSwitches.length,
      filesWithZeroSwitches,
      files,
      skippedFlags,
      shellCandidates,
      nestedScripts,
      note: 'Programs started by a started program are outside preload scope.',
    };
    if (REPORT_FILE) {
      try {
        fs.writeFileSync(REPORT_FILE, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      } catch {
        // ignore report write failure
      }
    }
    console.log(
      `[swap-cli] loaded=${allLoaded.length} filesSwitched=${payload.filesSwitched} zeroSwitch=${filesWithZeroSwitches.length} totalSwitched=${totalSwitched} byCli=${JSON.stringify(totalByCli)} skippedFlags=${skippedFlags.length} shellCandidates=${shellCandidates.length} nestedScripts=${nestedScripts.length}`
    );
    if (skippedFlags.length > 0) {
      console.log(`[swap-cli] skippedFlags: ${JSON.stringify(skippedFlags)}`);
    }
    if (shellCandidates.length > 0) {
      console.log(`[swap-cli] shellCandidates: ${JSON.stringify(shellCandidates)}`);
    }
    if (nestedScripts.length > 0) {
      console.log(`[swap-cli] nestedScripts: ${JSON.stringify(nestedScripts)}`);
    }
    console.log(`[swap-cli] zeroSwitchFiles (${filesWithZeroSwitches.length}): ${filesWithZeroSwitches.join(', ')}`);
    console.log(`[swap-cli] note: ${payload.note}`);
  });
}
