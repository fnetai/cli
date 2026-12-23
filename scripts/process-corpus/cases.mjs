/**
 * Declarative process-tree lifecycle test corpus (fnetai/cli#515).
 *
 * Every case specifies:
 *   - id, rule, kind, modes, oses, repeats
 *   - projectKind: 'flow' | 'node' | 'frun' | 'fnode-cli' | 'fnet-cli' | 'meta' | 'unit' | 'play' | 'mcp'
 *   - build({ marker, runtime, dir, ctx }) -> { files, ... }
 *   - action, signalAfterReadyMs, secondSignalAfterMs, sendBytesAfterReady, timeoutMs
 *   - check({ report, leftovers, activeHeartbeats, ctx, marker, mode, runtime }) -> { ok, detail, metrics }
 */
import fs from 'node:fs';
import path from 'node:path';

export const RACE_REPEATS_DEFAULT = 20;

const y = (s) => JSON.stringify(String(s).replace(/\\/g, '/'));
const bunExe = () => process.execPath.replace(/\\/g, '/');

/**
 * Shared JS helper scripts written into a case's temp dir so child processes carry
 * the unique run marker in argv, env (`FNET_CORPUS_MARKER`), AND a 100ms heartbeat file.
 */
export function helperScripts() {
  // Sleeps for durationMs while updating a heartbeat file every 100ms and logging signals.
  const worker = `
import fs from 'node:fs';
const args = process.argv.slice(2);
const role = args[0] || 'worker';
const marker = args[1] || process.env.FNET_CORPUS_MARKER || 'NO_MARKER';
const hbFile = args[2] || '';
const mode = args[3] || 'sleep';
const logFile = args[4] || '';
const readyFile = args[5] || '';
const durationMs = Number(args[6] || 30000);

const log = (msg) => {
  if (logFile) try { fs.appendFileSync(logFile, msg + '\\n'); } catch {}
};
const touch = () => {
  if (hbFile) try { fs.writeFileSync(hbFile, String(Date.now()) + ' ' + process.pid + '\\n'); } catch {}
};

touch();
const timer = setInterval(touch, 100);
if (readyFile) try { fs.writeFileSync(readyFile, String(process.pid) + '\\n'); } catch {}

if (mode === 'ignore-sigterm') {
  process.on('SIGTERM', () => { log('IGNORED_SIGTERM:' + role); });
} else if (mode === 'graceful-sigterm') {
  process.on('SIGTERM', () => {
    log('GOT_SIGTERM:' + role);
    setTimeout(() => {
      log('CLEAN_EXIT:' + role);
      clearInterval(timer);
      process.exit(0);
    }, 350);
  });
} else if (mode === 'graceful-1s') {
  let handling = false;
  const finish = (sig) => {
    log('GOT_' + sig + ':' + role);
    if (handling) return;
    handling = true;
    setTimeout(() => {
      log('CLEAN_1S_EXIT:' + role);
      clearInterval(timer);
      process.exit(0);
    }, 1000);
  };
  process.on('SIGINT', () => finish('SIGINT'));
  process.on('SIGTERM', () => finish('SIGTERM'));
} else if (mode === 'graceful-sigint') {
  process.on('SIGINT', () => {
    log('GOT_SIGINT:' + role);
    setTimeout(() => {
      log('CLEAN_SIGINT_EXIT:' + role);
      clearInterval(timer);
      process.exit(0);
    }, 350);
  });
} else if (mode === 'trap-long-sigint') {
  process.on('SIGINT', () => {
    log('GOT_SIGINT_LONG:' + role);
    setTimeout(() => {
      log('LONG_EXIT:' + role);
      clearInterval(timer);
      process.exit(0);
    }, 10000);
  });
  process.on('SIGTERM', () => {
    log('GOT_SIGTERM_LONG:' + role);
    setTimeout(() => { clearInterval(timer); process.exit(0); }, 10000);
  });
} else if (mode === 'linger-sigterm') {
  process.on('SIGTERM', () => {
    log('LINGER_SIGTERM:' + role);
    setTimeout(() => { clearInterval(timer); process.exit(0); }, 1500);
  });
}

setTimeout(() => {
  clearInterval(timer);
  log('TIMEOUT_SELF:' + role);
  process.exit(0);
}, durationMs);
`;

  // Waits until a ready file exists (up to timeoutMs) without fragile inline shell quoting.
  const waitFile = `
import fs from 'node:fs';
const [target, timeoutStr] = process.argv.slice(2);
const deadline = Date.now() + Number(timeoutStr || 3000);
while (target && !fs.existsSync(target) && Date.now() < deadline) {
  Bun.sleepSync(15);
}
if (!target || !fs.existsSync(target)) {
  process.stderr.write('waitFile timed out: ' + target + '\\n');
  process.exit(1);
}
`;

  // Attempts to open /dev/tty or set raw mode on stdin, runs stty echo </dev/tty when asked.
  const ttyProbe = `
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const [role, marker, hbFile, logFile, readyFile, readMode] = process.argv.slice(2);
const log = (m) => { if (logFile) try { fs.appendFileSync(logFile, m + '\\n'); } catch {} };
const touch = () => { if (hbFile) try { fs.writeFileSync(hbFile, String(Date.now()) + '\\n'); } catch {} };

let rawOk = false;
let ttyOpen = false;
let sttyOk = false;
let gotByte = '';

try {
  const fd = fs.openSync('/dev/tty', 'r+');
  ttyOpen = true;
  fs.closeSync(fd);
} catch (e) {
  log('TTY_OPEN_ERR:' + e.message);
}

if (readMode === 'devtty-read') {
  // pipeline: intentionally pipes stdin/stdout/stderr while keeping the controlling TTY (/dev/tty).
  if (ttyOpen) {
    const rawSet = spawnSync('sh', ['-c', 'stty raw -echo </dev/tty'], { encoding: 'utf8', timeout: 3000 });
    rawOk = rawSet.status === 0;
    if (!rawOk) log('DEVTTY_RAW_ERR:' + rawSet.status + ':' + (rawSet.stderr || '').trim());
    sttyOk = rawOk;
    if (readyFile) fs.writeFileSync(readyFile, 'ready\\n');
    const reader = spawnSync('sh', ['-c', 'dd bs=1 count=1 </dev/tty 2>/dev/null'], { encoding: 'utf8', timeout: 4000 });
    spawnSync('sh', ['-c', 'stty sane </dev/tty'], { encoding: 'utf8', timeout: 3000 });
    gotByte = reader.stdout || '';
    log('GOT_BYTE:' + JSON.stringify(gotByte));
    log('PROBE:' + JSON.stringify({ role, marker, ttyOpen, rawOk, sttyOk, pid: process.pid }));
    touch();
    process.stdout.write(JSON.stringify({ ttyOpen, rawOk, sttyOk, gotByte }) + '\\n');
    process.exit(rawOk && gotByte === 'k' ? 0 : 1);
  }
  if (readyFile) fs.writeFileSync(readyFile, 'ready\\n');
  log('PROBE:' + JSON.stringify({ role, marker, ttyOpen, rawOk, sttyOk, pid: process.pid }));
  process.exit(1);
}

if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') {
  try {
    process.stdin.setRawMode(true);
    rawOk = true;
    process.stdin.setRawMode(false);
  } catch (e) {
    log('RAW_ERR:' + e.message);
  }
} else {
  log('NOT_A_TTY');
}

const st = spawnSync('sh', ['-c', 'stty echo </dev/tty'], { encoding: 'utf8', timeout: 3000 });
sttyOk = st.status === 0;
if (!sttyOk) log('STTY_ERR:' + st.status + ':' + (st.stderr || '').trim());

log('PROBE:' + JSON.stringify({ role, marker, ttyOpen, rawOk, sttyOk, pid: process.pid }));
touch();

if (readyFile) fs.writeFileSync(readyFile, 'ready\\n');
process.stdout.write(JSON.stringify({ ttyOpen, rawOk, sttyOk }) + '\\n');
`;

  // Spawns detached background children (A & B) and exits immediately (fast-exit orphan!).
  const fastExitSpawner = `
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const [workerPath, marker, hbDir, logFile, readyFile, useSetsid] = process.argv.slice(2);
for (const role of ['orphanA', 'orphanB']) {
  const hb = hbDir + '/' + marker + '.' + role + '.alive';
  const child = spawn(process.execPath, [workerPath, role, marker, hb, 'sleep', logFile, '', '30000'], {
    detached: useSetsid === 'setsid',
    stdio: 'ignore',
    env: { ...process.env, FNET_CORPUS_MARKER: marker },
  });
  child.unref();
}
if (readyFile) fs.writeFileSync(readyFile, 'spawned\\n');
process.exit(0);
`;

  // Deep 3-level process tree (parent -> child -> grandchild), each carrying marker + heartbeat.
  const deepTree = `
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const [workerPath, marker, hbDir, logFile, readyFile, depthStr] = process.argv.slice(2);
const depth = Number(depthStr || 2);
const hb = hbDir + '/' + marker + '.lvl' + depth + '.alive';
const timer = setInterval(() => { try { fs.writeFileSync(hb, String(Date.now()) + '\\n'); } catch {} }, 100);
try { fs.writeFileSync(hb, String(Date.now()) + '\\n'); } catch {}
if (depth > 0) {
  spawn(process.execPath, [import.meta.filename, workerPath, marker, hbDir, logFile, readyFile, String(depth - 1)], {
    stdio: 'ignore',
    env: { ...process.env, FNET_CORPUS_MARKER: marker },
  });
} else {
  if (readyFile) try { fs.writeFileSync(readyFile, 'deep-ready\\n'); } catch {}
}
setTimeout(() => { clearInterval(timer); process.exit(0); }, 30000);
`;

  // Holds stdout/stderr pipe open in a grandchild after the direct child exits immediately.
  const pipeHolder = `
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const [role, marker, hbFile, logFile, fdName] = process.argv.slice(2);
const stdio = fdName === 'stderr' ? ['ignore', 'ignore', 'inherit'] : ['ignore', 'inherit', 'inherit'];
const c = spawn(process.execPath, ['-e', \`
  const fs = require('node:fs');
  const hb = \${JSON.stringify(hbFile)};
  const t = setInterval(() => { try { fs.writeFileSync(hb, String(Date.now()) + ' ' + \${JSON.stringify(marker)}); } catch {} }, 100);
  fs.writeFileSync(hb, String(Date.now()) + ' ' + \${JSON.stringify(marker)});
  setTimeout(() => { clearInterval(t); process.exit(0); }, 25000);
\`, marker], { stdio, env: { ...process.env, FNET_CORPUS_MARKER: marker } });
c.unref();
process.stdout.write('parent-done\\n');
process.exit(0);
`;

  // Tiny bun --hot HTTP server that sets raw mode when TTY is attached and writes heartbeat.
  const hotServer = `
import fs from 'node:fs';
const marker = process.env.FNET_CORPUS_MARKER || 'HOT_NO_MARKER';
const hbFile = process.env.FNET_CORPUS_HB || '';
const readyFile = process.env.FNET_CORPUS_READY || '';
const logFile = process.env.FNET_CORPUS_LOG || '';
const log = (m) => { if (logFile) try { fs.appendFileSync(logFile, m + '\\n'); } catch {} };
if (hbFile) {
  const touch = () => { try { fs.writeFileSync(hbFile, String(Date.now()) + ' ' + process.pid + '\\n'); } catch {} };
  touch();
  setInterval(touch, 100);
}
if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') {
  try {
    process.stdin.setRawMode(true);
    log('HOT_RAW_OK');
    process.stdin.resume();
    process.stdin.on('data', (buf) => {
      if (buf.includes(3)) {
        log('HOT_CTRL_C_BYTE');
        try { process.stdin.setRawMode(false); } catch {}
        process.exit(130);
      }
    });
  } catch (e) { log('HOT_RAW_ERR:' + e.message); }
}
const srv = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('hot-' + marker) });
log('HOT_PORT:' + srv.port);
if (readyFile) fs.writeFileSync(readyFile, String(srv.port) + '\\n');
process.on('SIGINT', () => { log('HOT_SIGINT'); process.exit(130); });
process.on('SIGTERM', () => { log('HOT_SIGTERM'); process.exit(143); });
`;

  // Checks whether a heartbeat file advances over waitMs (used inside flow to prove step-end cleanup).
  const hbCheck = `
import fs from 'node:fs';
const [hbFile, logFile, label, waitMsStr] = process.argv.slice(2);
const waitMs = Number(waitMsStr || 350);
const readHb = () => {
  try {
    const st = fs.statSync(hbFile);
    return fs.readFileSync(hbFile, 'utf8').trim() + '|' + st.mtimeMs;
  } catch {
    return null;
  }
};
const before = readHb();
Bun.sleepSync(waitMs);
const after = readHb();
const alive = Boolean(after && after !== before);
try { fs.appendFileSync(logFile, label + ':' + alive + '\\n'); } catch {}
`;

  return { worker, waitFile, hbCheck, ttyProbe, fastExitSpawner, deepTree, pipeHolder, hotServer };
}

function readLog(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

function defaultCheck(name, { report, leftovers, activeHeartbeats, expectExitCodes, maxElapsedMs, requireClean = true }) {
  const reasons = [];
  if (report.timedOut) reasons.push(`harness timed out after ${report.elapsedMs}ms`);
  if (report.actionError) reasons.push(`actionError: ${report.actionError}`);
  if (expectExitCodes && !expectExitCodes.includes(report.exitCode)) {
    reasons.push(`exitCode=${report.exitCode} (expected ${expectExitCodes.join('|')})`);
  }
  if (maxElapsedMs && report.elapsedMs > maxElapsedMs) {
    reasons.push(`elapsed=${report.elapsedMs}ms > ${maxElapsedMs}ms`);
  }
  if (requireClean && (leftovers.length > 0 || activeHeartbeats.length > 0)) {
    const desc = leftovers.map((p) => `pid=${p.pid}(ppid=${p.ppid},pgid=${p.pgid},${p.stat}):${p.command.slice(0, 70)}`).join('; ');
    const hb = activeHeartbeats.map((h) => h.name).join(',');
    reasons.push(`LEAKED procs=${leftovers.length} hb=${activeHeartbeats.length}${desc ? ` [${desc}]` : ''}${hb ? ` [hb:${hb}]` : ''}`);
  }
  return {
    ok: reasons.length === 0,
    leaked: leftovers.length > 0 || activeHeartbeats.length > 0,
    detail: reasons.length > 0 ? reasons.join(' | ') : `exit=${report.exitCode} ${report.elapsedMs}ms`,
  };
}

export function createCases() {
  return [
    // =====================================================================
    // Negative controls (run FIRST — prove the harness actually catches bugs!)
    // =====================================================================
    {
      id: 'meta-negative-control-leak',
      rule: 'meta',
      kind: 'meta',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'meta',
      action: 'normal',
      expectNegativeControl: true,
      description: 'Leaks a detached worker (setsid) on purpose in no-tty; harness MUST detect it.',
      runMeta({ helpers, marker, tmpDir, hbDir }) {
        return {
          cmd: [bunExe(), helpers.fastExitSpawner, helpers.worker, marker, hbDir, path.join(tmpDir, 'log.txt'), '', 'setsid'],
          timeoutMs: 5000,
        };
      },
      check({ leftovers, activeHeartbeats }) {
        const caught = leftovers.length > 0 || activeHeartbeats.length > 0;
        return {
          ok: caught,
          leaked: false,
          detail: caught
            ? `correctly caught intentional leak (procs=${leftovers.length}, hb=${activeHeartbeats.length})`
            : 'HARNESS BROKEN: failed to detect intentional leaked process!',
        };
      },
    },
    {
      id: 'meta-negative-control-terminal-leak',
      rule: 'meta',
      kind: 'meta',
      modes: ['terminal'],
      oses: ['darwin', 'linux'],
      projectKind: 'meta',
      action: 'normal',
      expectNegativeControl: true,
      description: 'Leaks a non-setsid background worker in terminal mode while bash stays alive; harness MUST detect it.',
      runMeta({ helpers, marker, tmpDir, hbDir }) {
        return {
          cmd: [bunExe(), helpers.fastExitSpawner, helpers.worker, marker, hbDir, path.join(tmpDir, 'log.txt'), '', 'nosetsid'],
          timeoutMs: 5000,
        };
      },
      check({ leftovers, activeHeartbeats }) {
        const caught = leftovers.length > 0 || activeHeartbeats.length > 0;
        return {
          ok: caught,
          leaked: false,
          detail: caught
            ? `correctly caught intentional nosetsid leak in open terminal (procs=${leftovers.length}, hb=${activeHeartbeats.length})`
            : 'HARNESS BROKEN: failed to detect nosetsid leak in terminal mode (synthetic SIGHUP?)!',
        };
      },
    },
    {
      id: 'meta-negative-control-tty-fail',
      rule: 'meta',
      kind: 'meta',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'meta',
      action: 'normal',
      expectNegativeControl: true,
      description: 'Runs tty probe without a TTY; rawOk MUST be false.',
      runMeta({ helpers, marker, tmpDir, hbDir }) {
        return {
          cmd: [bunExe(), helpers.ttyProbe, 'neg', marker, path.join(hbDir, `${marker}.neg.alive`), path.join(tmpDir, 'log.txt'), '', ''],
          timeoutMs: 5000,
        };
      },
      check({ logText }) {
        const notTty = logText.includes('NOT_A_TTY') && logText.includes('"rawOk":false');
        return {
          ok: notTty,
          leaked: false,
          detail: notTty
            ? 'correctly detected missing TTY (rawOk=false)'
            : `HARNESS BROKEN: unexpected tty probe log: ${logText.trim().slice(0, 120)}`,
        };
      },
    },

    // =====================================================================
    // Rule #2: Terminal belongs to the user
    // =====================================================================
    {
      id: 'shell-tty-raw-mode',
      rule: 'R2',
      kind: 'shell',
      modes: ['terminal'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      action: 'normal',
      flows: ({ helpers, marker, hbDir, logFile }) => `main:
  steps:
    - s:
        shell:
          commands:
            - ${y(`${bunExe()} ${helpers.ttyProbe} sh ${marker} ${path.join(hbDir, `${marker}.sh.alive`)} ${logFile}`)}
        result: res
    - done:
        return: ok
`,
      check(ctx) {
        const base = defaultCheck(this.id, { ...ctx, expectExitCodes: [0] });
        const rawOk = ctx.logText.includes('"rawOk":true');
        const sttyOk = ctx.logText.includes('"sttyOk":true');
        if (!rawOk || !sttyOk) {
          return { ok: false, leaked: base.leaked, detail: `rawOk=${rawOk} sttyOk=${sttyOk} | ${base.detail}` };
        }
        return base;
      },
    },
    {
      id: 'fork-tty-raw-mode',
      rule: 'R2',
      kind: 'fork',
      modes: ['terminal'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      action: 'normal',
      flows: ({ helpers, marker, hbDir, logFile, readyFile }) => `main:
  steps:
    - s:
        shell:
          commands:
            - fork:
                - ${y(`${bunExe()} ${helpers.ttyProbe} fk ${marker} ${path.join(hbDir, `${marker}.fk.alive`)} ${logFile} ${readyFile}`)}
            - ${y(`${bunExe()} ${helpers.waitFile} ${readyFile} 3000`)}
        result: res
    - done:
        return: ok
`,
      check(ctx) {
        const base = defaultCheck(this.id, { ...ctx, expectExitCodes: [0], maxElapsedMs: 6000 });
        const rawOk = ctx.logText.includes('"rawOk":true');
        const sttyOk = ctx.logText.includes('"sttyOk":true');
        const ttyOpen = ctx.logText.includes('"ttyOpen":true');
        if (!rawOk || !sttyOk || !ttyOpen) {
          return { ok: false, leaked: base.leaked, detail: `ttyOpen=${ttyOpen} rawOk=${rawOk} sttyOk=${sttyOk} | ${base.detail}` };
        }
        return base;
      },
    },
    {
      id: 'pipeline-tty-raw-mode',
      rule: 'R2',
      kind: 'pipeline',
      modes: ['terminal'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      action: 'normal',
      sendBytesAfterReady: 'k',
      sendBytesAfterMs: 80,
      flows: ({ helpers, marker, hbDir, logFile, readyFile }) => `main:
  steps:
    - p:
        pipeline: ${bunExe()}
        args:
          - ${y(helpers.ttyProbe)}
          - pl
          - ${y(marker)}
          - ${y(path.join(hbDir, `${marker}.pl.alive`))}
          - ${y(logFile)}
          - ${y(readyFile)}
          - devtty-read
        result: res
    - done:
        return: ok
`,
      check(ctx) {
        const base = defaultCheck(this.id, { ...ctx, expectExitCodes: [0], maxElapsedMs: 6000 });
        const rawOk = ctx.logText.includes('"rawOk":true');
        const gotKey = ctx.logText.includes('GOT_BYTE:"k"');
        if (!rawOk || !gotKey) {
          return { ok: false, leaked: base.leaked, detail: `rawOk=${rawOk} gotKey=${gotKey} | ${base.detail}` };
        }
        return base;
      },
    },
    {
      id: 'call-bin-isolated-no-tty',
      rule: 'R2',
      kind: 'call-bin',
      modes: ['terminal'],
      oses: ['darwin', 'linux'],
      projectKind: 'call-bin',
      action: 'normal',
      check(ctx) {
        const base = defaultCheck(this.id, { ...ctx, expectExitCodes: [0] });
        const isolated = ctx.logText.includes('ISOLATED_PGID:true');
        if (!isolated) {
          return { ok: false, leaked: base.leaked, detail: `expected child pgid != flow pgid | log=${ctx.logText.trim()} | ${base.detail}` };
        }
        return base;
      },
    },

    // =====================================================================
    // Rule #1: Tree cleanup & fast-exit orphans (races repeated N=20!)
    // =====================================================================
    {
      id: 'shell-bg-children',
      rule: 'R1',
      kind: 'shell',
      modes: ['terminal', 'no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      isRace: true,
      action: 'normal',
      flows: ({ helpers, marker, hbDir, logFile, readyFile }) => `main:
  steps:
    - s:
        shell:
          commands:
            - ${y(`${bunExe()} ${helpers.fastExitSpawner} ${helpers.worker} ${marker} ${hbDir} ${logFile} ${readyFile} nosetsid`)}
        result: res
    - done:
        return: ok
`,
      check: (ctx) => defaultCheck('shell-bg-children', { ...ctx, expectExitCodes: [0], maxElapsedMs: 6000 }),
    },
    {
      id: 'fork-exited-shell-orphans',
      rule: 'R1',
      kind: 'fork',
      modes: ['terminal', 'no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      isRace: true,
      action: 'normal',
      flows: ({ helpers, marker, hbDir, logFile, readyFile }) => `main:
  steps:
    - s:
        shell:
          commands:
            - fork:
                - ${y(`${bunExe()} ${helpers.fastExitSpawner} ${helpers.worker} ${marker} ${hbDir} ${logFile} ${readyFile} nosetsid`)}
            - ${y(`${bunExe()} ${helpers.waitFile} ${readyFile} 3000`)}
        result: res
    - done:
        return: ok
`,
      check: (ctx) => defaultCheck('fork-exited-shell-orphans', { ...ctx, expectExitCodes: [0], maxElapsedMs: 6000 }),
    },
    {
      id: 'shell-grandchild-setsid',
      rule: 'R1',
      kind: 'shell',
      modes: ['terminal', 'no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      isRace: true,
      action: 'normal',
      description: 'A program that detached itself (setsid) has left the flow on purpose, as a daemon does: it lives on. The harness ends it.',
      flows: ({ helpers, marker, hbDir, logFile, readyFile }) => `main:
  steps:
    - s:
        shell:
          commands:
            - ${y(`${bunExe()} ${helpers.fastExitSpawner} ${helpers.worker} ${marker} ${hbDir} ${logFile} ${readyFile} setsid`)}
        result: res
    - done:
        return: ok
`,
      check(ctx) {
        const base = defaultCheck(this.id, { ...ctx, expectExitCodes: [0], maxElapsedMs: 6000, requireClean: false });
        if (!base.ok) return { ...base, leaked: false };
        const lives = ctx.leftovers.length > 0 || ctx.activeHeartbeats.length > 0;
        return { ok: lives, leaked: false, detail: lives ? `it lives on, as it asked (${base.detail})` : 'a program that detached itself was ended' };
      },
    },
    {
      id: 'shell-steps-timeout',
      rule: 'R1',
      kind: 'shell',
      modes: ['terminal', 'no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      action: 'timeout',
      timeoutMs: 8000,
      flows: ({ helpers, marker, hbDir, logFile, readyFile }) => `main:
  steps:
    - s:
        shell:
          onError: continue
          commands:
            - steps:
                - ${y(`${bunExe()} ${helpers.worker} st ${marker} ${path.join(hbDir, `${marker}.st.alive`)} sleep ${logFile} ${readyFile} 20000`)}
              timeout: 0.4
        result: res
    - after_step:
        shell:
          commands:
            - ${y(`${bunExe()} ${helpers.hbCheck} ${path.join(hbDir, `${marker}.st.alive`)} ${logFile} STEP_END_ALIVE 350`)}
        result: check_res
    - done:
        return: ok
`,
      check(ctx) {
        const base = defaultCheck('shell-steps-timeout', { ...ctx, expectExitCodes: [0], maxElapsedMs: 5500 });
        if (ctx.logText.includes('STEP_END_ALIVE:true')) {
          return {
            ok: false,
            leaked: true,
            detail: `child still alive after shell step ended (step-end leak) | ${base.detail}`,
          };
        }
        return base;
      },
    },
    {
      id: 'shell-exit-stops-fork',
      rule: 'R1',
      kind: 'fork',
      modes: ['terminal', 'no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      action: 'normal',
      flows: ({ helpers, marker, hbDir, logFile, readyFile }) => `main:
  steps:
    - s:
        shell:
          commands:
            - fork:
                - ${y(`${bunExe()} ${helpers.worker} ex ${marker} ${path.join(hbDir, `${marker}.ex.alive`)} sleep ${logFile} ${readyFile} 30000`)}
            - ${y(`${bunExe()} ${helpers.waitFile} ${readyFile} 3000`)}
            - exit: 0
            - ${y(`${bunExe()} -e "require('node:fs').appendFileSync('${logFile}', 'AFTER_EXIT\\n')"`)}
        result: res
    - done:
        return: ok
`,
      check(ctx) {
        const base = defaultCheck(this.id, { ...ctx, expectExitCodes: [0], maxElapsedMs: 5000 });
        if (ctx.logText.includes('AFTER_EXIT')) {
          return { ok: false, leaked: base.leaked, detail: `step ran after exit: 0 | ${base.detail}` };
        }
        return base;
      },
    },
    {
      id: 'pipeline-deep-tree-timeout',
      rule: 'R1',
      kind: 'pipeline',
      modes: ['terminal', 'no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      action: 'timeout',
      timeoutMs: 12000,
      flows: ({ helpers, marker, hbDir, logFile, readyFile }) => `main:
  steps:
    - p:
        pipeline: ${bunExe()}
        args:
          - ${y(helpers.deepTree)}
          - ${y(helpers.worker)}
          - ${y(marker)}
          - ${y(hbDir)}
          - ${y(logFile)}
          - ${y(readyFile)}
          - "2"
        timeout: "400ms"
        onerror: continue
    - done:
        return: ok
`,
      check: (ctx) => defaultCheck('pipeline-deep-tree-timeout', { ...ctx, expectExitCodes: [0], maxElapsedMs: 6000 }),
    },
    {
      id: 'call-bin-deep-tree-timeout',
      rule: 'R1',
      kind: 'call-bin',
      modes: ['terminal', 'no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'call-bin-timeout',
      action: 'timeout',
      timeoutMs: 12000,
      check: (ctx) => defaultCheck('call-bin-deep-tree-timeout', { ...ctx, expectExitCodes: [0], maxElapsedMs: 6000 }),
    },
    {
      id: 'shell-held-pipe',
      rule: 'R3',
      kind: 'shell',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      action: 'sigint',
      signalAfterReadyMs: 300,
      timeoutMs: 12000,
      // A captured command waits until everybody has closed its output, as `$(...)` of a shell does. Told to end
      // meanwhile, the flow ends, and who holds the output with it.
      flows: ({ helpers, marker, hbDir, logFile, readyFile }) => `main:
  steps:
    - s:
        shell:
          commands:
            - ${y(`capture::out::${bunExe()} ${helpers.worker} hp ${marker} ${path.join(hbDir, `${marker}.hp.alive`)} sleep ${logFile} ${readyFile} 20000 & true`)}
        result: res
    - done:
        return: ok
`,
      check: (ctx) => defaultCheck('shell-held-pipe', { ...ctx, expectExitCodes: [130], maxElapsedMs: 8000 }),
    },
    {
      id: 'call-bin-held-stderr',
      rule: 'R3',
      kind: 'call-bin',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'call-bin-stderr',
      action: 'normal',
      timeoutMs: 8000,
      check: (ctx) => defaultCheck('call-bin-held-stderr', { ...ctx, expectExitCodes: [0], maxElapsedMs: 4000 }),
    },

    // =====================================================================
    // Rules #3 & #4: Orderly end, Ctrl+C, second signal, hangup, SIGKILL
    // =====================================================================
    {
      id: 'shell-sigterm-graceful',
      rule: 'R3',
      kind: 'shell',
      modes: ['no-tty', 'terminal'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      action: 'sigterm',
      signalAfterReadyMs: 120,
      timeoutMs: 10000,
      flows: ({ helpers, marker, hbDir, logFile, readyFile }) => `main:
  steps:
    - s:
        shell:
          commands:
            - ${y(`${bunExe()} ${helpers.worker} sigt ${marker} ${path.join(hbDir, `${marker}.sigt.alive`)} graceful-sigterm ${logFile} ${readyFile} 30000`)}
        result: res
    - after:
        assign:
          - hit: ${y(`${bunExe()}`)}
`,
      check(ctx) {
        const base = defaultCheck(this.id, { ...ctx, expectExitCodes: [143], maxElapsedMs: 5000 });
        const clean = ctx.logText.includes('CLEAN_EXIT:sigt');
        if (!clean) {
          return { ok: false, leaked: base.leaked, detail: `missing CLEAN_EXIT:sigt | ${base.detail}` };
        }
        return base;
      },
    },
    {
      id: 'shell-sigterm-ignored',
      rule: 'R3',
      kind: 'shell',
      modes: ['no-tty', 'terminal'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      action: 'sigterm',
      signalAfterReadyMs: 120,
      timeoutMs: 12000,
      flows: ({ helpers, marker, hbDir, logFile, readyFile }) => `main:
  steps:
    - s:
        shell:
          commands:
            - ${y(`${bunExe()} ${helpers.worker} ign ${marker} ${path.join(hbDir, `${marker}.ign.alive`)} ignore-sigterm ${logFile} ${readyFile} 30000`)}
        result: res
    - done:
        return: ok
`,
      check(ctx) {
        const afterSigterm = ctx.report.signalSentAtMs != null
          ? Math.round(ctx.report.elapsedMs - ctx.report.signalSentAtMs)
          : Math.round(ctx.report.elapsedMs);
        const base = defaultCheck('shell-sigterm-ignored', { ...ctx, expectExitCodes: [143], maxElapsedMs: 10000 });
        return { ...base, detail: `afterSigterm=${afterSigterm}ms | ${base.detail}` };
      },
    },
    {
      id: 'pipeline-sigterm-ignored',
      rule: 'R3',
      kind: 'pipeline',
      modes: ['no-tty', 'terminal'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      action: 'sigterm',
      signalAfterReadyMs: 120,
      timeoutMs: 12000,
      flows: ({ helpers, marker, hbDir, logFile, readyFile }) => `main:
  steps:
    - p:
        pipeline: ${bunExe()}
        args:
          - ${y(helpers.worker)}
          - plign
          - ${y(marker)}
          - ${y(path.join(hbDir, `${marker}.plign.alive`))}
          - ignore-sigterm
          - ${y(logFile)}
          - ${y(readyFile)}
          - "30000"
    - done:
        return: ok
`,
      check(ctx) {
        const afterSigterm = ctx.report.signalSentAtMs != null
          ? Math.round(ctx.report.elapsedMs - ctx.report.signalSentAtMs)
          : Math.round(ctx.report.elapsedMs);
        const base = defaultCheck('pipeline-sigterm-ignored', { ...ctx, expectExitCodes: [143], maxElapsedMs: 10000 });
        return { ...base, detail: `afterSigterm=${afterSigterm}ms | ${base.detail}` };
      },
    },
    {
      id: 'call-bin-sigterm-ignored',
      rule: 'R3',
      kind: 'call-bin',
      modes: ['no-tty', 'terminal'],
      oses: ['darwin', 'linux'],
      projectKind: 'call-bin-sigterm-ignored',
      action: 'sigterm',
      signalAfterReadyMs: 120,
      timeoutMs: 12000,
      check(ctx) {
        const afterSigterm = ctx.report.signalSentAtMs != null
          ? Math.round(ctx.report.elapsedMs - ctx.report.signalSentAtMs)
          : Math.round(ctx.report.elapsedMs);
        const base = defaultCheck('call-bin-sigterm-ignored', { ...ctx, expectExitCodes: [143], maxElapsedMs: 10000 });
        return { ...base, detail: `afterSigterm=${afterSigterm}ms | ${base.detail}` };
      },
    },
    {
      id: 'ctrl-c-grace-and-exit-130',
      rule: 'R3',
      kind: 'shell',
      modes: ['terminal'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      action: 'sigint',
      signalAfterReadyMs: 150,
      timeoutMs: 10000,
      flows: ({ helpers, marker, hbDir, logFile, readyFile }) => `main:
  steps:
    - guarded:
        try:
          steps:
            - s:
                shell:
                  commands:
                    - ${y(`${bunExe()} ${helpers.worker} cc ${marker} ${path.join(hbDir, `${marker}.cc.alive`)} graceful-sigint ${logFile} ${readyFile} 30000`)}
                result: res
        except:
          steps:
            - mark:
                shell:
                  commands:
                    - ${y(`${bunExe()} -e "require('node:fs').appendFileSync('${logFile}', 'EXCEPT_RAN\\n')"`)}
    - after:
        shell:
          commands:
            - ${y(`${bunExe()} -e "require('node:fs').appendFileSync('${logFile}', 'NEXT_STEP_RAN\\n')"`)}
`,
      check(ctx) {
        const base = defaultCheck(this.id, { ...ctx, expectExitCodes: [130], maxElapsedMs: 6000 });
        const issues = [];
        if (!ctx.logText.includes('CLEAN_SIGINT_EXIT:cc')) issues.push('child did not get SIGINT grace');
        if (ctx.logText.includes('EXCEPT_RAN')) issues.push('except: ran after SIGINT');
        if (ctx.logText.includes('NEXT_STEP_RAN')) issues.push('next step ran after SIGINT');
        if (issues.length > 0) return { ok: false, leaked: base.leaked, detail: `${issues.join(', ')} | ${base.detail}` };
        return base;
      },
    },
    {
      id: 'second-signal-skips-grace',
      rule: 'R3',
      kind: 'shell',
      modes: ['terminal', 'no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      action: 'second-sigint',
      signalAfterReadyMs: 120,
      secondSignalAfterMs: 700, // sooner than 500 ms it is still the first one (#515, contract)
      timeoutMs: 12000,
      flows: ({ helpers, marker, hbDir, logFile, readyFile }) => `main:
  steps:
    - s:
        shell:
          commands:
            - ${y(`${bunExe()} ${helpers.worker} sig2 ${marker} ${path.join(hbDir, `${marker}.sig2.alive`)} trap-long-sigint ${logFile} ${readyFile} 30000`)}
        result: res
    - done:
        return: ok
`,
      check(ctx) {
        const afterFirst = ctx.report.signalSentAtMs != null ? ctx.report.elapsedMs - ctx.report.signalSentAtMs : ctx.report.elapsedMs;
        const base = defaultCheck(this.id, { ...ctx, expectExitCodes: [130] });
        if (afterFirst > 1500) {
          return { ok: false, leaked: base.leaked, detail: `did not skip grace (took ${Math.round(afterFirst)}ms after 1st signal) | ${base.detail}` };
        }
        return base;
      },
    },
    {
      id: 'pty-hangup-sighup',
      rule: 'R4',
      kind: 'fork',
      modes: ['pty-hangup'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      action: 'sighup',
      signalAfterReadyMs: 150,
      timeoutMs: 8000,
      flows: ({ helpers, marker, hbDir, logFile, readyFile }) => `main:
  steps:
    - s:
        shell:
          commands:
            - fork:
                - ${y(`${bunExe()} ${helpers.worker} hupfk ${marker} ${path.join(hbDir, `${marker}.hupfk.alive`)} sleep ${logFile} ${readyFile} 30000`)}
            - ${y(`${bunExe()} ${helpers.worker} hupfg ${marker} ${path.join(hbDir, `${marker}.hupfg.alive`)} sleep ${logFile} '' 30000`)}
        result: res
    - done:
        return: ok
`,
      check: (ctx) => defaultCheck('pty-hangup-sighup', { ...ctx, expectExitCodes: [0, 129, 143, 130], maxElapsedMs: 6000 }),
    },
    {
      id: 'sigkill-flow-limit',
      rule: 'R1',
      kind: 'shell',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      action: 'sigkill',
      signalAfterReadyMs: 150,
      timeoutMs: 6000,
      osLimitOn: (platform) => platform === 'win32'
        ? null
        : `${platform}: SIGKILL cannot run handlers inside the killed flow (no cgroup/Job Object wrapper)`,
      flows: ({ helpers, marker, hbDir, logFile, readyFile }) => `main:
  steps:
    - s:
        shell:
          commands:
            - ${y(`${bunExe()} ${helpers.worker} sk ${marker} ${path.join(hbDir, `${marker}.sk.alive`)} sleep ${logFile} ${readyFile} 30000`)}
        result: res
`,
      check: (ctx) => defaultCheck('sigkill-flow-limit', { ...ctx, expectExitCodes: [137] }),
    },
    {
      id: 'sigkill-group-shell-plain',
      rule: 'R1',
      kind: 'shell',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      action: 'sigkill-group',
      signalAfterReadyMs: 150,
      timeoutMs: 6000,
      flows: ({ helpers, marker, hbDir, logFile, readyFile }) => `main:
  steps:
    - s:
        shell:
          commands:
            - ${y(`${bunExe()} ${helpers.worker} skgsh ${marker} ${path.join(hbDir, `${marker}.skgsh.alive`)} sleep ${logFile} ${readyFile} 30000`)}
        result: res
`,
      check: (ctx) => defaultCheck('sigkill-group-shell-plain', { ...ctx, expectExitCodes: [137] }),
    },
    {
      id: 'sigkill-group-pipeline-isolated',
      rule: 'R1',
      kind: 'pipeline',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      action: 'sigkill-group',
      signalAfterReadyMs: 150,
      timeoutMs: 6000,
      osLimitOn: () => "isolated child has its own process group; SIGKILL to the flow's group cannot reach it",
      flows: ({ helpers, marker, hbDir, logFile, readyFile }) => `main:
  steps:
    - p:
        pipeline: ${bunExe()}
        isolate: true
        args:
          - ${y(helpers.worker)}
          - skgiso
          - ${y(marker)}
          - ${y(path.join(hbDir, `${marker}.skgiso.alive`))}
          - sleep
          - ${y(logFile)}
          - ${y(readyFile)}
          - "30000"
`,
      check: (ctx) => defaultCheck('sigkill-group-pipeline-isolated', { ...ctx, expectExitCodes: [137] }),
    },
    {
      id: 'sigkill-group-call-bin',
      rule: 'R1',
      kind: 'call-bin',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'call-bin-sigkill-group',
      action: 'sigkill-group',
      signalAfterReadyMs: 150,
      timeoutMs: 6000,
      osLimitOn: () => "call: bin: callee runs in its own process group; SIGKILL to the flow's group cannot reach it",
      check: (ctx) => defaultCheck('sigkill-group-call-bin', { ...ctx, expectExitCodes: [137] }),
    },

    // =====================================================================
    // Rule #6: Branches are apart
    // =====================================================================
    {
      id: 'parallel-branch-no-cross-wait',
      rule: 'R6',
      kind: 'parallel',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      cmdArgs: ['--stdout-format', 'json'],
      action: 'normal',
      timeoutMs: 10000,
      flows: ({ helpers, marker, hbDir, logFile }) => `main:
  steps:
    - p:
        parallel:
          - linger:
              shell:
                onError: continue
                commands:
                  - steps:
                      - ${y(`${bunExe()} ${helpers.worker} lg ${marker} ${path.join(hbDir, `${marker}.lg.alive`)} linger-sigterm ${logFile} '' 10000`)}
                    timeout: 0.2
              result: linger_res
          - quick:
              steps:
                - pause:
                    assign:
                      - _w: true
                    sleep: 350
                - m0:
                    shell:
                      commands:
                        - ${y(`capture::t0::${bunExe()} -e "process.stdout.write(String(Date.now()))"`)}
                    result: m0_res
                - qstep:
                    shell:
                      commands:
                        - fork:
                            - ${y(`${bunExe()} ${helpers.worker} qfk ${marker} ${path.join(hbDir, `${marker}.qfk.alive`)} sleep ${logFile} '' 10000`)}
                        - ${y(`capture::q::${bunExe()} -e "process.stdout.write('quick-ok')"`)}
                    result: q_res
                - m1:
                    shell:
                      commands:
                        - ${y(`capture::t1::${bunExe()} -e "process.stdout.write(String(Date.now()))"`)}
                    result: m1_res
        result: p_res
    - done:
        return:
          q: v::q_res.q.items[0].stdout
          t0: v::m0_res.t0.items[0].stdout
          t1: v::m1_res.t1.items[0].stdout
`,
      check(ctx) {
        const base = defaultCheck(this.id, { ...ctx, expectExitCodes: [0], maxElapsedMs: 6000 });
        try {
          const out = ctx.report.output;
          const start = out.indexOf('{');
          const end = out.lastIndexOf('}');
          const parsed = JSON.parse(start >= 0 && end > start ? out.slice(start, end + 1) : out.trim());
          const delta = Number(parsed.t1) - Number(parsed.t0);
          if (parsed.q !== 'quick-ok' || delta >= 900) {
            return { ok: false, leaked: base.leaked, detail: `branch wait delta=${delta}ms (expected <900ms) | ${base.detail}` };
          }
        } catch (e) {
          return { ok: false, leaked: base.leaked, detail: `bad json output (${e.message}) | ${base.detail}` };
        }
        return base;
      },
    },
    {
      id: 'parallel-branch-no-cross-kill',
      rule: 'R6',
      kind: 'parallel',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      isRace: true,
      action: 'normal',
      timeoutMs: 10000,
      flows: ({ helpers, marker, hbDir, logFile }) => `main:
  steps:
    - p:
        parallel:
          - a:
              shell:
                onError: continue
                commands:
                  - timeout: 0.5
                    steps:
                      - ${y(`${bunExe()} ${helpers.fastExitSpawner} ${helpers.worker} ${marker} ${hbDir} ${logFile} '' nosetsid`)}
                      - ${y(`${bunExe()} ${helpers.worker} a_sl ${marker} ${path.join(hbDir, `${marker}.a_sl.alive`)} sleep ${logFile} '' 10000`)}
              result: a_res
          - b:
              steps:
                - live:
                    shell:
                      commands:
                        - ${y(`${bunExe()} ${helpers.worker} b_live ${marker} ${path.join(hbDir, `${marker}.b_live.alive`)} sleep ${logFile} '' 700`)}
                        - ${y(`${bunExe()} -e "require('node:fs').appendFileSync('${logFile}', 'B_FINISHED_OK\\n')"`)}
                    result: b_res
        result: p_res
    - done:
        return: ok
`,
      check(ctx) {
        const base = defaultCheck(this.id, { ...ctx, expectExitCodes: [0], maxElapsedMs: 6000 });
        const bOk = ctx.logText.includes('B_FINISHED_OK');
        const causes = new Set();
        for (const h of ctx.activeHeartbeats || []) {
          if (h.name.includes('.orphanA.') || h.name.includes('.orphanB.')) causes.add('exited-shell-orphan');
          else if (h.name.includes('.a_sl.')) causes.add('timed-out-command');
          else if (h.name.includes('.b_live.')) causes.add('sibling-b');
        }
        const tag = `siblingB=${bOk ? 'ok' : 'KILLED'}; leakCause=${causes.size > 0 ? [...causes].join('+') : 'none'}`;
        if (!bOk || !base.ok) {
          return {
            ok: false,
            leaked: base.leaked,
            detail: `[${tag}]${!bOk ? ' sibling branch B was killed/interrupted |' : ''} ${base.detail}`,
          };
        }
        return { ...base, detail: `[${tag}] ${base.detail}` };
      },
    },

    // =====================================================================
    // Extra entry points: MCP stdio, fnet play, and real user doors
    // =====================================================================
    {
      id: 'mcp-server-sigterm',
      rule: 'R1',
      kind: 'mcp',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'mcp',
      action: 'sigterm',
      signalAfterReadyMs: 250,
      timeoutMs: 12000,
      check: (ctx) => defaultCheck('mcp-server-sigterm', { ...ctx, expectExitCodes: [143], maxElapsedMs: 8000 }),
    },
    {
      id: 'fnet-play-cleanup',
      rule: 'R1',
      kind: 'play',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'play',
      action: 'normal',
      timeoutMs: 25000,
      check: (ctx) => defaultCheck('fnet-play-cleanup', { ...ctx, expectExitCodes: [0], maxElapsedMs: 20000 }),
    },
    {
      id: 'door-frun-dev-raw-ctrlc',
      rule: 'R2',
      kind: 'frun',
      modes: ['terminal'],
      oses: ['darwin', 'linux'],
      projectKind: 'frun-raw',
      action: 'sigint',
      signalAfterReadyMs: 200,
      timeoutMs: 10000,
      check(ctx) {
        const base = defaultCheck(this.id, { ...ctx, expectExitCodes: [0, 130, 143], maxElapsedMs: 7000 });
        if (!ctx.logText.includes('HOT_RAW_OK')) {
          return { ok: false, leaked: base.leaked, detail: `dev server could not set raw mode | ${base.detail}` };
        }
        return base;
      },
    },
    {
      id: 'door-frun-dev-raw-sighup',
      rule: 'R4',
      kind: 'frun',
      modes: ['pty-hangup'],
      oses: ['darwin', 'linux'],
      projectKind: 'frun-raw',
      action: 'sighup',
      signalAfterReadyMs: 200,
      timeoutMs: 10000,
      check(ctx) {
        const base = defaultCheck(this.id, { ...ctx, expectExitCodes: [0, 129, 130, 143], maxElapsedMs: 7000 });
        if (!ctx.logText.includes('HOT_RAW_OK')) {
          return { ok: false, leaked: base.leaked, detail: `dev server could not set raw mode | ${base.detail}` };
        }
        return base;
      },
    },
    {
      id: 'door-frun-parallel-fork',
      rule: 'R1',
      kind: 'frun',
      modes: ['terminal', 'no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'frun-parallel',
      action: 'sigint',
      signalAfterReadyMs: 200,
      timeoutMs: 10000,
      check: (ctx) => defaultCheck('door-frun-parallel-fork', { ...ctx, expectExitCodes: [0, 130, 143], maxElapsedMs: 7000 }),
    },
    {
      id: 'door-fnet-cli-ctrlc',
      rule: 'R3',
      kind: 'fnet-cli',
      modes: ['terminal'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      runViaFnetCli: true,
      action: 'sigint',
      signalAfterReadyMs: 200,
      timeoutMs: 12000,
      flows: ({ helpers, marker, hbDir, logFile, readyFile }) => `main:
  steps:
    - s:
        shell:
          commands:
            - ${y(`${bunExe()} ${helpers.worker} fnetcli ${marker} ${path.join(hbDir, `${marker}.fnetcli.alive`)} graceful-sigint ${logFile} ${readyFile} 30000`)}
        result: res
`,
      check: (ctx) => defaultCheck('door-fnet-cli-ctrlc', { ...ctx, expectExitCodes: [130], maxElapsedMs: 7000 }),
    },
    {
      id: 'door-fnode-cli-ctrlc',
      rule: 'R3',
      kind: 'fnode-cli',
      modes: ['terminal'],
      oses: ['darwin', 'linux'],
      projectKind: 'fnode-cli',
      action: 'sigint',
      signalAfterReadyMs: 200,
      timeoutMs: 12000,
      check: (ctx) => defaultCheck('door-fnode-cli-ctrlc', { ...ctx, expectExitCodes: [130, 143], maxElapsedMs: 7000 }),
    },
    {
      id: 'door-bun-hot-dev-server',
      rule: 'R2',
      kind: 'frun',
      modes: ['terminal'],
      oses: ['darwin', 'linux'],
      projectKind: 'frun-hot',
      action: 'sigint',
      signalAfterReadyMs: 250,
      timeoutMs: 12000,
      check(ctx) {
        const base = defaultCheck(this.id, { ...ctx, expectExitCodes: [0, 130, 143], maxElapsedMs: 7000 });
        if (!ctx.logText.includes('HOT_PORT:')) {
          return { ok: false, leaked: base.leaked, detail: `bun --hot did not start | ${base.detail}` };
        }
        return base;
      },
    },

    {
      id: 'door-frun-fnet-cli-ctrlc',
      rule: 'R3',
      kind: 'frun',
      modes: ['terminal'],
      oses: ['darwin', 'linux'],
      projectKind: 'frun-fnet-cli',
      action: 'sigint',
      signalAfterReadyMs: 200,
      timeoutMs: 12000,
      check(ctx) {
        const base = defaultCheck(this.id, { ...ctx, expectExitCodes: [130, 143], maxElapsedMs: 7000 });
        if (!ctx.logText.includes('CLEAN_1S_EXIT:frunfnet')) {
          return { ok: false, leaked: base.leaked, detail: `inner flow lost 1s clean end on Ctrl+C | ${base.detail}` };
        }
        return base;
      },
    },
    {
      id: 'door-frun-fnet-cli-shell-ctrlc',
      rule: 'R3',
      kind: 'frun',
      modes: ['terminal'],
      oses: ['darwin', 'linux'],
      projectKind: 'frun-fnet-cli',
      step: 'shell',
      action: 'sigint',
      signalAfterReadyMs: 200,
      timeoutMs: 12000,
      check(ctx) {
        const base = defaultCheck(this.id, { ...ctx, expectExitCodes: [130, 143], maxElapsedMs: 7000 });
        if (!ctx.logText.includes('CLEAN_1S_EXIT:frunfnet')) {
          return { ok: false, leaked: base.leaked, detail: `inner flow lost 1s clean end on Ctrl+C | ${base.detail}` };
        }
        return base;
      },
    },
    {
      id: 'nested-shell-flow-ctrlc',
      rule: 'R3',
      kind: 'shell',
      modes: ['terminal'],
      oses: ['darwin', 'linux'],
      projectKind: 'nested-shell-flow',
      action: 'sigint',
      signalAfterReadyMs: 200,
      timeoutMs: 12000,
      check(ctx) {
        const base = defaultCheck(this.id, { ...ctx, expectExitCodes: [130, 143], maxElapsedMs: 7000 });
        if (!ctx.logText.includes('CLEAN_1S_EXIT:nested')) {
          return { ok: false, leaked: base.leaked, detail: `nested shell->flow lost 1s clean end on Ctrl+C | ${base.detail}` };
        }
        return base;
      },
    },
    {
      id: 'nested-pipeline-flow-ctrlc',
      rule: 'R3',
      kind: 'pipeline',
      modes: ['terminal'],
      oses: ['darwin', 'linux'],
      projectKind: 'nested-pipeline-flow',
      action: 'sigint',
      signalAfterReadyMs: 200,
      timeoutMs: 12000,
      check(ctx) {
        const base = defaultCheck(this.id, { ...ctx, expectExitCodes: [130, 143], maxElapsedMs: 7000 });
        if (!ctx.logText.includes('CLEAN_1S_EXIT:nested')) {
          return { ok: false, leaked: base.leaked, detail: `nested pipeline->flow lost 1s clean end on Ctrl+C | ${base.detail}` };
        }
        return base;
      },
    },
    {
      id: 'two-shells-below-ctrlc',
      rule: 'R1',
      kind: 'shell',
      modes: ['terminal'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      action: 'sigint',
      signalAfterReadyMs: 250,
      timeoutMs: 9000,
      // A program of the system hides its mark on macOS, both shells end at once, and what a script puts into the
      // background ignores Ctrl+C: only who has looked while they ran knows whose it is.
      flows: ({ helpers, marker, hbDir, logFile, readyFile }) => `main:
  steps:
    - s:
        shell:
          commands:
            - ${y(`/bin/sh -c '/bin/sleep 47 & echo $! > ${logFile}.sleep; ${bunExe()} ${helpers.worker} two ${marker} ${path.join(hbDir, `${marker}.two.alive`)} sleep ${logFile} ${readyFile} 20000; true'; true`)}
        result: res
`,
      check(ctx) {
        const base = defaultCheck(this.id, { ...ctx, expectExitCodes: [130], maxElapsedMs: 7000 });
        const pid = Number(fs.readFileSync(`${ctx.logFile}.sleep`, 'utf8'));
        let alive = true;
        try { process.kill(pid, 0); process.kill(pid, 'SIGKILL'); } catch { alive = false; }
        return alive ? { ok: false, leaked: true, detail: `the sleep two shells below is left | ${base.detail}` } : base;
      },
    },
    {
      id: 'linux-subreaper-orphan-ctrlc',
      rule: 'R1',
      kind: 'pipeline',
      modes: ['terminal'],
      oses: ['linux'],
      projectKind: 'linux-subreaper-orphan',
      action: 'sigint',
      signalAfterReadyMs: 250,
      timeoutMs: 12000,
      check(ctx) {
        const base = defaultCheck(this.id, { ...ctx, expectExitCodes: [130, 143], maxElapsedMs: 7000 });
        const m = /SUBREAPER_ORPHANS=(\d+)/.exec(ctx.logText);
        const count = m ? Number(m[1]) : 0;
        if (count > 0) {
          return { ok: false, leaked: true, detail: `subreaper adopted ${count} surviving orphan(s) (ppid != 1) | ${base.detail}` };
        }
        return base;
      },
    },
    // =====================================================================
    // Rule #5: Identity check (unit verification in Bun & Rust)
    // =====================================================================
    {
      id: 'identity-mismatch-no-kill',
      rule: 'R5',
      kind: 'unit',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'unit-identity',
      action: 'normal',
    },

    // =====================================================================
    // Design I (fnetai/cli#531) proof cases — G2, G4, G6, G8, G9, mixed versions, --trim
    // Written alongside implementation; run once after maintainer review.
    // =====================================================================
    {
      id: 'root-bare-spawn-normal-exit',
      rule: 'G2',
      kind: 'fnode-cli',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'fnode-cli-bare-exit-unref',
      action: 'normal',
      timeoutMs: 10000,
      check: (ctx) => defaultCheck('root-bare-spawn-normal-exit', { ...ctx, expectExitCodes: [0], maxElapsedMs: 6000 }),
    },
    {
      id: 'root-bare-spawn-process-exit',
      rule: 'G2',
      kind: 'fnode-cli',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'fnode-cli-bare-exit-process-exit',
      action: 'normal',
      timeoutMs: 10000,
      check: (ctx) => defaultCheck('root-bare-spawn-process-exit', { ...ctx, expectExitCodes: [0], maxElapsedMs: 6000 }),
    },
    {
      id: 'root-own-sigterm-handler-preserved',
      rule: 'G2',
      kind: 'fnode-cli',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'fnode-cli-own-sigterm',
      action: 'sigterm',
      signalAfterReadyMs: 120,
      timeoutMs: 10000,
      check(ctx) {
        const base = defaultCheck(this.id, { ...ctx, expectExitCodes: [42], maxElapsedMs: 5000 });
        if (!ctx.logText.includes('OWN_SIGTERM_42')) {
          return { ok: false, leaked: base.leaked, detail: `missing OWN_SIGTERM_42 | ${base.detail}` };
        }
        return base;
      },
    },
    {
      id: 'fnode-sync-rust-cpu-loop-ctrlc',
      rule: 'G2',
      kind: 'fnode-cli',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'fnode-cli-cpu-loop',
      action: 'sigint',
      signalAfterReadyMs: 150,
      timeoutMs: 8000,
      check: (ctx) => defaultCheck('fnode-sync-rust-cpu-loop-ctrlc', { ...ctx, expectExitCodes: [130], maxElapsedMs: 4000 }),
    },
    {
      id: 'shell-timeout-top-level-seconds',
      rule: 'G6',
      kind: 'shell',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      action: 'normal',
      timeoutMs: 12000,
      flows: ({ helpers, marker, hbDir, logFile, readyFile }) => `main:
  steps:
    - s:
        shell:
          timeout: 0.5
          onError: stop
          commands:
            - ${y(`${bunExe()} ${helpers.worker} totop ${marker} ${path.join(hbDir, `${marker}.totop.alive`)} sleep ${logFile} ${readyFile} 25000`)}
        result: res
    - after:
        shell:
          commands:
            - ${y(`echo DONE_STEP_RAN >> ${logFile}`)}
    - done:
        return: ok
`,
      check(ctx) {
        const base = defaultCheck('shell-timeout-top-level-seconds', { ...ctx, expectExitCodes: [124], maxElapsedMs: 6500 });
        if (ctx.report.elapsedMs < 400) {
          return { ok: false, leaked: base.leaked, detail: `exited too fast (${ctx.report.elapsedMs}ms < 400ms) — timeout may not have fired | ${base.detail}` };
        }
        if (!ctx.logText.includes('DONE_STEP_RAN')) {
          return { ok: false, leaked: base.leaked, detail: `following flow step did not run after onError: stop top-level timeout | ${base.detail}` };
        }
        return base;
      },
    },
    {
      id: 'shell-timeout-top-level-continue',
      rule: 'G6',
      kind: 'shell',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      action: 'normal',
      timeoutMs: 12000,
      flows: ({ helpers, marker, hbDir, logFile, readyFile }) => `main:
  steps:
    - s:
        shell:
          timeout: 0.5
          onError: continue
          commands:
            - ${y(`${bunExe()} ${helpers.worker} totopcont ${marker} ${path.join(hbDir, `${marker}.totopcont.alive`)} sleep ${logFile} ${readyFile} 25000`)}
        result: res
    - after:
        shell:
          commands:
            - ${y(`echo DONE_STEP_RAN >> ${logFile}`)}
    - done:
        return: ok
`,
      check(ctx) {
        const base = defaultCheck('shell-timeout-top-level-continue', { ...ctx, expectExitCodes: [0], maxElapsedMs: 6500 });
        if (ctx.report.elapsedMs < 400) {
          return { ok: false, leaked: base.leaked, detail: `exited too fast (${ctx.report.elapsedMs}ms < 400ms) — timeout may not have fired | ${base.detail}` };
        }
        if (!ctx.logText.includes('DONE_STEP_RAN')) {
          return { ok: false, leaked: base.leaked, detail: `following flow step did not run after onError: continue top-level timeout | ${base.detail}` };
        }
        return base;
      },
    },
    {
      id: 'shell-timeout-top-level-throw',
      rule: 'G6',
      kind: 'shell',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      action: 'normal',
      timeoutMs: 12000,
      flows: ({ helpers, marker, hbDir, logFile, readyFile }) => `main:
  steps:
    - s:
        shell:
          timeout: 0.5
          onError: throw
          commands:
            - ${y(`${bunExe()} ${helpers.worker} totopthrow ${marker} ${path.join(hbDir, `${marker}.totopthrow.alive`)} sleep ${logFile} ${readyFile} 25000`)}
        result: res
    - after:
        shell:
          commands:
            - ${y(`echo DONE_STEP_RAN >> ${logFile}`)}
    - done:
        return: ok
`,
      check(ctx) {
        const base = defaultCheck('shell-timeout-top-level-throw', { ...ctx, expectExitCodes: [1], maxElapsedMs: 6500 });
        if (ctx.report.elapsedMs < 400) {
          return { ok: false, leaked: base.leaked, detail: `exited too fast (${ctx.report.elapsedMs}ms < 400ms) — timeout may not have fired | ${base.detail}` };
        }
        if (ctx.logText.includes('DONE_STEP_RAN')) {
          return { ok: false, leaked: base.leaked, detail: `following flow step ran after onError: throw top-level timeout | ${base.detail}` };
        }
        return base;
      },
    },
    {
      id: 'shell-timeout-one-grace-bound',
      rule: 'G6',
      kind: 'shell',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      action: 'normal',
      timeoutMs: 15000,
      flows: ({ helpers, marker, hbDir, logFile, readyFile }) => `main:
  steps:
    - s:
        shell:
          onError: continue
          commands:
            - timeout: 0.4
              steps:
                - ${y(`${bunExe()} ${helpers.worker} og1 ${marker} ${path.join(hbDir, `${marker}.og1.alive`)} ignore-sigterm ${logFile} ${readyFile} 25000 & true`)}
                - ${y(`${bunExe()} ${helpers.worker} og2 ${marker} ${path.join(hbDir, `${marker}.og2.alive`)} ignore-sigterm ${logFile} '' 25000`)}
        result: res
    - done:
        return: ok
`,
      // Must finish within ONE grace (5 s + overhead), never 2x grace (10 s).
      check: (ctx) => defaultCheck('shell-timeout-one-grace-bound', { ...ctx, expectExitCodes: [0], maxElapsedMs: 7000 }),
    },
    {
      id: 'shell-timeout-fork-warns',
      rule: 'G6',
      kind: 'shell',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      action: 'normal',
      timeoutMs: 10000,
      flows: () => `main:
  steps:
    - s:
        shell:
          commands:
            - timeout: 1
              fork:
                - "true"
        result: res
    - done:
        return: ok
`,
      check(ctx) {
        const base = defaultCheck(this.id, { ...ctx, expectExitCodes: [0], maxElapsedMs: 5000 });
        const warned = /warning.*timeout.*fork/i.test(ctx.logText + (ctx.report?.output || ''));
        if (!warned) return { ok: false, leaked: base.leaked, detail: `missing fork: timeout: warning | ${base.detail}` };
        return base;
      },
    },
    {
      id: 'shell-timeout-on-error-continue-exit-0',
      rule: 'G6',
      kind: 'shell',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      action: 'normal',
      timeoutMs: 12000,
      flows: ({ helpers, marker, hbDir, logFile, readyFile }) => `main:
  steps:
    - s:
        shell:
          onError: continue
          commands:
            - timeout: 0.4
              steps:
                - ${y(`${bunExe()} ${helpers.worker} cont ${marker} ${path.join(hbDir, `${marker}.cont.alive`)} sleep ${logFile} ${readyFile} 25000`)}
        result: res
    - done:
        return: ok
`,
      check: (ctx) => defaultCheck('shell-timeout-on-error-continue-exit-0', { ...ctx, expectExitCodes: [0], maxElapsedMs: 6500 }),
    },
    {
      id: 'root-top-level-core-spawn',
      rule: 'G2',
      kind: 'fnode-cli',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'fnode-cli-top-level-spawn',
      action: 'normal',
      timeoutMs: 10000,
      check: (ctx) => defaultCheck('root-top-level-core-spawn', { ...ctx, expectExitCodes: [0], maxElapsedMs: 6000 }),
    },
    {
      id: 'root-two-sigint-100ms-still-first',
      rule: 'G4',
      kind: 'fnode-cli',
      modes: ['terminal'],
      oses: ['darwin', 'linux'],
      projectKind: 'fnode-cli-two-sigint-100ms',
      action: 'second-sigint',
      signalAfterReadyMs: 120,
      secondSignalAfterMs: 100,
      timeoutMs: 12000,
      check(ctx) {
        const base = defaultCheck('root-two-sigint-100ms-still-first', { ...ctx, expectExitCodes: [130], maxElapsedMs: 7000 });
        if (!ctx.logText.includes('CLEAN_1S_EXIT:two100')) {
          return { ok: false, leaked: base.leaked, detail: `2nd SIGINT at 100 ms did not finish cleanly (missing CLEAN_1S_EXIT:two100) | ${base.detail}` };
        }
        return base;
      },
    },
    {
      id: 'root-rust-signal-during-exit',
      rule: 'G2',
      kind: 'fnode-cli',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'fnode-cli-rust-signal-during-exit',
      action: 'sigterm',
      signalAfterReadyMs: 150,
      timeoutMs: 12000,
      check(ctx) {
        const base = defaultCheck('root-rust-signal-during-exit', { ...ctx, expectExitCodes: [143], maxElapsedMs: 7000 });
        if (!ctx.logText.includes('CLEAN_1S_EXIT:sigexit')) {
          return { ok: false, leaked: base.leaked, detail: `missing CLEAN_1S_EXIT:sigexit | ${base.detail}` };
        }
        return base;
      },
    },
    {
      id: 'root-rust-main-returns-during-signal',
      rule: 'G2',
      kind: 'fnode-cli',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'fnode-cli-rust-main-returns-during-signal',
      action: 'sigterm',
      signalAfterReadyMs: 100,
      timeoutMs: 12000,
      check(ctx) {
        const base = defaultCheck('root-rust-main-returns-during-signal', { ...ctx, expectExitCodes: [143], maxElapsedMs: 7000 });
        if (!ctx.logText.includes('CLEAN_1S_EXIT:mainret')) {
          return { ok: false, leaked: base.leaked, detail: `missing CLEAN_1S_EXIT:mainret | ${base.detail}` };
        }
        return base;
      },
    },
    {
      id: 'fnode-bun-cpu-loop-ctrlc',
      rule: 'G2',
      kind: 'fnode-cli',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'fnode-cli-bun-cpu-loop',
      action: 'sigint',
      signalAfterReadyMs: 150,
      timeoutMs: 8000,
      check: (ctx) => defaultCheck('fnode-bun-cpu-loop-ctrlc', { ...ctx, expectExitCodes: [130], maxElapsedMs: 4000 }),
    },
    // Regression guard: both runtimes already passed on 1.72.0; kept to guard against regressions.
    {
      id: 'shell-timeout-between-cmds-macos-sleep',
      rule: 'G6',
      kind: 'shell',
      modes: ['no-tty'],
      oses: ['darwin'],
      projectKind: 'flow',
      action: 'normal',
      timeoutMs: 12000,
      flows: ({ logFile }) => `main:
  steps:
    - s:
        shell:
          onError: continue
          commands:
            - timeout: 0.5
              steps:
                - ${y(`/bin/sh -c '/bin/sleep 47 & echo $! > ${logFile}.sleep; true'`)}
                - ${y(`${bunExe()} -e "setTimeout(() => {}, 20000)"`)}
        result: res
    - done:
        return: ok
`,
      check(ctx) {
        const base = defaultCheck('shell-timeout-between-cmds-macos-sleep', { ...ctx, expectExitCodes: [0], maxElapsedMs: 7000 });
        const pid = fs.existsSync(`${ctx.logFile}.sleep`) ? Number(fs.readFileSync(`${ctx.logFile}.sleep`, 'utf8').trim()) : 0;
        if (!pid) return { ok: false, leaked: base.leaked, detail: `missing /bin/sleep pid file | ${base.detail}` };
        let alive = true;
        try { process.kill(pid, 0); process.kill(pid, 'SIGKILL'); } catch { alive = false; }
        return alive ? { ok: false, leaked: true, detail: `/bin/sleep ${pid} survived timeout | ${base.detail}` } : base;
      },
    },
    {
      id: 'shell-graceful-timeout-custom',
      rule: 'G8',
      kind: 'shell',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      action: 'normal',
      timeoutMs: 12000,
      flows: ({ helpers, marker, hbDir, logFile, readyFile }) => `main:
  steps:
    - s:
        shell:
          gracefulTimeout: 1000
          onError: continue
          commands:
            - timeout: 0.3
              steps:
                - ${y(`${bunExe()} ${helpers.worker} gtc ${marker} ${path.join(hbDir, `${marker}.gtc.alive`)} ignore-sigterm ${logFile} ${readyFile} 25000`)}
        result: res
    - done:
        return: ok
`,
      check: (ctx) => defaultCheck('shell-graceful-timeout-custom', { ...ctx, expectExitCodes: [0], maxElapsedMs: 3000 }),
    },
    {
      id: 'frun-fork-stays-until-idle',
      rule: 'G1',
      kind: 'frun',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'frun-fork-idle',
      action: 'normal',
      timeoutMs: 10000,
      check(ctx) {
        const base = defaultCheck('frun-fork-stays-until-idle', { ...ctx, expectExitCodes: [0], maxElapsedMs: 7000 });
        if (!ctx.logText.includes('FORK_FINISHED')) {
          return { ok: false, leaked: base.leaked, detail: `frun exited before fork finished (missing FORK_FINISHED) | ${base.detail}` };
        }
        return base;
      },
    },
    {
      id: 'frun-fork-ctrlc-running',
      rule: 'G3',
      kind: 'frun',
      modes: ['terminal'],
      oses: ['darwin', 'linux'],
      projectKind: 'frun-fork-two-cmds',
      action: 'sigint',
      signalAfterReadyMs: 150,
      timeoutMs: 10000,
      check(ctx) {
        const base = defaultCheck('frun-fork-ctrlc-running', { ...ctx, expectExitCodes: [130, 143], maxElapsedMs: 6000 });
        if (ctx.logText.includes('SECOND_RAN')) {
          return { ok: false, leaked: base.leaked, detail: `second command in fork ran after Ctrl+C | ${base.detail}` };
        }
        return base;
      },
    },
    {
      id: 'frun-fork-ctrlc-between-commands',
      rule: 'G3',
      kind: 'frun',
      modes: ['terminal'],
      oses: ['darwin', 'linux'],
      projectKind: 'frun-fork-retry-delay',
      action: 'sigint',
      signalAfterReadyMs: 250,
      timeoutMs: 12000,
      check(ctx) {
        const base = defaultCheck('frun-fork-ctrlc-between-commands', { ...ctx, expectExitCodes: [130, 143], maxElapsedMs: 6000 });
        const attempts = (ctx.logText.match(/ATTEMPT/g) || []).length;
        if (attempts !== 1) {
          return { ok: false, leaked: base.leaked, detail: `expected 1 attempt before Ctrl+C in retry delay, got ${attempts} | ${base.detail}` };
        }
        return base;
      },
    },
    {
      id: 'shell-server-survives-step-with-fork',
      rule: 'G1',
      kind: 'shell',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      action: 'normal',
      timeoutMs: 12000,
      flows: ({ logFile }) => `main:
  steps:
    - s1:
        shell:
          commands:
            - ${y(`sleep 25 & echo $! > ${logFile}.srv`)}
            - fork:
                - "sleep 25"
            - "sleep 0.1"
        result: r1
    - s2:
        shell:
          commands:
            - ${y(`kill -0 $(cat ${logFile}.srv) && echo SERVER_ALIVE >> ${logFile}`)}
        result: r2
    - done:
        return: ok
`,
      check(ctx) {
        const base = defaultCheck('shell-server-survives-step-with-fork', { ...ctx, expectExitCodes: [0], maxElapsedMs: 8000 });
        if (!ctx.logText.includes('SERVER_ALIVE')) {
          return { ok: false, leaked: base.leaked, detail: `server & died after step 1 with live fork | ${base.detail}` };
        }
        return base;
      },
    },
    // =====================================================================
    // SIGINT foreground-of-terminal check (tpgid === pgid) & leaf-only SIGINT
    // =====================================================================
    {
      id: 'sigint-pid-no-tty',
      rule: 'G1',
      kind: 'shell',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      action: 'sigint',
      signalAfterReadyMs: 120,
      timeoutMs: 10000,
      flows: ({ helpers, marker, hbDir, logFile, readyFile }) => `main:
  steps:
    - s:
        shell:
          commands:
            - ${y(`${bunExe()} ${helpers.worker} sigintpid ${marker} ${path.join(hbDir, `${marker}.sigintpid.alive`)} graceful-sigterm ${logFile} ${readyFile} 30000`)}
        result: res
    - done:
        return: ok
`,
      check(ctx) {
        const base = defaultCheck('sigint-pid-no-tty', { ...ctx, expectExitCodes: [130], maxElapsedMs: 3000 });
        if (!ctx.logText.includes('CLEAN_EXIT:sigintpid')) {
          return { ok: false, leaked: base.leaked, detail: `single-PID SIGINT without terminal did not send SIGTERM (missing CLEAN_EXIT:sigintpid) | ${base.detail}` };
        }
        return base;
      },
    },
    {
      id: 'sigint-pid-no-tty-catch-int-only',
      rule: 'G1',
      kind: 'shell',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      action: 'sigint',
      signalAfterReadyMs: 120,
      timeoutMs: 10000,
      flows: ({ marker, logFile, readyFile }) => `main:
  steps:
    - s:
        shell:
          commands:
            - ${y(`python3 -u -c 'import pathlib, sys, time
marker, logf, readyf = sys.argv[1:4]
pathlib.Path(readyf).write_text("ready\\n")
try:
    time.sleep(30)
except KeyboardInterrupt:
    with open(logf, "a") as f:
        f.write("GOT_INT\\n")
    time.sleep(0.25)
finally:
    with open(logf, "a") as f:
        f.write("FINALLY_RAN\\n")
' ${marker} ${logFile} ${readyFile}`)}
        result: res
    - done:
        return: ok
`,
      check(ctx) {
        const base = defaultCheck('sigint-pid-no-tty-catch-int-only', { ...ctx, expectExitCodes: [130], maxElapsedMs: 2500 });
        if (!ctx.logText.includes('FINALLY_RAN')) {
          return { ok: false, leaked: base.leaked, detail: `Python default-handler leaf did not run finally on SIGINT without terminal (missing FINALLY_RAN) | ${base.detail}` };
        }
        return base;
      },
    },
    {
      id: 'sigint-bg-in-terminal',
      rule: 'G1',
      kind: 'shell',
      modes: ['terminal'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      action: 'bg-sigint',
      signalAfterReadyMs: 150,
      timeoutMs: 10000,
      flows: ({ helpers, marker, hbDir, logFile, readyFile }) => `main:
  steps:
    - s:
        shell:
          commands:
            - ${y(`${bunExe()} ${helpers.worker} sigintbg ${marker} ${path.join(hbDir, `${marker}.sigintbg.alive`)} graceful-sigterm ${logFile} ${readyFile} 30000`)}
        result: res
    - done:
        return: ok
`,
      check(ctx) {
        const base = defaultCheck('sigint-bg-in-terminal', { ...ctx, expectExitCodes: [130], maxElapsedMs: 3000 });
        if (!ctx.logText.includes('CLEAN_EXIT:sigintbg')) {
          return { ok: false, leaked: base.leaked, detail: `background kill -INT in terminal did not send SIGTERM (missing CLEAN_EXIT:sigintbg) | ${base.detail}` };
        }
        return base;
      },
    },
    {
      id: 'sigint-group-no-tty',
      rule: 'G1',
      kind: 'shell',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'flow',
      action: 'sigint-group',
      signalAfterReadyMs: 150,
      timeoutMs: 10000,
      flows: ({ helpers, marker, hbDir, logFile, readyFile }) => `main:
  steps:
    - s:
        shell:
          commands:
            - ${y(`${bunExe()} ${helpers.worker} sigintgrp ${marker} ${path.join(hbDir, `${marker}.sigintgrp.alive`)} graceful-sigint ${logFile} ${readyFile} 30000`)}
        result: res
    - done:
        return: ok
`,
      check(ctx) {
        const base = defaultCheck('sigint-group-no-tty', { ...ctx, expectExitCodes: [130], maxElapsedMs: 4000 });
        if (!ctx.logText.includes('CLEAN_SIGINT_EXIT:sigintgrp')) {
          return { ok: false, leaked: base.leaked, detail: `group SIGINT without terminal missed clean SIGINT exit | ${base.detail}` };
        }
        return base;
      },
    },
    {
      id: 'nested-frun-flow-kill-int-no-tty',
      rule: 'G3',
      kind: 'frun',
      modes: ['no-tty'],
      oses: ['darwin', 'linux'],
      projectKind: 'frun-fnet-cli',
      step: 'shell',
      action: 'sigint',
      signalAfterReadyMs: 200,
      timeoutMs: 12000,
      check(ctx) {
        const base = defaultCheck('nested-frun-flow-kill-int-no-tty', { ...ctx, expectExitCodes: [130], maxElapsedMs: 7000 });
        if (!ctx.logText.includes('CLEAN_1S_EXIT:frunfnet')) {
          return { ok: false, leaked: base.leaked, detail: `nested frun->flow kill -INT without terminal lost 1s clean end | ${base.detail}` };
        }
        return base;
      },
    },
  ];
}
