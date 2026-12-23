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

function cleanupTmpDirs() {
  while (TMP_DIRS.length > 0) {
    const dir = TMP_DIRS.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

const SECRET_VAL = 'Tr0ub4dorPassw0rd&3x';
const SECRET_OVERRIDE = 'sk-twin-override-4455';
const PEM_LINES = [
  '-----BEGIN PRIVATE KEY-----',
  'MIIEvQIBADANBgkqhkiG9w0BAQ',
  '-----END PRIVATE KEY-----',
];
const PEM_SECRET = PEM_LINES.join('\n');
const PIN_SECRET = '987654321';
const OVERLAP_A = 'sk-hz-ABCDEFGHIJ0123456789';
const OVERLAP_B = '0123456789QRSTUVWXYZ';
const OVERLAP_COMBINED = 'sk-hz-ABCDEFGHIJ0123456789QRSTUVWXYZ';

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
  const binPath = path.join(dir, '.workspace', 'rust', '.bin', `${name}${EXE_EXT}`);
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
  return { dir, entry: path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js') };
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

describe('Bun–Rust twin tests: pipeline: & call: bin: secret stderr redaction (#352)', () => {
  afterAll(cleanupTmpDirs);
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
const pem = process.env.PEM_KEY || '';
if (mode === 'exit') {
  process.stderr.write(\`pipe boom \${tok}\\n\`);
  process.exit(2);
} else if (mode === 'forward-ok') {
  process.stderr.write(\`pipe fwd \${tok}\\n\`);
  process.stdout.write(JSON.stringify({ ok: true }) + '\\n');
} else if (mode === 'bad-json') {
  process.stdout.write(tok + '\\n');
} else if (mode === 'pem-fwd') {
  process.stderr.write(pem + '\\n');
  process.stdout.write(JSON.stringify({ ok: true }) + '\\n');
} else if (mode === 'overlap') {
  process.stderr.write('ov=' + ${JSON.stringify(OVERLAP_COMBINED)} + '\\n');
  process.exit(2);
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
const pem = process.env.PEM_KEY || '';
if (req.mode === 'crash') {
  process.stderr.write(\`bin crash \${tok}\\n\`);
  process.exit(2);
} else if (req.mode === 'boundary') {
  process.stderr.write('X'.repeat(100) + tok + 'Y'.repeat(4086));
  process.exit(2);
} else if (req.mode === 'bad-json') {
  process.stdout.write(tok + '\\n');
  process.exit(0);
} else if (req.mode === 'pem-fwd') {
  process.stderr.write(pem + '\\n');
  process.stdout.write(JSON.stringify({ ok: true }) + '\\n');
  process.exit(0);
} else if (req.mode === 'num-secret') {
  process.stdout.write(JSON.stringify({ error: { message: 'bad pin', code: 987654321 } }) + '\\n');
  process.exit(1);
} else if (req.mode === 'overlap') {
  process.stderr.write('ov=' + ${JSON.stringify(OVERLAP_COMBINED)} + '\\n');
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

    const secretsBlock = `secrets:
  api_token:
    description: "API token"
  pem_key:
    description: "Multi-line PEM"
  pin_code:
    description: "Numeric PIN"
  overlap_a:
    description: "Overlap secret A"
  overlap_b:
    description: "Overlap secret B"
  tokr:
    description: "Token-substring secret (#411)"
`;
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
          - condition: e::v::scenario == "bin-boundary"
            steps:
              - step_bin_boundary:
                  call: bin:twin-leaker
                  args:
                    mode: boundary
          - condition: e::v::scenario == "pipe-bad-json"
            steps:
              - step_pipe_json:
                  pipeline: ${JSON.stringify(process.execPath)}
                  args:
                    - ${JSON.stringify(pipeScript)}
                    - bad-json
          - condition: e::v::scenario == "bin-bad-json"
            steps:
              - step_bin_json:
                  call: bin:twin-leaker
                  args:
                    mode: bad-json
          - condition: e::v::scenario == "pipe-pem"
            steps:
              - step_pipe_pem:
                  pipeline: ${JSON.stringify(process.execPath)}
                  args:
                    - ${JSON.stringify(pipeScript)}
                    - pem-fwd
                  stderr: forward
                  return: v::step_pipe_pem
          - condition: e::v::scenario == "bin-pem"
            steps:
              - step_bin_pem:
                  call: bin:twin-leaker
                  args:
                    mode: pem-fwd
                  return: v::step_bin_pem
          - condition: e::v::scenario == "bin-num-secret"
            steps:
              - step_bin_num:
                  call: bin:twin-leaker
                  args:
                    mode: num-secret
          - condition: e::v::scenario == "pipe-overlap"
            steps:
              - step_pipe_ov:
                  pipeline: ${JSON.stringify(process.execPath)}
                  args:
                    - ${JSON.stringify(pipeScript)}
                    - overlap
                  stderr: forward
          - condition: e::v::scenario == "bin-overlap"
            steps:
              - step_bin_ov:
                  call: bin:twin-leaker
                  args:
                    mode: overlap
`;
    };

    const bunTarget = buildBunFlow('twin-redact', flowYaml('bun'), secretsBlock);
    const rustTarget = buildRustFlow('twin-redact', flowYaml('rust'), secretsBlock);

    const runEnv = {
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      API_TOKEN: SECRET_VAL,
      PEM_KEY: PEM_SECRET,
      PIN_CODE: PIN_SECRET,
      OVERLAP_A,
      OVERLAP_B,
    };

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

      // 6. B1: 4096-byte tail boundary cut on call: bin:
      const bBound = runTarget(target, ['--cli-mode', 'call'], runEnv, `${JSON.stringify({ scenario: 'bin-boundary' })}\n`);
      expect({ label, status: bBound.status }).toMatchObject({ status: 1 });
      expect(bBound.stdout + bBound.stderr).not.toContain('Passw0rd');
      expect(bBound.stdout + bBound.stderr).not.toContain('&3x');

      // 7. B2: JSON parse error on invalid stdout containing identifier-like secret
      for (const sc of ['pipe-bad-json', 'bin-bad-json']) {
        const bj = runTarget(target, ['--cli-mode', 'call'], runEnv, `${JSON.stringify({ scenario: sc })}\n`);
        expect({ label, sc, status: bj.status }).toMatchObject({ status: 1 });
        expect(bj.stdout + bj.stderr).not.toContain('Tr0ub4dorPassw0rd');
      }

      // 8. B3: 3-line PEM secret on forwarded stderr (pipeline + call:bin)
      for (const sc of ['pipe-pem', 'bin-pem']) {
        const bp = runTarget(target, ['--cli-mode', 'call'], runEnv, `${JSON.stringify({ scenario: sc })}\n`);
        expect({ label, sc, status: bp.status }).toMatchObject({ status: 0 });
        for (const line of PEM_LINES) {
          expect(bp.stderr).not.toContain(line);
        }
        expect(bp.stderr).toContain('[secret pem_key]');
      }

      // 9. N1: numeric call/1 envelope code matching declared numeric secret
      const bNum = runTarget(target, ['--cli-mode', 'call'], runEnv, `${JSON.stringify({ scenario: 'bin-num-secret' })}\n`);
      expect({ label, status: bNum.status }).toMatchObject({ status: 1 });
      expect(bNum.stdout + bNum.stderr).not.toContain(PIN_SECRET);
      expect(JSON.parse(bNum.stdout.trim()).error.code).toBe('[secret pin_code]');

      // 10. Overlapping secrets: merged span leaks zero characters of either secret in message, tail, or forwarded stderr
      for (const sc of ['pipe-overlap', 'bin-overlap']) {
        const ov = runTarget(target, ['--cli-mode', 'call'], runEnv, `${JSON.stringify({ scenario: sc })}\n`);
        expect({ label, sc, status: ov.status }).toMatchObject({ status: 1 });
        expect(ov.stdout + ov.stderr).not.toContain('ABCDEFGHIJ');
        expect(ov.stdout + ov.stderr).not.toContain('QRSTUVWXYZ');
        expect(ov.stdout + ov.stderr).not.toContain('0123456789');
        expect(ov.stderr).toContain('ov=[secret overlap_a]');
        expect(JSON.parse(ov.stdout.trim()).error.message).toContain('ov=[secret overlap_a]');
      }

      // 11. #411: call:bin crash message must not double-redact the stderr tail (TOKR="secret" must not mangle [secret ...])
      const noDouble = runTarget(
        target,
        ['--cli-mode', 'call'],
        { ...runEnv, TOKR: 'secret' },
        '{"scenario":"bin-crash"}\n',
      );
      expect({ label, status: noDouble.status }).toMatchObject({ status: 1 });
      const noDoubleMsg = JSON.parse(noDouble.stdout.trim()).error.message;
      expect(noDoubleMsg).toContain('[secret api_token]');
      expect(noDoubleMsg).not.toContain('[[secret tokr]');
      expect(noDouble.stdout + noDouble.stderr).not.toContain(SECRET_VAL);
    }
  }, 300_000);

  test.if(HAS_CARGO)('RUSTFLAGS=-Dwarnings passes on Rust fnet (secrets + shell-only) and Rust fnode (secrets)', () => {
    const secretsBlock = `secrets:
  api_token:
    description: "API token"
  pem_key:
    description: "Multi-line PEM"
  pin_code:
    description: "Numeric PIN"
  overlap_a:
    description: "Overlap secret A"
  overlap_b:
    description: "Overlap secret B"
  tokr:
    description: "Token-substring secret (#411)"
`;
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
