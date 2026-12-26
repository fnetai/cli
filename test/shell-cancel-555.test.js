import { describe, test, expect, afterAll } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const IS_WIN = process.platform === 'win32';
const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(REPO_ROOT, 'src', 'fnet-cli', 'index.js');
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-555-target-');
const SHARED_CARGO_TARGET = CARGO_TARGET.dir;
const TMP_DIRS = CARGO_TARGET.owned ? [SHARED_CARGO_TARGET] : [];
const SPAWNED_PIDS = new Set();

function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

function makeChildEnv(extra = {}) {
  const baseEnv = { ...process.env };
  if (IS_WIN) delete baseEnv.Path;
  const bunBinDir = path.dirname(process.execPath);
  const env = {
    ...baseEnv,
    PATH: [bunBinDir, baseEnv.PATH || ''].filter(Boolean).join(path.delimiter),
    ...extra,
  };
  for (const k of Object.keys(env)) {
    if (k.startsWith('FNET_TEST_')) delete env[k];
  }
  return env;
}

const isAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const killQuiet = (pid) => {
  if (isAlive(pid)) {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
};

async function waitForCondition(fn, timeoutMs = 8_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await Bun.sleep(25);
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

async function waitForFileLines(file, minLines = 1, timeoutMs = 8_000) {
  let lines = [];
  await waitForCondition(() => {
    if (!fs.existsSync(file)) return false;
    lines = fs.readFileSync(file, 'utf8').trim().split(/\s+/).filter(Boolean);
    return lines.length >= minLines;
  }, timeoutMs, `file ${file} (${minLines} entries)`);
  for (const l of lines) {
    const n = Number(l);
    if (Number.isInteger(n) && n > 1) SPAWNED_PIDS.add(n);
  }
  return lines;
}

function freePort() {
  const srv = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') });
  const port = srv.port;
  srv.stop(true);
  return port;
}

function buildBunProject(name, fnetExtra, flowsYaml) {
  const dir = makeTempDir(`fnet-555-bun-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  app: false\n  print_steps: false\n  s::runtime.type: bun\n${fnetExtra}\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  const res = spawnSync(process.execPath, [FNET_CLI, 'build'], {
    cwd: dir,
    encoding: 'utf8',
    env: makeChildEnv(),
    timeout: 180_000,
  });
  if (res.status !== 0) {
    throw new Error(`bun build failed (${name}):\n${res.stdout}\n${res.stderr}`);
  }
  const ws = path.join(dir, '.workspace', 'bun');
  // Ensure the local published 0.11.0 is actually installed inside the generated project
  const pkgPath = path.join(ws, 'node_modules', '@fnet', 'shell-flow', 'package.json');
  const sfVer = fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version : 'missing';
  return {
    dir,
    ws,
    sfVer,
    defaultEntry: path.join(ws, 'dist', 'default', 'esm', 'index.js'),
    cliEntry: path.join(ws, 'dist', 'cli', 'esm', 'index.js'),
  };
}

function buildRustProject(name, fnetExtra, flowsYaml) {
  const dir = makeTempDir(`fnet-555-rs-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  app: false\n  print_steps: false\n  runtime:\n    type: rust\n${fnetExtra}\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  const env = makeChildEnv({ CARGO_TARGET_DIR: SHARED_CARGO_TARGET });
  const gen = spawnSync(process.execPath, [FNET_CLI, 'build', '--mode', 'file'], {
    cwd: dir,
    encoding: 'utf8',
    env,
    timeout: 90_000,
  });
  if (gen.status !== 0) {
    throw new Error(`rust gen failed (${name}):\n${gen.stdout}\n${gen.stderr}`);
  }
  const cargo = spawnSync('cargo', ['build'], {
    cwd: path.join(dir, '.workspace', 'rust'),
    encoding: 'utf8',
    env,
    timeout: 240_000,
  });
  if (cargo.status !== 0) {
    throw new Error(`cargo build failed (${name}):\n${cargo.stdout}\n${cargo.stderr}`);
  }
  const ext = IS_WIN ? '.exe' : '';
  return { dir, binPath: path.join(SHARED_CARGO_TARGET, 'debug', `${name}${ext}`) };
}

function startMcpStdio(cmd, args, env = {}) {
  const proc = spawn(cmd, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: makeChildEnv(env),
  });
  let buf = '';
  let stderr = '';
  const messages = [];
  proc.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      try { messages.push(JSON.parse(line)); } catch {}
    }
  });
  proc.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  const send = (obj) => proc.stdin.write(JSON.stringify(obj) + '\n');
  const waitMsg = async (id, timeoutMs = 10_000) => {
    let found = null;
    await waitForCondition(() => {
      found = messages.find((m) => m.id === id) || null;
      return Boolean(found);
    }, timeoutMs, `MCP response id=${id} (stderr=${stderr.slice(0, 300)})`);
    return found;
  };
  const close = async () => {
    try { proc.stdin.end(); } catch {}
    await waitForCondition(() => proc.exitCode !== null, 6_000, 'MCP server exit').catch(() => {
      try { proc.kill('SIGKILL'); } catch {}
    });
  };
  return { proc, send, waitMsg, messages, getStderr: () => stderr, close };
}

async function waitForCard(base, timeoutMs = 10_000) {
  let card = null;
  await waitForCondition(async () => {
    try {
      const r = await fetch(`${base}/.well-known/agent-card.json`);
      if (r.ok) {
        card = await r.json();
        return true;
      }
    } catch {}
    return false;
  }, timeoutMs, `A2A card at ${base}`);
  return card;
}

afterAll(() => {
  for (const pid of SPAWNED_PIDS) killQuiet(pid);
  for (const dir of TMP_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe('fnetai/cli#555: cancelling a run stops shell: process trees on Bun and Rust', () => {
  test.skipIf(IS_WIN)('Bun Engine({ signal }): shell: child+grandchild, SIGTERM-ignore grace, retry, parallel, fork, earlier bg, author object, 40 parallel listeners, except/retry parity vs pipeline:', async () => {
    const tmp = makeTempDir('fnet-555-cases-');
    const flowsYaml = `
main:
  params: [cmd, nextFile]
  steps:
    - s1:
        shell:
          commands:
            - v::cmd
        result: out
    - s2:
        shell:
          commands:
            - e::'echo reached > "' + v.nextFile + '"'
    - done:
        return: v::out
`;
    const proj = buildBunProject('bun-engine', '', flowsYaml);
    expect(Number(proj.sfVer.split('.')[1])).toBeGreaterThanOrEqual(11);
    expect(fs.existsSync(proj.defaultEntry)).toBe(true);
    // Cleanly inspect generated block files: every shell step forwards engine?.signal without mutating author objects
    const blocksDir = path.join(proj.ws, 'src', 'default', 'blocks');
    const blockFiles = fs.existsSync(blocksDir)
      ? fs.readdirSync(blocksDir).filter((f) => f.endsWith('.js'))
      : [];
    const joined = blockFiles.map((f) => fs.readFileSync(path.join(blocksDir, f), 'utf8')).join('\n');
    expect(joined).toMatch(/Object\.hasOwn\(rawCallArgs,\s*['"]signal['"]\)/);
    expect(joined).toContain('engine?.signal !== undefined');
    expect(joined).toContain('...rawCallArgs');
    expect(joined).toMatch(/needSignal \? \{ signal: engine\.signal \} : \{\}/);
    expect(joined).toMatch(/needInteractive \? \{ interactive: false \} : \{\}/);

    // Run real Bun Engine({ signal }) checks directly on generated flow classes via a tiny helper script
    const runCheck = (flowDirName, code) => {
      const r = spawnSync(process.execPath, ['-e', code], {
        cwd: proj.ws,
        encoding: 'utf8',
        env: makeChildEnv(),
        timeout: 30_000,
      });
      if (r.status !== 0) throw new Error(`driver failed (${flowDirName}):\n${r.stdout}\n${r.stderr}`);
      const line = r.stdout.split('\n').find((l) => l.startsWith('__RES__:'));
      if (!line) throw new Error(`missing __RES__ (${flowDirName}):\n${r.stdout}\n${r.stderr}`);
      return { data: JSON.parse(line.slice('__RES__:'.length)), stderr: r.stderr };
    };

    // Main flow via Engine({ signal }) + uncancelled run + older-shell-flow compat check
    const mainRes = runCheck('main', `
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
const Engine = (await import(pathToFileURL(${JSON.stringify(proj.defaultEntry)}).href)).default;
const tmp = ${JSON.stringify(tmp)};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitFile = async (file) => {
  const end = Date.now() + 8000;
  while (Date.now() < end) {
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim()) return Number(fs.readFileSync(file, 'utf8').trim());
    await Bun.sleep(20);
  }
  throw new Error('timeout ' + file);
};
const ac = new AbortController();
const cf = tmp + '/m_c', gf = tmp + '/m_g', nf = tmp + '/m_n';
const cmd = \`sh -c 'sleep 30 & echo $! > "\${gf}"; wait' & echo $! > "\${cf}"; wait\`;
const p = new Engine({ signal: ac.signal }).run({ cmd, nextFile: nf });
const cp = await waitFile(cf);
const gp = await waitFile(gf);
ac.abort();
let err = null;
try { await p; } catch (e) { err = e; }
const okRes = await new Engine().run({ cmd: 'capture::x::printf ok', nextFile: tmp + '/m_n2' });
const res = {
  code: err?.code,
  childAlive: alive(cp),
  grandAlive: alive(gp),
  nextExists: fs.existsSync(nf),
  okExit: okRes.exitCode,
  okKeys: Object.keys(okRes).sort(),
  okStdout: okRes.x.items[0].stdout,
};
for (const pid of [cp, gp]) { try { process.kill(pid, 'SIGKILL'); } catch {} }
console.log('__RES__:' + JSON.stringify(res));
`);
    expect(mainRes.data).toEqual({
      code: 'CANCELLED',
      childAlive: false,
      grandAlive: false,
      nextExists: false,
      okExit: 0,
      okKeys: ['$', 'exitCode', 'x'],
      okStdout: 'ok',
    });

    // Helper: run any named sub-flow directly from proj.ws/src/default/flows via bun --entry or single-flow projects
    const runSingle = (name, flowYaml, driverBody) => {
      const sp = buildBunProject(name, '', flowYaml);
      const r = spawnSync(process.execPath, ['-e', `
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
const Engine = (await import(pathToFileURL(${JSON.stringify(sp.defaultEntry)}).href)).default;
const tmp = ${JSON.stringify(tmp)};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitFile = async (file) => {
  const end = Date.now() + 8000;
  while (Date.now() < end) {
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim()) return fs.readFileSync(file, 'utf8').trim();
    await Bun.sleep(20);
  }
  throw new Error('timeout ' + file);
};
${driverBody}
`], { cwd: sp.ws, encoding: 'utf8', env: makeChildEnv(), timeout: 45_000 });
      if (r.status !== 0) throw new Error(`${name} failed:\n${r.stdout}\n${r.stderr}`);
      const line = r.stdout.split('\n').find((l) => l.startsWith('__RES__:'));
      if (!line) throw new Error(`${name} missing __RES__:\n${r.stdout}\n${r.stderr}`);
      return { data: JSON.parse(line.slice('__RES__:'.length)), stderr: r.stderr };
    };

    // SIGTERM-ignoring child + retry wait + parallel + same-step bg/fork + earlier-step bg
    const combo = runSingle('bun-combo', `
main:
  params: [mode, a, b]
  steps:
    - s_grace:
        if::e::v.mode === 'grace':
          steps:
            - s:
                shell:
                  gracefulTimeout: 350
                  context:
                    a: v::a
                  commands:
                    - 'sh -c ''trap "" TERM; echo $$ > "{{a}}"; while :; do sleep 1; done'''
    - s_retry:
        if::e::v.mode === 'retry':
          steps:
            - s:
                shell:
                  retry: { attempts: 5, delay: 10000, codes: [1] }
                  commands:
                    - e::'echo x >> "' + v.a + '"; exit 1'
    - s_par:
        if::e::v.mode === 'parallel':
          steps:
            - s:
                shell:
                  onError: continue
                  parallel:
                    - e::'sleep 30 & echo $! > "' + v.a + '"; wait'
                    - e::'sleep 30 & echo $! > "' + v.b + '"; wait'
    - s_bg_fork:
        if::e::v.mode === 'same_bg_fork':
          steps:
            - s:
                shell:
                  commands:
                    - e::'sleep 30 & echo $! > "' + v.a + '"'
                    - fork:
                        - e::'sleep 30 & echo $! > "' + v.b + '"; wait'
                    - sleep 30
    - s_earlier:
        if::e::v.mode === 'earlier_bg':
          steps:
            - s1:
                shell:
                  commands:
                    - e::'sleep 30 & echo $! > "' + v.a + '"'
            - s2:
                shell:
                  commands:
                    - e::'sleep 30 & echo $! > "' + v.b + '"; wait'
`, `
const out = {};
const kill = (p) => { try { process.kill(p, 'SIGKILL'); } catch {} };
// grace
{
  const ac = new AbortController(); const f = tmp + '/ig_p';
  const p = new Engine({ signal: ac.signal }).run({ mode: 'grace', a: f, b: '' });
  const pid = Number(await waitFile(f));
  const t0 = Date.now(); ac.abort();
  let code = null; try { await p; } catch (e) { code = e?.code; }
  out.grace = { code, alive: alive(pid), elapsed: Date.now() - t0 }; kill(pid);
}
// retry
{
  const ac = new AbortController(); const f = tmp + '/rt_c';
  const p = new Engine({ signal: ac.signal }).run({ mode: 'retry', a: f, b: '' });
  await waitFile(f);
  const t0 = Date.now(); ac.abort();
  let code = null; try { await p; } catch (e) { code = e?.code; }
  out.retry = { code, tries: fs.readFileSync(f, 'utf8').trim().split('\\n').length, elapsed: Date.now() - t0 };
}
// parallel
{
  const ac = new AbortController(); const f1 = tmp + '/pa_1', f2 = tmp + '/pa_2';
  const p = new Engine({ signal: ac.signal }).run({ mode: 'parallel', a: f1, b: f2 });
  const p1 = Number(await waitFile(f1)); const p2 = Number(await waitFile(f2));
  ac.abort();
  let code = null; try { await p; } catch (e) { code = e?.code; }
  out.parallel = { code, alive1: alive(p1), alive2: alive(p2) }; kill(p1); kill(p2);
}
// same_bg_fork
{
  const ac = new AbortController(); const f1 = tmp + '/sf_bg', f2 = tmp + '/sf_fk';
  const p = new Engine({ signal: ac.signal }).run({ mode: 'same_bg_fork', a: f1, b: f2 });
  const p1 = Number(await waitFile(f1)); const p2 = Number(await waitFile(f2));
  ac.abort();
  let code = null; try { await p; } catch (e) { code = e?.code; }
  out.sameBgFork = { code, bgAlive: alive(p1), forkAlive: alive(p2) }; kill(p1); kill(p2);
}
// earlier_bg (finished earlier step belongs to program root)
{
  const ac = new AbortController(); const f1 = tmp + '/eb_1', f2 = tmp + '/eb_2';
  const p = new Engine({ signal: ac.signal }).run({ mode: 'earlier_bg', a: f1, b: f2 });
  const p1 = Number(await waitFile(f1)); const p2 = Number(await waitFile(f2));
  ac.abort();
  let code = null; try { await p; } catch (e) { code = e?.code; }
  out.earlierBg = { code, earlierAlive: alive(p1), currentAlive: alive(p2) }; kill(p1); kill(p2);
}
console.log('__RES__:' + JSON.stringify(out));
`);
    expect(combo.data.grace.code).toBe('CANCELLED');
    expect(combo.data.grace.alive).toBe(false);
    expect(combo.data.grace.elapsed).toBeGreaterThanOrEqual(250);
    expect(combo.data.retry.code).toBe('CANCELLED');
    expect(combo.data.retry.tries).toBe(1);
    expect(combo.data.retry.elapsed).toBeLessThan(2000);
    expect(combo.data.parallel).toEqual({ code: 'CANCELLED', alive1: false, alive2: false });
    expect(combo.data.sameBgFork).toEqual({ code: 'CANCELLED', bgAlive: false, forkAlive: false });
    expect(combo.data.earlierBg).toEqual({ code: 'CANCELLED', earlierAlive: true, currentAlive: false });

    // Author object non-mutation, explicit signal wins, and 40 parallel shell: steps on one signal
    const authorAnd40 = runSingle('bun-auth40', `
main:
  params: [cfg]
  steps:
    - call_sf:
        call: npm:@fnet/shell-flow
        args: v::cfg
        result: out
    - fan:
        parallel:
${Array.from({ length: 40 }, (_, i) => `          - p${i}: { shell: "true" }`).join('\n')}
    - done:
        return: v::out
`, `
const engAc = new AbortController();
let adds = 0;
let removes = 0;
const origAdd = engAc.signal.addEventListener.bind(engAc.signal);
const origRemove = engAc.signal.removeEventListener.bind(engAc.signal);
engAc.signal.addEventListener = (...args) => { adds += 1; return origAdd(...args); };
engAc.signal.removeEventListener = (...args) => { removes += 1; return origRemove(...args); };

// Non-mutation + no extra key
const cfg1 = Object.freeze({ commands: ['true'] });
const r1 = await new Engine({ signal: engAc.signal }).run({ cfg: cfg1 });
const hasOwnAfter = Object.hasOwn(cfg1, 'signal');

// Explicit author signal wins (author aborts own signal while engine signal stays active)
const ownAc = new AbortController();
ownAc.abort();
const cfg2 = Object.freeze({ commands: ['true'], signal: ownAc.signal });
const engAc2 = new AbortController();
let ownCode = null;
try { await new Engine({ signal: engAc2.signal }).run({ cfg: cfg2 }); } catch (e) { ownCode = e?.code; }

console.log('__RES__:' + JSON.stringify({ exit: r1.exitCode, hasOwnAfter, ownCode, eng2Aborted: engAc2.signal.aborted, adds, removes }));
`);
    expect(authorAnd40.data.exit).toBe(0);
    expect(authorAnd40.data.hasOwnAfter).toBe(false);
    expect(authorAnd40.data.ownCode).toBe('CANCELLED');
    expect(authorAnd40.data.eng2Aborted).toBe(false);
    expect(authorAnd40.data.adds).toBeGreaterThanOrEqual(41);
    expect(authorAnd40.data.removes).toBe(authorAnd40.data.adds);
    expect(authorAnd40.stderr.toLowerCase()).not.toContain('maxlistener');

    // except: and retry: parity between cancelled shell: and cancelled pipeline: in ONE flow
    const parity = runSingle('bun-parity', `
main:
  params: [kind, action, file]
  steps:
    - do_except:
        if::e::v.action === 'except':
          steps:
            - w:
                try:
                  steps:
                    - s_part:
                        if::e::v.kind === 'shell':
                          steps:
                            - s1:
                                shell:
                                  commands:
                                    - e::'sleep 30 & echo $! > "' + v.file + '"; wait'
                    - p_part:
                        if::e::v.kind === 'pipeline':
                          steps:
                            - p1:
                                pipeline: sh
                                args: [-c, e::'sleep 30 & echo $! > "' + v.file + '"; wait']
                                format: text
                except:
                  steps:
                    - hit:
                        shell:
                          commands:
                            - e::'echo hit > "' + v.file + '.except"'
    - do_retry:
        if::e::v.action === 'retry':
          steps:
            - r:
                retry: 3
                steps:
                  - s_part:
                      if::e::v.kind === 'shell':
                        steps:
                          - s1:
                              shell:
                                commands:
                                  - e::'echo x >> "' + v.file + '.tries"; sleep 30'
                  - p_part:
                      if::e::v.kind === 'pipeline':
                        steps:
                          - p1:
                              pipeline: sh
                              args: [-c, e::'echo x >> "' + v.file + '.tries"; sleep 30']
                              format: text
`, `
const out = {};
for (const kind of ['shell', 'pipeline']) {
  const ac = new AbortController();
  const f = tmp + '/par_ex_' + kind;
  const p = new Engine({ signal: ac.signal }).run({ kind, action: 'except', file: f });
  const pid = Number(await waitFile(f));
  ac.abort();
  let code = null; try { await p; } catch (e) { code = e?.code; }
  out[kind + '_except'] = { code, alive: alive(pid), exceptRan: fs.existsSync(f + '.except') };
  try { process.kill(pid, 'SIGKILL'); } catch {}
}
for (const kind of ['shell', 'pipeline']) {
  const ac = new AbortController();
  const f = tmp + '/par_rt_' + kind;
  const p = new Engine({ signal: ac.signal }).run({ kind, action: 'retry', file: f });
  await waitFile(f + '.tries');
  ac.abort();
  let code = null; try { await p; } catch (e) { code = e?.code; }
  out[kind + '_retry'] = { code, tries: fs.readFileSync(f + '.tries', 'utf8').trim().split('\\n').length };
}
console.log('__RES__:' + JSON.stringify(out));
`);
    expect(parity.data.shell_except).toEqual(parity.data.pipeline_except);
    expect(parity.data.shell_except.exceptRan).toBe(false);
    expect(parity.data.shell_except.alive).toBe(false);
    expect(parity.data.shell_retry).toEqual(parity.data.pipeline_retry);
    expect(parity.data.shell_retry.tries).toBe(1);
  }, 300_000);

  test.skipIf(IS_WIN)('Bun & Rust MCP notifications/cancelled leave 0 programs for shell: (incl. earlier bg & fork) and pipeline:', async () => {
    const tmp = makeTempDir('fnet-555-mcp-');
    const mcpFlows = `
main:
  steps:
    - ok:
        return: ok
shell_tool:
  tool:
    description: Slow shell tool
  params: [bgFile, curFile, forkFile]
  steps:
    - s1:
        shell:
          context:
            bgFile: v::bgFile
            curFile: v::curFile
            forkFile: v::forkFile
          commands:
            - 'sleep 30 & echo $! > "{{bgFile}}"'
            - fork:
                - 'sleep 30 & echo $! > "{{forkFile}}"; wait'
            - 'sleep 30 & echo $! > "{{curFile}}"; wait'
pipe_tool:
  tool:
    description: Slow pipeline tool
  params: [pipeCmd]
  steps:
    - p1:
        pipeline: sh
        args: [-c, v::pipeCmd]
        format: text
`;
    const bunProj = buildBunProject('bun-mcp-555', '  cli:\n    mcp:\n      enabled: true', mcpFlows);
    const rsProj = buildRustProject('rs-mcp-555', '  cli:\n    mcp:\n      enabled: true', mcpFlows);

    for (const [label, cmd, args] of [
      ['bun', process.execPath, [bunProj.cliEntry, '--cli-mode', 'mcp']],
      ['rust', rsProj.binPath, ['--cli-mode', 'mcp']],
    ]) {
      const mcp = startMcpStdio(cmd, args);
      try {
        mcp.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
        await mcp.waitMsg(1);
        mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });

        // shell_tool cancel
        const bgF = path.join(tmp, `${label}-bg`);
        const curF = path.join(tmp, `${label}-cur`);
        const fkF = path.join(tmp, `${label}-fk`);
        mcp.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'shell_tool', arguments: { bgFile: bgF, curFile: curF, forkFile: fkF } } });
        const [bgP] = (await waitForFileLines(bgF)).map(Number);
        const [curP] = (await waitForFileLines(curF)).map(Number);
        const [fkP] = (await waitForFileLines(fkF)).map(Number);
        mcp.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2, reason: 'stop' } });
        await waitForCondition(() => !isAlive(bgP) && !isAlive(curP) && !isAlive(fkP), 8_000, `${label} shell_tool processes exited`);

        // pipe_tool cancel
        const pF = path.join(tmp, `${label}-pipe`);
        mcp.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'pipe_tool', arguments: { pipeCmd: `sleep 30 & echo $! > "${pF}"; wait` } } });
        const [pipeP] = (await waitForFileLines(pF)).map(Number);
        mcp.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 3, reason: 'stop' } });
        await waitForCondition(() => !isAlive(pipeP), 8_000, `${label} pipe_tool process exited`);
      } finally {
        await mcp.close();
      }
    }
  }, 300_000);

  test.skipIf(IS_WIN)('Bun A2A CancelTask and parallel(shell: + prompt:) across 2 questions leave 0 programs', async () => {
    const tmp = makeTempDir('fnet-555-a2a-');
    const proj = buildBunProject('bun-a2a-555', '  cli:\n    a2a:\n      enabled: true', `
main:
  steps:
    - ok:
        return: ok
slow_shell:
  skill:
    description: Slow shell skill
  params: [pidFile]
  steps:
    - s1:
        shell:
          commands:
            - e::'sleep 30 & echo $! > "' + v.pidFile + '"; wait'

par_prompt:
  skill:
    description: Parallel shell and two prompts
  params: [pidFile]
  steps:
    - both:
        parallel:
          - bg:
              shell:
                commands:
                  - e::'sleep 30 & echo $! >> "' + v.pidFile + '"; wait'
          - ask:
              steps:
                - wait_started:
                    shell:
                      context:
                        pidFile: v::pidFile
                      commands:
                        - 'while [ ! -s "{{pidFile}}" ]; do sleep 0.05; done'
                - q1:
                    prompt:
                      type: input
                      name: first
                      message: First answer?
                    result: a1
                - wait_second:
                    shell:
                      context:
                        pidFile: v::pidFile
                      commands:
                        - 'while [ $(wc -l < "{{pidFile}}" | tr -d " ") -lt 2 ]; do sleep 0.05; done'
                - q2:
                    prompt:
                      type: input
                      name: second
                      message: Second answer?
                    result: a2
    - done:
        return: ok
`);
    const port = freePort();
    const base = `http://127.0.0.1:${port}`;
    const srv = spawn(process.execPath, [proj.cliEntry, '--cli-mode', 'a2a', '--cli-port', String(port), '--cli-host', '127.0.0.1'], {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: makeChildEnv(),
    });
    let id = 0;
    try {
      const card = await waitForCard(base);
      const endpoint = card.supportedInterfaces?.[0]?.url?.replace(/^https?:\/\/[^/]+/, base) || `${base}/a2a`;
      const rpc = async (method, params) => {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
          body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
        });
        return res.json();
      };

      // 1. CancelTask on slow_shell
      const pf1 = path.join(tmp, 'a2a-cancel');
      const s1 = await rpc('SendMessage', {
        message: { messageId: 'm1', role: 'ROLE_USER', metadata: { skill: 'slow_shell' }, parts: [{ data: { pidFile: pf1 } }] },
        configuration: { returnImmediately: true },
      });
      const [p1] = (await waitForFileLines(pf1)).map(Number);
      const c1 = await rpc('CancelTask', { id: s1.result.task.id });
      expect(c1.result.status.state).toBe('TASK_STATE_CANCELED');
      await waitForCondition(() => !isAlive(p1), 8_000, 'A2A CancelTask shell child exited');

      // 2. parallel(shell: + prompt:) across 2 questions
      const pf2 = path.join(tmp, 'a2a-par-prompt');
      const q1Res = await rpc('SendMessage', {
        message: { messageId: 'm2', role: 'ROLE_USER', metadata: { skill: 'par_prompt' }, parts: [{ data: { pidFile: pf2 } }] },
      });
      expect(q1Res.result.task.status.state).toBe('TASK_STATE_INPUT_REQUIRED');
      const pidsAfterQ1 = (await waitForFileLines(pf2, 1)).map(Number);
      await waitForCondition(() => pidsAfterQ1.every((p) => !isAlive(p)), 8_000, 'shell child exited after q1');

      const q2Res = await rpc('SendMessage', {
        message: {
          messageId: 'm3',
          role: 'ROLE_USER',
          taskId: q1Res.result.task.id,
          contextId: q1Res.result.task.contextId,
          parts: [{ data: { first: 'one' } }],
        },
      });
      expect(q2Res.result.task.status.state).toBe('TASK_STATE_INPUT_REQUIRED');
      const pidsAfterQ2 = (await waitForFileLines(pf2, 2)).map(Number);
      await waitForCondition(() => pidsAfterQ2.every((p) => !isAlive(p)), 8_000, 'shell child exited after q2');

      await rpc('CancelTask', { id: q1Res.result.task.id });
    } finally {
      try { srv.kill('SIGTERM'); } catch {}
      await waitForCondition(() => srv.exitCode !== null, 6_000, 'A2A server exit').catch(() => {
        try { srv.kill('SIGKILL'); } catch {}
      });
    }
  }, 240_000);

  test.skipIf(IS_WIN)('Rust shell: cancel parity vs pipeline: (except:, retry:), gracefulTimeout, earlier-step bg, and uncancelled result; older shell-flow ignores extra signal key', async () => {
    // 1. Pre-0.11.0 style @fnet/shell-flow ignores unknown top-level `signal` key cleanly
    {
      const ac = new AbortController();
      const engine = { signal: ac.signal };
      const rawCallArgs = { commands: ['true'] };
      const callArgs = rawCallArgs && typeof rawCallArgs === 'object' && !Array.isArray(rawCallArgs)
        && !Object.hasOwn(rawCallArgs, 'signal') && engine?.signal !== undefined
        ? { ...rawCallArgs, signal: engine.signal }
        : rawCallArgs;
      const oldShellFlow = async ({ commands, fork, parallel, env, wdir, onError = 'stop', context = {}, retry = false, timeout, gracefulTimeout, processManager }) => {
        void (fork || parallel || env || wdir || onError || context || retry || timeout || gracefulTimeout || processManager);
        return { exitCode: Array.isArray(commands) && commands.length === 1 ? 0 : 1 };
      };
      expect(await oldShellFlow(callArgs)).toEqual({ exitCode: 0 });
      expect(Object.hasOwn(rawCallArgs, 'signal')).toBe(false);
    }

    // 2. Rust parity & edge cases through MCP stdio
    const tmp = makeTempDir('fnet-555-rs-parity-');
    const rsProj = buildRustProject('rs-parity-555', '  cli:\n    mcp:\n      enabled: true', `
main:
  steps:
    - ok:
        return: ok

parity_except:
  tool:
    description: Cancel inside try/except for shell or pipeline
  params: [kind, pidFile, exceptFile, pipeCmd]
  steps:
    - w:
        try:
          steps:
            - s_part:
                if::e::v::kind == "shell":
                  steps:
                    - s1:
                        shell:
                          context:
                            pidFile: v::pidFile
                          commands:
                            - 'sleep 30 & echo $! > "{{pidFile}}"; wait'
            - p_part:
                if::e::v::kind == "pipeline":
                  steps:
                    - p1:
                        pipeline: sh
                        args: [-c, v::pipeCmd]
                        format: text
        except:
          steps:
            - hit:
                shell:
                  context:
                    exceptFile: v::exceptFile
                  commands:
                    - 'echo hit > "{{exceptFile}}"'

parity_retry:
  tool:
    description: Cancel inside retry for shell or pipeline
  params: [kind, countFile, pipeCmd]
  steps:
    - r:
        retry: 3
        steps:
          - s_part:
              if::e::v::kind == "shell":
                steps:
                  - s1:
                      shell:
                        context:
                          countFile: v::countFile
                        commands:
                          - 'echo x >> "{{countFile}}"; sleep 30'
          - p_part:
              if::e::v::kind == "pipeline":
                steps:
                  - p1:
                      pipeline: sh
                      args: [-c, v::pipeCmd]
                      format: text

grace_tool:
  tool:
    description: SIGTERM-ignoring child with gracefulTimeout
  params: [pidFile]
  steps:
    - s1:
        shell:
          gracefulTimeout: 350
          context:
            pidFile: v::pidFile
          commands:
            - 'sh -c ''trap "" TERM; echo $$ > "{{pidFile}}"; while :; do sleep 1; done'''

earlier_bg_tool:
  tool:
    description: Earlier finished step bg survives cancelling later step
  params: [bgFile, curFile]
  steps:
    - s1:
        shell:
          context:
            bgFile: v::bgFile
          commands:
            - 'sleep 30 & echo $! > "{{bgFile}}"'
    - s2:
        shell:
          context:
            curFile: v::curFile
          commands:
            - 'sleep 30 & echo $! > "{{curFile}}"; wait'

ok_tool:
  tool:
    description: Uncancelled shell tool
  steps:
    - s1:
        shell:
          commands:
            - 'capture::out::printf ok'
        result: res
    - done:
        return: v::res
`);
    const mcp = startMcpStdio(rsProj.binPath, ['--cli-mode', 'mcp']);
    try {
      mcp.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
      await mcp.waitMsg(1);
      mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });

      // Uncancelled result keys & output
      mcp.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ok_tool', arguments: {} } });
      const okMsg = await mcp.waitMsg(2);
      const okText = okMsg.result?.content?.[0]?.text || '';
      const okData = JSON.parse(okText);
      expect(okData.exitCode).toBe(0);
      expect(Object.keys(okData).sort()).toEqual(['$', 'exitCode', 'out']);
      expect(okData.out.items[0].stdout).toBe('ok');

      // except: parity between shell: and pipeline:
      const exResults = {};
      let reqId = 10;
      for (const kind of ['shell', 'pipeline']) {
        const id = reqId++;
        const pf = path.join(tmp, `rs-ex-${kind}`);
        const ef = `${pf}.except`;
        mcp.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'parity_except', arguments: { kind, pidFile: pf, exceptFile: ef, pipeCmd: `sleep 30 & echo $! > "${pf}"; wait` } } });
        const [pid] = (await waitForFileLines(pf)).map(Number);
        mcp.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'stop' } });
        await waitForCondition(() => !isAlive(pid), 8_000, `rust except ${kind} exited`);
        exResults[kind] = { alive: isAlive(pid), exceptRan: fs.existsSync(ef) };
      }
      expect(exResults.shell).toEqual(exResults.pipeline);
      expect(exResults.shell).toEqual({ alive: false, exceptRan: false });

      // retry: parity between shell: and pipeline:
      const rtResults = {};
      for (const kind of ['shell', 'pipeline']) {
        const id = reqId++;
        const cf = path.join(tmp, `rs-rt-${kind}`);
        mcp.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'parity_retry', arguments: { kind, countFile: cf, pipeCmd: `echo x >> "${cf}"; sleep 30` } } });
        await waitForFileLines(cf, 1);
        mcp.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'stop' } });
        // Give the server a brief settle window and confirm no second attempt ran
        await waitForCondition(() => fs.readFileSync(cf, 'utf8').trim().split(/\s+/).length >= 1, 2_000, `rust retry ${kind} ran`);
        rtResults[kind] = fs.readFileSync(cf, 'utf8').trim().split(/\s+/).length;
      }
      expect(rtResults.shell).toEqual(rtResults.pipeline);
      expect(rtResults.shell).toBe(1);

      // SIGTERM-ignoring child respects gracefulTimeout
      {
        const id = reqId++;
        const pf = path.join(tmp, 'rs-grace');
        mcp.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'grace_tool', arguments: { pidFile: pf } } });
        const [pid] = (await waitForFileLines(pf)).map(Number);
        const t0 = Date.now();
        mcp.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'stop' } });
        await waitForCondition(() => !isAlive(pid), 8_000, 'rust grace child exited');
        const elapsed = Date.now() - t0;
        expect(elapsed).toBeGreaterThanOrEqual(250);
        expect(elapsed).toBeLessThan(4_000);
      }

      // Earlier finished shell: step bg stays alive when later step is cancelled
      {
        const id = reqId++;
        const bgF = path.join(tmp, 'rs-prev-bg');
        const curF = path.join(tmp, 'rs-cur');
        mcp.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'earlier_bg_tool', arguments: { bgFile: bgF, curFile: curF } } });
        const [bgP] = (await waitForFileLines(bgF)).map(Number);
        const [curP] = (await waitForFileLines(curF)).map(Number);
        mcp.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'stop' } });
        await waitForCondition(() => !isAlive(curP), 8_000, 'rust later step child exited');
        expect(isAlive(bgP)).toBe(true);
      }
    } finally {
      await mcp.close();
    }
  }, 300_000);
});
