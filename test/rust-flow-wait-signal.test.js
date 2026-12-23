import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

// Removing a Cargo target folder on a Windows runner can take longer than a hook's default
// time; a cleanup that is cut short fails a test that passed (seen on #488).
const CLEANUP_TIMEOUT_MS = 180_000;

const IS_WIN = process.platform === 'win32';
const CLI_ENTRY = path.resolve(import.meta.dir, '../src/fnet-cli/index.js');
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-wait-signal-target-');
const SHARED_CARGO_TARGET = CARGO_TARGET.dir;
const TMP_DIRS = CARGO_TARGET.owned ? [SHARED_CARGO_TARGET] : [];

function makeChildEnv(extra = {}) {
  const baseEnv = { ...process.env };
  const existingPath = baseEnv.PATH || baseEnv.Path || '';
  if (IS_WIN) delete baseEnv.Path;
  const bunBinDir = path.dirname(process.execPath);
  return {
    ...baseEnv,
    PATH: [bunBinDir, existingPath].filter(Boolean).join(path.delimiter),
    ...extra,
  };
}

function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

function buildRustFlow(name, flowsYaml, { extraFeatures = '', extraArgs = [] } = {}) {
  const dir = makeTempDir(`fnet-waitsig-rs-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  runtime:\n    type: rust\n    profile: debug\n${extraFeatures}`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');

  const env = makeChildEnv({ CARGO_TARGET_DIR: SHARED_CARGO_TARGET });
  const gen = spawnSync(process.execPath, [CLI_ENTRY, 'build', '--mode', 'file', ...extraArgs], {
    cwd: dir,
    encoding: 'utf8',
    env,
    timeout: 60_000,
  });
  if (gen.status !== 0) {
    throw new Error(`rust fnet build --mode file failed (${name}):\n${gen.stdout}\n${gen.stderr}`);
  }

  const cargo = spawnSync('cargo', ['build', '--message-format=json', '--bin', name], {
    cwd: path.join(dir, '.workspace', 'rust'),
    encoding: 'utf8',
    env,
    timeout: 240_000,
  });
  if (cargo.status !== 0) {
    throw new Error(`cargo build failed (${name}):\n${cargo.stdout}\n${cargo.stderr}`);
  }

  const warnings = [];
  for (const line of (cargo.stdout || '').split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.reason === 'compiler-message' && msg.message?.level === 'warning') {
        warnings.push(msg.message.rendered || msg.message.message);
      }
    } catch {}
  }
  expect(warnings).toEqual([]);

  const ext = IS_WIN ? '.exe' : '';
  return { dir, binPath: path.join(SHARED_CARGO_TARGET, 'debug', `${name}${ext}`) };
}

function buildBunFlow(name, flowsYaml, { extraFeatures = '', extraArgs = [] } = {}) {
  const dir = makeTempDir(`fnet-waitsig-bun-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  runtime:\n    type: bun\n${extraFeatures}`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');

  const build = spawnSync(process.execPath, [CLI_ENTRY, 'build', '--mode', 'build', ...extraArgs], {
    cwd: dir,
    encoding: 'utf8',
    env: makeChildEnv(),
    timeout: 120_000,
  });
  if (build.status !== 0) {
    throw new Error(`bun fnet build failed (${name}):\n${build.stdout}\n${build.stderr}`);
  }
  return { dir, entry: path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js') };
}

function runFlow(rt, built, argv = []) {
  const cmd = rt === 'rust' ? built.binPath : process.execPath;
  const fullArgv = rt === 'rust' ? argv : [built.entry, ...argv];
  const res = spawnSync(cmd, fullArgv, {
    cwd: built.dir,
    encoding: 'utf8',
    env: makeChildEnv(),
    timeout: 30_000,
  });
  if (res.status !== 0) {
    throw new Error(`${rt} run failed (${res.status}):\nstdout=${res.stdout}\nstderr=${res.stderr}`);
  }
  return JSON.parse(res.stdout);
}

async function runFlowAsync(rt, built, argv = []) {
  const cmd = rt === 'rust' ? built.binPath : process.execPath;
  const fullArgv = rt === 'rust' ? argv : [built.entry, ...argv];
  const proc = spawn(cmd, fullArgv, {
    cwd: built.dir,
    env: makeChildEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  proc.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
  proc.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch {}
      reject(new Error(`${rt} async run timed out:\nstdout=${stdout}\nstderr=${stderr}`));
    }, 30_000);
    proc.once('error', (err) => { clearTimeout(timer); reject(err); });
    proc.once('close', (c) => { clearTimeout(timer); resolve(c); });
  });
  if (code !== 0) {
    throw new Error(`${rt} async run failed (${code}):\nstdout=${stdout}\nstderr=${stderr}`);
  }
  return JSON.parse(stdout);
}

async function startHttpServer(rt, built) {
  const cmd = rt === 'rust' ? built.binPath : process.execPath;
  const argv = rt === 'rust'
    ? ['--cli-mode', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0']
    : [built.entry, '--cli-mode', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0'];
  const proc = spawn(cmd, argv, { cwd: built.dir, env: makeChildEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out starting HTTP (${rt}): out=${out} err=${err}`)), 15_000);
    proc.stdout.on('data', (c) => {
      out += c.toString('utf8');
      const m = out.match(/HTTP server started on port (\d+)/);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
    proc.stderr.on('data', (c) => { err += c.toString('utf8'); });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`HTTP (${rt}) exited early (${code}): out=${out} err=${err}`));
    });
  });
  const close = async () => {
    try { proc.kill('SIGTERM'); } catch {}
    await new Promise((resolve) => {
      const t = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} resolve(); }, 3000);
      proc.once('exit', () => { clearTimeout(t); resolve(); });
    });
  };
  return { port, close };
}

const EDGE_FLOWS = `
main:
  params:
    - case_name: module_sig
  steps:
    - c1:
        if::v::case_name:
          steps:
            - r1:
                call: mod_signal_case
                result: a
            - r2:
                call: post_wait_error_caught
                result: b
            - r3:
                call: early_return_cleans_wait
                result: c
            - r4:
                call: recursive_depth_signal
                args:
                  depth: 0
                result: d
            - done:
                return:
                  mod_signal: v::a.value
                  post_wait_err: v::b.value
                  early_ret: v::c.value
                  recursive: v::d.value

mod_signal_case:
  steps:
    - define_helper:
        modules:
          fire_from_mod:
            export: true
            sleep: 60
            assign:
              - seen: from_module
            signal: mod_ready
            return: fired
    - par:
        parallel:
          - waiter:
              steps:
                - hold:
                    wait: mod_ready
                - after:
                    assign:
                      - got: v::seen
          - caller:
              steps:
                - invoke:
                    call: use:m::fire_from_mod
                    result: mod_res
    - done:
        return:
          got: v::got
          mod_res: v::mod_res

post_wait_error_caught:
  steps:
    - par:
        parallel:
          - waiter:
              steps:
                - guarded:
                    try:
                      steps:
                        - bad_ret:
                            wait: go
                            return: v::missing_parent.child
                    except:
                      steps:
                        - catch_it:
                            assign:
                              - caught: yes
          - signaller:
              steps:
                - fire:
                    sleep: 60
                    signal: go
    - done:
        return: v::caught

early_return_cleans_wait:
  steps:
    - group_exit:
        steps:
          - bail:
              return: bailed_early
        wait: never_fired
    - unreachable:
        return: should_not_reach

recursive_depth_signal:
  params:
    - depth: 0
  steps:
    - check:
        if::v::depth:
          steps:
            - child_fire:
                sleep: 60
                signal: ping
            - child_done:
                return: child_signalled
        else:
          steps:
            - par:
                parallel:
                  - parent_wait:
                      steps:
                        - hold:
                            wait: ping
                        - ok:
                            assign:
                              - parent_released: yes
                  - spawn_child:
                      steps:
                        - recurse:
                            call: recursive_depth_signal
                            args:
                              depth: 1
                            result: sub
            - parent_done:
                return:
                  parent_released: v::parent_released
                  child: v::sub.value
`;

const HTTP_ISOLATION_FLOWS = `
main:
  params:
    - req_id: A
    - delay: 50
  steps:
    - init:
        assign:
          - state: before_own_signal
    - par:
        parallel:
          - waiter:
              steps:
                - hold:
                    wait: ready
                - rec:
                    assign:
                      - observed: v::state
          - releaser:
              steps:
                - fire:
                    sleep: v::delay
                    assign:
                      - state: after_own_signal
                    signal: ready
    - done:
        return:
          req_id: v::req_id
          observed: v::observed
`;

describe('Rust flow wait: / signal: edge cases, BPMN, and HTTP isolation (#460 Step 4)', () => {
  afterAll(() => {
    for (const dir of TMP_DIRS) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  }, CLEANUP_TIMEOUT_MS);

  test('modules signal, post-wait error caught by try/except, early-return cleanup, recursive depth signaling, 0 warnings, and byte-identical BPMN', () => {
    const rsBuilt = buildRustFlow('waitsig-edges', EDGE_FLOWS, { extraArgs: ['--bpmn'] });
    const bnBuilt = buildBunFlow('waitsig-edges', EDGE_FLOWS, { extraArgs: ['--bpmn'] });

    const rsBpmn = fs.readFileSync(path.join(rsBuilt.dir, 'fnet', 'flows.bpmn'), 'utf8');
    const bnBpmn = fs.readFileSync(path.join(bnBuilt.dir, 'fnet', 'flows.bpmn'), 'utf8');
    expect(rsBpmn).toBe(bnBpmn);

    const rsOut = runFlow('rust', rsBuilt, ['--stdout-format', 'json']);
    const bnOut = runFlow('bun', bnBuilt, ['--stdout-format', 'json']);
    expect(rsOut).toEqual(bnOut);
    expect(rsOut).toEqual({
      mod_signal: { got: 'from_module', mod_res: 'fired' },
      post_wait_err: 'yes',
      early_ret: 'bailed_early',
      recursive: { parent_released: 'yes', child: 'child_signalled' },
    });
  }, 180_000);

  test('concurrent HTTP requests isolate SignalHub roots (no cross-request signal bleed)', async () => {
    const extraFeatures = '  cli:\n    http:\n      enabled: true\n';
    const rsBuilt = buildRustFlow('waitsig-http', HTTP_ISOLATION_FLOWS, { extraFeatures });
    const bnBuilt = buildBunFlow('waitsig-http', HTTP_ISOLATION_FLOWS, { extraFeatures });

    const runConcurrent = async (rt, built) => {
      const srv = await startHttpServer(rt, built);
      try {
        const url = `http://127.0.0.1:${srv.port}/waitsig-http`;
        const [resA, resB] = await Promise.all([
          fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ req_id: 'A', delay: 40 }),
          }),
          fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ req_id: 'B', delay: 180 }),
          }),
        ]);
        expect(resA.status).toBe(200);
        expect(resB.status).toBe(200);
        return { a: await resA.json(), b: await resB.json() };
      } finally {
        await srv.close();
      }
    };

    const [rs, bn] = await Promise.all([
      runConcurrent('rust', rsBuilt),
      runConcurrent('bun', bnBuilt),
    ]);
    expect(rs).toEqual(bn);
    expect(rs).toEqual({
      a: { req_id: 'A', observed: 'after_own_signal' },
      b: { req_id: 'B', observed: 'after_own_signal' },
    });
  }, 180_000);

  test('detectRustFlowRequirements enables signals even when wait:/signal: is only on http: steps', async () => {
    const httpSigFlows = `
main:
  params:
    - url: ""
  steps:
    - par:
        parallel:
          - waiter:
              steps:
                - hold:
                    http: v::url
                    result: first_resp
                    wait: fetched
                - after:
                    assign:
                      - done_flag: yes
          - fetcher:
              steps:
                - req:
                    sleep: 40
                    http: v::url
                    result: resp
                    signal: fetched
    - done:
        return:
          done_flag: v::done_flag
          first_ok: v::first_resp.ok
          second_ok: v::resp.ok
`;
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json' } }),
    });
    try {
      const rsBuilt = buildRustFlow('waitsig-httpstep', httpSigFlows);
      const bnBuilt = buildBunFlow('waitsig-httpstep', httpSigFlows);
      const url = `http://127.0.0.1:${server.port}/ping`;
      const rsOut = await runFlowAsync('rust', rsBuilt, ['--stdout-format', 'json', '--url', url]);
      const bnOut = await runFlowAsync('bun', bnBuilt, ['--stdout-format', 'json', '--url', url]);
      expect(rsOut).toEqual(bnOut);
      expect(rsOut).toEqual({ done_flag: 'yes', first_ok: true, second_ok: true });
    } finally {
      server.stop(true);
    }
  }, 180_000);
});
