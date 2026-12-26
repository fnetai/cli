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
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-prompt-step-target-');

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

async function waitForCondition(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function runPtySeq(bin, args, steps, { cols = 80 } = {}) {
  const py = `
import fcntl, json, os, pty, select, struct, subprocess, sys, termios, time
bin_path = sys.argv[1]
bin_args = json.loads(sys.argv[2])
steps = json.loads(sys.argv[3])
cols = int(sys.argv[4])

master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 30, cols, 0, 0))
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
proc = subprocess.Popen([bin_path] + bin_args, stdin=slave, stdout=slave, stderr=slave, preexec_fn=setup_ctty)
buf = b""
idx = 0
pos = 0
seen_at = None
deadline = time.time() + 12.0
while time.time() < deadline:
    r, _, _ = select.select([master], [], [], 0.02)
    if r:
        try:
            c = os.read(master, 4096)
            if not c: break
            buf += c
        except OSError:
            break
    if idx < len(steps) and seen_at is None:
        marker, payload = steps[idx]
        mb = marker.encode("utf-8")
        j = buf.find(mb, pos)
        if j >= 0:
            pos = j + len(mb)
            seen_at = time.time()
    if seen_at is not None and time.time() - seen_at >= 0.09:
        _, payload = steps[idx]
        for ch in payload:
            try:
                os.write(master, ch.encode("latin1"))
            except OSError:
                break
            time.sleep(0.015)
        idx += 1
        seen_at = None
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
    "out": buf.decode("utf-8", "replace"),
}))
`;
  const r = spawnSync('python3', ['-c', py, bin, JSON.stringify(args), JSON.stringify(steps), String(cols)], {
    env: { ...process.env, TERM: 'xterm-256color' },
    encoding: 'utf8',
    timeout: 25_000,
  });
  if (r.status !== 0) throw new Error(`PTY failed:\n${r.stdout}\n${r.stderr}`);
  return JSON.parse(r.stdout.trim());
}

afterAll(() => {
  CARGO_TARGET.cleanup();
  for (const d of TMP_DIRS) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe('Rust prompt: flow step (#460 PR 2)', () => {
  test('build-time refusals and strict redaction gating (no saphyr-parser)', () => {
    for (const badType of ['survey', 'scale', 'snippet', 'sort', 'form', 'quiz', 'autocomplete']) {
      const dir = writeProject(
        'fnet-pr-badtype-',
        `name: pr-bad\nfeatures:\n  s::runtime.type: rust\n  app: false\n`,
        `main:\n  steps:\n    - p:\n        prompt:\n          type: ${badType}\n          name: x\n          message: "Q?"\n`
      );
      const b = buildProject(dir, ['build', '--mode', 'file']);
      expect(b.status).not.toBe(0);
      expect(`${b.stdout}\n${b.stderr}`).toContain(badType);
    }

    for (const hook of ['format', 'result']) {
      const dir = writeProject(
        'fnet-pr-badhook-',
        `name: pr-hook\nfeatures:\n  s::runtime.type: rust\n  app: false\n`,
        `main:\n  steps:\n    - p:\n        prompt:\n          type: input\n          name: x\n          message: "Q?"\n          ${hook}: "e::|v| v"\n`
      );
      const b = buildProject(dir, ['build', '--mode', 'file']);
      expect(b.status).not.toBe(0);
      expect(`${b.stdout}\n${b.stderr}`).toContain(hook);
    }

    const plainDir = writeProject(
      'fnet-pr-plain-gate-',
      `name: pr-plain\nfeatures:\n  s::runtime.type: rust\n  app: false\n`,
      `main:\n  steps:\n    - p:\n        prompt: "Name?"\n        result: ans\n    - r: { return: v::ans }\n`
    );
    const bp = buildProject(plainDir, ['build', '--mode', 'file']);
    expect(bp.status).toBe(0);
    const plainCargo = fs.readFileSync(path.join(plainDir, '.workspace', 'rust', 'Cargo.toml'), 'utf8');
    const plainLib = fs.readFileSync(path.join(plainDir, '.workspace', 'rust', 'src', 'lib.rs'), 'utf8');
    expect(plainCargo).toContain('crossterm');
    expect(plainCargo).toContain('unicode-width');
    expect(plainCargo).not.toContain('saphyr-parser');
    expect(plainLib).not.toContain('register_secret');

    const flatList = writeProject(
      'fnet-pr-flatlist-',
      `name: pr-flat\nfeatures:\n  s::runtime.type: rust\n  app: false\n`,
      `main:\n  steps:\n    - p:\n        prompt:\n          - { name: a, message: "A?" }\n          - { name: b, message: "B?" }\n`
    );
    const bFlat = buildProject(flatList, ['build', '--mode', 'file']);
    expect(bFlat.status).not.toBe(0);
    expect(`${bFlat.stdout}\n${bFlat.stderr}`).toContain('[[q1, q2');

    const secDir = writeProject(
      'fnet-pr-sec-gate-',
      `name: pr-sec\nfeatures:\n  s::runtime.type: rust\n  app: false\n`,
      `main:\n  steps:\n    - p:\n        prompt:\n          type: password\n          name: pw\n          message: "PW?"\n        result: ans\n    - r: { return: v::ans }\n`
    );
    const bs = buildProject(secDir, ['build', '--mode', 'file']);
    expect(bs.status).toBe(0);
    const secCargo = fs.readFileSync(path.join(secDir, '.workspace', 'rust', 'Cargo.toml'), 'utf8');
    const secLib = fs.readFileSync(path.join(secDir, '.workspace', 'rust', 'src', 'lib.rs'), 'utf8');
    expect(secCargo).not.toContain('saphyr-parser');
    expect(secLib).toContain('pub fn register_secret');
  }, 60_000);

  test('piped 11 types, validate loop, skip, choice matching, EOF, PROMPT_NOT_ASKED, and secret redaction', async () => {
    const dir = writeProject(
      'fnet-pr-pipe-',
      `name: pr-pipe\nfeatures:\n  s::runtime.type: rust\n  app: false\n  print_steps: false\n  cli:\n    enabled: true\n    pipeline:\n      enabled: true\n    http:\n      enabled: true\n    mcp:\n      enabled: true\n      transport: stdio\n`,
      `main:
  params:
    - mode: "all"
  steps:
    - sw:
        switch:
          - condition: e::v::mode == "all"
            steps:
              - p:
                  prompt:
                    -
                      - type: input
                        name: inp
                        message: "Input?"
                      - type: text
                        name: txt
                        message: "Text?"
                        initial: "defTxt"
                      - type: password
                        name: pw
                        message: "PW?"
                      - type: invisible
                        name: inv
                        message: "Inv?"
                      - type: number
                        name: num
                        message: "Num?"
                        initial: 18
                      - type: numeral
                        name: nmr
                        message: "Numeral?"
                        float: false
                      - type: confirm
                        name: cfm
                        message: "Confirm?"
                      - type: toggle
                        name: tog
                        message: "Toggle?"
                        initial: false
                      - type: select
                        name: sel
                        message: "Select?"
                        choices:
                          - { name: "red", message: "Red", value: "r" }
                          - { name: "green", message: "Green", value: "g" }
                          - { name: "blue", message: "Blue", value: "b" }
                      - type: multiselect
                        name: msel
                        message: "Multi?"
                        choices: ["alpha", "beta", "gamma"]
                      - type: list
                        name: lst
                        message: "List?"
                  result: ans
              - r: { return: v::ans }
          - condition: e::v::mode == "single_list"
            steps:
              - p:
                  prompt:
                    - { message: "OnlyOne?" }
                  result: ans
              - r: { return: v::ans }
          - condition: e::v::mode == "round_confirm"
            steps:
              - p:
                  prompt:
                    -
                      - type: numeral
                        name: neg_half
                        message: "NH?"
                        float: false
                      - type: confirm
                        name: lead_sp
                        message: "LS?"
                      - type: confirm
                        name: no_match
                        message: "NM?"
                        initial: true
                  result: ans
              - r: { return: v::ans }
          - condition: e::v::mode == "validate"
            steps:
              - p:
                  prompt:
                    -
                      - type: input
                        name: b
                        message: "BoolVal?"
                        validate: "e::|v| v.as_str().unwrap_or(\\"\\").len() >= 3"
                      - type: input
                        name: s
                        message: "StrVal?"
                        validate: "e::|v| if v.as_str().unwrap_or(\\"\\") == \\"ok\\" { Ok(()) } else { Err(\\"need ok\\") }"
                      - type: input
                        name: res
                        message: "ResVal?"
                        validate: "e::|v| if v.as_str().unwrap_or(\\"\\") == \\"yes\\" { Ok(()) } else { Err(String::from(\\"must be yes\\")) }"
                      - type: input
                        name: skipped_b
                        message: "SkipB?"
                        initial: "keptB"
                        skip: true
                      - type: input
                        name: skipped_f
                        message: "SkipF?"
                        initial: "keptF"
                        skip: "e::|_n, vals| vals.get(\\"res\\").and_then(|v| v.as_str()) == Some(\\"yes\\")"
                  result: ans
              - r: { return: v::ans }
          - condition: e::v::mode == "choice_pipe"
            steps:
              - p:
                  prompt:
                    -
                      - type: select
                        name: s1
                        message: "S1?"
                        choices:
                          - { name: "a", value: "10", message: "First" }
                          - { name: "b", value: "20", message: "Second" }
                          - { name: "c", value: "30", message: "Third" }
                      - type: select
                        name: s2
                        message: "S2?"
                        choices: ["zero", "one", "two"]
                      - type: multiselect
                        name: m1
                        message: "M1?"
                        choices: ["x", "y", "z"]
                  result: ans
              - r: { return: v::ans }
          - condition: e::v::mode == "leak_err"
            steps:
              - p:
                  prompt:
                    type: password
                    name: tok
                    message: "Token?"
                  result: ans
              - fail:
                  raise:
                    message: "e::format!(\\"boom {}\\", v::ans.get(\\"tok\\").and_then(|x| x.as_str()).unwrap_or(\\"\\"))"
          - condition: e::v::mode == "leak_panic"
            steps:
              - p:
                  prompt:
                    type: invisible
                    name: key
                    message: "Key?"
                  result: ans
              - boom:
                  call: src:panic_with
                  args:
                    val: "e::v::ans.get(\\"key\\").cloned().unwrap_or(serde_json::Value::Null)"
          - condition: e::v::mode == "leak_stderr"
            steps:
              - p:
                  prompt:
                    type: password
                    name: tok
                    message: "Token?"
                  result: ans
              - sh:
                  pipeline: sh
                  args:
                    - "-c"
                    - 'echo "stderr:$MY_TOK" >&2; exit 2'
                  stderr: forward
                  env:
                    MY_TOK: "e::v::ans.get(\\"tok\\").and_then(|x| x.as_str()).unwrap_or(\\"\\")"
          - condition: e::v::mode == "dyn_two_refused"
            steps:
              - p:
                  call: npm:@fnet/prompt
                  args: 'e::serde_json::json!([{"name":"a","message":"A?"},{"name":"b","message":"B?"}])'
                  result: ans
              - r: { return: v::ans }
          - condition: e::v::mode == "dyn_one_ok"
            steps:
              - p:
                  call: npm:@fnet/prompt
                  args: 'e::serde_json::json!([{"name":"a","message":"A?"}])'
                  result: ans
              - r: { return: v::ans }
          - condition: e::v::mode == "dyn_wrapped_two_ok"
            steps:
              - p:
                  prompt:
                    - 'e::serde_json::json!([{"name":"a","message":"A?"},{"name":"b","message":"B?"}])'
                  result: ans
              - r: { return: v::ans }
          - condition: e::v::mode == "ok_line"
            steps:
              - r: { return: "ok2" }
`,
      {
        'src/panic_with.rs': `use serde::Deserialize;
#[derive(Deserialize)]
pub struct In { pub val: String }
pub fn default(input: In) -> Result<(), Box<dyn std::error::Error>> {
    panic!("panicked with {}", input.val);
}
`,
      }
    );
    const b = buildProject(dir);
    if (b.status !== 0) throw new Error(`build failed:\n${b.stderr}\n${b.stdout}`);
    const bin = workspaceBin(dir, 'pr-pipe');

    // All 11 types over pipe (with unfinished final line)
    const rAll = spawnSync(bin, ['--mode', 'all', '--stdout-format', 'json'], {
      input: 'hello\n\nsecretpw\ninvispw\n42\n3.7\ny\n1\ngreen\nalpha, gamma\nx, y, z',
      encoding: 'utf8',
    });
    expect(rAll.status).toBe(0);
    expect(JSON.parse(rAll.stdout.slice(rAll.stdout.indexOf('{')))).toEqual({
      inp: 'hello',
      txt: 'defTxt',
      pw: 'secretpw',
      inv: 'invispw',
      num: 42,
      nmr: 4,
      cfm: true,
      tog: true,
      sel: 'green',
      msel: ['alpha', 'gamma'],
      lst: ['x', 'y', 'z'],
    });

    // Single-element arg list [q1] and JS rounding + confirm char scan
    const rSingle = spawnSync(bin, ['--mode', 'single_list', '--stdout-format', 'json'], {
      input: 'solo\n',
      encoding: 'utf8',
    });
    expect(rSingle.status).toBe(0);
    expect(JSON.parse(rSingle.stdout.slice(rSingle.stdout.indexOf('{')))).toEqual({ input: 'solo' });

    const rRC = spawnSync(bin, ['--mode', 'round_confirm', '--stdout-format', 'json'], {
      input: '-2.5\n y\nx\n',
      encoding: 'utf8',
    });
    expect(rRC.status).toBe(0);
    expect(JSON.parse(rRC.stdout.slice(rRC.stdout.indexOf('{')))).toEqual({
      neg_half: -2,
      lead_sp: true,
      no_match: true,
    });

    // Validate loop clears refused pipe input & skip works
    const rVal = spawnSync(bin, ['--mode', 'validate', '--stdout-format', 'json'], {
      input: 'x\nabc\nbad\nok\nno\nyes\n',
      encoding: 'utf8',
    });
    expect(rVal.status).toBe(0);
    expect(JSON.parse(rVal.stdout.slice(rVal.stdout.indexOf('{')))).toEqual({
      b: 'abc',
      s: 'ok',
      res: 'yes',
      skipped_b: 'keptB',
      skipped_f: 'keptF',
    });

    // select / multiselect pipe matching: spaces-only line refused as Invalid choice: "", unknown refused & re-asked, value/message, digit index
    const rChoice = spawnSync(bin, ['--mode', 'choice_pipe', '--stdout-format', 'json'], {
      input: '   \nbogus\n20\n2\nZ, x\n',
      encoding: 'utf8',
    });
    expect(rChoice.status).toBe(0);
    expect(rChoice.stdout).toContain('Invalid choice: ""');
    expect(rChoice.stdout).toContain('Invalid choice: "bogus"');
    expect(JSON.parse(rChoice.stdout.slice(rChoice.stdout.indexOf('{')))).toEqual({
      s1: 'b',
      s2: 'two',
      m1: ['x', 'z'],
    });

    // Dynamic prompt arg-list parity: 2+ top-level items refused, 1 allowed, [v::qs] allowed
    const rDynTwo = spawnSync(bin, ['--mode', 'dyn_two_refused', '--stdout-format', 'json'], {
      input: 'one\ntwo\n',
      encoding: 'utf8',
    });
    expect(rDynTwo.status).not.toBe(0);
    expect(rDynTwo.stdout + rDynTwo.stderr).toContain('[[q1, q2');
    expect(rDynTwo.stdout + rDynTwo.stderr).toContain('prompt: [v::questions]');

    const rDynOne = spawnSync(bin, ['--mode', 'dyn_one_ok', '--stdout-format', 'json'], {
      input: 'only\n',
      encoding: 'utf8',
    });
    expect(rDynOne.status).toBe(0);
    expect(JSON.parse(rDynOne.stdout.slice(rDynOne.stdout.indexOf('{')))).toEqual({ a: 'only' });

    const rDynWrap = spawnSync(bin, ['--mode', 'dyn_wrapped_two_ok', '--stdout-format', 'json'], {
      input: 'one\ntwo\n',
      encoding: 'utf8',
    });
    expect(rDynWrap.status).toBe(0);
    expect(JSON.parse(rDynWrap.stdout.slice(rDynWrap.stdout.indexOf('{')))).toEqual({ a: 'one', b: 'two' });

    // Pipe EOF -> PROMPT_INPUT_ENDED
    const rEof = spawnSync(bin, ['--mode', 'all', '--stdout-format', 'json'], {
      input: '',
      encoding: 'utf8',
    });
    expect(rEof.status).toBe(1);
    expect(rEof.stdout + rEof.stderr).toContain('The input ended before the question "Input?" was answered');

    // Secret redaction in raised error, panic, and child stderr
    const secret = 'TOP_SECRET_987654';
    const rErr = spawnSync(bin, ['--mode', 'leak_err'], { input: `${secret}\n`, encoding: 'utf8' });
    expect(rErr.status).toBe(1);
    expect(rErr.stderr).not.toContain(secret);
    expect(rErr.stderr).toContain('[secret tok]');

    const rPan = spawnSync(bin, ['--mode', 'leak_panic'], { input: `${secret}\n`, encoding: 'utf8' });
    expect(rPan.status).toBe(1);
    expect(rPan.stderr).not.toContain(secret);
    expect(rPan.stderr).toContain('[secret key]');

    const rStd = spawnSync(bin, ['--mode', 'leak_stderr'], { input: `${secret}\n`, encoding: 'utf8' });
    expect(rStd.status).toBe(1);
    expect(rStd.stderr).not.toContain(secret);
    expect(rStd.stderr).toContain('[secret tok]');

    // Non-interactive modes refuse with PROMPT_NOT_ASKED
    const rCall = spawnSync(bin, ['--cli-mode', 'call'], {
      input: JSON.stringify({ protocol: 'call/1', input: { mode: 'all' } }) + '\n',
      encoding: 'utf8',
    });
    expect(rCall.status).toBe(1);
    expect(rCall.stdout).toContain('PROMPT_NOT_ASKED');

    const rPipe = spawnSync(bin, ['--cli-mode', 'pipeline'], {
      input: JSON.stringify({ mode: 'all' }) + '\n' + JSON.stringify({ mode: 'ok_line' }) + '\n',
      encoding: 'utf8',
    });
    expect(rPipe.status).toBe(0);
    expect(rPipe.stderr).toContain("Cannot ask 'prompt' in a non-interactive mode");
    expect(rPipe.stdout).toContain('ok2');

    const httpProc = spawn(bin, ['--cli-mode', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let httpLog = '';
    httpProc.stdout.on('data', (d) => { httpLog += d.toString('utf8'); });
    httpProc.stderr.on('data', (d) => { httpLog += d.toString('utf8'); });
    try {
      await waitForCondition(() => /port\s+\d+/.test(httpLog), 5_000, 'HTTP server port');
      const port = Number(httpLog.match(/port\s+(\d+)/)[1]);
      const res = await fetch(`http://127.0.0.1:${port}/pr-pipe`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'all' }),
      });
      expect(res.status).toBe(500);
      expect(await res.text()).toContain("Cannot ask 'prompt' in a non-interactive mode");
    } finally {
      httpProc.kill('SIGTERM');
      await new Promise((resolve) => httpProc.once('exit', resolve));
    }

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
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
      }) + '\n');
      await waitForCondition(() => mcpLines().some((m) => m.id === 1), 5_000, `MCP init (${mcpErr})`);
      mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
      await waitForCondition(() => mcpLines().some((m) => m.id === 2), 5_000, `MCP tools/list (${mcpErr})`);
      const toolName = mcpLines().find((m) => m.id === 2).result.tools[0].name;
      mcpProc.stdin.write(JSON.stringify({
        jsonrpc: '2.0', id: 3, method: 'tools/call',
        params: { name: toolName, arguments: { mode: 'all' } },
      }) + '\n');
      await waitForCondition(() => mcpLines().some((m) => m.id === 3), 5_000, `MCP tools/call (${mcpErr})`);
      const mcpCallRes = mcpLines().find((m) => m.id === 3)?.result;
      expect(mcpCallRes?.isError).toBe(true);
      expect(mcpCallRes?._meta?.['ai.flownet/error']?.code).toBe('PROMPT_NOT_ASKED');
      expect(mcpCallRes?.content?.[0]?.text).toContain('asks for a secret (password); a tool does not ask its client for one');
    } finally {
      mcpProc.stdin.end();
      mcpProc.kill('SIGTERM');
      await new Promise((resolve) => mcpProc.once('exit', resolve));
    }
  }, 240_000);

  test.skipIf(!HAS_PYTHON || IS_WIN)('PTY widgets: password/invisible masking, number initial replace, cancel/try-except/130, stty restore', () => {
    const dir = writeProject(
      'fnet-pr-pty-',
      `name: pr-pty\nfeatures:\n  s::runtime.type: rust\n  app: false\n  print_steps: false\n`,
      `main:
  params:
    - mode: "widgets"
    - self_bin: ""
  steps:
    - sw:
        switch:
          - condition: e::v::mode == "widgets"
            steps:
              - p:
                  prompt:
                    -
                      - type: input
                        name: inp
                        message: "INP?"
                      - type: password
                        name: pw
                        message: "PW?"
                      - type: invisible
                        name: inv
                        message: "INV?"
                      - type: number
                        name: num_rep
                        message: "NREP?"
                        initial: 18
                      - type: number
                        name: num_up
                        message: "NUP?"
                        initial: 18
                      - type: confirm
                        name: cfm
                        message: "CFM?"
                      - type: toggle
                        name: tog
                        message: "TOG?"
                      - type: select
                        name: sel
                        message: "SEL?"
                        choices: ["red", "green", "blue"]
                      - type: multiselect
                        name: msel
                        message: "MSEL?"
                        choices: ["a", "b", "c"]
                      - type: list
                        name: lst
                        message: "LST?"
                  result: ans
              - r: { return: v::ans }
          - condition: e::v::mode == "sel_open"
            steps:
              - p:
                  prompt:
                    type: select
                    name: s
                    message: "SELOPEN?"
                    choices: ["red", "green", "blue"]
          - condition: e::v::mode == "sel_timeout"
            steps:
              - s:
                  shell:
                    timeout: "600ms"
                    env:
                      SELF_BIN: v::self_bin
                    commands:
                      - '"$SELF_BIN" --mode sel_open'
          - condition: e::v::mode == "num_unfinished"
            steps:
              - p:
                  prompt:
                    -
                      - type: number
                        name: minus_up
                        message: "MU?"
                        initial: 18
                      - type: number
                        name: dot_down
                        message: "DD?"
                        initial: 18
                  result: ans
              - r: { return: v::ans }
          - condition: e::v::mode == "max_sel_digit"
            steps:
              - p:
                  prompt:
                    type: multiselect
                    name: ms
                    message: "MSD?"
                    maxSelected: 3
                    choices:
                      - name: red
                        enabled: true
                      - name: green
                      - name: blue
                        disabled: true
                      - name: cyan
                        enabled: true
                      - name: pink
                      - name: "9"
                  result: ans
              - r:
                  return:
                    ms: v::ans
          - condition: e::v::mode == "cancel_uncaught"
            steps:
              - p:
                  prompt:
                    type: input
                    name: x
                    message: "X?"
          - condition: e::v::mode == "cancel_caught"
            steps:
              - t:
                  try:
                    prompt:
                      type: input
                      name: x
                      message: "X?"
                  except:
                    return: 'e::error["code"].clone()'
          - condition: e::v::mode == "validate_prefill"
            steps:
              - p:
                  prompt:
                    -
                      - type: input
                        name: inp_init
                        message: "INPI?"
                        initial: "ab"
                        validate: "e::|v| if v.as_str().unwrap_or(\\"\\").len() >= 4 { Ok(()) } else { Err(\\"need4-i\\") }"
                      - type: input
                        name: inp_del
                        message: "INPD?"
                        initial: "ab"
                        validate: "e::|v| if v.as_str().unwrap_or(\\"\\").len() >= 4 { Ok(()) } else { Err(\\"need4-d\\") }"
                      - type: password
                        name: pw_val
                        message: "PWV?"
                        validate: "e::|v| if v.as_str().unwrap_or(\\"\\").len() >= 4 { Ok(()) } else { Err(\\"need4-p\\") }"
                      - type: invisible
                        name: inv_val
                        message: "INVV?"
                        validate: "e::|v| if v.as_str().unwrap_or(\\"\\").len() >= 4 { Ok(()) } else { Err(\\"need4-v\\") }"
                  result: ans
              - r: { return: v::ans }
`
    );
    const b = buildProject(dir);
    if (b.status !== 0) throw new Error(`build failed:\n${b.stderr}\n${b.stdout}`);
    const bin = workspaceBin(dir, 'pr-pty');

    const w = runPtySeq(bin, ['--mode', 'widgets', '--stdout-format', 'json'], [
      ['INP?', ['h', 'i', '\r']],
      ['PW?', ['s', '3', 'c', 'r', '\r']],
      ['INV?', ['h', 'i', 'd', '\r']],
      ['NREP?', ['4', '2', '\r']],
      ['NUP?', ['\x1b[A', '\r']],
      ['CFM?', ['y']],
      ['TOG?', [' ', '\r']],
      ['SEL?', ['\x1b[B', '\r']],
      ['MSEL?', [' ', '\x1b[B', '\x1b[B', ' ', '\r']],
      ['LST?', ['p', ',', ' ', 'q', '\r']],
    ]);
    expect(w.timed_out).toBe(false);
    expect(w.rc).toBe(0);
    expect(w.stty_equal).toBe(true);
    // Verify plaintext password and invisible never echoed before final JSON output.
    const beforeJson = w.out.slice(0, w.out.indexOf('{'));
    expect(beforeJson).not.toContain('s3cr');
    expect(beforeJson).toContain('****');
    expect(beforeJson).not.toContain('hid');
    expect(JSON.parse(w.out.slice(w.out.indexOf('{')))).toEqual({
      inp: 'hi',
      pw: 's3cr',
      inv: 'hid',
      num_rep: 42,
      num_up: 19,
      cfm: true,
      tog: true,
      sel: 'green',
      msel: ['a', 'c'],
      lst: ['p', 'q'],
    });

    const numUnf = runPtySeq(bin, ['--mode', 'num_unfinished', '--stdout-format', 'json'], [
      ['MU?', ['-', '\x1b[A', '\r']],
      ['DD?', ['.', '\x1b[B', '\r']],
    ]);
    expect(numUnf.timed_out).toBe(false);
    expect(numUnf.rc).toBe(0);
    expect(numUnf.stty_equal).toBe(true);
    expect(numUnf.out).not.toContain('NaN');
    expect(JSON.parse(numUnf.out.slice(numUnf.out.indexOf('{')))).toEqual({
      minus_up: 1,
      dot_down: -1,
    });

    // Digit key pointing to an off choice when maxSelected is reached leaves cursor where it is.
    const maxSelDigit = runPtySeq(bin, ['--mode', 'max_sel_digit', '--stdout-format', 'json'], [
      ['MSD?', ['\x1b[B', ' ', '5', ' ', '\x1b[B', '\r']],
    ]);
    expect(maxSelDigit.timed_out).toBe(false);
    expect(maxSelDigit.rc).toBe(0);
    expect(maxSelDigit.stty_equal).toBe(true);
    expect(JSON.parse(maxSelDigit.out.slice(maxSelDigit.out.indexOf('{')))).toEqual({
      ms: { ms: ['red', 'cyan'] },
    });

    const escUncaught = runPtySeq(bin, ['--mode', 'cancel_uncaught'], [['X?', ['\x1b']]]);
    expect(escUncaught.timed_out).toBe(false);
    expect(escUncaught.rc).toBe(130);
    expect(escUncaught.stty_equal).toBe(true);

    const ccCaught = runPtySeq(bin, ['--mode', 'cancel_caught', '--stdout-format', 'json'], [['X?', ['\x03']]]);
    expect(ccCaught.timed_out).toBe(false);
    expect(ccCaught.rc).toBe(0);
    expect(ccCaught.stty_equal).toBe(true);
    expect(ccCaught.out).toContain('PROMPT_CANCELLED');

    // Ctrl+C, SIGTERM, and race timeout while select is open all restore stty -a cleanly
    const selCc = runPtySeq(bin, ['--mode', 'sel_open'], [['SELOPEN?', ['\x03']]]);
    expect(selCc.timed_out).toBe(false);
    expect(selCc.rc).toBe(130);
    expect(selCc.stty_equal).toBe(true);

    const selTimeout = runPtySeq(bin, ['--mode', 'sel_timeout', '--self_bin', bin], []);
    expect(selTimeout.timed_out).toBe(false);
    expect(selTimeout.rc).toBe(124);
    expect(selTimeout.stty_equal).toBe(true);
    expect(selTimeout.out).toContain('SELOPEN?');

    const selTermPy = `
import fcntl, json, os, pty, select, signal, struct, subprocess, sys, termios, time
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 80, 0, 0))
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
proc = subprocess.Popen([sys.argv[1], "--mode", "sel_open"], stdin=slave, stdout=slave, stderr=slave, preexec_fn=setup_ctty)
buf = b""
sent = False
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
    if not sent and b"SELOPEN?" in buf:
        sent = True
        time.sleep(0.08)
        proc.send_signal(signal.SIGTERM)
    if proc.poll() is not None:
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
print(json.dumps({"timed_out": timed_out, "stty_equal": before == after, "sent": sent}))
`;
    const rSelTerm = spawnSync('python3', ['-c', selTermPy, bin], {
      env: { ...process.env, TERM: 'xterm-256color' },
      encoding: 'utf8',
      timeout: 20_000,
    });
    if (rSelTerm.status !== 0) throw new Error(`sel_term failed:\n${rSelTerm.stderr}`);
    const selTerm = JSON.parse(rSelTerm.stdout.trim());
    expect(selTerm.sent).toBe(true);
    expect(selTerm.timed_out).toBe(false);
    expect(selTerm.stty_equal).toBe(true);

    // Validation retry prefill: initial: is NOT prefilled when nothing was typed (or typed+deleted);
    // password and invisible DO retain typed text while staying masked.
    const vp = runPtySeq(bin, ['--mode', 'validate_prefill', '--stdout-format', 'json'], [
      ['INPI?', ['\r']],
      ['need4-i', ['c', 'd', 'e', 'f', '\r']],
      ['INPD?', ['q', '\x7f', '\r']],
      ['need4-d', ['c', 'd', 'e', 'f', '\r']],
      ['PWV?', ['a', 'b', '\r']],
      ['need4-p', ['c', 'd', 'e', 'f', '\r']],
      ['INVV?', ['a', 'b', '\r']],
      ['need4-v', ['c', 'd', 'e', 'f', '\r']],
    ]);
    expect(vp.timed_out).toBe(false);
    expect(vp.rc).toBe(0);
    expect(vp.stty_equal).toBe(true);
    const vpBeforeJson = vp.out.slice(0, vp.out.indexOf('{'));
    expect(vpBeforeJson).not.toContain('abcdef');
    expect(vpBeforeJson).toContain('******');
    expect(JSON.parse(vp.out.slice(vp.out.indexOf('{')))).toEqual({
      inp_init: 'cdef',
      inp_del: 'cdef',
      pw_val: 'abcdef',
      inv_val: 'abcdef',
    });
  }, 240_000);
});
