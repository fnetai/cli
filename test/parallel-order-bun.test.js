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
          const engine = new Engine();
          const { trace } = await captureRun(() => engine.flow(c.flow).run(buildParams(c)));
          expect(trace, `${label} (run ${i + 1}/${repeat})`).toEqual(c.expected_trace);
        }
      });
    } else if (c.kind === 'result_and_trace') {
      test(label, async () => {
        const repeat = c.repeat || 20;
        for (let i = 0; i < repeat; i++) {
          const engine = new Engine();
          const { result, trace } = await captureRun(() => engine.flow(c.flow).run(buildParams(c)));
          expect(trace, `${label} trace (run ${i + 1}/${repeat})`).toEqual(c.expected_trace);
          expect(normalizeResult(result), `${label} result (run ${i + 1}/${repeat})`).toEqual(
            c.expected_result
          );
        }
      });
    } else if (c.kind === 'wait_keeps_turn') {
      test(label, async () => {
        const repeat = c.repeat || 5;
        for (let i = 0; i < repeat; i++) {
          const engine = new Engine();
          const { trace } = await captureRun(() => engine.flow(c.flow).run(buildParams(c)));
          const iDone = trace.indexOf('A_done');
          const iA2 = trace.indexOf('A2');
          const iA3 = trace.indexOf('A3');
          expect(iDone, `${label} (run ${i + 1}/${repeat}): expected B before A_done`).toBeGreaterThan(0);
          expect(iA2, `${label} (run ${i + 1}/${repeat}): expected A2 directly after A_done`).toBe(iDone + 1);
          expect(iA3, `${label} (run ${i + 1}/${repeat}): expected B between A2 and A3`).toBeGreaterThan(iA2 + 1);
        }
      });
    } else if (c.kind === 'hang_trace') {
      test(label, async () => {
        const ac = new AbortController();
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
        expect(timedOut, `${label}: expected flow to remain waiting`).toBe(true);
        expect(trace, `${label} trace`).toEqual(c.expected_trace);
      });
    } else if (c.kind === 'uncaught_reject') {
      test(label, async () => {
        const ac = new AbortController();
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
          const engine = new Engine();
          const { trace } = await captureRun(() => engine.flow(c.flow).run(buildParams(c)));
          expect(trace).toContain(c.outer_tag);
          expect(
            trace.filter((x) => x !== c.outer_tag),
            `${label} inner trace (run ${i + 1}/${repeat})`
          ).toEqual(c.expected_inner_trace);
        }
      });
    } else if (c.kind === 'concurrent') {
      test(label, async () => {
        const repeat = c.repeat || 5;
        for (let i = 0; i < repeat; i++) {
          const engine = new Engine();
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
      });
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
      });
    }
  });
});
