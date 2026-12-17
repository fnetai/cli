import { expect } from 'bun:test';
import { spawnSync } from 'node:child_process';

/**
 * Shared `call/1` protocol conformance cases (fnetai/cli#317, Phase 7.1 of #253).
 *
 * Every runtime that implements `--cli-mode call` (Bun node, Bun flow, Rust,
 * Python) is tested against this exact case table so wire framing, UTF-8/BOM
 * handling, depth caps, error envelopes, FlowError facts, secrets redaction,
 * stdout diversion, and contained faults stay identical across runtimes.
 *
 * Each runtime's conformance Core implements the same `mode` switch:
 *   - "echo" (default): returns `{ ok: true, name: name || "world", count: count || 0 }`
 *   - "null_result":    returns undefined / None / null -> must serialize as `null\n`
 *   - "non_finite":     returns `{ n: NaN, inf: Infinity, ninf: -Infinity, arr: [NaN] }` (or null in Rust)
 *   - "noisy":          writes `"CORE_STDOUT_NOISE"` to stdout, returns `{ ok: true, name }`
 *   - "deep_output":    returns a 150-level nested object (proves stdout has no 128 depth cap)
 *   - "secret_ok":      reads secret `api_key`, returns `{ ok: true, tail: val.slice(-4) }`
 *   - "plain_err":      raises/returns a plain error `"plain boom"` (no name/code/status)
 *   - "flow_err":       raises/returns a FlowError `"no matcha"` with name `"item.unknown"`, code `"NOT_ON_MENU"`, status `404`
 *   - "secret_err":     reads secret `api_key`, raises/returns a FlowError whose message, name, and code contain the secret
 *   - "fault":          triggers a runtime-contained fault containing the secret (Rust panic!, Python SystemExit, Bun TypeError)
 */

export function makeNestedObjectJson(depth) {
  return `${'{"a":'.repeat(depth)}1${'}'.repeat(depth)}`;
}

export const CALL_1_SECRET_VALUE = 'sk-call1-secret-98765';

/**
 * Conformance cases run against every runtime (Bun node, Bun flow, Rust, Python).
 *
 * Each case specifies:
 * - `id`: unique case identifier
 * - `stdin`: string or Uint8Array written to child stdin before EOF
 * - `env`: optional extra env vars
 * - `expectExit`: expected process exit code (0 or 1)
 * - `expectResult`: for exit 0, exact parsed JSON result (or `checkResult(val, rawStdout, stderr)`)
 * - `expectError`: for exit 1, matcher object `{ name?, code?, status?, message?, messageIncludes?, redacted? }`
 * - `expectStderrIncludes`: optional substring expected on stderr
 * - `expectStdoutExcludes`: optional substring that MUST NOT appear on stdout
 * - `runtimes`: optional allowlist (default: all runtimes)
 */
export const CALL_1_CONFORMANCE_CASES = [
  // === 1. Success cases (exit 0, compact JSON + \n) ===
  {
    id: 'basic-object',
    stdin: '{"mode":"echo","name":"Ada","count":3}',
    expectExit: 0,
    expectResult: { ok: true, name: 'Ada', count: 3 },
  },
  {
    id: 'empty-object',
    stdin: '{}',
    expectExit: 0,
    expectResult: { ok: true, name: 'world', count: 0 },
  },
  {
    id: 'multibyte-utf8',
    stdin: '{"mode":"echo","name":"🚀 Türkiye 日本語 café","count":1}',
    expectExit: 0,
    expectResult: { ok: true, name: '🚀 Türkiye 日本語 café', count: 1 },
  },
  {
    id: 'null-or-undefined-result',
    stdin: '{"mode":"null_result"}',
    expectExit: 0,
    expectResult: null,
  },
  {
    id: 'non-finite-numbers-become-null',
    stdin: '{"mode":"non_finite"}',
    expectExit: 0,
    expectResult: { n: null, inf: null, ninf: null, arr: [null] },
  },
  {
    id: 'stdout-diverted-to-stderr',
    stdin: '{"mode":"noisy","name":"Ada"}',
    expectExit: 0,
    expectResult: { ok: true, name: 'Ada' },
    expectStderrIncludes: 'CORE_STDOUT_NOISE',
    expectStdoutExcludes: 'CORE_STDOUT_NOISE',
  },
  {
    id: 'deep-output-over-128-allowed',
    stdin: '{"mode":"deep_output"}',
    expectExit: 0,
    checkResult: (val) => {
      let cur = val;
      for (let i = 0; i < 150; i += 1) {
        if (!cur || typeof cur !== 'object' || !Object.hasOwn(cur, 'd')) {
          throw new Error(`Expected 150-level nested output, broke at level ${i}`);
        }
        cur = cur.d;
      }
      if (cur !== 'leaf') throw new Error(`Expected leaf, got ${JSON.stringify(cur)}`);
    },
  },
  {
    id: 'valid-surrogate-pair-accepted',
    stdin: '{"mode":"echo","name":"\\ud83d\\ude80"}',
    expectExit: 0,
    expectResult: { ok: true, name: '🚀', count: 0 },
  },
  {
    id: 'input-depth-127-accepted',
    stdin: makeNestedObjectJson(127),
    expectExit: 0,
    expectResult: { ok: true, name: 'world', count: 0 },
  },
  {
    id: 'secret-read-normal-return',
    stdin: '{"mode":"secret_ok"}',
    env: { API_KEY: CALL_1_SECRET_VALUE },
    expectExit: 0,
    expectResult: { ok: true, tail: '8765' },
  },

  // === 2. Input errors (exit 1, InputError envelope, before Core runs) ===
  {
    id: 'invalid-utf8-refused',
    stdin: new Uint8Array([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]),
    expectExit: 1,
    expectError: { name: 'InputError', message: 'Input is not valid UTF-8' },
  },
  {
    id: 'utf8-bom-refused',
    stdin: new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d]),
    expectExit: 1,
    expectError: { name: 'InputError', message: 'Input JSON must not start with a UTF-8 BOM' },
  },
  {
    id: 'empty-stdin-refused',
    stdin: '',
    expectExit: 1,
    expectError: { name: 'InputError', message: 'Input JSON is empty' },
  },
  {
    id: 'invalid-json-refused',
    stdin: '{"broken":',
    expectExit: 1,
    expectError: { name: 'InputError', messageIncludes: 'Invalid JSON input:' },
  },
  {
    id: 'nan-literal-refused',
    stdin: '{"x": NaN}',
    expectExit: 1,
    expectError: { name: 'InputError', messageIncludes: 'Invalid JSON input:' },
  },
  {
    id: 'infinity-literal-refused',
    stdin: '{"x": Infinity}',
    expectExit: 1,
    expectError: { name: 'InputError', messageIncludes: 'Invalid JSON input:' },
  },
  {
    id: 'non-object-array-refused',
    stdin: '[1, 2, 3]',
    expectExit: 1,
    expectError: { name: 'InputError', message: 'Input JSON must be an object' },
  },
  {
    id: 'non-object-string-refused',
    stdin: '"hello"',
    expectExit: 1,
    expectError: { name: 'InputError', message: 'Input JSON must be an object' },
  },
  {
    id: 'non-object-number-refused',
    stdin: '42',
    expectExit: 1,
    expectError: { name: 'InputError', message: 'Input JSON must be an object' },
  },
  {
    id: 'non-object-null-refused',
    stdin: 'null',
    expectExit: 1,
    expectError: { name: 'InputError', message: 'Input JSON must be an object' },
  },
  {
    id: 'input-depth-128-refused',
    stdin: makeNestedObjectJson(128),
    expectExit: 1,
    expectError: {
      name: 'InputError',
      message: 'Input JSON exceeds maximum nesting depth of 128',
    },
  },
  {
    id: 'escaped-lone-high-surrogate-refused',
    stdin: '{"s":"\\ud800"}',
    expectExit: 1,
    expectError: { name: 'InputError', message: 'Input JSON contains an unpaired surrogate' },
  },
  {
    id: 'escaped-lone-low-surrogate-refused',
    stdin: '{"s":"\\ude00"}',
    expectExit: 1,
    expectError: { name: 'InputError', message: 'Input JSON contains an unpaired surrogate' },
  },
  {
    id: 'out-of-range-number-refused',
    stdin: '{"x":1e400}',
    expectExit: 1,
    expectError: { name: 'InputError', message: 'Input JSON number is out of range' },
  },
  {
    id: 'integer-overflowing-f64-400-digits-refused',
    stdin: `{"x":1${'0'.repeat(399)}}`,
    expectExit: 1,
    expectError: { name: 'InputError', message: 'Input JSON number is out of range' },
  },
  {
    id: 'neg-integer-overflowing-f64-400-digits-refused',
    stdin: `{"x":-1${'0'.repeat(399)}}`,
    expectExit: 1,
    expectError: { name: 'InputError', message: 'Input JSON number is out of range' },
  },
  {
    id: 'overlong-integer-4301-digits-refused',
    stdin: `{"x":${'9'.repeat(4301)}}`,
    expectExit: 1,
    expectError: { name: 'InputError', message: 'Input JSON integer exceeds maximum of 4300 digits' },
  },

  // === 3. Validation error (exit 1, ValidationError envelope, before Core runs) ===
  {
    id: 'schema-validation-error',
    stdin: '{"mode":"echo","count":"not-an-integer"}',
    expectExit: 1,
    expectError: {
      name: 'ValidationError',
      messageIncludes: 'Validation Errors:\n- instancePath: /count',
    },
  },

  // === 4. Core errors, FlowError facts, and secrets redaction ===
  {
    id: 'plain-core-error',
    stdin: '{"mode":"plain_err"}',
    expectExit: 1,
    expectError: {
      message: 'plain boom',
      noName: true,
      noCode: true,
      noStatus: true,
    },
  },
  {
    id: 'flow-error-with-facts',
    stdin: '{"mode":"flow_err"}',
    expectExit: 1,
    expectError: {
      message: 'no matcha',
      name: 'item.unknown',
      code: 'NOT_ON_MENU',
      status: 404,
      keyOrder: ['message', 'name', 'code', 'status'],
    },
  },
  {
    id: 'secret-redacted-in-error-and-facts',
    stdin: '{"mode":"secret_err"}',
    env: { API_KEY: CALL_1_SECRET_VALUE },
    expectExit: 1,
    expectError: {
      messageIncludes: '[secret api_key]',
      name: 'bad.[secret api_key]',
      code: 'CODE_[secret api_key]',
      status: 403,
      mustNotContain: CALL_1_SECRET_VALUE,
    },
  },

  // === 5. Contained runtime faults (panic / SystemExit / TypeError) ===
  {
    id: 'contained-fault-redacted',
    stdin: '{"mode":"fault"}',
    env: { API_KEY: CALL_1_SECRET_VALUE },
    expectExit: 1,
    expectError: {
      messageIncludes: '[secret api_key]',
      mustNotContain: CALL_1_SECRET_VALUE,
      // Runtime-specific expected fault name checked by runner:
      // Rust -> "Panic", Python -> "SystemExit", Bun -> "TypeError"
      expectedFaultNameByRuntime: {
        bun: 'TypeError',
        'bun-flow': 'TypeError',
        rust: 'Panic',
        python: 'SystemExit',
      },
    },
  },
  {
    id: 'python-generatorexit-contained',
    runtimes: ['python'],
    stdin: '{"mode":"genexit"}',
    env: { API_KEY: CALL_1_SECRET_VALUE },
    expectExit: 1,
    expectError: {
      name: 'GeneratorExit',
      messageIncludes: '[secret api_key]',
      mustNotContain: CALL_1_SECRET_VALUE,
    },
  },
];

export function runCall1Conformance({ runtime, bin, args = ['--cli-mode', 'call'], cwd, baseEnv = {} }) {
  for (const c of CALL_1_CONFORMANCE_CASES) {
    if (c.runtimes && !c.runtimes.includes(runtime)) continue;
    const input = typeof c.stdin === 'string' ? Buffer.from(c.stdin, 'utf8') : Buffer.from(c.stdin);
    const res = spawnSync(bin, args, {
      cwd,
      env: { ...process.env, NO_COLOR: '1', ...baseEnv, ...(c.env || {}) },
      input,
      timeout: 20_000,
    });
    const stdout = (res.stdout || Buffer.alloc(0)).toString('utf8');
    const stderr = (res.stderr || Buffer.alloc(0)).toString('utf8');

    if (res.status !== c.expectExit) {
      throw new Error(
        `[${runtime}] case '${c.id}' expected exit ${c.expectExit}, got ${res.status}\nstdout: ${JSON.stringify(stdout)}\nstderr: ${JSON.stringify(stderr)}`,
      );
    }

    // Protocol stdout MUST be exactly one compact JSON line terminated by '\n'
    expect(stdout.endsWith('\n')).toBe(true);
    const body = stdout.slice(0, -1);
    expect(body.includes('\n')).toBe(false);

    if (c.expectStdoutExcludes) {
      expect(stdout).not.toContain(c.expectStdoutExcludes);
    }
    if (c.expectStderrIncludes) {
      expect(stderr).toContain(c.expectStderrIncludes);
    }

    const parsed = JSON.parse(body);

    if (c.expectExit === 0) {
      if (c.checkResult) {
        c.checkResult(parsed, stdout, stderr);
      } else {
        expect(parsed).toEqual(c.expectResult);
      }
    } else {
      expect(parsed && typeof parsed === 'object' && !Array.isArray(parsed)).toBe(true);
      expect(parsed.error && typeof parsed.error === 'object').toBe(true);
      const err = parsed.error;
      expect(typeof err.message).toBe('string');

      const exp = c.expectError || {};
      if (exp.message !== undefined) expect(err.message).toBe(exp.message);
      if (exp.messageIncludes !== undefined) expect(err.message).toContain(exp.messageIncludes);
      if (exp.name !== undefined) expect(err.name).toBe(exp.name);
      if (exp.expectedFaultNameByRuntime) {
        expect(err.name).toBe(exp.expectedFaultNameByRuntime[runtime]);
      }
      if (exp.noName) expect(err.name).toBeUndefined();
      if (exp.code !== undefined) expect(err.code).toBe(exp.code);
      if (exp.noCode) expect(err.code).toBeUndefined();
      if (exp.status !== undefined) expect(err.status).toBe(exp.status);
      if (exp.noStatus) expect(err.status).toBeUndefined();
      if (exp.keyOrder) expect(Object.keys(err)).toEqual(exp.keyOrder);
      if (exp.mustNotContain) {
        expect(stdout).not.toContain(exp.mustNotContain);
        expect(stderr).not.toContain(exp.mustNotContain);
      }
    }
  }
}
