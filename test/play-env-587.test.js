import { describe, test, expect, afterAll } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(REPO_ROOT, 'src', 'fnet-cli', 'index.js');

const tmpDirs = [];
function makeTmpDir(prefix = 'fnet-play-env-587-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeProject(files) {
  const dir = makeTmpDir();
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

function findWorkspaceDir(projectDir) {
  const direct = path.join(projectDir, '.workspace');
  const bunWs = path.join(direct, 'bun');
  if (fs.existsSync(path.join(bunWs, 'play', 'index.js'))) return bunWs;
  return direct;
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function buildProject(cwd) {
  const res = spawnSync(process.execPath, [FNET_CLI, 'build'], {
    cwd,
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, NO_COLOR: '1' },
  });
  if (res.status !== 0) {
    throw new Error(`fnet build failed (exit ${res.status}):\n${res.stdout}\n${res.stderr}`);
  }
  return findWorkspaceDir(cwd);
}

function runPlay(cwd, args = [], extraEnv = {}) {
  const res = spawnSync(process.execPath, [FNET_CLI, 'play', '--no-build', ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, NO_COLOR: '1', ...extraEnv },
  });
  return {
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    output: `${res.stdout || ''}\n${res.stderr || ''}`,
  };
}

async function waitForFile(filePath, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const text = fs.readFileSync(filePath, 'utf8').trim();
      if (text.length > 0) return text;
    }
    await Bun.sleep(30);
  }
  throw new Error(`Timed out waiting for non-empty file: ${filePath}`);
}

afterAll(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe('$play env: map and per-round <tmp> cleanup (#587)', () => {
  test('entry: mcp (SDK v2, 2025 + 2026-07-28): list wins over caller, one fresh <tmp> per round, cleaned on exit', () => {
    const callerDir = makeTmpDir('fnet-caller-sentinel-');
    fs.writeFileSync(path.join(callerDir, 'sentinel.txt'), 'do-not-touch', 'utf8');
    const recordFile = path.join(makeTmpDir('fnet-rec-'), 'dirs.txt');

    const projDir = makeProject({
      'fnet.yml': `name: play-env-mcp\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n`,
      'fnet/flows.yaml': `
$play:
  entry: mcp
  env:
    TEST_DATA_DIR: "<tmp>"
    TEST_OTHER_TMP: "<tmp>"
    TEST_NUM: 42
    TEST_BOOL: true
    TEST_UNSET_VAR: null
  steps:
    - call: inspect
    - returns:
        emptyAtStart: true
        distinctTmp: true
        num: "42"
        bool: "true"
        unset: true
        keep: "from-caller"
main:
  tool:
    name: inspect
    description: Inspects env and tmp dir
  steps:
    - run:
        assign:
          - info: "e::(() => { const fs = require('node:fs'); const path = require('node:path'); const d = process.env.TEST_DATA_DIR; const other = process.env.TEST_OTHER_TMP; const entries = fs.readdirSync(d); fs.writeFileSync(path.join(d, 'round-marker.txt'), 'seen'); if (process.env.TEST_RECORD_FILE) fs.appendFileSync(process.env.TEST_RECORD_FILE, d + '\\\\n' + other + '\\\\n'); return { emptyAtStart: entries.length === 0, distinctTmp: d !== other, num: process.env.TEST_NUM, bool: process.env.TEST_BOOL, unset: process.env.TEST_UNSET_VAR === undefined, keep: process.env.TEST_KEEP_VAR }; })()"
        return: v::info
`,
    });

    buildProject(projDir);
    const res = runPlay(projDir, [], {
      TEST_DATA_DIR: callerDir,
      TEST_KEEP_VAR: 'from-caller',
      TEST_UNSET_VAR: 'from-caller',
      TEST_RECORD_FILE: recordFile,
    });

    expect(res.status).toBe(0);
    // Caller directory is completely untouched.
    expect(fs.readdirSync(callerDir)).toEqual(['sentinel.txt']);
    expect(fs.readFileSync(path.join(callerDir, 'sentinel.txt'), 'utf8')).toBe('do-not-touch');

    // Both rounds (2025 & 2026-07-28) created distinct <tmp> pairs, and all 4 are gone after exit.
    const recorded = fs.readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean);
    expect(recorded.length).toBe(4);
    expect(new Set(recorded).size).toBe(4);
    for (const dir of recorded) {
      expect(fs.existsSync(dir)).toBe(false);
    }
  }, 120_000);

  test('entry: program: cleans <tmp> on failure, SIGINT, and SIGTERM; validates invalid env without leaking values', async () => {
    const recordDir = makeTmpDir('fnet-prog-rec-');
    const failRec = path.join(recordDir, 'fail.txt');
    const sigintRec = path.join(recordDir, 'sigint.txt');
    const sigtermRec = path.join(recordDir, 'sigterm.txt');

    const projDir = makeProject({
      'fnet.yml': `name: play-env-prog\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n`,
      'fnet/flows.yaml': `
$play:
  fail_list:
    entry: program
    env:
      WORK_DIR: "<tmp>"
    steps:
      - run: [--mode, quick, --stdout-format, json]
      - exit: 99
  slow_list:
    entry: program
    timeout: 30
    env:
      WORK_DIR: "<tmp>"
    steps:
      - run: [--mode, slow]
      - exit: 0
  bad_list:
    entry: program
    env:
      BAD_LIST:
        - SECRET_ITEM_999
    steps:
      - run: [--mode, quick]
  bad_map:
    entry: program
    env:
      BAD_MAP:
        nested: SECRET_VAL_888
    steps:
      - run: [--mode, quick]
main:
  params:
    - mode: quick
  steps:
    - record:
        assign:
          - tmpPath: "e::(() => { const fs = require('node:fs'); const d = process.env.WORK_DIR; if (process.env.TEST_RECORD_FILE && d) fs.writeFileSync(process.env.TEST_RECORD_FILE, d); return d; })()"
    - slow:
        condition: "e::v.mode === 'slow'"
        assign:
          - waiting: true
        sleep: 30000
    - done:
        return:
          ok: true
`,
    });

    const wsDir = buildProject(projDir);

    // 1. Failure cleanup (exit 1)
    const failRes = runPlay(projDir, ['fail_list'], { TEST_RECORD_FILE: failRec });
    expect(failRes.status).toBe(1);
    const failTmp = fs.readFileSync(failRec, 'utf8').trim();
    expect(failTmp.length).toBeGreaterThan(0);
    expect(fs.existsSync(failTmp)).toBe(false);

    // 2. SIGINT cleanup (Ctrl+C)
    for (const [sig, recFile] of [['SIGINT', sigintRec], ['SIGTERM', sigtermRec]]) {
      const child = spawn(process.execPath, ['play/index.js', '--one', 'slow_list'], {
        cwd: wsDir,
        env: { ...process.env, NO_COLOR: '1', TEST_RECORD_FILE: recFile },
        stdio: 'pipe',
      });
      const exitPromise = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
      const workTmp = await waitForFile(recFile, 10_000);
      expect(fs.existsSync(workTmp)).toBe(true);
      child.kill(sig);
      const exited = await exitPromise;
      expect(exited.signal === sig || exited.code !== 0).toBe(true);
      expect(fs.existsSync(workTmp)).toBe(false);
    }

    // 3. Invalid values fail with exit 2 naming the variable only (never values)
    const badListRes = runPlay(projDir, ['bad_list']);
    expect(badListRes.status).toBe(2);
    expect(badListRes.stderr).toContain('BAD_LIST');
    expect(badListRes.output).not.toContain('SECRET_ITEM_999');

    const badMapRes = runPlay(projDir, ['bad_map']);
    expect(badMapRes.status).toBe(2);
    expect(badMapRes.stderr).toContain('BAD_MAP');
    expect(badMapRes.output).not.toContain('SECRET_VAL_888');
  }, 120_000);

  test('secrets: wins over env: and warns at start of play without leaking either value', () => {
    const projDir = makeProject({
      'fnet.yml': `name: play-env-sec\nsecrets:\n  api_token:\n    description: API token for test\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n`,
      'fnet/flows.yaml': `
$play:
  entry: program
  secrets:
    api_token: "from-secrets-1234"
  env:
    API_TOKEN: "from-env-5678"
  steps:
    - run: [--stdout-format, json]
    - prints:
        matched: true
    - exit: 0
main:
  steps:
    - check:
        assign:
          - val: "e::await engine.secret('api_token')"
        return:
          matched: "e::v.val === 'from-secrets-1234'"
`,
    });

    buildProject(projDir);
    const res = runPlay(projDir);
    expect(res.status).toBe(0);
    expect(res.output).toContain('API_TOKEN');
    expect(res.output).toMatch(/both env: and secrets:/i);
    expect(res.output).not.toContain('from-env-5678');
    expect(res.output).not.toContain('from-secrets-1234');
  }, 120_000);

  test('entry: a2a receives env: and cleans up <tmp> on exit', async () => {
    const port = await findFreePort();
    const recordFile = path.join(makeTmpDir('fnet-a2a-rec-'), 'dir.txt');

    const projDir = makeProject({
      'fnet.yml': `name: play-env-a2a\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    a2a:\n      enabled: true\n`,
      'fnet/flows.yaml': `
$play:
  entry: a2a
  port: ${port}
  env:
    A2A_TMP: "<tmp>"
    A2A_LABEL: "alpha"
  steps:
    - send: { text: "go", skill: check }
    - state: completed
    - artifact: { label: "alpha", hasTmp: true }
main:
  steps:
    - done:
        return: ok
check:
  skill:
    name: Check
    description: Checks env
  steps:
    - done:
        assign:
          - out: "e::(() => { const fs = require('node:fs'); const d = process.env.A2A_TMP; if (process.env.TEST_RECORD_FILE && d) fs.writeFileSync(process.env.TEST_RECORD_FILE, d); return { label: process.env.A2A_LABEL, hasTmp: Boolean(d && fs.existsSync(d)) }; })()"
        return: v::out
`,
    });

    buildProject(projDir);
    const res = runPlay(projDir, [], { TEST_RECORD_FILE: recordFile });
    expect(res.status).toBe(0);
    const a2aTmp = fs.readFileSync(recordFile, 'utf8').trim();
    expect(a2aTmp.length).toBeGreaterThan(0);
    expect(fs.existsSync(a2aTmp)).toBe(false);
  }, 120_000);

  test('entry: library with server: passes env: and cleans up both server.args <tmp> and env <tmp>', async () => {
    const port = await findFreePort();
    const recordFile = path.join(makeTmpDir('fnet-srv-rec-'), 'dirs.txt');

    const projDir = makeProject({
      'fnet.yml': `name: play-env-srv\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n`,
      'fnet/flows.yaml': `
$play:
  entry: library
  server:
    port: ${port}
    args:
      dir: "<tmp>"
  env:
    SRV_TMP: "<tmp>"
    SRV_TAG: "hello-srv"
  steps:
    - kept: [saved.txt]
    - returns:
        ok: true
main:
  params:
    - port: 0
    - dir: ""
  steps:
    - serve:
        condition: "e::Number(v.port) > 0"
        assign:
          - started: "e::(() => { const fs = require('node:fs'); const path = require('node:path'); const http = require('node:http'); const d = v.dir; const envTmp = process.env.SRV_TMP; fs.writeFileSync(path.join(d, 'saved.txt'), process.env.SRV_TAG || ''); if (process.env.TEST_RECORD_FILE) fs.writeFileSync(process.env.TEST_RECORD_FILE, JSON.stringify([d, envTmp])); const srv = http.createServer((req, res) => { res.writeHead(200); res.end('ok'); }); srv.listen(Number(v.port), '127.0.0.1'); return new Promise(() => {}); })()"
    - done:
        return:
          ok: true
`,
    });

    buildProject(projDir);
    const res = runPlay(projDir, [], { TEST_RECORD_FILE: recordFile });
    expect(res.status).toBe(0);
    const recorded = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    expect(recorded.length).toBe(2);
    expect(recorded[0]).not.toBe(recorded[1]);
    for (const dir of recorded) {
      expect(fs.existsSync(dir)).toBe(false);
    }
  }, 120_000);

  test('rejects env: on entries that start no program and rejects invalid env variable names (exit 2, no value leak)', () => {
    const projDir = makeProject({
      'fnet.yml': `name: play-env-invalid\nfeatures:\n  runtime:\n    type: bun\n  host: true\n  app: false\n  cli:\n    enabled: true\n`,
      'fnet/flows.yaml': `
$play:
  lib_no_srv:
    entry: library
    env:
      FOO: SECRET_LIB_1
    steps:
      - returns: ok
  app_no_srv:
    entry: app
    env:
      FOO: SECRET_APP_2
    steps:
      - screen: hi
  host_env:
    entry: host
    env:
      FOO: SECRET_HOST_3
    steps:
      - flows: [main]
  empty_key:
    entry: program
    env:
      "": SECRET_EMPTY_1
    steps:
      - run: [--stdout-format, json]
  eq_key:
    entry: program
    env:
      "A=B": SECRET_EQ_2
    steps:
      - run: [--stdout-format, json]
main:
  steps:
    - done:
        return: ok
`,
    });

    buildProject(projDir);

    const libRes = runPlay(projDir, ['lib_no_srv']);
    expect(libRes.status).toBe(2);
    expect(libRes.stderr).toContain('library');
    expect(libRes.output).not.toContain('SECRET_LIB_1');

    const appRes = runPlay(projDir, ['app_no_srv']);
    expect(appRes.status).toBe(2);
    expect(appRes.stderr).toContain('app');
    expect(appRes.output).not.toContain('SECRET_APP_2');

    const hostRes = runPlay(projDir, ['host_env']);
    expect(hostRes.status).toBe(2);
    expect(hostRes.stderr).toContain('host');
    expect(hostRes.output).not.toContain('SECRET_HOST_3');

    const emptyRes = runPlay(projDir, ['empty_key']);
    expect(emptyRes.status).toBe(2);
    expect(emptyRes.stderr).toContain('""');
    expect(emptyRes.output).not.toContain('SECRET_EMPTY_1');

    const eqRes = runPlay(projDir, ['eq_key']);
    expect(eqRes.status).toBe(2);
    expect(eqRes.stderr).toContain('A=B');
    expect(eqRes.output).not.toContain('SECRET_EQ_2');
  }, 120_000);
});
