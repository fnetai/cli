import { describe, test, expect, afterAll } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const EXE_EXT = process.platform === 'win32' ? '.exe' : '';
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;

const SHARED_TARGET_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-352-rust-target-'));
const TMP_DIRS = [SHARED_TARGET_DIR];

const SECRET_VAL = 'sk-twin-9f8e7d6c5b4a';
const SECRET_OVERRIDE = 'sk-twin-override-4455';

function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function buildRustFlow(name, flowsYaml, fnetExtra = '') {
  const dir = makeTempDir(`fnet-352-rs-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  app: false\n  print_steps: false\n  s::runtime.type: rust\n${fnetExtra}`,
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');

  const env = {
    ...process.env,
    CARGO_TARGET_DIR: SHARED_TARGET_DIR,
    RUSTFLAGS: '-Dwarnings',
  };
  const build = spawnSync(process.execPath, [FNET_CLI, 'build'], {
    cwd: dir,
    env,
    encoding: 'utf8',
    timeout: 240_000,
  });
  expect({ name, step: 'build', status: build.status, err: build.stderr, out: build.stdout }).toMatchObject({
    status: 0,
  });
  const compile = spawnSync(process.execPath, [FNET_CLI, 'cli:compile:dev'], {
    cwd: dir,
    env,
    encoding: 'utf8',
    timeout: 240_000,
  });
  expect({ name, step: 'compile', status: compile.status, err: compile.stderr, out: compile.stdout }).toMatchObject({
    status: 0,
  });
  const binPath = path.join(dir, '.workspace', '.bin', `${name}${EXE_EXT}`);
  expect(fs.existsSync(binPath)).toBe(true);
  return { dir, binPath };
}

function buildBunFlow(name, flowsYaml, fnetExtra = '') {
  const dir = makeTempDir(`fnet-352-bun-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  app: false\n  print_steps: false\n  s::runtime.type: bun\n${fnetExtra}`,
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  const build = spawnSync(process.execPath, [FNET_CLI, 'build'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 120_000,
  });
  expect({ name, step: 'bun-build', status: build.status, err: build.stderr }).toMatchObject({ status: 0 });
  return { dir, entry: path.join(dir, '.workspace', 'dist', 'cli', 'esm', 'index.js') };
}

function runTarget(target, args = [], envExtra = {}, input) {
  if (target.binPath) {
    return spawnSync(target.binPath, args, {
      cwd: target.dir,
      env: { ...process.env, ...envExtra },
      input,
      encoding: 'utf8',
      timeout: 30_000,
    });
  }
  return spawnSync(process.execPath, [target.entry, ...args], {
    cwd: target.dir,
    env: { ...process.env, ...envExtra },
    input,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Bun–Rust twin tests: pipeline: & call: bin: secret stderr redaction (#352)', () => {
  test.if(HAS_CARGO)('Bun and Rust twins identically redact declared env secrets across pipeline: and call: bin:', () => {
    const fakeHome = makeTempDir('fnet-352-twin-home-');
    const binsDir = path.join(fakeHome, '.fnet', 'bin');
    const metaDir = path.join(fakeHome, '.fnet', 'metadata');
    fs.mkdirSync(binsDir, { recursive: true });
    fs.mkdirSync(metaDir, { recursive: true });

    const pipeScript = path.join(fakeHome, 'pipe-leaker.mjs');
    fs.writeFileSync(
      pipeScript,
      `const mode = process.argv[2] || 'exit';
const tok = process.env.API_TOKEN || '';
if (mode === 'exit') {
  process.stderr.write(\`pipe boom \${tok}\\n\`);
  process.exit(2);
} else if (mode === 'forward-ok') {
  process.stderr.write(\`pipe fwd \${tok}\\n\`);
  process.stdout.write(JSON.stringify({ ok: true }) + '\\n');
}
`,
      'utf8',
    );

    const calleeBin = path.join(binsDir, 'twin-leaker');
    fs.writeFileSync(
      calleeBin,
      `#!${process.execPath}
const raw = await new Response(Bun.stdin.stream()).text();
const req = JSON.parse(raw.trim() || '{}');
const tok = process.env.API_TOKEN || '';
if (req.mode === 'crash') {
  process.stderr.write(\`bin crash \${tok}\\n\`);
  process.exit(2);
} else if (req.mode === 'envelope') {
  process.stderr.write(\`bin fwd \${tok}\\n\`);
  process.stdout.write(JSON.stringify({
    error: {
      name: \`Auth_\${tok}\`,
      code: \`ERR_\${tok}\`,
      message: \`denied \${tok}\`,
      status: 403,
    },
  }) + '\\n');
  process.exit(1);
}
process.stdout.write(JSON.stringify({ ok: true }) + '\\n');
`,
      { mode: 0o755 },
    );

    fs.writeFileSync(
      path.join(metaDir, 'binaries.json'),
      JSON.stringify({
        binaries: {
          'twin-leaker': {
            path: calleeBin,
            protocols: ['call/1'],
            sha256: sha256File(calleeBin),
          },
        },
      }),
      'utf8',
    );

    const secretsBlock = `secrets:\n  api_token:\n    description: "API token"\n`;
    const flowYaml = (runtime) => {
      const errMsg = runtime === 'rust' ? 'e::error["message"].clone()' : 'e::error.message';
      return `main:
  params:
    - scenario: pipe-exit
  steps:
    - route:
        switch:
          - condition: e::v::scenario == "pipe-exit"
            steps:
              - step_pipe:
                  pipeline: ${JSON.stringify(process.execPath)}
                  args:
                    - ${JSON.stringify(pipeScript)}
                    - exit
                  stderr: forward
          - condition: e::v::scenario == "pipe-except"
            steps:
              - caught:
                  try:
                    steps:
                      - step_override:
                          pipeline: ${JSON.stringify(process.execPath)}
                          args:
                            - ${JSON.stringify(pipeScript)}
                            - exit
                          env:
                            API_TOKEN: ${JSON.stringify(SECRET_OVERRIDE)}
                  except:
                    return:
                      msg: ${errMsg}
          - condition: e::v::scenario == "pipe-fwd"
            steps:
              - step_fwd:
                  pipeline: ${JSON.stringify(process.execPath)}
                  args:
                    - ${JSON.stringify(pipeScript)}
                    - forward-ok
                  stderr: forward
                  return: v::step_fwd
          - condition: e::v::scenario == "bin-crash"
            steps:
              - step_bin_crash:
                  call: bin:twin-leaker
                  args:
                    mode: crash
          - condition: e::v::scenario == "bin-envelope"
            steps:
              - step_bin_env:
                  call: bin:twin-leaker
                  args:
                    mode: envelope
`;
    };

    const bunTarget = buildBunFlow('twin-redact', flowYaml('bun'), secretsBlock);
    const rustTarget = buildRustFlow('twin-redact', flowYaml('rust'), secretsBlock);

    const runEnv = { HOME: fakeHome, USERPROFILE: fakeHome, API_TOKEN: SECRET_VAL };

    // 1. pipeline: uncaught exit (default mode & call mode + forwarded stderr)
    for (const [label, target] of [['bun', bunTarget], ['rust', rustTarget]]) {
      const def = runTarget(target, ['--scenario', 'pipe-exit'], runEnv);
      expect({ label, status: def.status }).not.toMatchObject({ status: 0 });
      expect(def.stdout + def.stderr).not.toContain(SECRET_VAL);
      expect(def.stderr).toContain('[step_pipe] pipe boom [secret api_token]');
      expect(def.stderr).toContain('pipe boom [secret api_token]');

      const call = runTarget(target, ['--cli-mode', 'call'], runEnv, `${JSON.stringify({ scenario: 'pipe-exit' })}\n`);
      expect({ label, status: call.status }).toMatchObject({ status: 1 });
      expect(call.stdout + call.stderr).not.toContain(SECRET_VAL);
      const callObj = JSON.parse(call.stdout.trim());
      expect(callObj.error.name).toBe('PipelineError');
      expect(callObj.error.message).toContain('pipe boom [secret api_token]');

      // 2. pipeline: env override caught in except:
      const exc = runTarget(target, ['--cli-mode', 'call'], runEnv, `${JSON.stringify({ scenario: 'pipe-except' })}\n`);
      expect({ label, status: exc.status, err: exc.stderr }).toMatchObject({ status: 0 });
      expect(exc.stdout + exc.stderr).not.toContain(SECRET_OVERRIDE);
      const excObj = JSON.parse(exc.stdout.trim());
      expect(excObj.msg).toContain('pipe boom [secret api_token]');

      // 3. pipeline: stderr: forward on exit 0
      const fwd = runTarget(target, ['--cli-mode', 'call'], runEnv, `${JSON.stringify({ scenario: 'pipe-fwd' })}\n`);
      expect({ label, status: fwd.status }).toMatchObject({ status: 0 });
      expect(fwd.stdout + fwd.stderr).not.toContain(SECRET_VAL);
      expect(fwd.stderr).toContain('[step_fwd] pipe fwd [secret api_token]');

      // 4. call: bin: crash tail (exit 2) + live forwarded stderr
      const bCrash = runTarget(target, ['--cli-mode', 'call'], runEnv, `${JSON.stringify({ scenario: 'bin-crash' })}\n`);
      expect({ label, status: bCrash.status }).toMatchObject({ status: 1 });
      expect(bCrash.stdout + bCrash.stderr).not.toContain(SECRET_VAL);
      expect(bCrash.stderr).toContain('[step_bin_crash] bin crash [secret api_token]');
      const bCrashObj = JSON.parse(bCrash.stdout.trim());
      expect(bCrashObj.error.name).toBe('BinaryCallError');
      expect(bCrashObj.error.message).toContain('bin crash [secret api_token]');

      // 5. call: bin: valid call/1 error envelope (exit 1)
      const bEnv = runTarget(target, ['--cli-mode', 'call'], runEnv, `${JSON.stringify({ scenario: 'bin-envelope' })}\n`);
      expect({ label, status: bEnv.status }).toMatchObject({ status: 1 });
      expect(bEnv.stdout + bEnv.stderr).not.toContain(SECRET_VAL);
      expect(bEnv.stderr).toContain('[step_bin_env] bin fwd [secret api_token]');
      const bEnvObj = JSON.parse(bEnv.stdout.trim());
      expect(bEnvObj.error.message).toBe('denied [secret api_token]');
      expect(bEnvObj.error.name).toBe('Auth_[secret api_token]');
      expect(bEnvObj.error.code).toBe('ERR_[secret api_token]');
    }
  }, 300_000);

  test.if(HAS_CARGO)('RUSTFLAGS=-Dwarnings passes on Rust fnet (secrets + shell-only) and Rust fnode (secrets)', () => {
    const secretsBlock = `secrets:\n  api_token:\n    description: "API token"\n`;
    buildRustFlow(
      'shell-only-secrets',
      `main:\n  steps:\n    - hi:\n        shell: "echo ok"\n`,
      secretsBlock,
    );

    const fnodeDir = makeTempDir('fnet-352-fnode-secrets-');
    fs.mkdirSync(path.join(fnodeDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(fnodeDir, 'fnode.yml'),
      `name: node-secrets-smoke\nfeatures:\n  s::runtime.type: rust\n${secretsBlock}`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(fnodeDir, 'src', 'index.rs'),
      `pub fn default(_input: serde_json::Value, _ctx: &crate::Context) -> Result<serde_json::Value, Box<dyn std::error::Error>> { Ok(serde_json::json!({ "ok": true })) }\n`,
      'utf8',
    );
    const env = { ...process.env, CARGO_TARGET_DIR: SHARED_TARGET_DIR, RUSTFLAGS: '-Dwarnings' };
    const b = spawnSync(process.execPath, [FNODE_CLI, 'build'], { cwd: fnodeDir, env, encoding: 'utf8', timeout: 240_000 });
    expect({ step: 'fnode-build', status: b.status, err: b.stderr }).toMatchObject({ status: 0 });
    const c = spawnSync(process.execPath, [FNODE_CLI, 'cli:compile:dev'], { cwd: fnodeDir, env, encoding: 'utf8', timeout: 240_000 });
    expect({ step: 'fnode-compile', status: c.status, err: c.stderr }).toMatchObject({ status: 0 });
  }, 300_000);
});
