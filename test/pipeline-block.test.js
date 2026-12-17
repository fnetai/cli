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
const HAS_PYTHON3 = !IS_WIN && spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;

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

describe('pipeline: flow block fixes & backward compatibility (#319, #335)', () => {
  test('B4: flows with format: yaml, invalid timeout, or expression binary in dead branch STILL build with warnings (no HTML escaping)', () => {
    const { dir, res, env } = buildFlow({
      'fnet.yml': 'name: compat-b4\nfeatures:\n  print_steps: false\n  s::runtime.type: bun\n',
      'fnet/flows.yaml': `main:
  params:
    - mode: yaml-format
  steps:
    - dead-dynamic:
        if::e::v.mode === 'hit-dynamic':
          call: catch-dynamic
          return: e::result?.value

    - bad-timeout-ignored:
        if::e::v.mode === 'bad-timeout':
          pipeline: bun
          args:
            - -e
            - 'process.stdout.write(JSON.stringify({ timeoutIgnored: true }) + "\\n");'
          timeout: bogus
          result: out
          return: v::out

    - yaml-fmt:
        pipeline: bun
        args:
          - -e
          - 'process.stdout.write(JSON.stringify({ parsedAsJson: true }) + "\\n");'
        format: yaml
        result: out
        return: v::out

catch-dynamic:
  steps:
    - t:
        try:
          pipeline: e::"sh"
          return: e::result?.value
        except:
          return:
            caught: true
            name: e::error.name
            code: e::error.code
            message: e::error.message
`,
    });

    // Must BUILD cleanly with warnings, never fail the build
    expect({ status: res.status, err: res.stderr }).toMatchObject({ status: 0 });
    const buildOutput = res.stdout + res.stderr;
    expect(buildOutput).toContain('dynamic pipeline binary');
    expect(buildOutput).not.toContain('&quot;');
    expect(buildOutput).toContain('invalid pipeline timeout');
    expect(buildOutput).toContain('unknown pipeline format');

    const cliEntry = path.join(dir, '.workspace', 'dist', 'cli', 'esm', 'index.js');

    // format: yaml stays JSON as before
    const rYaml = spawnSync('bun', [cliEntry, '--mode', 'yaml-format', '--stdout-format', 'json'], { cwd: dir, env, encoding: 'utf8' });
    expect({ status: rYaml.status, err: rYaml.stderr }).toMatchObject({ status: 0 });
    expect(JSON.parse(rYaml.stdout.trim())).toEqual({ parsedAsJson: true });

    // invalid timeout is ignored as before
    const rBadTo = spawnSync('bun', [cliEntry, '--mode', 'bad-timeout', '--stdout-format', 'json'], { cwd: dir, env, encoding: 'utf8' });
    expect({ status: rBadTo.status, err: rBadTo.stderr }).toMatchObject({ status: 0 });
    expect(JSON.parse(rBadTo.stdout.trim())).toEqual({ timeoutIgnored: true });

    // dynamic binary throws a clear error only when the branch actually runs
    const rDyn = spawnSync('bun', [cliEntry, '--mode', 'hit-dynamic', '--stdout-format', 'json'], { cwd: dir, env, encoding: 'utf8' });
    expect({ status: rDyn.status, err: rDyn.stderr }).toMatchObject({ status: 0 });
    const dynOut = JSON.parse(rDyn.stdout.trim());
    expect(dynOut.caught).toBe(true);
    expect(dynOut.name).toBe('PipelineError');
    expect(dynOut.code).toBe('INVALID_BINARY');
    expect(dynOut.message).toContain('dynamic pipeline binary');
  }, 120_000);

  test('B3, B5, Defects 1/2/6/7, exact error text, & BPMN: multibyte 4 MB, 20 MiB EPIPE, null cwd/args/env, object env InputError, opt-in stderr: forward, byte-identical error text, ~ expansion', () => {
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
              console.error('DISCARDED_BY_DEFAULT');
              const unit = 'Türkiye ğşüöçİ 日本語テスト 🚀🎉 ';
              const text = unit.repeat(90000);
              process.stdout.write(JSON.stringify({ text }) + '\\n');
          result: out
          return:
            length: e::v.out.text.length
            fffd: e::(v.out.text.match(/\\uFFFD/g) || []).length
            starts: e::v.out.text.startsWith('Türkiye ğşüöçİ 日本語テスト 🚀🎉 ')

    - m-stderr-forward:
        if::e::v.mode === 'stderr-forward':
          pipeline: bun
          args:
            - -e
            - 'console.error("FORWARDED_LINE");'
          format: text
          stderr: forward
          result: out
          return:
            text: v::out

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

    - m-empty-err:
        if::e::v.mode === 'empty-err':
          call: catch-empty-err
          return: e::result?.value

    - m-large-stderr-err:
        if::e::v.mode === 'large-stderr-err':
          call: catch-large-stderr-err
          return: e::result?.value

    - m-bad-json:
        if::e::v.mode === 'bad-json':
          call: catch-bad-json
          return: e::result?.value

    - m-null-compat:
        if::e::v.mode === 'null-compat':
          pipeline: ${IS_WIN ? '~/bin/tilde-echo.cmd' : '~/bin/tilde-echo'}
          args: e::null
          cwd: e::""
          env:
            KEEP: "yes"
            DROP_NULL: e::null
            DROP_UNDEF: e::undefined
          result: out
          return: v::out

    - m-null-env:
        if::e::v.mode === 'null-env':
          pipeline: bun
          args:
            - -e
            - 'process.stdout.write(JSON.stringify({ keep: process.env.KEEP, hasNull: "DROP_NULL" in process.env, hasUndef: "DROP_UNDEF" in process.env }) + "\\n");'
          cwd: e::null
          env:
            KEEP: "yes"
            DROP_NULL: e::null
            DROP_UNDEF: e::undefined
          result: out
          return: v::out

    - m-object-env:
        if::e::v.mode === 'object-env':
          call: catch-object-env
          return: e::result?.value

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
            - 'process.stderr.write("REFUSED_EARLY\\n"); process.exit(7);'
          input: e::'B'.repeat(20 * 1024 * 1024)
          return: e::result?.value
        except:
          return:
            caught: true
            name: e::error.name
            code: e::error.code
            message: e::error.message
            stderrTail: e::error.stderrTail

catch-empty-err:
  steps:
    - t:
        try:
          pipeline: bun
          args:
            - -e
            - 'process.exit(4);'
          return: e::result?.value
        except:
          return:
            caught: true
            name: e::error.name
            code: e::error.code
            message: e::error.message

catch-large-stderr-err:
  steps:
    - t:
        try:
          pipeline: bun
          args:
            - -e
            - 'process.stderr.write("X".repeat(6000) + "TAIL_END\\n"); process.exit(5);'
          return: e::result?.value
        except:
          return:
            caught: true
            message: e::error.message
            stderrTail: e::error.stderrTail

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
            stderrTail: e::error.stderrTail

catch-object-env:
  steps:
    - t:
        try:
          pipeline: bun
          args: ['-e', 'process.stdout.write("{}\\n")']
          env:
            BAD: { nested: 1 }
          return: e::result?.value
        except:
          return:
            caught: true
            name: e::error.name
            message: e::error.message
`,
    }, { bpmn: true });

    expect({ status: res.status, out: res.stdout, err: res.stderr }).toMatchObject({ status: 0 });
    expect(fs.readFileSync(path.join(dir, 'fnet', 'flows.bpmn'), 'utf8')).toContain('bpmn:serviceTask');

    const cliEntry = path.join(dir, '.workspace', 'dist', 'cli', 'esm', 'index.js');
    const runEnv = { ...env, HOME: fakeHome, USERPROFILE: fakeHome, DROP_NULL: 'inherited', DROP_UNDEF: 'inherited' };

    // 1. Defect 1 + B5 default (4+ MB multibyte stdout intact; stderr discarded on success by default)
    const rMulti = spawnSync('bun', [cliEntry, '--mode', 'multibyte', '--stdout-format', 'json'], {
      cwd: dir, env: runEnv, encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 * 1024,
    });
    expect({ status: rMulti.status, err: rMulti.stderr }).toMatchObject({ status: 0 });
    const expectedUnit = 'Türkiye ğşüöçİ 日本語テスト 🚀🎉 ';
    const multiOut = JSON.parse(rMulti.stdout.trim());
    expect(multiOut.fffd).toBe(0);
    expect(multiOut.starts).toBe(true);
    expect(multiOut.length).toBe(expectedUnit.length * 90000);
    expect(rMulti.stderr).toBe(''); // B5: discarded on success by default

    // 2. B5 opt-in stderr: forward works on empty format: text
    const rFwd = spawnSync('bun', [cliEntry, '--mode', 'stderr-forward', '--stdout-format', 'json'], {
      cwd: dir, env: runEnv, encoding: 'utf8', timeout: 20_000,
    });
    expect({ status: rFwd.status, err: rFwd.stderr }).toMatchObject({ status: 0 });
    expect(JSON.parse(rFwd.stdout.trim())).toEqual({ text: '' });
    expect(rFwd.stderr).toContain('[m-stderr-forward] FORWARDED_LINE');

    // 3. Defect 2 (20 MiB EPIPE safe on exit 0 and exit 7) + exact error message with untrimmed stderr
    const rEpipeOk = spawnSync('bun', [cliEntry, '--mode', 'epipe-ok', '--stdout-format', 'json'], {
      cwd: dir, env: runEnv, encoding: 'utf8', timeout: 30_000,
    });
    expect({ status: rEpipeOk.status, err: rEpipeOk.stderr }).toMatchObject({ status: 0 });
    expect(JSON.parse(rEpipeOk.stdout.trim())).toEqual({ earlyExit: true });

    const rEpipeErr = spawnSync('bun', [cliEntry, '--mode', 'epipe-err', '--stdout-format', 'json'], {
      cwd: dir, env: runEnv, encoding: 'utf8', timeout: 30_000,
    });
    expect({ status: rEpipeErr.status, err: rEpipeErr.stderr }).toMatchObject({ status: 0 });
    expect(JSON.parse(rEpipeErr.stdout.trim())).toEqual({
      caught: true,
      name: 'PipelineError',
      code: 7,
      message: "Pipeline 'bun' exited with code 7: REFUSED_EARLY\n",
      stderrTail: 'REFUSED_EARLY',
    });

    // 4. Exact error text: empty stderr still keeps `: ` and >4 KiB stderr is NOT truncated in message
    const rEmptyErr = spawnSync('bun', [cliEntry, '--mode', 'empty-err', '--stdout-format', 'json'], {
      cwd: dir, env: runEnv, encoding: 'utf8', timeout: 20_000,
    });
    expect(JSON.parse(rEmptyErr.stdout.trim())).toEqual({
      caught: true,
      name: 'PipelineError',
      code: 4,
      message: "Pipeline 'bun' exited with code 4: ",
    });

    const rLargeErr = spawnSync('bun', [cliEntry, '--mode', 'large-stderr-err', '--stdout-format', 'json'], {
      cwd: dir, env: runEnv, encoding: 'utf8', timeout: 20_000,
    });
    const largeErr = JSON.parse(rLargeErr.stdout.trim());
    expect(largeErr.caught).toBe(true);
    expect(largeErr.message).toBe(`Pipeline 'bun' exited with code 5: ${'X'.repeat(6000)}TAIL_END\n`);
    expect(largeErr.stderrTail.length).toBeLessThanOrEqual(4096);
    expect(largeErr.stderrTail.endsWith('TAIL_END')).toBe(true);

    // 5. Exact JSON parse error text + stderrTail on error object (not in message)
    const rBadJson = spawnSync('bun', [cliEntry, '--mode', 'bad-json', '--stdout-format', 'json'], {
      cwd: dir, env: runEnv, encoding: 'utf8', timeout: 20_000,
    });
    const badJson = JSON.parse(rBadJson.stdout.trim());
    expect(badJson.caught).toBe(true);
    expect(badJson.name).toBe('PipelineError');
    expect(badJson.code).toBe('INVALID_OUTPUT');
    expect(badJson.message).toMatch(/^Failed to parse pipeline output as JSON: /);
    expect(badJson.message).not.toContain('DIAG_BEFORE_BAD_JSON');
    expect(badJson.stderrTail).toBe('DIAG_BEFORE_BAD_JSON');

    // 6. B3: null args, ""/null cwd, null/undefined env values omitted, object env -> InputError
    const rNullCompat = spawnSync('bun', [cliEntry, '--mode', 'null-compat', '--stdout-format', 'json'], {
      cwd: dir, env: runEnv, encoding: 'utf8', timeout: 20_000,
    });
    expect({ status: rNullCompat.status, err: rNullCompat.stderr }).toMatchObject({ status: 0 });
    expect(JSON.parse(rNullCompat.stdout.trim())).toEqual({ fromTilde: true });

    const rNullEnv = spawnSync('bun', [cliEntry, '--mode', 'null-env', '--stdout-format', 'json'], {
      cwd: dir, env: runEnv, encoding: 'utf8', timeout: 20_000,
    });
    expect({ status: rNullEnv.status, err: rNullEnv.stderr }).toMatchObject({ status: 0 });
    expect(JSON.parse(rNullEnv.stdout.trim())).toEqual({ keep: 'yes', hasNull: false, hasUndef: false });

    const rObjEnv = spawnSync('bun', [cliEntry, '--mode', 'object-env', '--stdout-format', 'json'], {
      cwd: dir, env: runEnv, encoding: 'utf8', timeout: 20_000,
    });
    const objEnv = JSON.parse(rObjEnv.stdout.trim());
    expect(objEnv.caught).toBe(true);
    expect(objEnv.name).toBe('InputError');

    // 7. Defect 7 (~ expansion on binary path)
    const rTilde = spawnSync('bun', [cliEntry, '--mode', 'tilde', '--stdout-format', 'json'], {
      cwd: dir, env: runEnv, encoding: 'utf8', timeout: 20_000,
    });
    expect({ status: rTilde.status, err: rTilde.stderr }).toMatchObject({ status: 0 });
    expect(JSON.parse(rTilde.stdout.trim())).toEqual({ fromTilde: true });
  }, 180_000);

  test.skipIf(IS_WIN)('B1, B2, Defects 3/4/5: PTY /dev/tty preserved by default, descendant tree-kill without setsid, opt-in isolate: true, late/streaming output + 5s idle warning, and SIGKILL reporting', async () => {
    const markerDir = makeTempDir('fnet-319-markers-');
    const timeoutGcPidFile = path.join(markerDir, 'timeout-gc.pid');
    const isolateGcPidFile = path.join(markerDir, 'isolate-gc.pid');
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
    - mode: late
  steps:
    - m-tty:
        if::e::v.mode === 'tty':
          pipeline: sh
          args:
            - -c
            - 'IFS= read -r line < /dev/tty && printf "{\\"tty\\":\\"%s\\"}\\n" "$line"'
          result: out
          return: v::out

    - m-late:
        if::e::v.mode === 'late':
          pipeline: sh
          args:
            - -c
            - '(sleep 0.5; echo "{\\"late\\":true}") &'
          result: out
          return: v::out

    - m-stream:
        if::e::v.mode === 'stream':
          pipeline: sh
          args:
            - -c
            - '(i=0; while [ $i -lt 60 ]; do echo "x$i"; i=$((i+1)); done) &'
          format: text
          result: out
          return:
            lines: e::v.out.split('\\n').length
            first: e::v.out.split('\\n')[0]
            last: e::v.out.split('\\n')[v.out.split('\\n').length - 1]

    - m-silent-holder:
        if::e::v.mode === 'silent-holder':
          pipeline: sh
          args:
            - -c
            - 'sleep 20 & echo "{\\"held\\":true}"'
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

    - m-isolate-timeout:
        if::e::v.mode === 'isolate-timeout':
          call: catch-isolate-timeout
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
            stderrTail: e::error.stderrTail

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

catch-isolate-timeout:
  steps:
    - t:
        try:
          pipeline: sh
          args:
            - -c
            - 'sleep 30 & echo $! > ${isolateGcPidFile}; wait'
          isolate: true
          timeout: 300ms
          return: e::result?.value
        except:
          return:
            caught: true
            name: e::error.name
            code: e::error.code

run-for-sigterm:
  steps:
    - t:
        try:
          pipeline: sh
          args:
            - -c
            - 'sleep 30 & echo $! > ${sigtermGcPidFile}; echo "READY" >&2; wait'
          stderr: forward
          return: e::result?.value
        except:
          call: use:e::(() => { process.getBuiltinModule('node:fs').writeFileSync(${JSON.stringify(exceptRanMarker)}, '1'); return true; })
          return: { caught: true }
`,
    });

    expect({ status: res.status, err: res.stderr }).toMatchObject({ status: 0 });
    const cliEntry = path.join(dir, '.workspace', 'dist', 'cli', 'esm', 'index.js');

    // B1: Controlling terminal (/dev/tty) works under a real PTY when detached: false (default)
    if (HAS_PYTHON3) {
      const pyPtyScript = `
import os, pty, select, sys, time
pid, fd = pty.fork()
if pid == 0:
    os.execlp('bun', 'bun', sys.argv[1], '--mode', 'tty', '--stdout-format', 'json')
time.sleep(0.25)
os.write(fd, b'from-tty\\n')
chunks = []
deadline = time.time() + 10
while time.time() < deadline:
    r, _, _ = select.select([fd], [], [], 0.2)
    if r:
        try:
            data = os.read(fd, 4096)
            if not data:
                break
            chunks.append(data)
        except OSError:
            break
    else:
        wpid, status = os.waitpid(pid, os.WNOHANG)
        if wpid != 0:
            break
else:
    os.kill(pid, 9)
    sys.exit(124)
try:
    _, status = os.waitpid(pid, 0)
except ChildProcessError:
    pass
sys.stdout.buffer.write(b''.join(chunks))
sys.exit(os.waitstatus_to_exitcode(status))
`;
      const rTty = spawnSync('python3', ['-c', pyPtyScript, cliEntry], { cwd: dir, env, encoding: 'utf8', timeout: 15_000 });
      expect({ status: rTty.status, out: rTty.stdout, err: rTty.stderr }).toMatchObject({ status: 0 });
      expect(rTty.stdout).toContain('"tty": "from-tty"');
    }

    // B2a: Late output from background child (0.5 s after parent exit) is NOT truncated
    const rLate = spawnSync('bun', [cliEntry, '--mode', 'late', '--stdout-format', 'json'], {
      cwd: dir, env, encoding: 'utf8', timeout: 10_000,
    });
    expect({ status: rLate.status, err: rLate.stderr }).toMatchObject({ status: 0 });
    expect(JSON.parse(rLate.stdout.trim())).toEqual({ late: true });

    // B2b: Streaming 60 lines from background child reads ALL 60 lines to EOF
    const rStream = spawnSync('bun', [cliEntry, '--mode', 'stream', '--stdout-format', 'json'], {
      cwd: dir, env, encoding: 'utf8', timeout: 10_000,
    });
    expect({ status: rStream.status, err: rStream.stderr }).toMatchObject({ status: 0 });
    expect(JSON.parse(rStream.stdout.trim())).toEqual({ lines: 60, first: 'x0', last: 'x59' });

    // B2c: Silent pipe-holder releases at ~5 s idle (not 20 s) AND prints loud stderr warning naming the step
    const t0 = Date.now();
    const rHeld = spawnSync('bun', [cliEntry, '--mode', 'silent-holder', '--stdout-format', 'json'], {
      cwd: dir, env, encoding: 'utf8', timeout: 15_000,
    });
    const elapsedHeld = Date.now() - t0;
    expect({ status: rHeld.status, out: rHeld.stdout }).toMatchObject({ status: 0 });
    expect(JSON.parse(rHeld.stdout.trim())).toEqual({ held: true });
    expect(elapsedHeld).toBeGreaterThanOrEqual(4500);
    expect(elapsedHeld).toBeLessThan(10000);
    expect(rHeld.stderr).toContain('[m-silent-holder] stopped waiting for output 5 s after exit; a background process still holds stdout');

    // Defect 5: signal exit reports SIGKILL (not `code null`) + stderrTail
    const rSig = spawnSync('bun', [cliEntry, '--mode', 'sigkill', '--stdout-format', 'json'], {
      cwd: dir, env, encoding: 'utf8', timeout: 10_000,
    });
    expect({ status: rSig.status, err: rSig.stderr }).toMatchObject({ status: 0 });
    const sigOut = JSON.parse(rSig.stdout.trim());
    expect(sigOut.caught).toBe(true);
    expect(sigOut.name).toBe('PipelineError');
    expect(sigOut.code).toBe('SIGKILL');
    expect(sigOut.signal).toBe('SIGKILL');
    expect(sigOut.message).toBe("Pipeline 'sh' terminated by signal SIGKILL: DYING_BY_SIGKILL\n");
    expect(sigOut.stderrTail).toBe('DYING_BY_SIGKILL');

    // B1 + Defect 3a: default (non-isolated) timeout kills descendant tree (grandchild dead!)
    const rTo = spawnSync('bun', [cliEntry, '--mode', 'timeout', '--stdout-format', 'json'], {
      cwd: dir, env, encoding: 'utf8', timeout: 15_000,
    });
    expect({ status: rTo.status, err: rTo.stderr }).toMatchObject({ status: 0 });
    expect(JSON.parse(rTo.stdout.trim())).toEqual({ caught: true, name: 'PipelineError', code: 'TIMEOUT' });
    const timeoutGcPid = Number(fs.readFileSync(timeoutGcPidFile, 'utf8').trim());
    expect(await waitForPidDead(timeoutGcPid, 5000)).toBe(true);

    // B1 opt-in isolate: true timeout kills process group (grandchild dead!)
    const rIsoTo = spawnSync('bun', [cliEntry, '--mode', 'isolate-timeout', '--stdout-format', 'json'], {
      cwd: dir, env, encoding: 'utf8', timeout: 15_000,
    });
    expect({ status: rIsoTo.status, err: rIsoTo.stderr }).toMatchObject({ status: 0 });
    expect(JSON.parse(rIsoTo.stdout.trim())).toEqual({ caught: true, name: 'PipelineError', code: 'TIMEOUT' });
    const isolateGcPid = Number(fs.readFileSync(isolateGcPidFile, 'utf8').trim());
    expect(await waitForPidDead(isolateGcPid, 5000)).toBe(true);

    // B1 + Defect 3b: parent SIGTERM kills non-isolated child + grandchild (no orphans) and skips except:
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

    // Defect 3c: AbortController cancellation (engine.signal) kills descendant tree and rejects with CANCELLED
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
