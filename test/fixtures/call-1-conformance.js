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
    id: 'input-depth-128-accepted',
    stdin: makeNestedObjectJson(128),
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
    expectError: { name: 'InputError' },
  },
  {
    id: 'utf8-bom-refused',
    stdin: new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d]),
    expectExit: 1,
    expectError: { name: 'InputError' },
  },
  {
    id: 'empty-stdin-refused',
    stdin: '',
    expectExit: 1,
    expectError: { name: 'InputError' },
  },
  {
    id: 'invalid-json-refused',
    stdin: '{"broken":',
    expectExit: 1,
    expectError: { name: 'InputError' },
  },
  {
    id: 'nan-literal-refused',
    stdin: '{"x": NaN}',
    expectExit: 1,
    expectError: { name: 'InputError' },
  },
  {
    id: 'infinity-literal-refused',
    stdin: '{"x": Infinity}',
    expectExit: 1,
    expectError: { name: 'InputError' },
  },
  {
    id: 'non-object-array-refused',
    stdin: '[1, 2, 3]',
    expectExit: 1,
    expectError: { name: 'InputError' },
  },
  {
    id: 'non-object-string-refused',
    stdin: '"hello"',
    expectExit: 1,
    expectError: { name: 'InputError' },
  },
  {
    id: 'non-object-number-refused',
    stdin: '42',
    expectExit: 1,
    expectError: { name: 'InputError' },
  },
  {
    id: 'non-object-null-refused',
    stdin: 'null',
    expectExit: 1,
    expectError: { name: 'InputError' },
  },
  {
    id: 'input-depth-129-refused',
    stdin: makeNestedObjectJson(129),
    expectExit: 1,
    expectError: { name: 'InputError' },
  },

  // === 3. Validation error (exit 1, ValidationError envelope, before Core runs) ===
  {
    id: 'schema-validation-error',
    stdin: '{"mode":"echo","count":"not-an-integer"}',
    expectExit: 1,
    expectError: {
      name: 'ValidationError',
      messageIncludes: 'Validation Errors:',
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
