import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const CLI_ENTRY = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const HAS_PYTHON = spawnSync('python3', ['--version'], { encoding: 'utf8' }).status === 0;
const IS_WIN = process.platform === 'win32';
const TMP_DIRS = [];
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-shell-prompt-target-');

function makeTmpDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

function writeProject(prefix, fnetYml, flowsYaml, extraFiles = {}) {
  const dir = makeTmpDir(prefix);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'fnet.yml'), fnetYml, 'utf8');
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  for (const [rel, content] of Object.entries(extraFiles)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

function buildProject(dir, args = ['build']) {
  return spawnSync('bun', [CLI_ENTRY, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, CARGO_TARGET_DIR: CARGO_TARGET.dir, RUSTFLAGS: '-D warnings' },
    timeout: 240_000,
  });
}

function workspaceBin(dir, name) {
  const binName = IS_WIN ? `${name}.exe` : name;
  for (const prof of ['release', 'debug']) {
    const shared = path.join(CARGO_TARGET.dir, prof, binName);
    if (fs.existsSync(shared)) return shared;
  }
  const ws = path.join(dir, '.workspace');
  for (const entry of fs.readdirSync(ws, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const staged = path.join(ws, entry.name, '.bin', binName);
    if (fs.existsSync(staged)) return staged;
    for (const prof of ['release', 'debug']) {
      const cand = path.join(ws, entry.name, 'target', prof, binName);
      if (fs.existsSync(cand)) return cand;
    }
  }
  throw new Error(`Built binary '${binName}' not found in ${CARGO_TARGET.dir} or under ${ws}`);
}

function runPtyStty(bin, args, steps, { sendSignal = null, signalAfterSec = 0.6 } = {}) {
  const py = `
import fcntl, json, os, pty, select, signal, subprocess, sys, termios, time
bin_path = sys.argv[1]
bin_args = json.loads(sys.argv[2])
steps = json.loads(sys.argv[3])
sig_name = sys.argv[4]
sig_after = float(sys.argv[5])

master, slave = pty.openpty()
def setup_ctty():
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)

stty_fd = master if sys.platform == "darwin" else slave
def stty_of():
    r = subprocess.run(["stty", "-a"], stdin=stty_fd, capture_output=True, text=True)
    if r.returncode != 0 or not r.stdout.strip():
        other = slave if stty_fd == master else master
        r = subprocess.run(["stty", "-a"], stdin=other, capture_output=True, text=True)
    if r.returncode != 0 or not r.stdout.strip():
        raise RuntimeError(f"stty -a failed ({r.returncode}): {r.stderr.strip()}")
    return r.stdout

before = stty_of()
proc = subprocess.Popen([bin_path] + bin_args, stdin=slave, stdout=slave, stderr=slave, preexec_fn=setup_ctty)
buf = b""
idx = 0
start = time.time()
next_at = start + 0.35
sent_sig = False
deadline = start + 10.0
while time.time() < deadline:
    r, _, _ = select.select([master], [], [], 0.05)
    if r:
        try:
            c = os.read(master, 4096)
            if not c: break
            buf += c
        except OSError:
            break
    if idx < len(steps) and time.time() >= next_at:
        data, delay = steps[idx]
        try:
            os.write(master, data.encode("latin1"))
        except OSError:
            pass
        idx += 1
        next_at = time.time() + delay
    if sig_name and not sent_sig and time.time() >= start + sig_after:
        sent_sig = True
        sig = signal.SIGTERM if sig_name == "SIGTERM" else signal.SIGINT
        try: proc.send_signal(sig)
        except OSError: pass
    if proc.poll() is not None:
        while True:
            r2, _, _ = select.select([master], [], [], 0.05)
            if not r2: break
            try:
                c = os.read(master, 4096)
                if not c: break
                buf += c
            except OSError:
                break
        break

try:
    proc.wait(timeout=2.0)
    timed_out = False
except subprocess.TimeoutExpired:
    timed_out = True
    proc.kill()
    proc.wait()
after = stty_of()
os.close(slave)
os.close(master)
print(json.dumps({
    "rc": proc.returncode,
    "timed_out": timed_out,
    "stty_equal": before == after,
    "before": before,
    "after": after,
    "out": buf.decode("utf-8", "replace"),
}))
`;
  const r = spawnSync(
    'python3',
    ['-c', py, bin, JSON.stringify(args), JSON.stringify(steps), sendSignal || '', String(signalAfterSec)],
    {
      env: { ...process.env, TERM: 'xterm-256color' },
      encoding: 'utf8',
      timeout: 20_000,
    }
  );
  if (r.status !== 0) {
    throw new Error(`PTY harness failed (${r.status}):\n${r.stdout}\n${r.stderr}`);
  }
  return JSON.parse(r.stdout.trim());
}

async function waitForCondition(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

afterAll(() => {
  CARGO_TARGET.cleanup();
  for (const d of TMP_DIRS) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe('Rust shell: prompt:: and pause: (#460 PR 1)', () => {
  test('non-prompt Rust flow stays free of crossterm and prompt module; unknown prompt op and filemap: refused', () => {
    const plain = writeProject(
      'fnet-plain-nopp-',
      `name: plain-nopp\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli: false\n`,
      `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - "echo ok"\n        result: out\n    - d:\n        return: v::out\n`
    );
    const bp = buildProject(plain, ['build', '--mode', 'file']);
    expect(bp.status).toBe(0);
    const cargo = fs.readFileSync(path.join(plain, '.workspace', 'rust', 'Cargo.toml'), 'utf8');
    const fe = fs.readFileSync(path.join(plain, '.workspace', 'rust', 'src', 'flow_engine.rs'), 'utf8');
    expect(cargo).not.toContain('crossterm');
    expect(cargo).not.toContain('unicode-width');
    expect(fe).not.toContain('PROMPTS_DISABLED');

    const pauseOnly = writeProject(
      'fnet-pause-only-',
      `name: pause-only\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli: false\n`,
      `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - pause: true\n        result: out\n    - d:\n        return: v::out\n`
    );
    const bpa = buildProject(pauseOnly, ['build', '--mode', 'file']);
    expect(bpa.status).toBe(0);
    const cargoPause = fs.readFileSync(path.join(pauseOnly, '.workspace', 'rust', 'Cargo.toml'), 'utf8');
    expect(cargoPause).not.toContain('crossterm');
    expect(cargoPause).not.toContain('unicode-width');

    const badOp = writeProject(
      'fnet-bad-pop-',
      `name: bad-pop\nfeatures:\n  s::runtime.type: rust\n  app: false\n`,
      `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - prompt::select::x: "Pick?"\n`
    );
    const bBad = buildProject(badOp, ['build', '--mode', 'file']);
    expect(bBad.status).not.toBe(0);
    expect(`${bBad.stdout}\n${bBad.stderr}`).toContain('unknown prompt operation');

    const filemap = writeProject(
      'fnet-bad-fm-',
      `name: bad-fm\nfeatures:\n  s::runtime.type: rust\n  app: false\n`,
      `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - filemap:\n                target: ./out\n`
    );
    const bFm = buildProject(filemap, ['build', '--mode', 'file']);
    expect(bFm.status).not.toBe(0);
    expect(`${bFm.stdout}\n${bFm.stderr}`).toContain('filemap:');
  }, 60_000);

  test('pipe reading: 3 questions, unfinished final line, CRLF, defaults, abort, EOF, leftover cat, and pause:', async () => {
    const dir = writeProject(
      'fnet-spp-pipe-',
      `name: spp-pipe\nfeatures:\n  s::runtime.type: rust\n  app: false\n  print_steps: false\n  cli:\n    enabled: true\n    pipeline:\n      enabled: true\n    http:\n      enabled: true\n    mcp:\n      enabled: true\n      transport: stdio\n`,
      `main:
  params:
    - mode: "three"
    - cat_out: ""
  steps:
    - sw:
        switch:
          - condition: e::v::mode == "three"
            steps:
              - s:
                  shell:
                    - 'prompt::text::a': 'A?'
                    - 'prompt::text::b': { message: 'B?', default: 'defB' }
                    - 'prompt::confirm::c': 'C?'
                  result: out
              - r: { return: v::out }
          - condition: e::v::mode == "shorthand"
            steps:
              - s:
                  shell:
                    - 'prompt::ok': { message: 'Go?', default: false, abort: true }
                  result: out
              - r: { return: v::out }
          - condition: e::v::mode == "cat"
            steps:
              - s:
                  shell:
                    env:
                      CAT_OUT: v::cat_out
                    commands:
                      - 'prompt::text::who': 'Who?'
                      - pause: 'Wait'
                      - 'cat > "$CAT_OUT"'
                  result: out
              - r: { return: v::out }
          - condition: e::v::mode == "continue_prompt"
            steps:
              - s:
                  shell:
                    onError: continue
                    commands:
                      - 'prompt::text::who': 'Who?'
                  result: out
              - r: { return: v::out }
          - condition: e::v::mode == "ok_line"
            steps:
              - r: { return: "ok2" }
          - condition: e::v::mode == "parity"
            steps:
              - s:
                  shell:
                    - 'prompt::text::n': { message: 7 }
                    - 'prompt::confirm::bom': 'BOM?'
                  result: out
              - r: { return: v::out }
          - condition: e::v::mode == "abort_cont"
            steps:
              - s:
                  shell:
                    onError: continue
                    commands:
                      - 'prompt::ok': { message: 'Go?', abort: true }
                      - 'echo "ok={{$.ok}}"'
                  result: out
              - r: { return: v::out }
          - condition: e::v::mode == "pause_only"
            steps:
              - s:
                  shell:
                    - pause: true
                  result: out
              - r: { return: v::out }
`
    );
    const b = buildProject(dir);
    if (b.status !== 0) throw new Error(`build failed:\n${b.stderr}\n${b.stdout}`);
    const bin = workspaceBin(dir, 'spp-pipe');

    // 3 questions with CRLF + default + confirm
    const r3 = spawnSync(bin, ['--mode', 'three', '--stdout-format', 'json'], {
      input: 'one\r\n\r\ny\r\n',
      encoding: 'utf8',
    });
    expect(r3.status).toBe(0);
    expect(JSON.parse(r3.stdout.slice(r3.stdout.indexOf('{'))).$).toEqual({
      a: 'one',
      b: 'defB',
      c: true,
    });

    const catOut = path.join(makeTmpDir('fnet-spp-cat-'), 'rest.txt');
    const rTail = spawnSync(bin, ['--mode', 'cat', '--cat_out', catOut, '--stdout-format', 'json'], {
      input: '  a\\b\n\nlast-for-cat',
      encoding: 'utf8',
    });
    expect(rTail.status).toBe(0);
    const tailJson = JSON.parse(rTail.stdout.slice(rTail.stdout.indexOf('{')));
    expect(tailJson.$.who).toBe('  a\\b');
    expect(fs.readFileSync(catOut, 'utf8')).toBe('last-for-cat');

    // Piped parity: numeric message 7, U+FEFF trim on confirm, abort: true writes false before throwing
    const rParity = spawnSync(bin, ['--mode', 'parity', '--stdout-format', 'json'], {
      input: 'hi\n\ufeffy\n',
      encoding: 'utf8',
    });
    expect(rParity.status).toBe(0);
    expect(rParity.stdout).toContain('7 ');
    expect(JSON.parse(rParity.stdout.slice(rParity.stdout.indexOf('{'))).$).toEqual({
      n: 'hi',
      bom: true,
    });

    const rAbortCont = spawnSync(bin, ['--mode', 'abort_cont', '--stdout-format', 'json'], {
      input: 'n\n',
      encoding: 'utf8',
    });
    expect(rAbortCont.status).toBe(0);
    const acJson = JSON.parse(rAbortCont.stdout.slice(rAbortCont.stdout.indexOf('{')));
    expect(acJson.$.ok).toBe(false);

    // Shorthand prompt::ok with abort: true on false
    const rAbort = spawnSync(bin, ['--mode', 'shorthand', '--stdout-format', 'json'], {
      input: 'n\n',
      encoding: 'utf8',
    });
    expect(rAbort.status).toBe(1);
    expect(rAbort.stdout).toContain('Aborted by user');

    // Empty pipe EOF on prompt::text and pause:
    const rEof = spawnSync(bin, ['--mode', 'three', '--stdout-format', 'json'], {
      input: '',
      encoding: 'utf8',
    });
    expect(rEof.status).toBe(1);
    expect(rEof.stdout).toContain('the input ended before an answer was given');

    const rPauseEof = spawnSync(bin, ['--mode', 'pause_only', '--stdout-format', 'json'], {
      input: '',
      encoding: 'utf8',
    });
    expect(rPauseEof.status).toBe(1);
    expect(rPauseEof.stdout).toContain('the input ended before Enter was pressed');

    // Non-interactive modes refuse with PROMPT_NOT_ASKED (even under onError: continue)
    const rCall = spawnSync(bin, ['--cli-mode', 'call'], {
      input: JSON.stringify({ protocol: 'call/1', input: { mode: 'continue_prompt' } }) + '\n',
      encoding: 'utf8',
    });
    expect(rCall.status).toBe(1);
    expect(rCall.stdout).toContain('PROMPT_NOT_ASKED');

    const rPipe = spawnSync(bin, ['--cli-mode', 'pipeline'], {
      input: JSON.stringify({ mode: 'continue_prompt' }) + '\n' + JSON.stringify({ mode: 'ok_line' }) + '\n',
      encoding: 'utf8',
    });
    expect(rPipe.status).toBe(0);
    expect(rPipe.stderr).toContain("Cannot ask 'prompt::text' in a non-interactive mode");
    expect(rPipe.stderr).not.toContain('expected value');
    expect(rPipe.stdout).toContain('ok2');

    // --cli-mode http refuses with PROMPT_NOT_ASKED message even under onError: continue
    const httpProc = spawn(bin, ['--cli-mode', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let httpLog = '';
    httpProc.stdout.on('data', (d) => { httpLog += d.toString('utf8'); });
    httpProc.stderr.on('data', (d) => { httpLog += d.toString('utf8'); });
    try {
      await waitForCondition(() => /port\s+\d+/.test(httpLog), 5_000, 'HTTP server port');
      const port = Number(httpLog.match(/port\s+(\d+)/)[1]);
      const res = await fetch(`http://127.0.0.1:${port}/spp-pipe`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'continue_prompt' }),
      });
      const text = await res.text();
      expect(res.status).toBe(500);
      expect(text).toContain("Cannot ask 'prompt::text' in a non-interactive mode");
    } finally {
      httpProc.kill('SIGTERM');
      await new Promise((resolve) => httpProc.once('exit', resolve));
    }

    // --cli-mode mcp (stdio) refuses with PROMPT_NOT_ASKED message even under onError: continue
    const mcpProc = spawn(bin, ['--cli-mode', 'mcp', '--mcp-transport', 'stdio'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let mcpOut = '';
    let mcpErr = '';
    mcpProc.stdout.on('data', (d) => { mcpOut += d.toString('utf8'); });
    mcpProc.stderr.on('data', (d) => { mcpErr += d.toString('utf8'); });
    const mcpLines = () => mcpOut.split('\n').filter((l) => l.trim().startsWith('{')).map((l) => JSON.parse(l));
    try {
      mcpProc.stdin.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
      }) + '\n');
      await waitForCondition(() => mcpLines().some((m) => m.id === 1), 5_000, `MCP init (${mcpErr})`);
      mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
      await waitForCondition(() => mcpLines().some((m) => m.id === 2), 5_000, `MCP tools/list (${mcpErr})`);
      const toolName = mcpLines().find((m) => m.id === 2).result.tools[0].name;
      mcpProc.stdin.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: toolName, arguments: { mode: 'continue_prompt' } },
      }) + '\n');
      await waitForCondition(() => mcpLines().some((m) => m.id === 3), 5_000, `MCP tools/call (${mcpErr})`);
      const callMsg = mcpLines().find((m) => m.id === 3);
      expect(JSON.stringify(callMsg)).toContain("Cannot ask 'prompt::text' in a non-interactive mode");
    } finally {
      mcpProc.stdin.end();
      mcpProc.kill('SIGTERM');
      await new Promise((resolve) => mcpProc.once('exit', resolve));
    }
  }, 240_000);

  test('nested fork: in non-interactive mode records PROMPT_NOT_ASKED with exitCode 1 (#553)', () => {
    const dir = writeProject(
      'fnet-spp-fork-',
      `name: spp-fork\nfeatures:\n  s::runtime.type: rust\n  app: false\n  print_steps: false\n  cli:\n    enabled: true\n`,
      `main:
  params:
    - shape: fork
    - marker: ""
  steps:
    - sw:
        switch:
          - condition: e::v::shape == "fork"
            steps:
              - s:
                  shell:
                    commands:
                      - fork:
                          - 'prompt::text::name': 'Name?'
                      - 'sleep 0.3 && echo after'
                  result: out
              - r: { return: { branch: 'fork', out: v::out } }
          - condition: e::v::shape == "fork_steps"
            steps:
              - s:
                  shell:
                    commands:
                      - fork:
                          - steps:
                              - 'prompt::text::name': 'Name?'
                              - 'e::format!("echo inner > ''{}''", flow.get_var("marker").as_str().unwrap_or(""))'
                            onError: continue
                      - 'sleep 0.3 && echo after'
                  result: out
              - r: { return: { branch: 'fork_steps', out: v::out } }
          - condition: e::v::shape == "par_continue"
            steps:
              - t:
                  try:
                    shell:
                      commands:
                        - parallel:
                            - 'prompt::text::name': 'Name?'
                            - 'e::format!("sleep 0.2 && echo par-b > ''{}''", flow.get_var("marker").as_str().unwrap_or(""))'
                          onError: continue
                  except:
                    return: { caught: true, code: 'e::error["code"].clone()' }
`
    );
    const b = buildProject(dir);
    if (b.status !== 0) throw new Error(`build failed:\n${b.stderr}\n${b.stdout}`);
    const bin = workspaceBin(dir, 'spp-fork');

    const rFork = spawnSync(bin, ['--cli-mode', 'call'], {
      input: JSON.stringify({ shape: 'fork' }) + '\n',
      encoding: 'utf8',
    });
    expect(rFork.status, rFork.stderr).toBe(0);
    const forkRes = JSON.parse(rFork.stdout.trim().split('\n').pop());
    expect(forkRes.branch).toBe('fork');
    const forkEnv = forkRes.out;
    expect(forkEnv.exitCode).toBe(1);
    expect(forkEnv.error.code).toBe('PROMPT_NOT_ASKED');
    expect(forkEnv.error.command).toBe('prompt::text');
    expect(forkEnv.errors.map((e) => e.code)).toEqual(['PROMPT_NOT_ASKED']);
    expect(forkEnv.error.message).toBe("Cannot ask 'prompt::text' in a non-interactive mode; run the flow in a terminal.");

    const innerMarker = path.join(dir, 'inner.txt');
    const rForkSteps = spawnSync(bin, ['--cli-mode', 'call'], {
      input: JSON.stringify({ shape: 'fork_steps', marker: innerMarker }) + '\n',
      encoding: 'utf8',
    });
    expect(rForkSteps.status, rForkSteps.stderr).toBe(0);
    const fsRes = JSON.parse(rForkSteps.stdout.trim().split('\n').pop());
    expect(fsRes.branch).toBe('fork_steps');
    const fsEnv = fsRes.out;
    expect(fsEnv.exitCode).toBe(1);
    expect(fsEnv.error.code).toBe('PROMPT_NOT_ASKED');
    expect(fsEnv.error.onError).toBe('stop');
    expect(fs.existsSync(innerMarker)).toBe(false);

    const parMarker = path.join(dir, 'par-b.txt');
    const rPar = spawnSync(bin, ['--cli-mode', 'call'], {
      input: JSON.stringify({ shape: 'par_continue', marker: parMarker }) + '\n',
      encoding: 'utf8',
    });
    expect(rPar.status, rPar.stderr).toBe(0);
    const parEnv = JSON.parse(rPar.stdout.trim().split('\n').pop());
    expect(parEnv).toEqual({ caught: true, code: 'PROMPT_NOT_ASKED' });
    expect(fs.existsSync(parMarker)).toBe(true);
    expect(fs.readFileSync(parMarker, 'utf8').trim()).toBe('par-b');
  }, 240_000);

  test.skipIf(!HAS_PYTHON || IS_WIN)('PTY stty -a identical before/after on all exit paths + arrow edit + parallel serialization', async () => {
    const dir = writeProject(
      'fnet-spp-pty-',
      `name: spp-pty\nfeatures:\n  s::runtime.type: rust\n  app: false\n  print_steps: false\n`,
      `main:
  params:
    - mode: "edit"
    - ready_file: ""
  steps:
    - sw:
        switch:
          - condition: e::v::mode == "edit"
            steps:
              - s:
                  shell:
                    - 'prompt::text::t': 'Text?'
                  result: out
              - r: { return: v::out }
          - condition: e::v::mode == "timeout"
            steps:
              - s:
                  shell:
                    - steps:
                        - 'prompt::text::t': 'Text?'
                      timeout: "700ms"
                  result: out
              - r: { return: v::out }
          - condition: e::v::mode == "panic"
            steps:
              - p:
                  parallel:
                    - q:
                        shell:
                          - 'prompt::text::t': 'Text?'
                    - boom:
                        call: src:boom
                        args:
                          mode: "panic"
          - condition: e::v::mode == "exit"
            steps:
              - p:
                  parallel:
                    - q:
                        shell:
                          - 'prompt::text::t': 'Text?'
                    - ex:
                        call: src:boom
                        args:
                          mode: "exit"
          - condition: e::v::mode == "ctrlc"
            steps:
              - p:
                  parallel:
                    - q:
                        shell:
                          - 'prompt::text::t': 'Text?'
                    - bg:
                        shell:
                          - 'sleep 30'
          - condition: e::v::mode == "parallel_two"
            steps:
              - p:
                  parallel:
                    - a:
                        shell:
                          - 'prompt::text::t1': 'First?'
                        result: r1
                    - b:
                        shell:
                          - 'prompt::text::t2': 'Second?'
                        result: r2
              - r: { return: { r1: v::r1, r2: v::r2 } }
          - condition: e::v::mode == "two_q"
            steps:
              - s:
                  shell:
                    - 'prompt::text::q1': 'Q1?'
                    - 'prompt::text::q2': 'Q2?'
                  result: out
              - r: { return: v::out }
          - condition: e::v::mode == "opost"
            steps:
              - p:
                  parallel:
                    - q:
                        shell:
                          - 'prompt::text::t': 'Ask?'
                    - e:
                        shell:
                          - 'sleep 0.2 && printf "line1\\nline2\\n"'
`,
      {
        'src/boom.rs': `use serde::Deserialize;
#[derive(Deserialize)]
pub struct BoomIn { pub mode: String }
pub async fn default(input: BoomIn) -> Result<(), Box<dyn std::error::Error>> {
    tokio::time::sleep(std::time::Duration::from_millis(450)).await;
    if input.mode == "panic" {
        panic!("boom-in-sibling");
    }
    std::process::exit(9);
}
`,
      }
    );
    const b = buildProject(dir);
    if (b.status !== 0) throw new Error(`build failed:\n${b.stderr}\n${b.stdout}`);
    const bin = workspaceBin(dir, 'spp-pty');

    // 1. Normal answer with arrow editing (abc, Left, X, Enter -> abXc)
    const edit = runPtyStty(bin, ['--mode', 'edit', '--stdout-format', 'json'], [
      ['abc', 0.12], ['\x1b[D', 0.12], ['X\r', 0.2],
    ]);
    if (edit.timed_out) throw new Error(`edit timed out: rc=${edit.rc} out=${JSON.stringify(edit.out)}`);
    expect(edit.timed_out).toBe(false);
    expect(edit.rc).toBe(0);
    expect(edit.after).toBe(edit.before);
    expect(JSON.parse(edit.out.slice(edit.out.indexOf('{'))).$.t).toBe('abXc');

    // 2. Ctrl+D EOF
    const eof = runPtyStty(bin, ['--mode', 'edit', '--stdout-format', 'json'], [['\x04', 0.2]]);
    expect(eof.timed_out).toBe(false);
    expect(eof.rc).toBe(1);
    expect(eof.after).toBe(eof.before);

    // 3. Ctrl+C (exits 130 / -2)
    const cc = runPtyStty(bin, ['--mode', 'ctrlc', '--stdout-format', 'json'], [['\x03', 0.2]]);
    expect(cc.timed_out).toBe(false);
    expect(cc.rc === -2 || cc.rc === 130).toBe(true);
    expect(cc.after).toBe(cc.before);

    // 4. External SIGTERM
    const term = runPtyStty(bin, ['--mode', 'edit', '--stdout-format', 'json'], [], { sendSignal: 'SIGTERM', signalAfterSec: 0.45 });
    expect(term.timed_out).toBe(false);
    expect(term.after).toBe(term.before);

    // 5. timeout: "700ms"
    const to = runPtyStty(bin, ['--mode', 'timeout', '--stdout-format', 'json'], []);
    expect(to.timed_out).toBe(false);
    expect(to.rc).toBe(124);
    expect(to.after).toBe(to.before);

    // 6. Panic in sibling src: step
    const pn = runPtyStty(bin, ['--mode', 'panic', '--stdout-format', 'json'], []);
    expect(pn.timed_out).toBe(false);
    expect(pn.after).toBe(pn.before);

    // 7. std::process::exit(9) in sibling src: step
    const ex = runPtyStty(bin, ['--mode', 'exit', '--stdout-format', 'json'], []);
    expect(ex.timed_out).toBe(false);
    expect(ex.rc).toBe(9);
    expect(ex.after).toBe(ex.before);

    // 8. parallel: two prompts are serialized (no interleaving)
    const par = runPtyStty(bin, ['--mode', 'parallel_two', '--stdout-format', 'json'], [
      ['first\r', 0.25], ['second\r', 0.25],
    ]);
    if (par.timed_out) throw new Error(`par timed out: rc=${par.rc} out=${JSON.stringify(par.out)}`);
    expect(par.timed_out).toBe(false);
    expect(par.rc).toBe(0);
    expect(par.after).toBe(par.before);
    const parRaw = JSON.parse(par.out.slice(par.out.indexOf('{')));
    const t1 = parRaw?.r1?.$?.t1;
    const t2 = parRaw?.r2?.$?.t2;
    if (t1 === undefined || t2 === undefined) {
      throw new Error(`unexpected par output: ${JSON.stringify(parRaw)}`);
    }
    const vals = [t1, t2].sort();
    expect(vals).toEqual(['first', 'second']);
    // Confirm the two prompts never interleaved on the same line.
    const firstIdx = par.out.indexOf('First? ');
    const secondIdx = par.out.indexOf('Second? ');
    expect(firstIdx).toBeGreaterThanOrEqual(0);
    expect(secondIdx).toBeGreaterThanOrEqual(0);
    const [earlyPrompt, earlyIdx, lateIdx] = firstIdx < secondIdx
      ? ['First? ', firstIdx, secondIdx]
      : ['Second? ', secondIdx, firstIdx];
    expect(par.out.slice(earlyIdx + earlyPrompt.length, lateIdx)).toContain('\n');

    // 9. Second question stays in raw mode (stty -a DURING Q2? has -icanon -echo) and handles Delete/arrows
    const twoQPy = `
import fcntl, json, os, pty, select, subprocess, sys, termios, time
bin_path = sys.argv[1]
master, slave = pty.openpty()
def setup_ctty():
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
stty_fd = master if sys.platform == "darwin" else slave
def stty_of():
    r = subprocess.run(["stty", "-a"], stdin=stty_fd, capture_output=True, text=True)
    if r.returncode != 0 or not r.stdout.strip():
        other = slave if stty_fd == master else master
        r = subprocess.run(["stty", "-a"], stdin=other, capture_output=True, text=True)
    return r.stdout
before = stty_of()
proc = subprocess.Popen([bin_path, "--mode", "two_q", "--stdout-format", "json"], stdin=slave, stdout=slave, stderr=slave, preexec_fn=setup_ctty)
buf = b""
stage = 0
seen_q2_at = None
during_q2 = ""
deadline = time.time() + 10.0
while time.time() < deadline:
    r, _, _ = select.select([master], [], [], 0.02)
    if r:
        try:
            c = os.read(master, 4096)
            if not c: break
            buf += c
        except OSError:
            break
    if stage == 0 and b"Q1? " in buf:
        stage = 1
        os.write(master, b"one\\r")
    elif stage == 1 and b"Q2? " in buf:
        if seen_q2_at is None:
            seen_q2_at = time.time()
        elif time.time() - seen_q2_at > 0.08:
            during_q2 = stty_of()
            stage = 2
            for ch in [b"a", b"b", b"c", b"\\x1b[D", b"\\x1b[D", b"\\x1b[3~", b"X", b"\\r"]:
                os.write(master, ch)
                time.sleep(0.015)
    if proc.poll() is not None:
        while True:
            r2, _, _ = select.select([master], [], [], 0.05)
            if not r2: break
            try:
                c = os.read(master, 4096)
                if not c: break
                buf += c
            except OSError:
                break
        break
try:
    proc.wait(timeout=2.0)
    timed_out = False
except subprocess.TimeoutExpired:
    timed_out = True
    proc.kill()
    proc.wait()
after = stty_of()
os.close(slave)
os.close(master)
print(json.dumps({"rc": proc.returncode, "timed_out": timed_out, "before": before, "during_q2": during_q2, "after": after, "out": buf.decode("utf-8", "replace")}))
`;
    const rTwoQ = spawnSync('python3', ['-c', twoQPy, bin], {
      env: { ...process.env, TERM: 'xterm-256color' },
      encoding: 'utf8',
      timeout: 20_000,
    });
    if (rTwoQ.status !== 0) throw new Error(`two_q harness failed:\n${rTwoQ.stderr}`);
    const twoQ = JSON.parse(rTwoQ.stdout.trim());
    expect(twoQ.timed_out).toBe(false);
    expect(twoQ.rc).toBe(0);
    expect(twoQ.during_q2).toMatch(/(?:^|\s)-icanon(?:\s|$)/);
    expect(twoQ.during_q2).toMatch(/(?:^|\s)-echo(?:\s|$)/);
    expect(twoQ.after).toBe(twoQ.before);
    expect(JSON.parse(twoQ.out.slice(twoQ.out.indexOf('{'))).$).toEqual({ q1: 'one', q2: 'aXc' });

    // 10. OPOST stays enabled during raw mode (parallel sibling printf has \r\n, no staircase)
    const opost = runPtyStty(bin, ['--mode', 'opost', '--stdout-format', 'json'], [
      ['done\r', 0.4],
    ]);
    expect(opost.timed_out).toBe(false);
    expect(opost.rc).toBe(0);
    expect(opost.after).toBe(opost.before);
    expect(opost.out).toContain('line1\r\nline2\r\n');

    // 11. Rust unit tests for pure line editor, display layout, and Windows AltGr
    const cargoUnit = spawnSync('cargo', ['test', '--lib', 'line_edit_tests'], {
      cwd: path.join(dir, '.workspace', 'rust'),
      env: { ...process.env, CARGO_TARGET_DIR: CARGO_TARGET.dir, RUSTFLAGS: '-D warnings' },
      encoding: 'utf8',
      timeout: 240_000,
    });
    if (cargoUnit.status !== 0) {
      throw new Error(`cargo test failed:\n${cargoUnit.stdout}\n${cargoUnit.stderr}`);
    }
    expect(cargoUnit.stdout).toContain('line_edit_tests');
  }, 240_000);

  test.skipIf(!IS_WIN)('Windows: timeout: "700ms" on piped prompt::text with open stdin finishes promptly', () => {
    const dir = writeProject(
      'fnet-spp-win-to-',
      `name: spp-win-to\nfeatures:\n  s::runtime.type: rust\n  app: false\n  print_steps: false\n`,
      `main:\n  steps:\n    - s:\n        shell:\n          - steps:\n              - 'prompt::text::t': 'Text?'\n            timeout: "700ms"\n        result: out\n    - r: { return: v::out }\n`
    );
    const b = buildProject(dir);
    if (b.status !== 0) throw new Error(`build failed:\n${b.stderr}\n${b.stdout}`);
    const bin = workspaceBin(dir, 'spp-win-to');
    const child = spawn(bin, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    const started = Date.now();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('Windows timeout test hung past 5s'));
      }, 5_000);
      child.once('exit', (code) => {
        clearTimeout(timer);
        try { child.stdin.end(); } catch {}
        expect(code).toBe(124);
        expect(Date.now() - started).toBeLessThan(4_000);
        resolve();
      });
    });
  }, 240_000);
});
