import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const IS_WIN = process.platform === 'win32';
export const REPO_ROOT = path.resolve(import.meta.dir, '..', '..');
export const FNET_CLI = path.join(REPO_ROOT, 'src', 'fnet-cli', 'index.js');

export function makeChildEnv(extra = {}) {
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

export const isAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export const killQuiet = (pid) => {
  if (isAlive(pid)) {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
};

export async function waitForCondition(fn, timeoutMs = 8_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await Bun.sleep(25);
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

export function freePort() {
  const srv = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') });
  const port = srv.port;
  srv.stop(true);
  return port;
}

export function createShellCancelEnv({ cargoTargetDir = null } = {}) {
  const tmpDirs = [];
  const spawnedPids = new Set();

  const makeTempDir = (prefix) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    tmpDirs.push(dir);
    return dir;
  };

  const waitForFileLines = async (file, minLines = 1, timeoutMs = 8_000) => {
    let lines = [];
    await waitForCondition(() => {
      if (!fs.existsSync(file)) return false;
      lines = fs.readFileSync(file, 'utf8').trim().split(/\s+/).filter(Boolean);
      return lines.length >= minLines;
    }, timeoutMs, `file ${file} (${minLines} entries)`);
    for (const l of lines) {
      const n = Number(l);
      if (Number.isInteger(n) && n > 1) spawnedPids.add(n);
    }
    return lines;
  };

  const buildBunProject = (name, fnetExtra, flowsYaml) => {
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
  };

  const buildRustProject = (name, fnetExtra, flowsYaml) => {
    if (!cargoTargetDir) {
      throw new Error('cargoTargetDir is required for buildRustProject');
    }
    const dir = makeTempDir(`fnet-555-rs-${name}-`);
    fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'fnet.yml'),
      `name: ${name}\nfeatures:\n  app: false\n  print_steps: false\n  runtime:\n    type: rust\n${fnetExtra}\n`,
      'utf8'
    );
    fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
    const env = makeChildEnv({ CARGO_TARGET_DIR: cargoTargetDir });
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
    return { dir, binPath: path.join(cargoTargetDir, 'debug', `${name}${ext}`) };
  };

  const cleanup = () => {
    for (const pid of spawnedPids) killQuiet(pid);
    for (const dir of tmpDirs) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  };

  return { makeTempDir, waitForFileLines, buildBunProject, buildRustProject, cleanup };
}

export function startMcpStdio(cmd, args, env = {}) {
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

export async function waitForCard(base, timeoutMs = 10_000) {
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

export const MCP_CANCEL_FLOWS = `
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
