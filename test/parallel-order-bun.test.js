/**
 * Conformance runner for the deterministic `parallel:` scheduling contract (fnetai/cli#468).
 *
 * Reads the shared portable corpus under `conformance/parallel-order/` (`expected.yml` and
 * `project/`), captures `print:` output per run via AsyncLocalStorage, and asserts every row.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import yaml from 'yaml';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const CORPUS_DIR = path.join(ROOT, 'conformance', 'parallel-order');
const PROJECT_DIR = path.join(CORPUS_DIR, 'project');
const EXPECTED_PATH = path.join(CORPUS_DIR, 'expected.yml');

function makeCountingAbort() {
  const ac = new AbortController();
  const counts = { added: 0, removed: 0 };
  const origAdd = ac.signal.addEventListener.bind(ac.signal);
  const origRemove = ac.signal.removeEventListener.bind(ac.signal);
  ac.signal.addEventListener = (...args) => {
    counts.added++;
    return origAdd(...args);
  };
  ac.signal.removeEventListener = (...args) => {
    counts.removed++;
    return origRemove(...args);
  };
  return { ac, counts };
}

const spec = yaml.parse(fs.readFileSync(EXPECTED_PATH, 'utf8'));
const als = new AsyncLocalStorage();
const origLog = console.log;

let tmpDir;
let Engine;
let httpServer;
let httpBaseUrl;
let runSeq = 0;

function unwrapSlot(value) {
  if (value && typeof value === 'object' && value.type === 'return' && 'value' in value) {
    return value.value;
  }
  return value === undefined ? null : value;
}

function normalizeResult(value) {
  if (Array.isArray(value)) return value.map(unwrapSlot);
  return unwrapSlot(value);
}

async function captureRun(fn) {
  const trace = [];
  const result = await als.run(trace, fn);
  return { result, trace };
}

function buildParams(c) {
  const params = {};
  if (c.uses_run_id) params.run_id = `run-${++runSeq}`;
  if (c.http_ms !== undefined) params.url = `${httpBaseUrl}?ms=${c.http_ms}`;
  return params;
}

function buildTempProject(name, flowsYaml) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `fnet-468-${name}-`)));
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  app: false\n  cli: false\n  print_steps: false\n  runtime:\n    type: bun\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  try {
    return spawnSync(process.execPath, [FNET_CLI, 'build'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 120_000,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('#468 deterministic parallel ordering (Bun conformance)', () => {
  beforeAll(async () => {
    console.log = (...args) => {
      const sink = als.getStore();
      if (sink) {
        sink.push(args.length === 1 ? String(args[0]) : args.map(String).join(' '));
        return;
      }
      origLog(...args);
    };

    httpServer = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      const ms = Number(u.searchParams.get('ms') || '0');
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ms }));
      }, ms);
    });
    await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
    httpBaseUrl = `http://127.0.0.1:${httpServer.address().port}/wait`;

    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-468-bun-')));
    fs.cpSync(PROJECT_DIR, tmpDir, {
      recursive: true,
      filter: (s) => !s.endsWith('.rs'),
    });

    const built = spawnSync(process.execPath, [FNET_CLI, 'build'], {
      cwd: tmpDir,
      encoding: 'utf8',
      timeout: 120_000,
    });
    if (built.status !== 0) {
      throw new Error(`fnet build failed (${built.status}):\n${built.stdout}\n${built.stderr}`);
    }
    const mod = await import(
      pathToFileURL(path.join(tmpDir, '.workspace', 'bun', 'dist', 'default', 'esm', 'index.js')).href
    );
    Engine = mod.default;
  }, 120_000);

  afterAll(async () => {
    console.log = origLog;
    if (httpServer) await new Promise((r) => httpServer.close(r));
    if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  for (const c of spec.cases) {
    const label = `${c.id} ${c.flow}`;

    if (c.kind === 'exact') {
      test(label, async () => {
        const repeat = c.repeat || 20;
        for (let i = 0; i < repeat; i++) {
          const { ac, counts } = makeCountingAbort();
          const engine = new Engine({ signal: ac.signal });
          const { trace } = await captureRun(() => engine.flow(c.flow).run(buildParams(c)));
          expect(trace, `${label} (run ${i + 1}/${repeat})`).toEqual(c.expected_trace);
          expect(counts.removed, `${label} abort listeners leaked (run ${i + 1}/${repeat})`).toBe(counts.added);
        }
      });
    } else if (c.kind === 'exact_drained') {
      test(label, async () => {
        const repeat = c.repeat || 20;
        for (let i = 0; i < repeat; i++) {
          const { ac, counts } = makeCountingAbort();
          const engine = new Engine({ signal: ac.signal });
          const { trace } = await captureRun(async () => {
            await engine.flow(c.flow).run(buildParams(c));
            await new Promise((r) => setTimeout(r, 25));
          });
          expect(trace, `${label} (run ${i + 1}/${repeat})`).toEqual(c.expected_trace);
          expect(counts.removed, `${label} abort listeners leaked (run ${i + 1}/${repeat})`).toBe(counts.added);
        }
      });
    } else if (c.kind === 'result_and_trace') {
      test(label, async () => {
        const repeat = c.repeat || 20;
        for (let i = 0; i < repeat; i++) {
          const { ac, counts } = makeCountingAbort();
          const engine = new Engine({ signal: ac.signal });
          const { result, trace } = await captureRun(() => engine.flow(c.flow).run(buildParams(c)));
          expect(trace, `${label} trace (run ${i + 1}/${repeat})`).toEqual(c.expected_trace);
          expect(normalizeResult(result), `${label} result (run ${i + 1}/${repeat})`).toEqual(
            c.expected_result
          );
          expect(counts.removed, `${label} abort listeners leaked (run ${i + 1}/${repeat})`).toBe(counts.added);
        }
      });
    } else if (c.kind === 'wait_keeps_turn') {
      test(label, async () => {
        const repeat = c.repeat || 5;
        for (let i = 0; i < repeat; i++) {
          const { ac, counts } = makeCountingAbort();
          const engine = new Engine({ signal: ac.signal });
          const { trace } = await captureRun(() => engine.flow(c.flow).run(buildParams(c)));
          const iDone = trace.indexOf('A_done');
          const iA2 = trace.indexOf('A2');
          const iA3 = trace.indexOf('A3');
          expect(iDone, `${label} (run ${i + 1}/${repeat}): expected B before A_done`).toBeGreaterThan(0);
          expect(iA2, `${label} (run ${i + 1}/${repeat}): expected A2 directly after A_done`).toBe(iDone + 1);
          expect(iA3, `${label} (run ${i + 1}/${repeat}): expected B between A2 and A3`).toBeGreaterThan(iA2 + 1);
          expect(counts.removed, `${label} abort listeners leaked (run ${i + 1}/${repeat})`).toBe(counts.added);
        }
      });
    } else if (c.kind === 'retry_multistep_yields') {
      test(label, async () => {
        const repeat = c.repeat || 5;
        for (let i = 0; i < repeat; i++) {
          const { ac, counts } = makeCountingAbort();
          const engine = new Engine({ signal: ac.signal });
          const { trace } = await captureRun(() => engine.flow(c.flow).run(buildParams(c)));
          const tryIndices = trace.reduce((acc, v, idx) => (v === 'TRY' ? [...acc, idx] : acc), []);
          expect(tryIndices, `${label} (run ${i + 1}/${repeat}): expected 2 TRY`).toHaveLength(2);
          const iTry2 = tryIndices[1];
          const iTry2Done = trace.indexOf('A_try2');
          expect(trace.filter((x) => x === 'A_try1')).toHaveLength(1);
          expect(trace.filter((x) => x === 'A_try2')).toHaveLength(1);
          expect(trace.filter((x) => x === 'A2')).toHaveLength(1);
          expect(iTry2Done, `${label} (run ${i + 1}/${repeat}): expected A_try2 after 2nd TRY`).toBeGreaterThan(iTry2);
          expect(
            trace.slice(iTry2 + 1, iTry2Done),
            `${label} (run ${i + 1}/${repeat}): expected B between 2nd TRY and A_try2 (retry delay must not pass waited to inner step)`
          ).toContain('B');
          expect(counts.removed, `${label} abort listeners leaked (run ${i + 1}/${repeat})`).toBe(counts.added);
        }
      });
    } else if (c.kind === 'hang_trace') {
      test(label, async () => {
        const { ac, counts } = makeCountingAbort();
        const engine = new Engine({ signal: ac.signal });
        let timedOut = false;
        const trace = [];
        let timer;
        const timeoutPromise = new Promise((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            ac.abort();
            resolve('timeout');
          }, c.timeout_ms);
        });
        const runPromise = als
          .run(trace, () => engine.flow(c.flow).run(buildParams(c)))
          .catch(() => 'stopped');
        try {
          await Promise.race([runPromise, timeoutPromise]);
        } finally {
          clearTimeout(timer);
        }
        await runPromise;
        expect(timedOut, `${label}: expected flow to remain waiting`).toBe(true);
        expect(trace, `${label} trace`).toEqual(c.expected_trace);
        expect(counts.removed, `${label} abort listeners leaked`).toBe(counts.added);
      });
    } else if (c.kind === 'uncaught_reject') {
      test(label, async () => {
        const { ac, counts } = makeCountingAbort();
        const engine = new Engine({ signal: ac.signal });
        const trace = [];
        const started = Date.now();
        let caught = null;
        try {
          await als.run(trace, () => engine.flow(c.flow).run(buildParams(c)));
        } catch (err) {
          caught = err;
        } finally {
          ac.abort();
        }
        const elapsed = Date.now() - started;
        expect(caught, `${label}: expected rejection`).toBeTruthy();
        expect(String(caught?.message || caught)).toMatch(new RegExp(c.error_pattern));
        expect(elapsed, `${label}: expected immediate reject`).toBeLessThan(c.max_ms);
        for (const tag of c.must_contain || []) {
          expect(trace).toContain(tag);
        }
        for (const tag of c.must_not_contain || []) {
          expect(trace).not.toContain(tag);
        }
        expect(counts.removed, `${label} abort listeners leaked`).toBe(counts.added);
      });
    } else if (c.kind === 'many_short') {
      test(label, async () => {
        const expected = Array.from({ length: c.count }, (_, i) => `B${i}`);
        const repeat = c.repeat || 5;
        for (let i = 0; i < repeat; i++) {
          const { ac, counts } = makeCountingAbort();
          const engine = new Engine({ signal: ac.signal });
          const { trace } = await captureRun(() => engine.flow(c.flow).run(buildParams(c)));
          expect(trace, `${label} (run ${i + 1}/${repeat})`).toEqual(expected);
          expect(counts.added, `${label} abort listener attached`).toBeGreaterThan(0);
          expect(counts.removed, `${label} abort listener removed`).toBe(counts.added);
        }
      });
    } else if (c.kind === 'unordered_inner') {
      test(label, async () => {
        const repeat = c.repeat || 20;
        for (let i = 0; i < repeat; i++) {
          const { ac, counts } = makeCountingAbort();
          const engine = new Engine({ signal: ac.signal });
          const { trace } = await captureRun(() => engine.flow(c.flow).run(buildParams(c)));
          expect(trace).toContain(c.outer_tag);
          expect(
            trace.filter((x) => x !== c.outer_tag),
            `${label} inner trace (run ${i + 1}/${repeat})`
          ).toEqual(c.expected_inner_trace);
          expect(counts.removed, `${label} abort listeners leaked (run ${i + 1}/${repeat})`).toBe(counts.added);
        }
      });
    } else if (c.kind === 'concurrent') {
      test(label, async () => {
        const repeat = c.repeat || 5;
        for (let i = 0; i < repeat; i++) {
          const { ac, counts } = makeCountingAbort();
          const engine = new Engine({ signal: ac.signal });
          const [r1, r2] = await Promise.all([
            captureRun(() => engine.flow(c.flow).run({})),
            captureRun(() => engine.flow(c.flow).run({})),
          ]);
          expect(r1.trace, `${label} rr1 (run ${i + 1}/${repeat})`).toEqual(c.expected_trace);
          expect(r2.trace, `${label} rr2 (run ${i + 1}/${repeat})`).toEqual(c.expected_trace);

          const [s1, s2] = await Promise.all([
            captureRun(() => engine.flow(c.signal_flow).run({})),
            captureRun(() => engine.flow(c.signal_flow).run({})),
          ]);
          expect(s1.trace, `${label} sig1 (run ${i + 1}/${repeat})`).toEqual(c.expected_signal_trace);
          expect(s2.trace, `${label} sig2 (run ${i + 1}/${repeat})`).toEqual(c.expected_signal_trace);
          expect(counts.removed, `${label} abort listeners leaked (run ${i + 1}/${repeat})`).toBe(counts.added);
        }
      });
    } else if (c.kind === 'abort') {
      test(label, async () => {
        const { ac, counts } = makeCountingAbort();
        const engine = new Engine({ signal: ac.signal });
        const trace = [];
        const started = Date.now();
        const timer = setTimeout(() => ac.abort(), c.abort_ms);
        let caught = null;
        try {
          await als.run(trace, () => engine.flow(c.flow).run(buildParams(c)));
        } catch (err) {
          caught = err;
        } finally {
          clearTimeout(timer);
        }
        const elapsed = Date.now() - started;
        expect(caught?.code).toBe('RUN_STOPPED');
        expect(trace).toEqual(c.expected_trace);
        expect(elapsed).toBeLessThan(c.max_ms);
        expect(counts.added, `${label} abort listener attached`).toBeGreaterThan(0);
        expect(counts.removed, `${label} abort listener removed`).toBe(counts.added);
      });
    }
  }

  describe('unordered: build-time validation', () => {
    for (const val of ['true', 'false']) {
      test(`accepts unordered: ${val} with no unknown-key warning`, () => {
        const built = buildTempProject(
          `unordered-${val}`,
          `main:\n  steps:\n    - p:\n        unordered: ${val}\n        parallel:\n          - a: { assign: [ { _t: 1 } ] }\n`
        );
        expect({ status: built.status, stderr: built.stderr }).toMatchObject({ status: 0 });
        expect(built.stderr).not.toMatch(/unordered|unknown/i);
      }, 60_000);
    }

    for (const [tag, raw] of [
      ['string', '"yes"'],
      ['number', '1'],
    ]) {
      test(`rejects unordered: ${raw} with step path`, () => {
        const built = buildTempProject(
          `unordered-bad-${tag}`,
          `main:\n  steps:\n    - p:\n        unordered: ${raw}\n        parallel:\n          - a: { assign: [ { _t: 1 } ] }\n`
        );
        expect(built.status).not.toBe(0);
        expect(`${built.stdout}\n${built.stderr}`).toContain('/main/p');
      }, 60_000);
    }
  });

  describe('awaited container expressions & consecutive parallels (Bun)', () => {
    let EdgeEngine;
    let edgeDir;

    beforeAll(async () => {
      edgeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-468-edge-')));
      fs.mkdirSync(path.join(edgeDir, 'fnet'), { recursive: true });
      fs.writeFileSync(
        path.join(edgeDir, 'fnet.yml'),
        `name: parallel-order-edge\nfeatures:\n  app: false\n  cli: false\n  print_steps: false\n  runtime:\n    type: bun\n`,
        'utf8'
      );
      fs.writeFileSync(
        path.join(edgeDir, 'fnet', 'flows.yaml'),
        `main:
  steps:
    - ok: { return: true }

for_awaited_in:
  steps:
    - init: { assign: [ { done_a: false, b_count: 0 } ] }
    - p:
        parallel:
          - a:
              steps:
                - loop:
                    for:
                      as: item
                      in: "e::await new Promise(r => setTimeout(() => r(['A1','A2']), 20))"
                      steps:
                        - body: { assign: [ { _t: 1 } ], print: for::item }
                - a_end: { assign: [ { done_a: true } ], print: A_end }
          - b:
              steps:
                - b_loop:
                    switch:
                      - condition: "e::v::done_a || v::b_count >= 20000"
                        return: done
                      - default:
                          steps:
                            - b_tick: { assign: [ { b_count: "e::v::b_count + 1" } ], print: B }
                            - b_again: { next: b_loop, print: B }

for_awaited_empty:
  steps:
    - p:
        parallel:
          - a:
              steps:
                - loop:
                    for:
                      as: item
                      in: "e::await new Promise(r => setTimeout(() => r([]), 20))"
                      steps:
                        - never: { assign: [ { _t: 1 } ], print: NEVER }
                - a1: { assign: [ { _t: 1 } ], print: A1 }
          - b:
              steps:
                - b1: { assign: [ { _t: 1 } ], print: B1 }
                - b2: { assign: [ { _t: 1 } ], print: B2 }

switch_awaited_cond:
  steps:
    - init: { assign: [ { done_a: false, b_count: 0 } ] }
    - p:
        parallel:
          - a:
              steps:
                - sw:
                    switch:
                      - condition: "e::await new Promise(r => setTimeout(() => r(true), 20))"
                        assign: [ { _t: 1 } ]
                        print: A1
                - a2: { assign: [ { done_a: true } ], print: A2 }
          - b:
              steps:
                - b_loop:
                    switch:
                      - condition: "e::v::done_a || v::b_count >= 20000"
                        return: done
                      - default:
                          steps:
                            - b_tick: { assign: [ { b_count: "e::v::b_count + 1" } ], print: B }
                            - b_again: { next: b_loop, print: B }

two_parallels_same_flow:
  steps:
    - p1:
        strategy: any
        parallel:
          - f: { raise: e1, print: F_raise }
          - w: { return: ok, print: W1 }
          - l:
              steps:
                - l1: { assign: [ { _t: 1 } ], print: L1 }
                - l2: { assign: [ { _t: 1 } ], print: L2 }
    - mid: { assign: [ { _t: 1 } ], print: MID }
    - p2:
        strategy: all
        parallel:
          - x:
              steps:
                - x1: { assign: [ { _t: 1 } ], print: X1 }
                - x2: { assign: [ { _t: 1 } ], print: X2 }
          - y:
              steps:
                - y1: { assign: [ { _t: 1 } ], print: Y1 }
                - y2: { assign: [ { _t: 1 } ], print: Y2 }
    - end: { assign: [ { _t: 1 } ], print: END }
`,
        'utf8'
      );
      const built = spawnSync(process.execPath, [FNET_CLI, 'build'], {
        cwd: edgeDir,
        encoding: 'utf8',
        timeout: 120_000,
      });
      if (built.status !== 0) {
        throw new Error(`edge build failed (${built.status}):\n${built.stdout}\n${built.stderr}`);
      }
      const mod = await import(
        pathToFileURL(path.join(edgeDir, '.workspace', 'bun', 'dist', 'default', 'esm', 'index.js')).href
      );
      EdgeEngine = mod.default;
    }, 120_000);

    afterAll(() => {
      if (edgeDir && fs.existsSync(edgeDir)) fs.rmSync(edgeDir, { recursive: true, force: true });
    });

    test('for_awaited_in cleans up parked turn and abort listener', async () => {
      const { ac, counts } = makeCountingAbort();
      const engine = new EdgeEngine({ signal: ac.signal });
      const { trace } = await captureRun(() => engine.flow('for_awaited_in').run({}));
      const iA1 = trace.indexOf('A1');
      const iA2 = trace.indexOf('A2');
      expect(iA1).toBeGreaterThan(0);
      expect(iA2).toBeGreaterThan(iA1 + 1);
      expect(counts.added).toBeGreaterThan(0);
      expect(counts.removed).toBe(counts.added);
    });

    test('for_awaited_empty cleans up parked turn and abort listener', async () => {
      const { ac, counts } = makeCountingAbort();
      const engine = new EdgeEngine({ signal: ac.signal });
      const { trace } = await captureRun(() => engine.flow('for_awaited_empty').run({}));
      expect(trace).toEqual(['B1', 'B2', 'A1']);
      expect(counts.added).toBeGreaterThan(0);
      expect(counts.removed).toBe(counts.added);
    });

    test('switch_awaited_cond cleans up parked turn and abort listener', async () => {
      const { ac, counts } = makeCountingAbort();
      const engine = new EdgeEngine({ signal: ac.signal });
      const { trace } = await captureRun(() => engine.flow('switch_awaited_cond').run({}));
      const iA1 = trace.indexOf('A1');
      const iA2 = trace.indexOf('A2');
      expect(iA1).toBeGreaterThan(0);
      expect(iA2).toBeGreaterThan(iA1 + 1);
      expect(counts.added).toBeGreaterThan(0);
      expect(counts.removed).toBe(counts.added);
    });

    test('two_parallels_same_flow preserves order and cleans up abort listener', async () => {
      const { ac, counts } = makeCountingAbort();
      const engine = new EdgeEngine({ signal: ac.signal });
      const { trace } = await captureRun(() => engine.flow('two_parallels_same_flow').run({}));
      expect(trace).toEqual(['F_raise', 'W1', 'L1', 'MID', 'L2', 'X1', 'Y1', 'X2', 'Y2', 'END']);
      expect(counts.added).toBeGreaterThan(0);
      expect(counts.removed).toBe(counts.added);
    });
  });
});
