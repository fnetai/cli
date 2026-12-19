import { describe, test, expect, afterAll } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const TMP_DIRS = [];

const SECRET_VAL = 'sk-live-9f8e7d6c5b4a';
const SECRET_OVERRIDE = 'sk-override-77889900';

function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function buildFlow(name, runtime, flowsYaml, fnetExtra = '') {
  const dir = makeTempDir(`fnet-352-${runtime}-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  app: false\n  print_steps: false\n  s::runtime.type: ${runtime}\n${fnetExtra}`,
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  const buildArgs = runtime === 'rust' ? ['build', '--mode', 'file'] : ['build'];
  const build = spawnSync(process.execPath, [FNET_CLI, ...buildArgs], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 120_000,
  });
  expect({ name, runtime, status: build.status, err: build.stderr, out: build.stdout }).toMatchObject({
    status: 0,
  });
  return dir;
}

function runBunFlow(dir, args = [], envExtra = {}, input) {
  return spawnSync(process.execPath, [path.join(dir, '.workspace', 'dist', 'cli', 'esm', 'index.js'), ...args], {
    cwd: dir,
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

describe('pipeline: and call: bin: secret stderr redaction (#352)', () => {
  test('Bun pipeline: redacts declared env secrets in default mode, call mode, except:, stderrTail, stderr: forward, env override, and JSON parse errors', () => {
    const helperDir = makeTempDir('fnet-352-helper-');
    const leakerScript = path.join(helperDir, 'leaker.mjs');
    fs.writeFileSync(
      leakerScript,
      `const mode = process.argv[2] || 'exit';
const tok = process.env.API_TOKEN || '';
if (mode === 'exit') {
  process.stderr.write(\`auth failed for \${tok} (json=\${JSON.stringify(tok)})\\n\`);
  process.exit(2);
} else if (mode === 'forward-ok') {
  process.stderr.write(\`progress token=\${tok}\\n\`);
  process.stdout.write(JSON.stringify({ ok: true }) + '\\n');
} else if (mode === 'bad-json') {
  process.stderr.write(\`bad json stderr \${tok}\\n\`);
  process.stdout.write(\`\${tok}\\n\`);
}
`,
      'utf8',
    );

    const secretsBlock = `secrets:\n  api_token:\n    description: "API token"\n`;

    // 1. Uncaught pipeline error (default mode + --cli-mode call) — flow NEVER calls engine.secret()!
    const uncaughtDir = buildFlow(
      'pipe-uncaught',
      'bun',
      `main:
  steps:
    - call_leaker:
        pipeline: ${JSON.stringify(process.execPath)}
        args:
          - ${JSON.stringify(leakerScript)}
          - exit
`,
      secretsBlock,
    );

    const defRes = runBunFlow(uncaughtDir, [], { API_TOKEN: SECRET_VAL });
    expect(defRes.status).not.toBe(0);
    expect(defRes.stdout + defRes.stderr).not.toContain(SECRET_VAL);
    expect(defRes.stderr).toContain('auth failed for [secret api_token]');

    const callRes = runBunFlow(uncaughtDir, ['--cli-mode', 'call'], { API_TOKEN: SECRET_VAL }, '{}\n');
    expect(callRes.status).toBe(1);
    expect(callRes.stdout + callRes.stderr).not.toContain(SECRET_VAL);
    const callEnv = JSON.parse(callRes.stdout.trim());
    expect(callEnv.error.name).toBe('PipelineError');
    expect(callEnv.error.message).toContain('auth failed for [secret api_token]');

    // 2. Caught inside except: (message + stderrTail), stderr: forward, env override, and bad JSON
    const caughtDir = buildFlow(
      'pipe-caught',
      'bun',
      `main:
  steps:
    - caught_exit:
        try:
          steps:
            - run_exit:
                pipeline: ${JSON.stringify(process.execPath)}
                args:
                  - ${JSON.stringify(leakerScript)}
                  - exit
                stderr: forward
        except:
          assign:
            - exitMsg: e::error.message
            - exitTail: e::error.stderrTail
    - fwd_ok:
        pipeline: ${JSON.stringify(process.execPath)}
        args:
          - ${JSON.stringify(leakerScript)}
          - forward-ok
        stderr: forward
    - caught_override:
        try:
          steps:
            - run_override:
                pipeline: ${JSON.stringify(process.execPath)}
                args:
                  - ${JSON.stringify(leakerScript)}
                  - exit
                env:
                  API_TOKEN: ${JSON.stringify(SECRET_OVERRIDE)}
        except:
          assign:
            - overrideMsg: e::error.message
            - overrideTail: e::error.stderrTail
    - caught_json:
        try:
          steps:
            - run_bad_json:
                pipeline: ${JSON.stringify(process.execPath)}
                args:
                  - ${JSON.stringify(leakerScript)}
                  - bad-json
        except:
          assign:
            - jsonMsg: e::error.message
            - jsonTail: e::error.stderrTail
    - done:
        return:
          exitMsg: v::exitMsg
          exitTail: v::exitTail
          overrideMsg: v::overrideMsg
          overrideTail: v::overrideTail
          jsonMsg: v::jsonMsg
          jsonTail: v::jsonTail
`,
      secretsBlock,
    );

    const caughtRes = runBunFlow(caughtDir, ['--cli-mode', 'call'], { API_TOKEN: SECRET_VAL }, '{}\n');
    expect({ status: caughtRes.status, err: caughtRes.stderr }).toMatchObject({ status: 0 });
    expect(caughtRes.stdout + caughtRes.stderr).not.toContain(SECRET_VAL);
    expect(caughtRes.stdout + caughtRes.stderr).not.toContain(SECRET_OVERRIDE);
    expect(caughtRes.stderr).toContain('[run_exit] auth failed for [secret api_token]');
    expect(caughtRes.stderr).toContain('[fwd_ok] progress token=[secret api_token]');

    const out = JSON.parse(caughtRes.stdout.trim());
    expect(out.exitMsg).toContain('auth failed for [secret api_token]');
    expect(out.exitTail).toContain('auth failed for [secret api_token]');
    expect(out.overrideMsg).toContain('auth failed for [secret api_token]');
    expect(out.overrideTail).toContain('auth failed for [secret api_token]');
    expect(out.jsonTail).toContain('bad json stderr [secret api_token]');
  });

  test('Bun call: bin: redacts declared env secrets in crash tail, call/1 error envelope, and live forwarded stderr', () => {
    const fakeHome = makeTempDir('fnet-352-home-');
    const binsDir = path.join(fakeHome, '.fnet', 'bin');
    const metaDir = path.join(fakeHome, '.fnet', 'metadata');
    fs.mkdirSync(binsDir, { recursive: true });
    fs.mkdirSync(metaDir, { recursive: true });

    const calleeBin = path.join(binsDir, 'secret-callee');
    fs.writeFileSync(
      calleeBin,
      `#!${process.execPath}
const raw = await new Response(Bun.stdin.stream()).text();
const req = JSON.parse(raw.trim() || '{}');
const tok = process.env.API_TOKEN || '';
if (req.mode === 'crash') {
  process.stderr.write(\`callee crashed with \${tok}\\n\`);
  process.exit(2);
} else if (req.mode === 'envelope') {
  process.stderr.write(\`envelope log \${tok}\\n\`);
  process.stdout.write(JSON.stringify({
    error: {
      name: \`Err_\${tok}\`,
      code: \`CODE_\${tok}\`,
      message: \`rejected key \${tok}\`,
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
          'secret-callee': {
            path: calleeBin,
            protocols: ['call/1'],
            sha256: sha256File(calleeBin),
          },
        },
      }),
      'utf8',
    );

    const secretsBlock = `secrets:\n  api_token:\n    description: "API token"\n`;
    const flowDir = buildFlow(
      'bin-redact',
      'bun',
      `main:
  params:
    - mode: crash
  steps:
    - hit_bin:
        call: bin:secret-callee
        args:
          mode: v::mode
`,
      secretsBlock,
    );

    // Crash tail (exit 2) — default mode + call mode + live forwarded stderr
    const crashDef = runBunFlow(flowDir, ['--mode', 'crash'], {
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      API_TOKEN: SECRET_VAL,
    });
    expect(crashDef.status).not.toBe(0);
    expect(crashDef.stdout + crashDef.stderr).not.toContain(SECRET_VAL);
    expect(crashDef.stderr).toContain('[hit_bin] callee crashed with [secret api_token]');
    expect(crashDef.stderr).toContain('bin:secret-callee exited with code 2: callee crashed with [secret api_token]');

    const crashCall = runBunFlow(
      flowDir,
      ['--cli-mode', 'call'],
      {
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        API_TOKEN: SECRET_VAL,
      },
      `${JSON.stringify({ mode: 'crash' })}\n`,
    );
    expect(crashCall.status).toBe(1);
    expect(crashCall.stdout + crashCall.stderr).not.toContain(SECRET_VAL);
    const crashEnv = JSON.parse(crashCall.stdout.trim());
    expect(crashEnv.error.name).toBe('BinaryCallError');
    expect(crashEnv.error.message).toContain('callee crashed with [secret api_token]');

    // Valid call/1 error envelope (exit 1)
    const envCall = runBunFlow(
      flowDir,
      ['--cli-mode', 'call'],
      {
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        API_TOKEN: SECRET_VAL,
      },
      `${JSON.stringify({ mode: 'envelope' })}\n`,
    );
    expect(envCall.status).toBe(1);
    expect(envCall.stdout + envCall.stderr).not.toContain(SECRET_VAL);
    expect(envCall.stderr).toContain('[hit_bin] envelope log [secret api_token]');
    const errEnv = JSON.parse(envCall.stdout.trim());
    expect(errEnv.error.message).toBe('rejected key [secret api_token]');
    expect(errEnv.error.name).toBe('Err_[secret api_token]');
    expect(errEnv.error.code).toBe('CODE_[secret api_token]');
  });

  test('non-secrets Bun and Rust projects emit zero redaction plumbing', () => {
    const flowYaml = `main:\n  steps:\n    - run_echo:\n        pipeline: echo\n        args: ["hi"]\n        format: text\n`;
    const bunDir = buildFlow('plain-bun', 'bun', flowYaml);
    const bunCallBin = fs.readFileSync(path.join(bunDir, '.workspace', 'src', 'default', 'call-bin.js'), 'utf8');
    expect(bunCallBin).not.toContain('redactWithEnv');
    expect(bunCallBin).not.toContain('./secrets.js');

    const rustDir = buildFlow('plain-rust', 'rust', flowYaml);
    const rustCallBin = fs.readFileSync(path.join(rustDir, '.workspace', 'src', 'call_bin.rs'), 'utf8');
    expect(rustCallBin).not.toContain('redact_with_env');
    expect(rustCallBin).not.toContain('redact_child_text');
  });
});
