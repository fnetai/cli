import { describe, test, expect, afterAll } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const TMP_DIRS = [];
function cleanupTmpDirs() {
  while (TMP_DIRS.length > 0) {
    const dir = TMP_DIRS.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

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
  return spawnSync(process.execPath, [path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js'), ...args], {
    cwd: dir,
    env: { ...process.env, ...envExtra },
    input,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

describe('pipeline: and call: bin: secret stderr redaction (#352)', () => {
  afterAll(cleanupTmpDirs);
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
  }, 120_000);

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
  }, 120_000);

  test('non-secrets Bun and Rust projects emit zero redaction plumbing', () => {
    const flowYaml = `main:\n  steps:\n    - run_echo:\n        pipeline: echo\n        args: ["hi"]\n        format: text\n`;
    const bunDir = buildFlow('plain-bun', 'bun', flowYaml);
    const bunCallBin = fs.readFileSync(path.join(bunDir, '.workspace', 'bun', 'src', 'default', 'call-bin.js'), 'utf8');
    expect(bunCallBin).not.toContain('redactWithEnv');
    expect(bunCallBin).not.toContain('./secrets.js');

    const rustDir = buildFlow('plain-rust', 'rust', flowYaml);
    const rustCallBin = fs.readFileSync(path.join(rustDir, '.workspace', 'rust', 'src', 'call_bin.rs'), 'utf8');
    expect(rustCallBin).not.toContain('ChildRedactor');
    expect(rustCallBin).not.toContain('redact_tail');
  }, 120_000);

  test('B1/B2/B3/N1: boundary-cut 4096B tail, Bun JSON.parse identifier quote, 3-line PEM secret, and numeric envelope code', () => {
    const fakeHome = makeTempDir('fnet-352-b123-home-');
    const binsDir = path.join(fakeHome, '.fnet', 'bin');
    const metaDir = path.join(fakeHome, '.fnet', 'metadata');
    fs.mkdirSync(binsDir, { recursive: true });
    fs.mkdirSync(metaDir, { recursive: true });

    const BOUNDARY_SECRET = 'Tr0ub4dorPassw0rd&3x';
    const OVERLAP_A = 'sk-hz-ABCDEFGHIJ0123456789';
    const OVERLAP_B = '0123456789QRSTUVWXYZ';
    const OVERLAP_COMBINED = 'sk-hz-ABCDEFGHIJ0123456789QRSTUVWXYZ';
    const PEM_LINES = [
      '-----BEGIN PRIVATE KEY-----',
      'MIIEvQIBADANBgkqhkiG9w0BAQ',
      '-----END PRIVATE KEY-----',
    ];
    const PEM_SECRET = PEM_LINES.join('\n');
    const PIN_SECRET = '987654321';

    const pipeScript = path.join(fakeHome, 'b123-pipe.mjs');
    fs.writeFileSync(
      pipeScript,
      `const mode = process.argv[2];
const tok = process.env.API_TOKEN || '';
const pem = process.env.PEM_KEY || '';
if (mode === 'boundary') {
  process.stderr.write('X'.repeat(100) + tok + 'Y'.repeat(4086));
  process.exit(2);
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

    const calleeBin = path.join(binsDir, 'b123-callee');
    fs.writeFileSync(
      calleeBin,
      `#!${process.execPath}
const raw = await new Response(Bun.stdin.stream()).text();
const req = JSON.parse(raw.trim() || '{}');
const tok = process.env.API_TOKEN || '';
const pem = process.env.PEM_KEY || '';
if (req.mode === 'boundary') {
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
} else if (req.mode === 'num-plain') {
  process.stdout.write(JSON.stringify({ error: { message: 'not found', code: 404 } }) + '\\n');
  process.exit(1);
} else if (req.mode === 'overlap') {
  process.stderr.write('ov=' + ${JSON.stringify(OVERLAP_COMBINED)} + '\\n');
  process.exit(2);
}
`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(metaDir, 'binaries.json'),
      JSON.stringify({
        binaries: {
          'b123-callee': {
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
    const flowDir = buildFlow(
      'b123-bun',
      'bun',
      `main:
  params:
    - scenario: pipe-boundary
  steps:
    - route:
        switch:
          - condition: e::v::scenario == "pipe-boundary"
            steps:
              - t:
                  try:
                    pipeline: ${JSON.stringify(process.execPath)}
                    args: [${JSON.stringify(pipeScript)}, boundary]
                  except:
                    return:
                      tail: e::error.stderrTail
          - condition: e::v::scenario == "pipe-bad-json"
            steps:
              - s:
                  pipeline: ${JSON.stringify(process.execPath)}
                  args: [${JSON.stringify(pipeScript)}, bad-json]
          - condition: e::v::scenario == "pipe-pem"
            steps:
              - s:
                  pipeline: ${JSON.stringify(process.execPath)}
                  args: [${JSON.stringify(pipeScript)}, pem-fwd]
                  stderr: forward
                  return: v::s
          - condition: e::v::scenario == "bin-boundary"
            steps:
              - s:
                  call: bin:b123-callee
                  args: { mode: boundary }
          - condition: e::v::scenario == "bin-bad-json"
            steps:
              - s:
                  call: bin:b123-callee
                  args: { mode: bad-json }
          - condition: e::v::scenario == "bin-pem"
            steps:
              - s:
                  call: bin:b123-callee
                  args: { mode: pem-fwd }
                  return: v::s
          - condition: e::v::scenario == "bin-num-secret"
            steps:
              - s:
                  call: bin:b123-callee
                  args: { mode: num-secret }
          - condition: e::v::scenario == "bin-num-plain"
            steps:
              - s:
                  call: bin:b123-callee
                  args: { mode: num-plain }
          - condition: e::v::scenario == "pipe-overlap"
            steps:
              - s:
                  pipeline: ${JSON.stringify(process.execPath)}
                  args: [${JSON.stringify(pipeScript)}, overlap]
                  stderr: forward
          - condition: e::v::scenario == "bin-overlap"
            steps:
              - s:
                  call: bin:b123-callee
                  args: { mode: overlap }
`,
      secretsBlock,
    );

    const runEnv = {
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      API_TOKEN: BOUNDARY_SECRET,
      PEM_KEY: PEM_SECRET,
      PIN_CODE: PIN_SECRET,
      OVERLAP_A,
      OVERLAP_B,
    };

    // B1 pipeline stderrTail
    const pb = runBunFlow(flowDir, ['--cli-mode', 'call'], runEnv, '{"scenario":"pipe-boundary"}\n');
    expect(pb.status).toBe(0);
    const pbOut = JSON.parse(pb.stdout.trim());
    expect(Buffer.byteLength(pbOut.tail, 'utf8')).toBeLessThanOrEqual(4096);
    expect(pbOut.tail).not.toContain('Passw0rd');
    expect(pbOut.tail).not.toContain('&3x');

    // B1 call:bin crashError tail
    const bb = runBunFlow(flowDir, ['--cli-mode', 'call'], runEnv, '{"scenario":"bin-boundary"}\n');
    expect(bb.status).toBe(1);
    const bbEnv = JSON.parse(bb.stdout.trim());
    expect(bbEnv.error.message).not.toContain('Passw0rd');
    expect(bbEnv.error.message).not.toContain('&3x');
    expect(bb.stderr).not.toContain(BOUNDARY_SECRET);

    // B2 Bun JSON.parse identifier quoting (pipeline & call:bin)
    const pj = runBunFlow(flowDir, ['--cli-mode', 'call'], runEnv, '{"scenario":"pipe-bad-json"}\n');
    expect(pj.status).toBe(1);
    expect(pj.stdout + pj.stderr).not.toContain('Tr0ub4dorPassw0rd');
    const bj = runBunFlow(flowDir, ['--cli-mode', 'call'], runEnv, '{"scenario":"bin-bad-json"}\n');
    expect(bj.status).toBe(1);
    expect(bj.stdout + bj.stderr).not.toContain('Tr0ub4dorPassw0rd');

    // B3 multi-line PEM secret on stderr: forward & call:bin forwarded stderr
    for (const sc of ['pipe-pem', 'bin-pem']) {
      const r = runBunFlow(flowDir, ['--cli-mode', 'call'], runEnv, `${JSON.stringify({ scenario: sc })}\n`);
      expect(r.status).toBe(0);
      for (const line of PEM_LINES) {
        expect(r.stderr).not.toContain(line);
      }
      expect(r.stderr).toContain('[secret pem_key]');
    }

    // N1 numeric envelope code matching secret vs non-secret
    const ns = runBunFlow(flowDir, ['--cli-mode', 'call'], runEnv, '{"scenario":"bin-num-secret"}\n');
    expect(ns.status).toBe(1);
    expect(ns.stdout + ns.stderr).not.toContain(PIN_SECRET);
    expect(JSON.parse(ns.stdout.trim()).error.code).toBe('[secret pin_code]');

    const np = runBunFlow(flowDir, ['--cli-mode', 'call'], runEnv, '{"scenario":"bin-num-plain"}\n');
    expect(np.status).toBe(1);
    expect(JSON.parse(np.stdout.trim()).error.code).toBe(404);

    // Overlapping secrets: neither secret nor uncovered tail leaks in message, tail, or forwarded stderr
    for (const sc of ['pipe-overlap', 'bin-overlap']) {
      const ov = runBunFlow(flowDir, ['--cli-mode', 'call'], runEnv, `${JSON.stringify({ scenario: sc })}\n`);
      expect(ov.status).toBe(1);
      expect(ov.stdout + ov.stderr).not.toContain('ABCDEFGHIJ');
      expect(ov.stdout + ov.stderr).not.toContain('QRSTUVWXYZ');
      expect(ov.stdout + ov.stderr).not.toContain('0123456789');
      expect(ov.stderr).toContain('ov=[secret overlap_a]');
      expect(JSON.parse(ov.stdout.trim()).error.message).toContain('ov=[secret overlap_a]');
    }

    // #411: crashError must not double-redact the stderr tail (short secret "secret" must not mangle [secret api_token])
    const noDouble = runBunFlow(
      flowDir,
      ['--cli-mode', 'call'],
      { ...runEnv, TOKR: 'secret' },
      '{"scenario":"bin-overlap"}\n',
    );
    expect(noDouble.status).toBe(1);
    const noDoubleMsg = JSON.parse(noDouble.stdout.trim()).error.message;
    expect(noDoubleMsg).toContain('ov=[secret overlap_a]');
    expect(noDoubleMsg).not.toContain('[[secret tokr]');
  }, 120_000);
});
