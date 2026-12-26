import { describe, test, expect, afterAll } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const IS_MAC = process.platform === 'darwin';
const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(REPO_ROOT, 'src', 'fnet-cli', 'index.js');
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-575-target-');
const SHARED_CARGO_TARGET = CARGO_TARGET.dir;
const TMP_DIRS = CARGO_TARGET.owned ? [SHARED_CARGO_TARGET] : [];
const SPAWNED_PIDS = new Set();

function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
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

async function waitForCondition(fn, timeoutMs = 10_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await Bun.sleep(10);
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

async function pidOf(file, timeoutMs = 10_000) {
  let pid = 0;
  await waitForCondition(() => {
    try {
      const t = fs.readFileSync(file, 'utf8');
      if (t.endsWith('\n')) {
        pid = Number(t.trim());
        return pid > 1;
      }
    } catch {}
    return false;
  }, timeoutMs, `pid file ${file}`);
  SPAWNED_PIDS.add(pid);
  return pid;
}

const FLOWS_YAML = `
main:
  steps:
    - a: { return: ok }
obj:
  tool: Object form.
  params: [f]
  steps:
    - w:
        shell:
          context: { f: v::f }
          commands: ['sleep 300 & echo $! > "{{f}}"; wait']
grace:
  tool: Ignores SIGTERM.
  params: [f]
  steps:
    - w:
        shell:
          gracefulTimeout: 350
          context: { f: v::f }
          commands: ['sh -c ''trap "" TERM; echo $$ > "{{f}}"; while :; do sleep 1; done''']
earlier:
  tool: An earlier step left a program.
  params: [f]
  steps:
    - a:
        shell:
          context: { f: v::f }
          commands: ['sleep 300 & echo $! > "{{f}}.bg"']
    - b:
        shell:
          context: { f: v::f }
          commands: ['sleep 300 & echo $! > "{{f}}"; wait']
`;

function buildProject(runtime, name) {
  const dir = makeTempDir(`fnet-575-${runtime}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nversion: 0.1.0\nfeatures:\n  runtime: { type: ${runtime} }\n  app: false\n  cli: { enabled: true, mcp: { enabled: true } }\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), FLOWS_YAML, 'utf8');
  const env = { ...process.env, CARGO_TARGET_DIR: SHARED_CARGO_TARGET };
  if (runtime === 'bun') {
    const r = spawnSync(process.execPath, [FNET_CLI, 'build'], { cwd: dir, env, encoding: 'utf8', timeout: 180_000 });
    if (r.status !== 0) throw new Error(`bun build failed:\n${r.stdout}\n${r.stderr}`);
    const etPkg = path.join(dir, '.workspace', 'bun', 'node_modules', '@fnet', 'end-tree', 'package.json');
    const etVer = fs.existsSync(etPkg) ? JSON.parse(fs.readFileSync(etPkg, 'utf8')).version : 'missing';
    expect(etVer).not.toBe('0.4.0');
    return { cmd: process.execPath, args: [path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js'), '--cli-mode', 'mcp'] };
  }
  const g = spawnSync(process.execPath, [FNET_CLI, 'build', '--mode', 'file'], { cwd: dir, env, encoding: 'utf8', timeout: 90_000 });
  if (g.status !== 0) throw new Error(`rust gen failed:\n${g.stdout}\n${g.stderr}`);
  const c = spawnSync('cargo', ['build'], { cwd: path.join(dir, '.workspace', 'rust'), env, encoding: 'utf8', timeout: 240_000 });
  if (c.status !== 0) throw new Error(`cargo build failed:\n${c.stdout}\n${c.stderr}`);
  return { cmd: path.join(SHARED_CARGO_TARGET, 'debug', name), args: ['--cli-mode', 'mcp'] };
}

afterAll(() => {
  for (const p of SPAWNED_PIDS) killQuiet(p);
  for (const dir of TMP_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe.skipIf(!IS_MAC)('fnetai/cli#575: rapid overlapping cancels never kill another run orphan via reused macOS pipe handle', () => {
  test('Bun and Rust MCP servers lose 0 background programs across 60 overlapping cancel rounds', async () => {
    const rounds = 60;
    const tmp = makeTempDir('fnet-575-runs-');
    const targets = [
      ['bun', buildProject('bun', 'm575bun')],
      ['rust', buildProject('rust', 'm575rust')],
    ];
    for (const [label, { cmd, args }] of targets) {
      const p = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'pipe'] });
      let stderr = '';
      p.stderr.on('data', (d) => { stderr += d.toString(); });
      const J = (o) => JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n';
      p.stdin.write(
        J({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }) +
        J({ method: 'notifications/initialized' })
      );
      let id = 10;
      const call = (name, f) => {
        p.stdin.write(J({ id: ++id, method: 'tools/call', params: { name, arguments: { f } } }));
        return id;
      };
      const cancel = (n) => p.stdin.write(J({ method: 'notifications/cancelled', params: { requestId: n } }));

      const bgs = [];
      const cur = [];
      const lost = [];
      try {
        for (let r = 0; r < rounds; r++) {
          const f = path.join(tmp, `${label}-${r}`);
          const w = call('obj', `${f}.o`);
          cur.push(await pidOf(`${f}.o`));
          cancel(w); // intentionally do NOT wait for previous cancel to finish

          const g = call('grace', `${f}.g`);
          const gp = await pidOf(`${f}.g`);
          cur.push(gp);
          cancel(g);
          if (r % 2 === 1) {
            await waitForCondition(() => !isAlive(gp), 8_000, `${label} round ${r} grace exited`);
          }

          const e = call('earlier', `${f}.e`);
          const bg = await pidOf(`${f}.e.bg`);
          const c1 = await pidOf(`${f}.e`);
          bgs.push(bg);
          cur.push(c1);
          expect(isAlive(bg), `${label} round ${r} bg died before cancel`).toBe(true);
          cancel(e);
          await waitForCondition(() => !isAlive(c1), 8_000, `${label} round ${r} earlier current exited`);
          if (!isAlive(bg)) lost.push(r);
        }
        await waitForCondition(() => cur.every((x) => !isAlive(x)), 8_000, `${label} all cancelled programs exited`);
        expect(lost, `${label} lost background programs (stderr=${stderr.slice(0, 300)})`).toEqual([]);
        expect(bgs.filter((x) => !isAlive(x)).length).toBe(0);
      } finally {
        try { p.stdin.end(); } catch {}
        await waitForCondition(() => p.exitCode !== null, 8_000, `${label} server exit`).catch(() => {
          try { p.kill('SIGKILL'); } catch {}
        });
        for (const x of [...cur, ...bgs]) killQuiet(x);
      }
    }
  }, 300_000);
});
