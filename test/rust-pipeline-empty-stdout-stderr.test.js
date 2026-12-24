import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore', timeout: 10_000 }).status === 0;
const BUN_INSTALL_CACHE_DIR =
  process.env.BUN_INSTALL_CACHE_DIR || path.join(os.homedir(), '.bun', 'install', 'cache');
const EXE = process.platform === 'win32' ? '.exe' : '';

const TMP_DIRS = [];
afterAll(() => {
  for (const d of TMP_DIRS) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

function mkTemp(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

function makeEnv(homeDir) {
  return {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    RUSTUP_HOME: process.env.RUSTUP_HOME || path.join(os.homedir(), '.rustup'),
    CARGO_HOME: process.env.CARGO_HOME || path.join(os.homedir(), '.cargo'),
    BUN_INSTALL_CACHE_DIR,
    NO_COLOR: '1',
  };
}

function buildAndRun(runtime, dir, homeDir, mode, extraEnv = {}) {
  const env = { ...makeEnv(homeDir), ...extraEnv };
  const buildRes = spawnSync(process.execPath, [FNET_CLI, 'build'], {
    cwd: dir,
    env,
    encoding: 'utf8',
    timeout: 300_000,
  });
  expect(buildRes.status, `[${runtime}] build failed:\n${buildRes.stdout}\n${buildRes.stderr}`).toBe(0);

  let runArgs;
  let runBin;
  let runCwd = dir;
  if (runtime === 'bun') {
    runBin = process.execPath;
    runArgs = [path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js'), '--mode', mode, '--stdout-format', 'json'];
  } else {
    const compRes = spawnSync(process.execPath, [FNET_CLI, 'cli:compile:dev'], {
      cwd: dir,
      env,
      encoding: 'utf8',
      timeout: 300_000,
    });
    expect(compRes.status, `[rust] cli:compile:dev failed:\n${compRes.stdout}\n${compRes.stderr}`).toBe(0);
    const wsDir = path.join(dir, '.workspace', 'rust');
    const pkg = JSON.parse(fs.readFileSync(path.join(wsDir, 'package.json'), 'utf8'));
    runBin = path.join(wsDir, '.bin', `${pkg.name}${EXE}`);
    runArgs = ['--mode', mode, '--stdout-format', 'json'];
    runCwd = dir;
  }

  return spawnSync(runBin, runArgs, {
    cwd: runCwd,
    env,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

function runBuilt(runtime, dir, homeDir, mode, extraEnv = {}) {
  const env = { ...makeEnv(homeDir), ...extraEnv };
  if (runtime === 'bun') {
    const cliEntry = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');
    return spawnSync(process.execPath, [cliEntry, '--mode', mode, '--stdout-format', 'json'], {
      cwd: dir, env, encoding: 'utf8', timeout: 30_000,
    });
  }
  const wsDir = path.join(dir, '.workspace', 'rust');
  const pkg = JSON.parse(fs.readFileSync(path.join(wsDir, 'package.json'), 'utf8'));
  const binPath = path.join(wsDir, '.bin', `${pkg.name}${EXE}`);
  return spawnSync(binPath, ['--mode', mode, '--stdout-format', 'json'], {
    cwd: dir, env, encoding: 'utf8', timeout: 30_000,
  });
}

const HELPER_SCRIPT = `
const mode = process.argv[2];
if (mode === 'empty-stderr') {
  process.stderr.write('Error processing line: bad input\\n');
} else if (mode === 'empty-large-stderr') {
  process.stderr.write('X'.repeat(5000) + 'END_MARK\\n');
} else if (mode === 'empty-silent') {
  // exit 0, empty stdout and empty stderr
} else if (mode === 'text-empty-stderr') {
  process.stderr.write('just a warning\\n');
} else if (mode === 'secret-stderr') {
  process.stderr.write('Error processing line: key=' + (process.env.API_TOKEN || '') + ' failed\\n');
} else if (mode === 'secret-large-stderr') {
  process.stderr.write('Y'.repeat(5000) + ' key=' + (process.env.API_TOKEN || '') + ' END_SECRET\\n');
}
process.exit(0);
`;

describe('pipeline: exit 0 with empty stdout and non-empty stderr (fnetai/cli#267)', () => {
  test.if(HAS_CARGO)('Bun and Rust return equal bytes for empty-stdout stderr tail, truncation, silent JSON EOF, and text mode', () => {
    const rootTmp = mkTemp('fnet-267-plain-');
    const scriptPath = path.join(rootTmp, 'pipe-helper.js');
    fs.writeFileSync(scriptPath, HELPER_SCRIPT, 'utf8');

    const flowYaml = (runtime) => {
      const eName = runtime === 'rust' ? 'e::error["name"].clone()' : 'e::error.name';
      const eCode = runtime === 'rust' ? 'e::error["code"].clone()' : 'e::error.code';
      const eMsg = runtime === 'rust' ? 'e::error["message"].clone()' : 'e::error.message';
      const bin = JSON.stringify(process.execPath);
      const sc = JSON.stringify(scriptPath);
      return `main:
  params:
    - mode: empty-stderr
  steps:
    - r:
        switch:
          - condition: e::v::mode == "empty-stderr"
            steps:
              - t:
                  try:
                    pipeline: ${bin}
                    args: [${sc}, "empty-stderr"]
                    result: out
                    return: v::out
                  except:
                    return:
                      name: ${eName}
                      code: ${eCode}
                      message: ${eMsg}
          - condition: e::v::mode == "empty-large-stderr"
            steps:
              - t:
                  try:
                    pipeline: ${bin}
                    args: [${sc}, "empty-large-stderr"]
                    result: out
                    return: v::out
                  except:
                    return:
                      name: ${eName}
                      code: ${eCode}
                      message: ${eMsg}
          - condition: e::v::mode == "empty-silent"
            steps:
              - t:
                  try:
                    pipeline: ${bin}
                    args: [${sc}, "empty-silent"]
                    result: out
                    return: v::out
                  except:
                    return:
                      name: ${eName}
                      code: ${eCode}
                      message: ${eMsg}
          - condition: e::v::mode == "text-empty-stderr"
            steps:
              - p:
                  pipeline: ${bin}
                  args: [${sc}, "text-empty-stderr"]
                  format: text
                  result: out
              - ret:
                  return: v::out
`;
    };

    const dirs = {};
    const homes = {};
    for (const rt of ['bun', 'rust']) {
      const dir = path.join(rootTmp, rt);
      const home = path.join(rootTmp, `home-${rt}`);
      fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
      fs.mkdirSync(home, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'fnet.yml'),
        `name: pipe-empty-${rt}\nfeatures:\n  runtime:\n    type: ${rt}\n  app: false\n  cli: true\n  print_steps: false\n`,
        'utf8'
      );
      fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowYaml(rt), 'utf8');
      dirs[rt] = dir;
      homes[rt] = home;
    }

    const b1 = buildAndRun('bun', dirs.bun, homes.bun, 'empty-stderr');
    const r1 = buildAndRun('rust', dirs.rust, homes.rust, 'empty-stderr');
    expect(b1.status, b1.stderr).toBe(0);
    expect(r1.status, r1.stderr).toBe(0);
    expect(Buffer.compare(Buffer.from(b1.stdout), Buffer.from(r1.stdout))).toBe(0);
    const j1 = JSON.parse(b1.stdout.trim());
    expect(j1).toEqual({
      name: 'PipelineError',
      code: 'INVALID_OUTPUT',
      message: `Pipeline '${process.execPath}' printed no output: Error processing line: bad input`,
    });

    const b2 = runBuilt('bun', dirs.bun, homes.bun, 'empty-large-stderr');
    const r2 = runBuilt('rust', dirs.rust, homes.rust, 'empty-large-stderr');
    expect(b2.status, b2.stderr).toBe(0);
    expect(r2.status, r2.stderr).toBe(0);
    expect(Buffer.compare(Buffer.from(b2.stdout), Buffer.from(r2.stdout))).toBe(0);
    const j2 = JSON.parse(b2.stdout.trim());
    const prefix = `Pipeline '${process.execPath}' printed no output: `;
    expect(j2.name).toBe('PipelineError');
    expect(j2.code).toBe('INVALID_OUTPUT');
    expect(j2.message.startsWith(prefix)).toBe(true);
    const tail = j2.message.slice(prefix.length);
    expect(Buffer.byteLength(tail, 'utf8')).toBeLessThanOrEqual(4096);
    expect(tail.endsWith('END_MARK')).toBe(true);

    const b3 = runBuilt('bun', dirs.bun, homes.bun, 'empty-silent');
    const r3 = runBuilt('rust', dirs.rust, homes.rust, 'empty-silent');
    expect(b3.status, b3.stderr).toBe(0);
    expect(r3.status, r3.stderr).toBe(0);
    for (const res of [b3, r3]) {
      const j = JSON.parse(res.stdout.trim());
      expect(j.name).toBe('PipelineError');
      expect(j.code).toBe('INVALID_OUTPUT');
      expect(j.message).toMatch(/^Failed to parse pipeline output as JSON/);
      expect(j.message).not.toContain('printed no output');
    }

    const b4 = runBuilt('bun', dirs.bun, homes.bun, 'text-empty-stderr');
    const r4 = runBuilt('rust', dirs.rust, homes.rust, 'text-empty-stderr');
    expect(b4.status, b4.stderr).toBe(0);
    expect(r4.status, r4.stderr).toBe(0);
    expect(Buffer.compare(Buffer.from(b4.stdout), Buffer.from(r4.stdout))).toBe(0);
    expect(JSON.parse(b4.stdout.trim())).toBe('');
  }, 600_000);

  test.if(HAS_CARGO)('Bun and Rust redact declared secrets identically in empty-stdout stderr tail', () => {
    const rootTmp = mkTemp('fnet-267-secret-');
    const scriptPath = path.join(rootTmp, 'pipe-helper.js');
    fs.writeFileSync(scriptPath, HELPER_SCRIPT, 'utf8');
    const secretVal = 'super_secret_pipeline_token_267_xyz';

    const flowYaml = (runtime) => {
      const eName = runtime === 'rust' ? 'e::error["name"].clone()' : 'e::error.name';
      const eCode = runtime === 'rust' ? 'e::error["code"].clone()' : 'e::error.code';
      const eMsg = runtime === 'rust' ? 'e::error["message"].clone()' : 'e::error.message';
      const bin = JSON.stringify(process.execPath);
      const sc = JSON.stringify(scriptPath);
      return `main:
  params:
    - mode: secret-stderr
  steps:
    - r:
        switch:
          - condition: e::v::mode == "secret-stderr"
            steps:
              - t:
                  try:
                    pipeline: ${bin}
                    args: [${sc}, "secret-stderr"]
                    env:
                      API_TOKEN: s::api_token
                    result: out
                    return: v::out
                  except:
                    return:
                      name: ${eName}
                      code: ${eCode}
                      message: ${eMsg}
          - condition: e::v::mode == "secret-large-stderr"
            steps:
              - t:
                  try:
                    pipeline: ${bin}
                    args: [${sc}, "secret-large-stderr"]
                    env:
                      API_TOKEN: s::api_token
                    result: out
                    return: v::out
                  except:
                    return:
                      name: ${eName}
                      code: ${eCode}
                      message: ${eMsg}
`;
    };

    const dirs = {};
    const homes = {};
    for (const rt of ['bun', 'rust']) {
      const dir = path.join(rootTmp, rt);
      const home = path.join(rootTmp, `home-${rt}`);
      fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
      fs.mkdirSync(home, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'fnet.yml'),
        `name: pipe-secret-${rt}\nfeatures:\n  runtime:\n    type: ${rt}\n  app: false\n  cli: true\n  print_steps: false\nsecrets:\n  api_token:\n    description: "API token"\n`,
        'utf8'
      );
      fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowYaml(rt), 'utf8');
      dirs[rt] = dir;
      homes[rt] = home;
    }

    const secretEnv = { FNET_SECRET_API_TOKEN: secretVal };
    const b1 = buildAndRun('bun', dirs.bun, homes.bun, 'secret-stderr', secretEnv);
    const r1 = buildAndRun('rust', dirs.rust, homes.rust, 'secret-stderr', secretEnv);
    expect(b1.status, b1.stderr).toBe(0);
    expect(r1.status, r1.stderr).toBe(0);
    expect(b1.stdout + b1.stderr).not.toContain(secretVal);
    expect(r1.stdout + r1.stderr).not.toContain(secretVal);
    expect(Buffer.compare(Buffer.from(b1.stdout), Buffer.from(r1.stdout))).toBe(0);
    const j1 = JSON.parse(b1.stdout.trim());
    expect(j1).toEqual({
      name: 'PipelineError',
      code: 'INVALID_OUTPUT',
      message: `Pipeline '${process.execPath}' printed no output: Error processing line: key=[secret api_token] failed`,
    });

    const b2 = runBuilt('bun', dirs.bun, homes.bun, 'secret-large-stderr', secretEnv);
    const r2 = runBuilt('rust', dirs.rust, homes.rust, 'secret-large-stderr', secretEnv);
    expect(b2.status, b2.stderr).toBe(0);
    expect(r2.status, r2.stderr).toBe(0);
    expect(b2.stdout + b2.stderr).not.toContain(secretVal);
    expect(r2.stdout + r2.stderr).not.toContain(secretVal);
    expect(Buffer.compare(Buffer.from(b2.stdout), Buffer.from(r2.stdout))).toBe(0);
    const j2 = JSON.parse(b2.stdout.trim());
    expect(j2.name).toBe('PipelineError');
    expect(j2.code).toBe('INVALID_OUTPUT');
    expect(j2.message).toContain('key=[secret api_token] END_SECRET');
  }, 600_000);
});
