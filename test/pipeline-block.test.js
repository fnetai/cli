import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { bunNoInstallArgs } from './helpers/bun-workspace.js';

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

function makeEnv(extraEnv = {}) {
  const baseEnv = { ...process.env };
  const existingPath = baseEnv.PATH || baseEnv.Path || '';
  if (IS_WIN) delete baseEnv.Path;
  const bunBinDir = path.dirname(process.execPath);
  const fullPath = [path.join(ROOT, 'node_modules', '.bin'), bunBinDir, existingPath]
    .filter(Boolean)
    .join(path.delimiter);
  return {
    ...baseEnv,
    PATH: fullPath,
    NO_COLOR: '1',
    BUN_INSTALL_CACHE_DIR,
    ...extraEnv,
  };
}

function buildFlow(files, { mode = 'build', bpmn = false } = {}) {
  const dir = makeTempDir('fnet-319-flow-', files);
  const env = makeEnv();
  const args = [FNET_CLI, 'build'];
  if (mode === 'file') args.push('--mode', 'file');
  if (bpmn) args.push('--bpmn');
  const res = spawnSync(process.execPath, args, { cwd: dir, env, encoding: 'utf8', timeout: 120_000 });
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
    const tildeBinRel = IS_WIN ? '~/bin/tilde-host.exe' : '~/bin/tilde-echo';
    const tildeScript = path.join(helperDir, IS_WIN ? 'tilde-host.exe' : 'tilde-echo');
    if (IS_WIN) {
      const hostExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'hostname.exe');
      fs.copyFileSync(hostExe, tildeScript);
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
          pipeline: ${tildeBinRel}
          args: e::null
          cwd: e::""
          ${IS_WIN ? 'format: text' : 'format: json'}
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
          pipeline: ${tildeBinRel}
          ${IS_WIN ? 'format: text' : 'format: json'}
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
    if (IS_WIN) {
      expect(typeof JSON.parse(rNullCompat.stdout.trim())).toBe('string');
      expect(JSON.parse(rNullCompat.stdout.trim()).length).toBeGreaterThan(0);
    } else {
      expect(JSON.parse(rNullCompat.stdout.trim())).toEqual({ fromTilde: true });
    }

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
    if (IS_WIN) {
      expect(typeof JSON.parse(rTilde.stdout.trim())).toBe('string');
      expect(JSON.parse(rTilde.stdout.trim()).length).toBeGreaterThan(0);
    } else {
      expect(JSON.parse(rTilde.stdout.trim())).toEqual({ fromTilde: true });
    }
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
    const { default: CancelEngine } = await import(pathToFileURL(cancelEntry).href);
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

  test('#338 unit: PID-identity verification skips reused PIDs, handles /proc stat & ps lstart, tracks reparented grandchildren and post-snapshot forks', async () => {
    const { dir, res } = buildFlow({
      'fnet.yml': 'name: tree-unit\nfeatures:\n  print_steps: false\n  s::runtime.type: bun\n',
      'fnet/flows.yaml': `main:
  steps:
    - p:
        pipeline: bun
        args: ['-e', 'console.log("{}")']
        return: e::result?.value
`,
    }, { mode: 'file' });
    expect({ status: res.status, err: res.stderr }).toMatchObject({ status: 0 });

    const callBinPath = path.join(dir, '.workspace', 'src', 'default', 'call-bin.js');
    const { __processTreeInternals } = await import(pathToFileURL(callBinPath).href);
    const { parseProcStat, parsePsOutput, reconcileTrackedTree } = __processTreeInternals;

    // 1. Linux /proc/<pid>/stat parser handles spaces and nested parentheses inside comm + pgid (field 5)
    const statLine = '4242 (my (weird) proc) S 1000 555 1000 0 -1 4194304 10 0 0 0 1 2 0 0 20 0 1 0 98765432 1024 10 18446744073709551615 0 0';
    expect(parseProcStat(statLine)).toEqual({
      pid: 4242,
      ppid: 1000,
      pgid: 555,
      zombie: false,
      startId: 'proc:98765432',
      startTick: 98765432,
      startSec: null,
    });
    const zombieLine = '4243 (defunct) Z 1000 555 1000 0 -1 4194304 10 0 0 0 1 2 0 0 20 0 1 0 98765499 0 0';
    expect(parseProcStat(zombieLine)?.zombie).toBe(true);

    // 2. macOS/BSD ps output parser extracts pid, ppid, pgid, zombie flag, and normalized lstart
    const psOut = [
      '  1000     1  555 S    Thu Dec 17 23:00:01 2026',
      '  2000  1000  555 S    Thu Dec 17 23:00:02 2026',
      '  3000  2000  555 Z+   Thu Dec 17 23:00:03 2026',
    ].join('\n');
    const parsedPs = parsePsOutput(psOut);
    expect(parsedPs.byPid.get(2000)).toEqual({
      pid: 2000,
      ppid: 1000,
      pgid: 555,
      zombie: false,
      startId: 'ps:Thu Dec 17 23:00:02 2026',
      startTick: null,
      startSec: Math.floor(Date.parse('Thu Dec 17 23:00:02 2026') / 1000),
    });
    expect(parsedPs.byPid.get(3000)?.zombie).toBe(true);

    // 3. Initial discovery: root 1000 -> child 2000 -> grandchild 3000
    const tracked = new Map();
    const snap1 = parsePsOutput([
      '  1000     1  555 S    Thu Dec 17 23:00:01 2026',
      '  2000  1000  555 S    Thu Dec 17 23:00:02 2026',
      '  3000  2000  555 S    Thu Dec 17 23:00:03 2026',
    ].join('\n'));
    const r1 = reconcileTrackedTree(tracked, snap1, {
      rootPid: 1000,
      rootExited: false,
      rootStartId: null,
      selfPidOverride: 500,
    });
    expect(r1.rootStartId).toBe('ps:Thu Dec 17 23:00:01 2026');
    // Deepest-descendant-first: 3000, 2000, 1000
    expect(r1.verifiedPids).toEqual([3000, 2000, 1000]);

    // 4. Item 1 (PID reuse) + Item 2 (reparented grandchild) + Item 3 (post-snapshot fork):
    //    - Root 1000 exited and was REUSED by unrelated process with a newer lstart!
    //    - Child 2000 exited and was REUSED by unrelated process with a newer lstart (which even has its own child 2999)!
    //    - Grandchild 3000 survived, got reparented to init (ppid=1) with SAME lstart, and forked 4000!
    const snap2 = parsePsOutput([
      '  1000     1  999 S    Thu Dec 17 23:00:05 2026',
      '  2000     1  999 S    Thu Dec 17 23:00:05 2026',
      '  2999  2000  999 S    Thu Dec 17 23:00:05 2026',
      '  3000     1  555 S    Thu Dec 17 23:00:03 2026',
      '  4000  3000  555 S    Thu Dec 17 23:00:04 2026',
    ].join('\n'));
    const r2 = reconcileTrackedTree(tracked, snap2, {
      rootPid: 1000,
      rootExited: true,
      rootStartId: r1.rootStartId,
      selfPidOverride: 500,
    });
    // Reused 1000, reused 2000, and unrelated 2999 MUST NOT be signaled!
    // Reparented 3000 and its post-snapshot fork 4000 MUST be verified deepest-first!
    expect(r2.verifiedPids).toEqual([4000, 3000]);
    expect(r2.newlyAdded).toEqual([4000]);
    expect(tracked.has(1000)).toBe(false);
    expect(tracked.has(2000)).toBe(false);
    expect(tracked.has(2999)).toBe(false);

    // 5. #339 parent-signal pgid init-orphan adoption rule + pre-spawn baseline (#470):
    //    Only on parent-signal path (`adoptInitOrphansInPgid: true`) WITH a valid pre-spawn baseline,
    //    adopt ppid===1 in selfPgid absent from baseline and started >= stepSpawn.
    const stepSpawnSec = Math.floor(Date.parse('Thu Dec 17 23:00:10 2026') / 1000);
    const snapPgid = parsePsOutput([
      '   500     1  555 S    Thu Dec 17 23:00:05 2026', // self (flow) -> NEVER adopted
      '   501     1  555 S    Thu Dec 17 23:00:08 2026', // older than stepSpawn -> NOT adopted
      '   502     1  777 S    Thu Dec 17 23:00:12 2026', // different pgid -> NOT adopted
      '   503   888  555 S    Thu Dec 17 23:00:12 2026', // ppid !== 1 (subreaper) -> NOT adopted
      '   504     1  555 S    Thu Dec 17 23:00:10 2026', // same pgid, ppid===1, absent from baseline, start == stepSpawn -> ADOPTED
      '   505   504  555 S    Thu Dec 17 23:00:11 2026', // child of adopted 504 -> ADOPTED via BFS
      '   506     1  555 Z    Thu Dec 17 23:00:12 2026', // zombie -> NOT adopted
      '   507     1  555 S    Thu Dec 17 23:00:10 2026', // same second as stepSpawn, PRESENT in pre-spawn baseline -> NOT adopted!
    ].join('\n'));
    const preSpawnBaseline = new Map([
      [500, 'ps:Thu Dec 17 23:00:05 2026'],
      [501, 'ps:Thu Dec 17 23:00:08 2026'],
      [507, 'ps:Thu Dec 17 23:00:10 2026'],
    ]);

    // Timeout / abort path (`adoptInitOrphansInPgid: false`): adopts NOTHING!
    const trackedTimeout = new Map();
    const rTimeout = reconcileTrackedTree(trackedTimeout, snapPgid, {
      rootPid: 600,
      rootExited: true,
      adoptInitOrphansInPgid: false,
      preSpawnPgidBaseline: preSpawnBaseline,
      stepSpawnEpochSec: stepSpawnSec,
      selfPidOverride: 500,
      selfPgidOverride: 555,
    });
    expect(rTimeout.verifiedPids).toEqual([]);

    // Missing/failed baseline (`preSpawnPgidBaseline: null`): pgid adoption disabled -> adopts NOTHING!
    const trackedNoBase = new Map();
    const rNoBase = reconcileTrackedTree(trackedNoBase, snapPgid, {
      rootPid: 600,
      rootExited: true,
      adoptInitOrphansInPgid: true,
      preSpawnPgidBaseline: null,
      stepSpawnEpochSec: stepSpawnSec,
      selfPidOverride: 500,
      selfPgidOverride: 555,
    });
    expect(rNoBase.verifiedPids).toEqual([]);

    // Parent-signal path (`adoptInitOrphansInPgid: true`) with baseline: adopts 504 + child 505 ONLY (skips same-second 507)!
    const trackedSig = new Map();
    const rSig = reconcileTrackedTree(trackedSig, snapPgid, {
      rootPid: 600,
      rootExited: true,
      adoptInitOrphansInPgid: true,
      preSpawnPgidBaseline: preSpawnBaseline,
      stepSpawnEpochSec: stepSpawnSec,
      selfPidOverride: 500,
      selfPgidOverride: 555,
    });
    expect(rSig.verifiedPids).toEqual([505, 504]);
  }, 60_000);

  test.skipIf(IS_WIN)('#338 items 1-5: PID-reuse safety before SIGKILL, PTY Ctrl+C kills background grandchildren, post-snapshot fork in TERM handler, Linux /proc & missing-ps warning, async non-blocking escalation', async () => {
    const markerDir = makeTempDir('fnet-338-markers-');
    const ctrlcGcPid1 = path.join(markerDir, 'ctrlc-gc1.pid');
    const ctrlcGcPid2 = path.join(markerDir, 'ctrlc-gc2.pid');
    const forkGcPid = path.join(markerDir, 'fork-gc.pid');
    const forkGgcPid = path.join(markerDir, 'fork-ggc.pid');
    const nopsChildPid = path.join(markerDir, 'nops-child.pid');
    const nopsGcPid = path.join(markerDir, 'nops-gc.pid');
    const stubbornPid = path.join(markerDir, 'stubborn.pid');

    const forkGcScript = path.join(markerDir, 'fork-gc.mjs');
    fs.writeFileSync(
      forkGcScript,
      `import fs from 'node:fs';
import { spawn } from 'node:child_process';
let forked = false;
process.on('SIGTERM', () => {
  if (forked) return;
  forked = true;
  const ggc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  const tmp = ${JSON.stringify(`${forkGgcPid}.tmp`)};
  fs.writeFileSync(tmp, String(ggc.pid));
  fs.renameSync(tmp, ${JSON.stringify(forkGgcPid)});
});
const gcTmp = ${JSON.stringify(`${forkGcPid}.tmp`)};
fs.writeFileSync(gcTmp, String(process.pid));
fs.renameSync(gcTmp, ${JSON.stringify(forkGcPid)});
setTimeout(() => {}, 30000);
`,
      'utf8'
    );

    const { dir, res, env } = buildFlow({
      'fnet.yml': 'name: pipe-338\nfeatures:\n  print_steps: false\n  s::runtime.type: bun\n',
      'fnet/flows.yaml': `main:
  params:
    - mode: ctrlc-held
    - delay: "0.2"
    - pidfile: ""
    - earlier_pidfile: ""
    - stdio: held
  steps:
    - m-ctrlc-held:
        if::e::v.mode === 'ctrlc-held':
          pipeline: sh
          args:
            - -c
            - 'sleep 30 & echo $! > ${ctrlcGcPid1}; echo READY >&2; wait'
          stderr: forward
          return: e::result?.value

    - m-ctrlc-closed-stdio:
        if::e::v.mode === 'ctrlc-closed-stdio':
          pipeline: sh
          args:
            - -c
            - 'sleep 30 >/dev/null 2>&1 & echo $! > ${ctrlcGcPid2}; echo READY >&2; wait'
          stderr: forward
          return: e::result?.value

    - m-fork-in-term:
        if::e::v.mode === 'fork-in-term':
          pipeline: sh
          args:
            - -c
            - '${process.execPath} ${forkGcScript} & wait'
          result: out
          return: v::out

    - m-no-ps:
        if::e::v.mode === 'no-ps':
          call: catch-no-ps
          return: e::result?.value

    - m-stubborn:
        if::e::v.mode === 'stubborn':
          call: catch-stubborn
          return: e::result?.value

    - m-parallel-backoff:
        if::e::v.mode === 'parallel-backoff':
          call: four-parallel
          return: e::result?.value

    - m-killpg-delay:
        if::e::v.mode === 'killpg-delay':
          pipeline: sh
          args:
            - -c
            - 'sleep "$1"; if [ "$3" = "closed" ]; then sleep 30 >/dev/null 2>&1 & else sleep 30 & fi; p=$!; printf "%s" "$p" > "$2.tmp"; mv "$2.tmp" "$2"; wait'
            - _
            - e::String(v.delay)
            - e::String(v.pidfile)
            - e::String(v.stdio || 'held')
          result: out
          return: v::out

    - m-earlier-step-survives:
        if::e::v.mode === 'earlier-step-survives':
          call: two-steps-same-second
          args:
            earlier_pidfile: v::earlier_pidfile
            pidfile: v::pidfile
          return: e::result?.value

    - m-pipe-sibling:
        if::e::v.mode === 'pipe-sibling':
          call: wait-sibling-then-step
          args:
            earlier_pidfile: v::earlier_pidfile
            pidfile: v::pidfile
          return: e::result?.value

two-steps-same-second:
  params:
    - earlier_pidfile
    - pidfile
  steps:
    - s1:
        pipeline: sh
        args:
          - -c
          - 'trap "" HUP; sleep 60 >/dev/null 2>&1 & p=$!; printf "%s" "$p" > "$1.tmp"; mv "$1.tmp" "$1"; echo ok'
          - _
          - e::String(v.earlier_pidfile)
        format: text
        result: out1
    - s2:
        pipeline: sh
        args:
          - -c
          - 'sleep 60 & p=$!; printf "%s" "$p" > "$1.tmp"; mv "$1.tmp" "$1"; wait'
          - _
          - e::String(v.pidfile)
        result: out2
        return: v::out2

wait-sibling-then-step:
  params:
    - earlier_pidfile
    - pidfile
  steps:
    - wait-sib:
        call: use:e::(async ({ file }) => { const fs = process.getBuiltinModule('node:fs'); const dl = Date.now() + 5000; while (!fs.existsSync(file) && Date.now() < dl) await new Promise((r) => setTimeout(r, 5)); return true; })
        args:
          file: v::earlier_pidfile
    - step-after-sib:
        pipeline: sh
        args:
          - -c
          - 'sleep 60 & p=$!; printf "%s" "$p" > "$1.tmp"; mv "$1.tmp" "$1"; wait'
          - _
          - e::String(v.pidfile)
        result: out
        return: v::out

four-parallel:
  steps:
    - fan:
        parallel:
          - p1:
              pipeline: sh
              args: ['-c', 'sleep 1.4; echo ok1']
              format: text
          - p2:
              pipeline: sh
              args: ['-c', 'sleep 1.4; echo ok2']
              format: text
          - p3:
              pipeline: sh
              args: ['-c', 'sleep 1.4; echo ok3']
              format: text
          - p4:
              pipeline: sh
              args: ['-c', 'sleep 1.4; echo ok4']
              format: text
        return: { ok: 4 }

catch-no-ps:
  steps:
    - t:
        try:
          pipeline: sh
          args:
            - -c
            - 'echo $$ > ${nopsChildPid}; sleep 30 & echo $! > ${nopsGcPid}; wait'
          timeout: 300ms
          return: e::result?.value
        except:
          return:
            caught: true
            code: e::error.code

catch-stubborn:
  steps:
    - t:
        try:
          pipeline: sh
          args:
            - -c
            - 'trap "" TERM; echo $$ > ${stubbornPid}; sleep 30'
          timeout: 250ms
          return: e::result?.value
        except:
          return:
            caught: true
            code: e::error.code
`,
    });
    expect({ status: res.status, err: res.stderr }).toMatchObject({ status: 0 });
    const cliEntry = path.join(dir, '.workspace', 'dist', 'cli', 'esm', 'index.js');

    // Item 2: Terminal Ctrl+C (\x03) in a real PTY kills background grandchildren (both stdio-held and stdio-closed)!
    if (HAS_PYTHON3) {
      const pyCtrlC = `
import os, pty, select, sys, time
cli_entry, mode, pid_file = sys.argv[1], sys.argv[2], sys.argv[3]
pid, fd = pty.fork()
if pid == 0:
    os.execlp('bun', 'bun', cli_entry, '--mode', mode, '--stdout-format', 'json')
buf = b''
ready_at = None
sent = False
deadline = time.time() + 12
status = None
while time.time() < deadline:
    r, _, _ = select.select([fd], [], [], 0.05)
    if r:
        try:
            data = os.read(fd, 4096)
            if not data:
                break
            buf += data
        except OSError:
            break
    if not sent and b'READY' in buf and os.path.exists(pid_file) and os.path.getsize(pid_file) > 0:
        if ready_at is None:
            ready_at = time.time()
        elif time.time() - ready_at >= 0.2:
            os.write(fd, b'\\x03')
            sent = True
    wpid, st = os.waitpid(pid, os.WNOHANG)
    if wpid != 0:
        status = st
        break
else:
    os.kill(pid, 9)
    sys.exit(124)
if status is None:
    _, status = os.waitpid(pid, 0)
if os.WIFSIGNALED(status):
    sys.exit(128 + os.WTERMSIG(status))
sys.exit(os.WEXITSTATUS(status))
`;
      for (const [mode, pidFile] of [
        ['ctrlc-held', ctrlcGcPid1],
        ['ctrlc-closed-stdio', ctrlcGcPid2],
      ]) {
        const r = spawnSync('python3', ['-c', pyCtrlC, cliEntry, mode, pidFile], {
          cwd: dir, env, encoding: 'utf8', timeout: 20_000,
        });
        expect({ mode, status: r.status, err: r.stderr }).toMatchObject({ mode, status: 130 });
        expect(fs.existsSync(pidFile)).toBe(true);
        const gcPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
        expect(gcPid).toBeGreaterThan(1);
        expect(await waitForPidDead(gcPid, 6000)).toBe(true);
      }
    }

    // Item 3: Grandchild forks a great-grandchild inside its SIGTERM handler after root exits;
    // wait for readiness (forkGcPid atomically written after SIGTERM handler installs), then abort.
    // Re-scanning from trackedPids catches and kills BOTH grandchild and great-grandchild!
    const engineEntry = path.join(dir, '.workspace', 'dist', 'default', 'esm', 'index.js');
    const { default: Pipe338Engine } = await import(pathToFileURL(engineEntry).href);
    const forkAc = new AbortController();
    const forkPromise = new Pipe338Engine({ signal: forkAc.signal }).run({ mode: 'fork-in-term' });
    const gcReadyDeadline = Date.now() + 8000;
    while (!fs.existsSync(forkGcPid) && Date.now() < gcReadyDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(fs.existsSync(forkGcPid)).toBe(true);
    const gcPid = Number(fs.readFileSync(forkGcPid, 'utf8').trim());
    expect(isPidAlive(gcPid)).toBe(true);
    forkAc.abort();
    let forkErr = null;
    try {
      await forkPromise;
    } catch (err) {
      forkErr = err;
    }
    expect(forkErr?.code === 'CANCELLED' || forkErr?.code === 'RUN_STOPPED').toBe(true);
    const ggcDeadline = Date.now() + 5000;
    while (!fs.existsSync(forkGgcPid) && Date.now() < ggcDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(fs.existsSync(forkGgcPid)).toBe(true);
    const ggcPid = Number(fs.readFileSync(forkGgcPid, 'utf8').trim());
    expect(await waitForPidDead(gcPid, 7000)).toBe(true);
    expect(await waitForPidDead(ggcPid, 7000)).toBe(true);

    // Item 4: Restricted PATH without `ps`
    const noPsBin = makeTempDir('fnet-338-nops-bin-');
    const shBin = fs.existsSync('/bin/sh') ? '/bin/sh' : '/usr/bin/sh';
    const sleepBin = ['/bin/sleep', '/usr/bin/sleep'].find((p) => fs.existsSync(p));
    fs.symlinkSync(process.execPath, path.join(noPsBin, 'bun'));
    fs.symlinkSync(shBin, path.join(noPsBin, 'sh'));
    if (sleepBin) fs.symlinkSync(sleepBin, path.join(noPsBin, 'sleep'));
    const noPsEnv = { ...env, PATH: noPsBin };
    const rNoPs = spawnSync(process.execPath, [cliEntry, '--mode', 'no-ps', '--stdout-format', 'json'], {
      cwd: dir, env: noPsEnv, encoding: 'utf8', timeout: 15_000,
    });
    expect({ status: rNoPs.status, out: rNoPs.stdout }).toMatchObject({ status: 0 });
    expect(JSON.parse(rNoPs.stdout.trim())).toEqual({ caught: true, code: 'TIMEOUT' });
    const nopsDirect = Number(fs.readFileSync(nopsChildPid, 'utf8').trim());
    const nopsGc = Number(fs.readFileSync(nopsGcPid, 'utf8').trim());
    expect(await waitForPidDead(nopsDirect, 5000)).toBe(true);
    if (process.platform === 'linux') {
      // On Linux, /proc walk works with zero ps binary and prints no warning!
      expect(await waitForPidDead(nopsGc, 5000)).toBe(true);
      expect(rNoPs.stderr).not.toContain('unable to walk descendant processes');
    } else {
      // On macOS/non-Linux without ps, prints one-line warning and kills direct child safely.
      expect(rNoPs.stderr).toContain('[t] warning: unable to walk descendant processes (ps not found)');
      const warnMatches = rNoPs.stderr.match(/unable to walk descendant processes/g) || [];
      expect(warnMatches.length).toBe(1);
      try { process.kill(nopsGc, 'SIGKILL'); } catch {}
    }

    // Item 1 (real live decoy process on non-Linux via mock ps shim):
    // Prove a decoy process whose PID was recorded with an older lstart is NOT SIGKILLed when
    // the fresh snapshot at SIGKILL time reports a different lstart (simulating PID reuse)!
    if (process.platform !== 'linux') {
      const decoy = spawn(sleepBin || 'sleep', ['30'], { stdio: 'ignore' });
      try {
        expect(isPidAlive(decoy.pid)).toBe(true);
        const mockBin = makeTempDir('fnet-338-mock-ps-');
        const counterFile = path.join(markerDir, 'ps-calls.count');
        const realPs = fs.existsSync('/bin/ps') ? '/bin/ps' : '/usr/bin/ps';
        fs.symlinkSync(process.execPath, path.join(mockBin, 'bun'));
        fs.symlinkSync(shBin, path.join(mockBin, 'sh'));
        if (sleepBin) fs.symlinkSync(sleepBin, path.join(mockBin, 'sleep'));
        // First 2 ps calls lie that decoy.pid is a child of stubbornPid with an old lstart (1970);
        // subsequent calls (including at SIGKILL) return real ps output where decoy.pid has its real lstart!
        fs.writeFileSync(
          path.join(mockBin, 'ps'),
          `#!/bin/sh
n=0
if [ -f "${counterFile}" ]; then n=$(cat "${counterFile}"); fi
n=$((n + 1))
echo "$n" > "${counterFile}"
out=$("${realPs}" "$@")
if [ "$n" -le 2 ] && [ -f "${stubbornPid}" ]; then
  sp=$(cat "${stubbornPid}")
  printf '%s\\n' "$out" | grep -v "^[[:space:]]*${decoy.pid}[[:space:]]"
  printf '%6d %6d %6d S    Thu Jan  1 00:00:00 1970\\n' "${decoy.pid}" "$sp" "$sp"
else
  printf '%s\\n' "$out"
fi
`,
          { mode: 0o755 }
        );
        const rReuse = spawnSync(process.execPath, [cliEntry, '--mode', 'stubborn', '--stdout-format', 'json'], {
          cwd: dir,
          env: { ...env, PATH: `${mockBin}:${env.PATH || ''}` },
          encoding: 'utf8',
          timeout: 15_000,
        });
        expect({ status: rReuse.status, out: rReuse.stdout }).toMatchObject({ status: 0 });
        expect(JSON.parse(rReuse.stdout.trim())).toEqual({ caught: true, code: 'TIMEOUT' });
        const sPid = Number(fs.readFileSync(stubbornPid, 'utf8').trim());
        expect(await waitForPidDead(sPid, 7000)).toBe(true);
        // Decoy process MUST still be alive — SIGKILL skipped it because its lstart changed!
        expect(isPidAlive(decoy.pid)).toBe(true);
      } finally {
        try { decoy.kill('SIGKILL'); } catch {}
      }
    }

    // Item 5: Async non-blocking escalation keeps the event loop responsive while waiting on a
    // SIGTERM-ignoring process (no 14 ms sync `ps` stalls every 50 ms).
    const ticks = [];
    let lastTick = performance.now();
    const ticker = setInterval(() => {
      const now = performance.now();
      ticks.push(now - lastTick);
      lastTick = now;
    }, 20);
    const stubRes = await new Pipe338Engine().run({ mode: 'stubborn' });
    // Keep measuring briefly while the background 5 s escalation timer runs async rescans.
    await new Promise((r) => setTimeout(r, 800));
    clearInterval(ticker);
    expect(stubRes).toEqual({ caught: true, code: 'TIMEOUT' });
    expect(ticks.length).toBeGreaterThanOrEqual(20);
    // Clean up the stubborn process promptly if it's still in its 5 s grace window.
    const sPid2 = Number(fs.readFileSync(stubbornPid, 'utf8').trim());
    try { process.kill(sPid2, 'SIGKILL'); } catch {}
    expect(await waitForPidDead(sPid2, 3000)).toBe(true);

    // #339 review item 3: 4 concurrent non-isolated steps share ONE snapshot per tick and back off
    // (on non-Linux, counting `ps` wrapper confirms <= 4 total `ps` calls over 1.4 s, not 4x per step).
    if (process.platform !== 'linux') {
      const countBin = makeTempDir('fnet-338-count-ps-');
      const psLog = path.join(markerDir, 'parallel-ps.count');
      const realPs = fs.existsSync('/bin/ps') ? '/bin/ps' : '/usr/bin/ps';
      fs.writeFileSync(
        path.join(countBin, 'ps'),
        `#!/bin/sh\necho x >> "${psLog}"\nexec "${realPs}" "$@"\n`,
        { mode: 0o755 }
      );
      const rPar = spawnSync(process.execPath, [cliEntry, '--mode', 'parallel-backoff', '--stdout-format', 'json'], {
        cwd: dir,
        env: { ...env, PATH: `${countBin}:${env.PATH || ''}` },
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect({ status: rPar.status, err: rPar.stderr }).toMatchObject({ status: 0 });
      expect(JSON.parse(rPar.stdout.trim())).toEqual({ ok: 4 });
      const psCount = fs.existsSync(psLog)
        ? fs.readFileSync(psLog, 'utf8').trim().split('\n').filter(Boolean).length
        : 0;
      expect(psCount).toBeGreaterThanOrEqual(1);
      expect(psCount).toBeLessThanOrEqual(4);
    }

    // #339 #473 latency guard: with NO controlling TTY (piped stdio), non-isolated pipeline: steps
    // MUST NOT call the pre-spawn baseline snapshot (asserted via injected counter, not timing).
    {
      const callBinSrc = path.join(dir, '.workspace', 'src', 'default', 'call-bin.js');
      const noTtyBin = makeTempDir('fnet-339-notty-ps-');
      const noTtyPsLog = path.join(markerDir, 'notty-ps.count');
      const realPs = fs.existsSync('/bin/ps') ? '/bin/ps' : '/usr/bin/ps';
      if (process.platform !== 'linux') {
        fs.writeFileSync(
          path.join(noTtyBin, 'ps'),
          `#!/bin/sh\necho x >> "${noTtyPsLog}"\nexec "${realPs}" "$@"\n`,
          { mode: 0o755 }
        );
      }
      const noTtyCheck = spawnSync(
        process.execPath,
        bunNoInstallArgs([
          '-e',
          `import { pathToFileURL } from 'node:url';
const mod = await import(pathToFileURL(process.argv[1]).href);
for (let i = 0; i < 5; i++) {
  await mod.runPipeline({ binary: 'true', format: 'text' });
}
console.log(JSON.stringify({
  isTTY: Boolean(process.stdin.isTTY || process.stdout.isTTY || process.stderr.isTTY),
  baselines: mod.__processTreeInternals.getPreSpawnBaselineCount(),
}));`,
          callBinSrc,
        ]),
        {
          cwd: dir,
          env: process.platform !== 'linux' ? { ...env, PATH: `${noTtyBin}:${env.PATH || ''}` } : env,
          stdio: ['ignore', 'pipe', 'pipe'],
          encoding: 'utf8',
          timeout: 15_000,
        }
      );
      expect({ status: noTtyCheck.status, err: noTtyCheck.stderr }).toMatchObject({ status: 0 });
      expect(JSON.parse(noTtyCheck.stdout.trim())).toEqual({ isTTY: false, baselines: 0 });
      if (process.platform !== 'linux') {
        const psCalls = fs.existsSync(noTtyPsLog)
          ? fs.readFileSync(noTtyPsLog, 'utf8').trim().split('\n').filter(Boolean).length
          : 0;
        expect(psCalls).toBe(0);
      }
    }

    // #339 D×δ killpg(SIGINT) matrix + #470 same-second safety repros under a real PTY (interactive
    // terminal where controlling TTY is true, pre-spawn baseline runs, and pgid adoption is active):
    if (HAS_PYTHON3) {
      // Helper: runs argv under pty.fork(), waits for wait_pid_file, sleeps delta_ms, sends SIGINT
      // to the foreground process group (killpg), and exits with the child's exit code (130 on SIGINT).
      const pyPtyKillpg = `
import os, pty, select, signal, sys, time
wait_file = sys.argv[1]
delta_s = float(sys.argv[2]) / 1000.0
argv = sys.argv[3:]
pid, fd = pty.fork()
if pid == 0:
    os.execv(argv[0], argv)
deadline = time.time() + 12.0
sent = False
status = None
while time.time() < deadline:
    r, _, _ = select.select([fd], [], [], 0.015)
    if r:
        try:
            data = os.read(fd, 4096)
            if not data:
                break
        except OSError:
            break
    if not sent and os.path.exists(wait_file) and os.path.getsize(wait_file) > 0:
        time.sleep(delta_s)
        os.killpg(pid, signal.SIGINT)
        sent = True
    wpid, st = os.waitpid(pid, os.WNOHANG)
    if wpid != 0:
        status = st
        break
else:
    try:
        os.killpg(pid, signal.SIGKILL)
    except OSError:
        pass
    sys.exit(124)
if status is None:
    _, status = os.waitpid(pid, 0)
if os.WIFSIGNALED(status):
    sys.exit(128 + os.WTERMSIG(status))
sys.exit(os.WEXITSTATUS(status))
`;

      // 1. D×δ matrix: background job started at D=0.2s and D=1.5s (held & closed stdio),
      //    killpg(SIGINT) δ=50ms later -> NO ORPHAN!
      for (const [label, delay, stdio] of [
        ['d02-held', '0.2', 'held'],
        ['d15-held', '1.5', 'held'],
        ['d15-closed', '1.5', 'closed'],
      ]) {
        const kPidFile = path.join(markerDir, `killpg-${label}.pid`);
        const r = spawnSync(
          'python3',
          [
            '-c',
            pyPtyKillpg,
            kPidFile,
            '50',
            process.execPath,
            cliEntry,
            '--mode',
            'killpg-delay',
            '--delay',
            delay,
            '--pidfile',
            kPidFile,
            '--stdio',
            stdio,
            '--stdout-format',
            'json',
          ],
          { cwd: dir, env, encoding: 'utf8', timeout: 20_000 }
        );
        expect({ label, status: r.status, err: r.stderr }).toMatchObject({ label, status: 130 });
        expect(fs.existsSync(kPidFile)).toBe(true);
        const bgPid = Number(fs.readFileSync(kPidFile, 'utf8').trim());
        expect(bgPid).toBeGreaterThan(1);
        expect(await waitForPidDead(bgPid, 6000)).toBe(true);
      }

      // 2. #470 safety repro 1: a background job left by an EARLIER pipeline: step in the same
      //    wall-clock second MUST survive killpg(SIGINT) on the next step (excluded by pre-spawn
      //    baseline), while the current step's own background job IS killed.
      const earlierPidFile = path.join(markerDir, 'earlier-step.pid');
      const nextStepPidFile = path.join(markerDir, 'next-step.pid');
      let earlierBgPid = 0;
      try {
        const r = spawnSync(
          'python3',
          [
            '-c',
            pyPtyKillpg,
            nextStepPidFile,
            '50',
            process.execPath,
            cliEntry,
            '--mode',
            'earlier-step-survives',
            '--earlier_pidfile',
            earlierPidFile,
            '--pidfile',
            nextStepPidFile,
            '--stdout-format',
            'json',
          ],
          { cwd: dir, env, encoding: 'utf8', timeout: 20_000 }
        );
        expect({ status: r.status, err: r.stderr }).toMatchObject({ status: 130 });
        expect(fs.existsSync(earlierPidFile)).toBe(true);
        expect(fs.existsSync(nextStepPidFile)).toBe(true);
        earlierBgPid = Number(fs.readFileSync(earlierPidFile, 'utf8').trim());
        const nextBgPid = Number(fs.readFileSync(nextStepPidFile, 'utf8').trim());
        expect(await waitForPidDead(nextBgPid, 6000)).toBe(true);
        // Earlier step's same-second background job MUST still be alive!
        expect(isPidAlive(earlierBgPid)).toBe(true);
      } finally {
        if (earlierBgPid > 1) {
          try { process.kill(earlierBgPid, 'SIGKILL'); } catch {}
        }
      }

      // 3. #470 safety repro 2: a same-second shell-pipeline sibling (`sh -c 'sleep 60 ... &' | flow`)
      //    in a real PTY (flow stdout/stderr is TTY -> baseline active) MUST survive killpg(SIGINT),
      //    while the flow's own step job IS killed.
      const sibPidFile = path.join(markerDir, 'shell-sib.pid');
      const afterSibPidFile = path.join(markerDir, 'after-sib.pid');
      let sibBgPid = 0;
      try {
        const shellCmd = `(trap "" HUP; sleep 60 >/dev/null 2>&1 & p=$!; printf '%s' "$p" > "${sibPidFile}.tmp"; mv "${sibPidFile}.tmp" "${sibPidFile}"; sleep 60) | "${process.execPath}" "${cliEntry}" --mode pipe-sibling --earlier_pidfile "${sibPidFile}" --pidfile "${afterSibPidFile}" --stdout-format json`;
        const r = spawnSync(
          'python3',
          ['-c', pyPtyKillpg, afterSibPidFile, '50', shBin, '-c', shellCmd],
          { cwd: dir, env, encoding: 'utf8', timeout: 20_000 }
        );
        expect(r.status).not.toBe(124);
        expect(fs.existsSync(sibPidFile)).toBe(true);
        expect(fs.existsSync(afterSibPidFile)).toBe(true);
        sibBgPid = Number(fs.readFileSync(sibPidFile, 'utf8').trim());
        const flowStepBgPid = Number(fs.readFileSync(afterSibPidFile, 'utf8').trim());
        expect(await waitForPidDead(flowStepBgPid, 6000)).toBe(true);
        // Shell-pipeline sibling's same-second background job MUST still be alive!
        expect(isPidAlive(sibBgPid)).toBe(true);
      } finally {
        if (sibBgPid > 1) {
          try { process.kill(sibBgPid, 'SIGKILL'); } catch {}
        }
      }
    }
  }, 180_000);

  test.skipIf(IS_WIN || !HAS_PYTHON3)('#339 Ctrl+C settle-defer race: 30x closed-stdio killpg(SIGINT) always exits 130 with zero orphans, and third-party SIGTERM still rejects', async () => {
    const markerDir = makeTempDir('fnet-339-ctrlc-race-');

    const { dir, res, env } = buildFlow({
      'fnet.yml': 'name: pipe-ctrlc-race-339\nfeatures:\n  print_steps: false\n  s::runtime.type: bun\n',
      'fnet/flows.yaml': `main:
  params:
    - mode: ctrlc
    - pidfile: ""
  steps:
    - m-ctrlc:
        if::e::v.mode === 'ctrlc':
          pipeline: sh
          args:
            - -c
            - 'trap "" HUP; (trap "" HUP; sleep 60 </dev/null >/dev/null 2>&1) & p=$!; printf "%s" "$p" > "$1.tmp"; mv "$1.tmp" "$1"; sleep 60'
            - _
            - v::pidfile
          result: out
          return: v::out

    - m-third-party-term:
        if::e::v.mode === 'third-party-term':
          try:
            pipeline: sh
            args:
              - -c
              - 'printf "%s" "$$" > "$1.tmp"; mv "$1.tmp" "$1"; sleep 60'
              - _
              - v::pidfile
            result: out
            return: { caught: false, out: v::out }
          except:
            return:
              caught: true
              name: e::error?.name
              code: e::error?.code
              message: e::error?.message
`,
    });
    expect({ status: res.status, out: res.stdout, err: res.stderr }).toMatchObject({ status: 0 });

    const cliEntry = path.join(dir, '.workspace', 'dist', 'cli', 'esm', 'index.js');

    // 1. 30-iteration stress test of the closed-stdio killpg(SIGINT) race under a real PTY:
    //    every single iteration MUST exit 130 (never 1) and leave zero background orphans.
    const pyPtyLoop = `
import os, pty, select, signal, sys, time
wait_file = sys.argv[1]
delta_s = float(sys.argv[2]) / 1000.0
argv = sys.argv[3:]
pid, fd = pty.fork()
if pid == 0:
    os.execv(argv[0], argv)
deadline = time.time() + 12.0
sent = False
status = None
while time.time() < deadline:
    r, _, _ = select.select([fd], [], [], 0.01)
    if r:
        try:
            data = os.read(fd, 4096)
            if not data:
                break
            sys.stderr.buffer.write(data)
        except OSError:
            break
    if not sent and os.path.exists(wait_file) and os.path.getsize(wait_file) > 0:
        time.sleep(delta_s)
        os.killpg(pid, signal.SIGINT)
        sent = True
    wpid, st = os.waitpid(pid, os.WNOHANG)
    if wpid != 0:
        status = st
        break
else:
    try:
        os.killpg(pid, signal.SIGKILL)
    except OSError:
        pass
    sys.exit(124)
if status is None:
    _, status = os.waitpid(pid, 0)
if os.WIFSIGNALED(status):
    sys.exit(128 + os.WTERMSIG(status))
sys.exit(os.WEXITSTATUS(status))
`;

    for (let i = 0; i < 30; i++) {
      const pidFile = path.join(markerDir, `race-${i}.pid`);
      const r = spawnSync(
        'python3',
        [
          '-c',
          pyPtyLoop,
          pidFile,
          '15',
          process.execPath,
          cliEntry,
          '--mode',
          'ctrlc',
          '--pidfile',
          pidFile,
          '--stdout-format',
          'json',
        ],
        { cwd: dir, env, encoding: 'utf8', timeout: 20_000 }
      );
      expect({ iter: i, status: r.status, out: r.stdout, err: r.stderr }).toMatchObject({ iter: i, status: 130 });
      expect(fs.existsSync(pidFile)).toBe(true);
      const bgPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      expect(bgPid).toBeGreaterThan(1);
      expect(await waitForPidDead(bgPid, 6000)).toBe(true);
    }

    // 2. Third-party SIGTERM directly to child (flow process is NOT signalled):
    //    must still settle normally after the defer window and surface `terminated by signal SIGTERM` to except:.
    const termPidFile = path.join(markerDir, 'third-party-term.pid');
    const childProc = spawn(
      process.execPath,
      [cliEntry, '--mode', 'third-party-term', '--pidfile', termPidFile, '--stdout-format', 'json'],
      { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    const outChunks = [];
    const errChunks = [];
    childProc.stdout.on('data', (c) => outChunks.push(c));
    childProc.stderr.on('data', (c) => errChunks.push(c));

    const waitDeadline = Date.now() + 8000;
    while (!fs.existsSync(termPidFile) && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(fs.existsSync(termPidFile)).toBe(true);
    const targetChildPid = Number(fs.readFileSync(termPidFile, 'utf8').trim());
    expect(targetChildPid).toBeGreaterThan(1);
    process.kill(targetChildPid, 'SIGTERM');

    const exitCode = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('third-party SIGTERM flow timed out')), 8000);
      childProc.on('close', (code) => {
        clearTimeout(t);
        resolve(code);
      });
    });
    const stdout = Buffer.concat(outChunks).toString('utf8').trim();
    const stderr = Buffer.concat(errChunks).toString('utf8').trim();
    expect({ exitCode, stdout, stderr }).toMatchObject({ exitCode: 0 });
    const parsed = JSON.parse(stdout);
    expect(parsed.caught).toBe(true);
    expect(parsed.name).toBe('PipelineError');
    expect(parsed.code).toBe('SIGTERM');
    expect(parsed.message).toContain('terminated by signal SIGTERM');
  }, 120_000);

  test.skipIf(!IS_WIN)('#338 item 6 (Windows): pipeline timeout & AbortController kill child + grandchild via taskkill /T /F and expand ~ in cwd', async () => {
    const markerDir = makeTempDir('fnet-338-win-markers-');
    const fakeHome = makeTempDir('fnet-338-win-home-');
    const subDir = path.join(fakeHome, 'sub');
    fs.mkdirSync(subDir, { recursive: true });
    const timeoutGcFile = path.join(markerDir, 'win-to-gc.pid').replace(/\\/g, '/');
    const cancelGcFile = path.join(markerDir, 'win-cancel-gc.pid').replace(/\\/g, '/');

    const { dir, res, env } = buildFlow({
      'fnet.yml': 'name: pipe-win-338\nfeatures:\n  print_steps: false\n  s::runtime.type: bun\n',
      'fnet/flows.yaml': `main:
  params:
    - mode: cwd
  steps:
    - m-cwd:
        if::e::v.mode === 'cwd':
          pipeline: bun
          cwd: ~/sub
          args:
            - -e
            - 'process.stdout.write(JSON.stringify({ cwd: process.cwd() }) + "\\n");'
          result: out
          return: v::out

    - m-timeout:
        if::e::v.mode === 'timeout':
          call: catch-win-timeout
          return: e::result?.value

    - m-cancel:
        if::e::v.mode === 'cancel':
          pipeline: bun
          args:
            - -e
            - |
              const fs = require('node:fs');
              const { spawn } = require('node:child_process');
              const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', windowsHide: true });
              fs.writeFileSync('${cancelGcFile}', String(gc.pid));
              setTimeout(() => {}, 30000);
          result: out
          return: v::out

catch-win-timeout:
  steps:
    - t:
        try:
          pipeline: bun
          args:
            - -e
            - |
              const fs = require('node:fs');
              const { spawn } = require('node:child_process');
              const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', windowsHide: true });
              fs.writeFileSync('${timeoutGcFile}', String(gc.pid));
              setTimeout(() => {}, 30000);
          timeout: 1500ms
          result: out
          return: v::out
        except:
          return:
            caught: true
            name: e::error.name
            code: e::error.code
`,
    });
    expect({ status: res.status, err: res.stderr }).toMatchObject({ status: 0 });
    const cliEntry = path.join(dir, '.workspace', 'dist', 'cli', 'esm', 'index.js');
    const winEnv = { ...env, HOME: fakeHome, USERPROFILE: fakeHome };

    // 1. ~ expansion in cwd on Windows
    const rCwd = spawnSync(process.execPath, [cliEntry, '--mode', 'cwd', '--stdout-format', 'json'], {
      cwd: dir, env: winEnv, encoding: 'utf8', timeout: 20_000,
    });
    expect({ status: rCwd.status, err: rCwd.stderr }).toMatchObject({ status: 0 });
    expect(fs.realpathSync(JSON.parse(rCwd.stdout.trim()).cwd)).toBe(fs.realpathSync(subDir));

    // 2. Timeout kills child + grandchild via taskkill /T /F
    const rTo = spawnSync(process.execPath, [cliEntry, '--mode', 'timeout', '--stdout-format', 'json'], {
      cwd: dir, env: winEnv, encoding: 'utf8', timeout: 20_000,
    });
    expect({ status: rTo.status, err: rTo.stderr }).toMatchObject({ status: 0 });
    expect(JSON.parse(rTo.stdout.trim())).toEqual({ caught: true, name: 'PipelineError', code: 'TIMEOUT' });
    const toGcPid = Number(fs.readFileSync(timeoutGcFile, 'utf8').trim());
    expect(toGcPid).toBeGreaterThan(0);
    expect(await waitForPidDead(toGcPid, 6000)).toBe(true);

    // 3. AbortController cancellation kills child + grandchild via taskkill /T /F
    const engineEntry = path.join(dir, '.workspace', 'dist', 'default', 'esm', 'index.js');
    const { default: WinEngine } = await import(pathToFileURL(engineEntry).href);
    const ac = new AbortController();
    const cancelPromise = new WinEngine({ signal: ac.signal }).run({ mode: 'cancel' });
    const waitDeadline = Date.now() + 8000;
    while (!fs.existsSync(cancelGcFile) && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(fs.existsSync(cancelGcFile)).toBe(true);
    const cGcPid = Number(fs.readFileSync(cancelGcFile, 'utf8').trim());
    expect(isPidAlive(cGcPid)).toBe(true);
    ac.abort();
    let cancelErr = null;
    try {
      await cancelPromise;
    } catch (err) {
      cancelErr = err;
    }
    expect(cancelErr?.name).toBe('PipelineError');
    expect(cancelErr?.code).toBe('CANCELLED');
    expect(await waitForPidDead(cGcPid, 6000)).toBe(true);
  }, 180_000);
});
