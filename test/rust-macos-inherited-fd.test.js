import { describe, test, expect, afterAll } from 'bun:test';
import { dlopen, ptr } from 'bun:ffi';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const IS_MAC = process.platform === 'darwin';
const REPO_ROOT = path.resolve(import.meta.dir, '..');
const CLI_ENTRY = path.join(REPO_ROOT, 'src', 'fnet-cli', 'index.js');
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-rust-inherited-fd-target-');
const SHARED_CARGO_TARGET = CARGO_TARGET.dir;
const TMP_DIRS = CARGO_TARGET.owned ? [SHARED_CARGO_TARGET] : [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_DIRS.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const isAlive = (pid) => {
  if (!pid || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
};
const killSafe = (pid) => {
  if (!pid || pid <= 1) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // already gone
  }
};

function makeRawMacPipe() {
  const isArm64 = process.arch === 'arm64';
  const { symbols } = dlopen('/usr/lib/libSystem.B.dylib', {
    pipe: { args: ['ptr'], returns: 'i32' },
    close: { args: ['i32'], returns: 'i32' },
    proc_pidinfo: { args: ['i32', 'i32', 'u64', 'ptr', 'i32'], returns: 'i32' },
    proc_pidfdinfo: { args: ['i32', 'i32', 'i32', 'ptr', 'i32'], returns: 'i32' },
    fcntl: isArm64
      ? { args: ['i32', 'i32', 'u64', 'u64', 'u64', 'u64', 'u64', 'u64', 'i32'], returns: 'i32' }
      : { args: ['i32', 'i32', 'i32'], returns: 'i32' },
  });
  const fcntlInt = isArm64
    ? (fd, cmd, arg) => symbols.fcntl(fd, cmd, 0n, 0n, 0n, 0n, 0n, 0n, arg)
    : (fd, cmd, arg) => symbols.fcntl(fd, cmd, arg);
  const fds = new Int32Array(2);
  if (symbols.pipe(ptr(fds)) !== 0) throw new Error('pipe failed');
  fcntlInt(fds[1], 2, 1);
  const pbuf = new ArrayBuffer(184);
  const pview = new DataView(pbuf);
  if (symbols.proc_pidfdinfo(process.pid, fds[0], 6, ptr(new Uint8Array(pbuf)), 184) !== 184) {
    symbols.close(fds[0]);
    symbols.close(fds[1]);
    throw new Error('proc_pidfdinfo failed');
  }
  const handle = pview.getBigUint64(160, true).toString(16);
  return {
    rfd: fds[0],
    wfd: fds[1],
    handle,
    closeRead: () => {
      if (fds[0] >= 0) {
        symbols.close(fds[0]);
        fds[0] = -1;
      }
    },
    close: () => {
      if (fds[0] >= 0) {
        symbols.close(fds[0]);
        fds[0] = -1;
      }
      if (fds[1] >= 0) {
        symbols.close(fds[1]);
        fds[1] = -1;
      }
    },
    pipeHandlesOf: (pid) => {
      const needed = symbols.proc_pidinfo(pid, 1, 0, null, 0);
      if (needed <= 0) return [];
      const cap = needed + 64 * 8;
      const buf = new ArrayBuffer(cap);
      const got = symbols.proc_pidinfo(pid, 1, 0, ptr(new Uint8Array(buf)), cap);
      const view = new DataView(buf);
      const out = [];
      for (let i = 0; i < Math.floor(got / 8); i++) {
        if (view.getUint32(i * 8 + 4, true) !== 6) continue;
        const fd = view.getInt32(i * 8, true);
        if (symbols.proc_pidfdinfo(pid, fd, 6, ptr(new Uint8Array(pbuf)), 184) === 184) {
          out.push({ fd, handle: pview.getBigUint64(160, true).toString(16) });
        }
      }
      return out;
    },
  };
}

function buildRustFlow(name, flowsYaml) {
  const dir = makeTempDir(`fnet-rs-et7-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  runtime:\n    type: rust\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');

  const env = { ...process.env, CARGO_TARGET_DIR: SHARED_CARGO_TARGET };
  const gen = spawnSync(process.execPath, [CLI_ENTRY, 'build', '--mode', 'file'], {
    cwd: dir,
    encoding: 'utf8',
    env,
    timeout: 60_000,
  });
  if (gen.status !== 0) {
    throw new Error(`fnet build --mode file failed (${name}):\n${gen.stdout}\n${gen.stderr}`);
  }
  const cargo = spawnSync('cargo', ['build'], {
    cwd: path.join(dir, '.workspace', 'rust'),
    encoding: 'utf8',
    env: { ...env, RUSTFLAGS: '-D warnings' },
    timeout: 180_000,
  });
  if (cargo.status !== 0) {
    throw new Error(`cargo build failed (${name}):\n${cargo.stdout}\n${cargo.stderr}`);
  }
  return path.join(SHARED_CARGO_TARGET, 'debug', name);
}

async function waitForFileContent(filePath, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, 'utf8').trim();
      if (content) return content;
    }
    await sleepMs(15);
  }
  throw new Error(`timed out waiting for ${filePath}`);
}

describe.skipIf(!IS_MAC)('Rust macOS inherited-pipe mark (fnetai/end-tree#7)', () => {
  test('shell: timeout kills lost-origin /bin/sleep orphan while sparing neighbour with own fd 3, and 50 sequential commands leak no descriptors', async () => {
    const dir = makeTempDir('fnet-rs-et7-run-');
    const pidFile = path.join(dir, 'orphan.pid');
    const fdsBeforeFile = path.join(dir, 'fds-before.txt');
    const fdsAfterFile = path.join(dir, 'fds-after.txt');
    const bin = buildRustFlow(
      'rs-et7-shell',
      `main:
  steps:
    - s:
        shell:
          gracefulTimeout: 400
          commands:
            - timeout: 0.6
              steps:
                - "/bin/sleep 25 >/dev/null 2>&1 & echo $! > ${pidFile}"
                - "sleep 25"
`
    );
    const leakBin = buildRustFlow(
      'rs-et7-leak',
      `main:
  steps:
    - s:
        shell:
          commands:
            - "ls /dev/fd | wc -l > ${fdsBeforeFile}"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "true"
            - "ls /dev/fd | wc -l > ${fdsAfterFile}"
`
    );

    const neighbourPipe = makeRawMacPipe();
    let neighbourPid = null;
    let orphanPid = null;
    try {
      const nsh = spawn('/bin/sh', ['-c', '/bin/sleep 25 >/dev/null 2>&1 & echo $!'], {
        stdio: ['ignore', 'pipe', 'pipe', neighbourPipe.rfd],
      });
      neighbourPid = Number((await new Promise((res) => {
        let out = '';
        nsh.stdout.on('data', (c) => { out += c; });
        nsh.once('exit', () => res(out.trim()));
      })));
      const nDeadline = Date.now() + 2000;
      while (!isAlive(neighbourPid) && Date.now() < nDeadline) await sleepMs(15);
      expect(isAlive(neighbourPid)).toBe(true);

      spawnSync(bin, [], { encoding: 'utf8', timeout: 15_000 });
      orphanPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      expect(orphanPid).toBeGreaterThan(0);
      expect(isAlive(orphanPid)).toBe(false);
      expect(isAlive(neighbourPid)).toBe(true);

      const leakRes = spawnSync(leakBin, [], { encoding: 'utf8', timeout: 15_000 });
      expect(leakRes.status, leakRes.stderr).toBe(0);
      const before = Number(fs.readFileSync(fdsBeforeFile, 'utf8').trim());
      const after = Number(fs.readFileSync(fdsAfterFile, 'utf8').trim());
      expect(after).toBe(before);
    } finally {
      killSafe(orphanPid);
      killSafe(neighbourPid);
      neighbourPipe.close();
    }
  }, 180_000);

  test('mixed nesting preserves FNET_RUN_FDS pipe across SIGKILL in both directions (Rust below Bun, Bun below Rust)', async () => {
    const dir = makeTempDir('fnet-rs-et7-mixed-');
    const rustPidFile = path.join(dir, 'rust-child.pid');
    const bunPidFile = path.join(dir, 'bun-child.pid');
    const bunInnerReady = path.join(dir, 'bun-inner.pid');
    const staleOutFile = path.join(dir, 'stale-fds.txt');

    // 1. Rust flow below Bun outer (outer verifies orphan keeps outer pipe handle after SIGKILL of Rust flow).
    const rustInnerBin = buildRustFlow(
      'rs-et7-inner',
      `main:
  steps:
    - s:
        shell:
          commands:
            - "/bin/sleep 25 >/dev/null 2>&1 & echo $! > ${rustPidFile}"
            - "sleep 25"
`
    );
    const outerPipe = makeRawMacPipe();
    let rustOrphanPid = null;
    let rustInnerProc = null;
    try {
      rustInnerProc = spawn(rustInnerBin, [], {
        env: { ...process.env, FNET_RUN_FDS: `3=${outerPipe.handle}` },
        stdio: ['ignore', 'ignore', 'ignore', outerPipe.rfd],
      });
      outerPipe.closeRead();
      rustOrphanPid = Number(await waitForFileContent(rustPidFile));
      const rAliveDeadline = Date.now() + 2000;
      while (!outerPipe.pipeHandlesOf(rustOrphanPid).some((h) => h.handle === outerPipe.handle) && Date.now() < rAliveDeadline) {
        await sleepMs(15);
      }

      rustInnerProc.kill('SIGKILL');
      await new Promise((r) => rustInnerProc.once('exit', r));
      const rAfterDeadline = Date.now() + 2000;
      while (!isAlive(rustOrphanPid) && Date.now() < rAfterDeadline) await sleepMs(15);
      expect(isAlive(rustOrphanPid)).toBe(true);
      const handles = outerPipe.pipeHandlesOf(rustOrphanPid);
      expect(handles.some((h) => h.handle === outerPipe.handle)).toBe(true);
    } finally {
      killSafe(rustOrphanPid);
      if (rustInnerProc?.pid) killSafe(rustInnerProc.pid);
      outerPipe.close();
    }

    // 2. Bun inner (verifying and keeping outer fd 3) below Rust outer timeout group; SIGKILL inner Bun.
    const bunInnerScript = path.join(dir, 'bun-inner.mjs');
    fs.writeFileSync(
      bunInnerScript,
      `import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { dlopen, ptr } from 'bun:ffi';
const fdsEnv = process.env.FNET_RUN_FDS || '';
const [fdStr, handle] = fdsEnv.split(',')[0].split('=');
const fd = Number(fdStr);
const { symbols } = dlopen('/usr/lib/libSystem.B.dylib', {
  pipe: { args: ['ptr'], returns: 'i32' },
  close: { args: ['i32'], returns: 'i32' },
});
const p = new Int32Array(2);
symbols.pipe(ptr(p));
const sh = spawn('/bin/sh', ['-c', '/bin/sleep 25 >/dev/null 2>&1 & echo $! > ' + ${JSON.stringify(bunPidFile)} + '; sleep 25'], {
  stdio: ['ignore', 'ignore', 'ignore', fd, p[0]],
});
fs.writeFileSync(${JSON.stringify(bunInnerReady)}, JSON.stringify({ bunPid: process.pid, fd, handle }));
setTimeout(() => {}, 30000);
`,
      'utf8'
    );
    const rustOuterBin = buildRustFlow(
      'rs-et7-outer',
      `main:
  steps:
    - s:
        shell:
          gracefulTimeout: 400
          commands:
            - timeout: 1.0
              steps:
                - ${JSON.stringify(`${process.execPath} ${bunInnerScript}`)}
`
    );
    let bunOrphanPid = null;
    try {
      const outerProc = spawn(rustOuterBin, [], { stdio: 'ignore' });
      const info = JSON.parse(await waitForFileContent(bunInnerReady));
      expect(info.fd).toBe(3);
      expect(info.handle).toMatch(/^[0-9a-f]{1,16}$/);
      bunOrphanPid = Number(await waitForFileContent(bunPidFile));
      const bAliveDeadline = Date.now() + 2000;
      while (!isAlive(bunOrphanPid) && Date.now() < bAliveDeadline) await sleepMs(15);

      // SIGKILL inner Bun while outer Rust timeout is still running.
      killSafe(info.bunPid);
      await new Promise((r) => outerProc.once('exit', r));
      expect(isAlive(bunOrphanPid)).toBe(false);
    } finally {
      killSafe(bunOrphanPid);
    }

    // 3. Stale/malformed FNET_RUN_FDS with regular file on fd 3 is dropped by Rust flow.
    const staleBin = buildRustFlow(
      'rs-et7-stale',
      `main:
  steps:
    - s:
        shell:
          commands:
            - ${JSON.stringify(`printf '%s' "$FNET_RUN_FDS" > ${staleOutFile}`)}
`
    );
    const dummyFile = path.join(dir, 'not-a-pipe.txt');
    fs.writeFileSync(dummyFile, 'abc');
    const fileFd = fs.openSync(dummyFile, 'r');
    try {
      const res = spawnSync(staleBin, [], {
        env: { ...process.env, FNET_RUN_FDS: '3=deadbeef,4=bad,2=abc,5=1234567890abcdef1' },
        stdio: ['ignore', 'pipe', 'pipe', fileFd],
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(res.status, res.stderr).toBe(0);
      const seen = fs.readFileSync(staleOutFile, 'utf8').trim();
      const pairs = seen.split(',').filter(Boolean);
      expect(pairs.length).toBe(1);
      expect(pairs[0].startsWith('4=')).toBe(true);
      expect(pairs[0]).not.toBe('3=deadbeef');
    } finally {
      fs.closeSync(fileFd);
    }
  }, 180_000);

  test('pipeline: forwards verified FNET_RUN_FDS pipe and terminates lost-origin orphan on timeout', async () => {
    const dir = makeTempDir('fnet-rs-et7-pipe-');
    const pidFile = path.join(dir, 'pipe-orphan.pid');
    const fdsFile = path.join(dir, 'pipe-fds.txt');
    const helper = path.join(dir, 'pipe-helper.sh');
    fs.writeFileSync(
      helper,
      `#!/bin/sh
printf '%s' "$FNET_RUN_FDS" > ${JSON.stringify(fdsFile)}
/bin/sleep 25 >/dev/null 2>&1 & echo $! > ${JSON.stringify(pidFile)}
sleep 25
`,
      { mode: 0o755 }
    );
    const bin = buildRustFlow(
      'rs-et7-pipeline',
      `main:
  steps:
    - p:
        pipeline: ${JSON.stringify(helper)}
        timeout: 600ms
        format: text
`
    );
    let orphanPid = null;
    try {
      spawnSync(bin, [], { encoding: 'utf8', timeout: 15_000 });
      const seen = fs.readFileSync(fdsFile, 'utf8').trim();
      expect(seen).toMatch(/^3=[0-9a-f]{1,16}$/);
      orphanPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      expect(orphanPid).toBeGreaterThan(0);
      // Give the grace period a moment to finish if exited cleanly
      const deadline = Date.now() + 2000;
      while (isAlive(orphanPid) && Date.now() < deadline) await sleepMs(50);
      expect(isAlive(orphanPid)).toBe(false);
    } finally {
      killSafe(orphanPid);
    }
  }, 180_000);

  test('preserves caller-supplied inheritable descriptors (3>log, 3>a 4>b) and reports ENOENT on missing pipeline binary', () => {
    const dir = makeTempDir('fnet-rs-et7-userfd-');
    const log3 = path.join(dir, 'log3.txt');
    const log34a = path.join(dir, 'log34a.txt');
    const log34b = path.join(dir, 'log34b.txt');
    const pipeErrLog = path.join(dir, 'pipe-err.txt');
    const missingBin = path.join(dir, 'does-not-exist-pipeline-bin');

    const fd3Bin = buildRustFlow(
      'rs-et7-fd3',
      `main:
  steps:
    - s:
        shell:
          commands:
            - "echo hello >&3"
`
    );
    const fd34Bin = buildRustFlow(
      'rs-et7-fd34',
      `main:
  steps:
    - s:
        shell:
          commands:
            - "echo alpha >&3; echo beta >&4"
`
    );
    const enoentBin = buildRustFlow(
      'rs-et7-enoent',
      `main:
  steps:
    - p:
        pipeline: ${JSON.stringify(missingBin)}
        format: text
`
    );

    const fd3 = fs.openSync(log3, 'w');
    try {
      const res = spawnSync(fd3Bin, [], {
        stdio: ['ignore', 'pipe', 'pipe', fd3],
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(res.status, res.stderr).toBe(0);
    } finally {
      fs.closeSync(fd3);
    }
    expect(fs.readFileSync(log3, 'utf8').trim()).toBe('hello');

    const fda = fs.openSync(log34a, 'w');
    const fdb = fs.openSync(log34b, 'w');
    try {
      const res = spawnSync(fd34Bin, [], {
        stdio: ['ignore', 'pipe', 'pipe', fda, fdb],
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(res.status, res.stderr).toBe(0);
    } finally {
      fs.closeSync(fda);
      fs.closeSync(fdb);
    }
    expect(fs.readFileSync(log34a, 'utf8').trim()).toBe('alpha');
    expect(fs.readFileSync(log34b, 'utf8').trim()).toBe('beta');

    const fdp = fs.openSync(pipeErrLog, 'w');
    try {
      const res = spawnSync(enoentBin, [], {
        stdio: ['ignore', 'pipe', 'pipe', fdp],
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(res.status).not.toBe(0);
      expect(`${res.stdout}\n${res.stderr}`).toMatch(/ENOENT|not found|No such file/i);
    } finally {
      fs.closeSync(fdp);
    }
    // Also verify when fd 3 is NOT open at all in parent (std exec-error pipe safety).
    const resPlain = spawnSync(enoentBin, [], {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(resPlain.status).not.toBe(0);
    expect(`${resPlain.stdout}\n${resPlain.stderr}`).toMatch(/ENOENT|not found|No such file/i);
  }, 180_000);
});
