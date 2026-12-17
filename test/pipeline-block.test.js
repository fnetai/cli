import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const BUN_INSTALL_CACHE_DIR =
  process.env.BUN_INSTALL_CACHE_DIR || path.join(os.homedir(), '.bun', 'install', 'cache');
const IS_WIN = process.platform === 'win32';

const TMP_DIRS = [];
function makeTempDir(prefix, files = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

function buildFlow(files, { mode = 'build', bpmn = false } = {}) {
  const dir = makeTempDir('fnet-319-flow-', files);
  const env = { ...process.env, NO_COLOR: '1', BUN_INSTALL_CACHE_DIR };
  const args = [FNET_CLI, 'build'];
  if (mode === 'file') args.push('--mode', 'file');
  if (bpmn) args.push('--bpmn');
  const res = spawnSync('bun', args, { cwd: dir, env, encoding: 'utf8', timeout: 120_000 });
  return { dir, res, env };
}

function isPidAlive(pid) {
  if (!pid || !Number.isFinite(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function waitForPidDead(pid, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !isPidAlive(pid);
}

afterAll(() => {
  for (const d of TMP_DIRS) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe('pipeline: flow block fixes (#319)', () => {
  test('Defect 7: build refuses dynamic binary expressions (no HTML escaping) and invalid timeout/format', () => {
    const dynamicE = buildFlow({
      'fnet.yml': 'name: dyn-e\nfeatures:\n  s::runtime.type: bun\n',
      'fnet/flows.yaml': 'main:\n  steps:\n    - run:\n        pipeline: e::"sh"\n',
    }, { mode: 'file' });
    expect(dynamicE.res.status).not.toBe(0);
    expect(dynamicE.res.stderr + dynamicE.res.stdout).toContain('dynamic pipeline binary');
    expect(dynamicE.res.stderr + dynamicE.res.stdout).not.toContain('&quot;');

    const dynamicV = buildFlow({
      'fnet.yml': 'name: dyn-v\nfeatures:\n  s::runtime.type: bun\n',
      'fnet/flows.yaml': 'main:\n  params:\n    - cmd: sh\n  steps:\n    - run:\n        pipeline: v::cmd\n',
    }, { mode: 'file' });
    expect(dynamicV.res.status).not.toBe(0);
    expect(dynamicV.res.stderr + dynamicV.res.stdout).toContain('dynamic pipeline binary');

    const badTimeout = buildFlow({
      'fnet.yml': 'name: bad-to\nfeatures:\n  s::runtime.type: bun\n',
      'fnet/flows.yaml': 'main:\n  steps:\n    - run:\n        pipeline: bun\n        timeout: bogus\n',
    }, { mode: 'file' });
    expect(badTimeout.res.status).not.toBe(0);
    expect(badTimeout.res.stderr + badTimeout.res.stdout).toContain('invalid pipeline timeout');

    const badFormat = buildFlow({
      'fnet.yml': 'name: bad-fmt\nfeatures:\n  s::runtime.type: bun\n',
      'fnet/flows.yaml': 'main:\n  steps:\n    - run:\n        pipeline: bun\n        format: xml\n',
    }, { mode: 'file' });
    expect(badFormat.res.status).not.toBe(0);
    expect(badFormat.res.stderr + badFormat.res.stdout).toContain('invalid pipeline format');
  });

  test('Defects 1, 2, 6, 7 & BPMN: multibyte 4 MB stdout intact, 20 MiB EPIPE safe, stderr forwarded & included on JSON parse error, and ~ expanded', () => {
    const fakeHome = makeTempDir('fnet-319-home-');
    const helperDir = path.join(fakeHome, 'bin');
    fs.mkdirSync(helperDir, { recursive: true });
    const tildeScript = path.join(helperDir, IS_WIN ? 'tilde-echo.cmd' : 'tilde-echo');
    if (IS_WIN) {
      fs.writeFileSync(tildeScript, '@echo {"fromTilde":true}\r\n');
    } else {
      fs.writeFileSync(tildeScript, '#!/bin/sh\necho \'{"fromTilde":true}\'\n', { mode: 0o755 });
    }

    const { dir, res, env } = buildFlow({
      'fnet.yml': `name: pipe-suite
features:
  print_steps: false
  s::runtime.type: bun
`,
      'fnet/flows.yaml': `main:
  params:
    - mode: multibyte
  steps:
    - m-multibyte:
        if::e::v.mode === 'multibyte':
          pipeline: bun
          args:
            - -e
            - |
              console.error('STDERR_ON_SUCCESS');
              const unit = 'Türkiye ğşüöçİ 日本語テスト 🚀🎉 ';
              const text = unit.repeat(90000);
              process.stdout.write(JSON.stringify({ text }) + '\\n');
          result: out
          return:
            length: e::v.out.text.length
            fffd: e::(v.out.text.match(/\\uFFFD/g) || []).length
            starts: e::v.out.text.startsWith('Türkiye ğşüöçİ 日本語テスト 🚀🎉 ')

    - m-epipe-ok:
        if::e::v.mode === 'epipe-ok':
          pipeline: bun
          args:
            - -e
            - 'process.stdout.write(JSON.stringify({ earlyExit: true }) + "\\n"); process.exit(0);'
          input: e::'A'.repeat(20 * 1024 * 1024)
          result: out
          return: v::out

    - m-epipe-err:
        if::e::v.mode === 'epipe-err':
          call: catch-epipe-err
          return: e::result?.value

    - m-bad-json:
        if::e::v.mode === 'bad-json':
          call: catch-bad-json
          return: e::result?.value

    - m-empty-text:
        if::e::v.mode === 'empty-text':
          pipeline: bun
          args:
            - -e
            - 'console.error("STDERR_EMPTY_TEXT");'
          format: text
          result: out
          return:
            text: v::out

    - m-tilde:
        if::e::v.mode === 'tilde':
          pipeline: ${IS_WIN ? '~/bin/tilde-echo.cmd' : '~/bin/tilde-echo'}
          result: out
          return: v::out

catch-epipe-err:
  steps:
    - t:
        try:
          pipeline: bun
          args:
            - -e
            - 'console.error("REFUSED_EARLY"); process.exit(7);'
          input: e::'B'.repeat(20 * 1024 * 1024)
          return: e::result?.value
        except:
          return:
            caught: true
            name: e::error.name
            code: e::error.code
            message: e::error.message

catch-bad-json:
  steps:
    - t:
        try:
          pipeline: bun
          args:
            - -e
            - 'console.error("DIAG_BEFORE_BAD_JSON"); process.stdout.write("not-json");'
          return: e::result?.value
        except:
          return:
            caught: true
            name: e::error.name
            code: e::error.code
            message: e::error.message
`,
    }, { bpmn: true });

    expect({ status: res.status, out: res.stdout, err: res.stderr }).toMatchObject({ status: 0 });
    // BPMN check
    const bpmnPath = path.join(dir, 'fnet', 'flows.bpmn');
    expect(fs.existsSync(bpmnPath)).toBe(true);
    expect(fs.readFileSync(bpmnPath, 'utf8')).toContain('bpmn:serviceTask');

    const cliEntry = path.join(dir, '.workspace', 'dist', 'cli', 'esm', 'index.js');
    const runEnv = { ...env, HOME: fakeHome, USERPROFILE: fakeHome };

    // 1. Defect 1 + Defect 6 (4+ MB multibyte UTF-8 stdout + live prefixed stderr on success)
    const rMulti = spawnSync('bun', [cliEntry, '--mode', 'multibyte', '--stdout-format', 'json'], {
      cwd: dir, env: runEnv, encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 * 1024,
    });
    expect({ status: rMulti.status, err: rMulti.stderr }).toMatchObject({ status: 0 });
    const multiOut = JSON.parse(rMulti.stdout.trim());
    const expectedUnit = 'Türkiye ğşüöçİ 日本語テスト 🚀🎉 ';
    expect(multiOut.fffd).toBe(0);
    expect(multiOut.starts).toBe(true);
    expect(multiOut.length).toBe(expectedUnit.length * 90000);
    expect(Buffer.byteLength(expectedUnit, 'utf8') * 90000).toBeGreaterThan(3_500_000);
    expect(rMulti.stderr).toContain('[m-multibyte] STDERR_ON_SUCCESS');

    // 2a. Defect 2 (20 MiB stdin to early-exiting child, exit 0 -> no uncaught EPIPE)
    const rEpipeOk = spawnSync('bun', [cliEntry, '--mode', 'epipe-ok', '--stdout-format', 'json'], {
      cwd: dir, env: runEnv, encoding: 'utf8', timeout: 30_000,
    });
    expect({ status: rEpipeOk.status, err: rEpipeOk.stderr }).toMatchObject({ status: 0 });
    expect(JSON.parse(rEpipeOk.stdout.trim())).toEqual({ earlyExit: true });

    // 2b. Defect 2 (20 MiB stdin to early-failing child, exit 7 -> caught in try/except, no EPIPE crash)
    const rEpipeErr = spawnSync('bun', [cliEntry, '--mode', 'epipe-err', '--stdout-format', 'json'], {
      cwd: dir, env: runEnv, encoding: 'utf8', timeout: 30_000,
    });
    expect({ status: rEpipeErr.status, err: rEpipeErr.stderr }).toMatchObject({ status: 0 });
    const epipeErr = JSON.parse(rEpipeErr.stdout.trim());
    expect(epipeErr.caught).toBe(true);
    expect(epipeErr.name).toBe('PipelineError');
    expect(epipeErr.code).toBe(7);
    expect(epipeErr.message).toContain('REFUSED_EARLY');

    // 6a. Defect 6 (JSON parse failure includes stderr tail)
    const rBadJson = spawnSync('bun', [cliEntry, '--mode', 'bad-json', '--stdout-format', 'json'], {
      cwd: dir, env: runEnv, encoding: 'utf8', timeout: 20_000,
    });
    expect({ status: rBadJson.status, err: rBadJson.stderr }).toMatchObject({ status: 0 });
    const badJson = JSON.parse(rBadJson.stdout.trim());
    expect(badJson.caught).toBe(true);
    expect(badJson.code).toBe('INVALID_OUTPUT');
    expect(badJson.message).toContain('DIAG_BEFORE_BAD_JSON');

    // 6b. Defect 6 (empty stdout with format: text still forwards stderr)
    const rEmptyText = spawnSync('bun', [cliEntry, '--mode', 'empty-text', '--stdout-format', 'json'], {
      cwd: dir, env: runEnv, encoding: 'utf8', timeout: 20_000,
    });
    expect({ status: rEmptyText.status, err: rEmptyText.stderr }).toMatchObject({ status: 0 });
    expect(JSON.parse(rEmptyText.stdout.trim())).toEqual({ text: '' });
    expect(rEmptyText.stderr).toContain('[m-empty-text] STDERR_EMPTY_TEXT');

    // 7. Defect 7 (~ expansion on binary path)
    const rTilde = spawnSync('bun', [cliEntry, '--mode', 'tilde', '--stdout-format', 'json'], {
      cwd: dir, env: runEnv, encoding: 'utf8', timeout: 20_000,
    });
    expect({ status: rTilde.status, err: rTilde.stderr }).toMatchObject({ status: 0 });
    expect(JSON.parse(rTilde.stdout.trim())).toEqual({ fromTilde: true });
  }, 180_000);

  test.skipIf(IS_WIN)('Defects 3, 4, 5: timeout & parent SIGTERM kill process groups (no orphans), grandchild-held stdout does not hang 5s, and signal exits report signal name', async () => {
    const markerDir = makeTempDir('fnet-319-markers-');
    const timeoutGcPidFile = path.join(markerDir, 'timeout-gc.pid');
    const sigtermGcPidFile = path.join(markerDir, 'sigterm-gc.pid');
    const exceptRanMarker = path.join(markerDir, 'except-ran');

    const { dir, res, env } = buildFlow({
      'fnet.yml': `name: pipe-proc-ctrl
features:
  print_steps: false
  s::runtime.type: bun
`,
      'fnet/flows.yaml': `main:
  params:
    - mode: grandchild
  steps:
    - m-grandchild:
        if::e::v.mode === 'grandchild':
          pipeline: sh
          args:
            - -c
            - 'sleep 5 & echo "{\\"ok\\":true}"'
          result: out
          return: v::out

    - m-sigkill:
        if::e::v.mode === 'sigkill':
          call: catch-sigkill
          return: e::result?.value

    - m-timeout:
        if::e::v.mode === 'timeout':
          call: catch-timeout
          return: e::result?.value

    - m-sigterm-parent:
        if::e::v.mode === 'sigterm-parent':
          call: run-for-sigterm
          return: e::result?.value

catch-sigkill:
  steps:
    - t:
        try:
          pipeline: sh
          args:
            - -c
            - 'echo "DYING_BY_SIGKILL" >&2; kill -9 $$'
          return: e::result?.value
        except:
          return:
            caught: true
            name: e::error.name
            code: e::error.code
            signal: e::error.signal
            message: e::error.message

catch-timeout:
  steps:
    - t:
        try:
          pipeline: sh
          args:
            - -c
            - 'sleep 30 & echo $! > ${timeoutGcPidFile}; wait'
          timeout: 300ms
          return: e::result?.value
        except:
          return:
            caught: true
            name: e::error.name
            code: e::error.code
            message: e::error.message

run-for-sigterm:
  steps:
    - t:
        try:
          pipeline: sh
          args:
            - -c
            - 'sleep 30 & echo $! > ${sigtermGcPidFile}; echo "READY" >&2; wait'
          return: e::result?.value
        except:
          call: use:e::(() => { process.getBuiltinModule('node:fs').writeFileSync(${JSON.stringify(exceptRanMarker)}, '1'); return true; })
          return: { caught: true }
`,
    });

    expect({ status: res.status, err: res.stderr }).toMatchObject({ status: 0 });
    const cliEntry = path.join(dir, '.workspace', 'dist', 'cli', 'esm', 'index.js');

    // Defect 4: grandchild holding stdout (`sleep 5 & echo '{"ok":true}'`) finishes quickly (~200ms, well under 2s)
    const t0 = Date.now();
    const rGc = spawnSync('bun', [cliEntry, '--mode', 'grandchild', '--stdout-format', 'json'], {
      cwd: dir, env, encoding: 'utf8', timeout: 10_000,
    });
    const elapsedGc = Date.now() - t0;
    expect({ status: rGc.status, err: rGc.stderr }).toMatchObject({ status: 0 });
    expect(JSON.parse(rGc.stdout.trim())).toEqual({ ok: true });
    expect(elapsedGc).toBeLessThan(2000);

    // Defect 5: signal exit reports SIGKILL (not `code null`)
    const rSig = spawnSync('bun', [cliEntry, '--mode', 'sigkill', '--stdout-format', 'json'], {
      cwd: dir, env, encoding: 'utf8', timeout: 10_000,
    });
    expect({ status: rSig.status, err: rSig.stderr }).toMatchObject({ status: 0 });
    const sigOut = JSON.parse(rSig.stdout.trim());
    expect(sigOut.caught).toBe(true);
    expect(sigOut.name).toBe('PipelineError');
    expect(sigOut.code).toBe('SIGKILL');
    expect(sigOut.signal).toBe('SIGKILL');
    expect(sigOut.message).toContain('terminated by signal SIGKILL');
    expect(sigOut.message).toContain('DYING_BY_SIGKILL');
    expect(sigOut.message).not.toContain('code null');

    // Defect 3a: opt-in timeout kills child + grandchild (no orphans)
    const rTo = spawnSync('bun', [cliEntry, '--mode', 'timeout', '--stdout-format', 'json'], {
      cwd: dir, env, encoding: 'utf8', timeout: 15_000,
    });
    expect({ status: rTo.status, err: rTo.stderr }).toMatchObject({ status: 0 });
    const toOut = JSON.parse(rTo.stdout.trim());
    expect(toOut.caught).toBe(true);
    expect(toOut.name).toBe('PipelineError');
    expect(toOut.code).toBe('TIMEOUT');
    expect(fs.existsSync(timeoutGcPidFile)).toBe(true);
    const timeoutGcPid = Number(fs.readFileSync(timeoutGcPidFile, 'utf8').trim());
    expect(await waitForPidDead(timeoutGcPid, 5000)).toBe(true);

    // Defect 3b: parent SIGTERM kills child + grandchild (no orphans) and does not run except:
    const parent = spawn('bun', [cliEntry, '--mode', 'sigterm-parent', '--stdout-format', 'json'], {
      cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for READY stderr')), 10_000);
      let errBuf = '';
      parent.stderr.on('data', (chunk) => {
        errBuf += chunk.toString('utf8');
        if (errBuf.includes('READY') && fs.existsSync(sigtermGcPidFile)) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    const sigtermGcPid = Number(fs.readFileSync(sigtermGcPidFile, 'utf8').trim());
    expect(isPidAlive(sigtermGcPid)).toBe(true);

    parent.kill('SIGTERM');
    const parentExit = await new Promise((resolve) => {
      parent.once('exit', (code, sig) => resolve({ code, sig }));
    });
    expect(parentExit.sig === 'SIGTERM' || parentExit.code === 143).toBe(true);
    expect(await waitForPidDead(sigtermGcPid, 5000)).toBe(true);
    expect(fs.existsSync(exceptRanMarker)).toBe(false);
    // Defect 3c: AbortController cancellation (engine.signal) kills process group and rejects with CANCELLED
    const cancelGcPidFile = path.join(markerDir, 'cancel-gc.pid');
    const cancelFlow = buildFlow({
      'fnet.yml': 'name: pipe-cancel\nfeatures:\n  print_steps: false\n  s::runtime.type: bun\n',
      'fnet/flows.yaml': `main:
  steps:
    - hang:
        pipeline: sh
        args:
          - -c
          - 'sleep 30 & echo $! > ${cancelGcPidFile}; wait'
        result: out
        return: v::out
`,
    });
    expect({ status: cancelFlow.res.status, err: cancelFlow.res.stderr }).toMatchObject({ status: 0 });
    const cancelEntry = path.join(cancelFlow.dir, '.workspace', 'dist', 'default', 'esm', 'index.js');
    const { default: CancelEngine } = await import(`file://${cancelEntry}`);
    const ac = new AbortController();
    const cancelPromise = new CancelEngine({ signal: ac.signal }).run({});
    // Wait until grandchild PID is written
    const waitDeadline = Date.now() + 5000;
    while (!fs.existsSync(cancelGcPidFile) && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(fs.existsSync(cancelGcPidFile)).toBe(true);
    const cancelGcPid = Number(fs.readFileSync(cancelGcPidFile, 'utf8').trim());
    expect(isPidAlive(cancelGcPid)).toBe(true);
    ac.abort();
    let cancelErr = null;
    try {
      await cancelPromise;
    } catch (err) {
      cancelErr = err;
    }
    expect(cancelErr?.name).toBe('PipelineError');
    expect(cancelErr?.code).toBe('CANCELLED');
    expect(await waitForPidDead(cancelGcPid, 5000)).toBe(true);
  }, 180_000);
});
