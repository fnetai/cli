import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import yaml from 'yaml';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');

const TMP_DIRS = [];
function makeTempDir(prefix, files = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function buildFlow(files, { args = ['build', '--mode', 'file', '--emit-ir', '--bpmn'] } = {}) {
  const dir = makeTempDir('fnet-439-', files);
  const res = spawnSync(process.execPath, [FNET_CLI, ...args], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { dir, res, out: `${res.stdout || ''}\n${res.stderr || ''}` };
}

function findStepByType(node, type) {
  if (!node || typeof node !== 'object') return null;
  if (node.kind === type) return node;
  for (const child of node.children || []) {
    const hit = findStepByType(child, type);
    if (hit) return hit;
  }
  return null;
}

describe('parallel: cancel validation, IR, and BPMN body (#439 commit a)', () => {
  test('rejects non-boolean cancel values (string, number)', () => {
    for (const bad of ['"yes"', '1', 'null']) {
      const { res, out } = buildFlow({
        'fnet.yml': 'name: bad-cancel\nfeatures:\n  app: false\n',
        'src/index.yml': [
          'main:',
          '  steps:',
          '    - p:',
          `        cancel: ${bad}`,
          '        parallel:',
          '          - a:',
          '              return: 1',
          '',
        ].join('\n'),
      });
      expect(res.status).not.toBe(0);
      expect(out).toMatch(/invalid cancel value/i);
    }
  }, 60_000);

  test('cancel: false matches omitted in FlowProgramIR; cancel: true is emitted in IR and byte-identical BPMN body across Bun and Rust', () => {
    const baseFlow = (extra) => [
      'main:',
      '  steps:',
      '    - p:',
      '        strategy: race',
      ...extra,
      '        parallel:',
      '          - a:',
      '              return: 1',
      '          - b:',
      '              return: 2',
      '',
    ].join('\n');

    const omitted = buildFlow({
      'fnet.yml': 'name: par-omit\nfeatures:\n  runtime:\n    type: bun\n  app: false\n',
      'src/index.yml': baseFlow([]),
    });
    expect(omitted.res.status, omitted.out).toBe(0);

    const explicitFalse = buildFlow({
      'fnet.yml': 'name: par-false\nfeatures:\n  runtime:\n    type: bun\n  app: false\n',
      'src/index.yml': baseFlow(['        cancel: false']),
    });
    expect(explicitFalse.res.status, explicitFalse.out).toBe(0);

    const stripTypeIds = (nodes) => Object.fromEntries(
      Object.entries(nodes || {}).map(([k, v]) => {
        const { typeId, ...rest } = v;
        return [k, rest];
      })
    );
    const irOmit = JSON.parse(fs.readFileSync(path.join(omitted.dir, '.workspace', 'bun', 'flow.ir.json'), 'utf8'));
    const irFalse = JSON.parse(fs.readFileSync(path.join(explicitFalse.dir, '.workspace', 'bun', 'flow.ir.json'), 'utf8'));
    expect(irFalse.flows).toEqual(irOmit.flows);
    expect(stripTypeIds(irFalse.nodes)).toEqual(stripTypeIds(irOmit.nodes));
    const findPar = (ir) => Object.values(ir.nodes || {}).find((n) => n.kind === 'parallel')
      || ir.flows?.[0]?.steps?.find((s) => s.kind === 'parallel');
    const omittedPar = findPar(irOmit);
    const falsePar = findPar(irFalse);
    expect(omittedPar).toBeTruthy();
    expect(falsePar.payload).toEqual(omittedPar.payload);
    expect(Object.hasOwn(falsePar.payload || {}, 'cancel')).toBe(false);

    const bunTrue = buildFlow({
      'fnet.yml': 'name: par-true\nfeatures:\n  runtime:\n    type: bun\n  app: false\n',
      'src/index.yml': baseFlow(['        cancel: true']),
    });
    expect(bunTrue.res.status, bunTrue.out).toBe(0);

    const rustTrue = buildFlow({
      'fnet.yml': 'name: par-true\nfeatures:\n  runtime:\n    type: rust\n  app: false\n',
      'src/index.yml': baseFlow(['        cancel: true']),
    });
    expect(rustTrue.res.status, rustTrue.out).toBe(0);

    const bunIr = fs.readFileSync(path.join(bunTrue.dir, '.workspace', 'bun', 'flow.ir.json'), 'utf8');
    const rustIr = fs.readFileSync(path.join(rustTrue.dir, '.workspace', 'rust', 'flow.ir.json'), 'utf8');
    expect(JSON.parse(bunIr).flows).toEqual(JSON.parse(rustIr).flows);
    expect(stripTypeIds(JSON.parse(bunIr).nodes)).toEqual(stripTypeIds(JSON.parse(rustIr).nodes));
    expect(bunIr).toContain('"cancel": true');

    const bpmnPathOf = (dir, rt) => [
      path.join(dir, 'fnet', 'flows.bpmn'),
      path.join(dir, '.workspace', rt, 'flows.bpmn'),
    ].find((p) => fs.existsSync(p));
    const bunBpmn = fs.readFileSync(bpmnPathOf(bunTrue.dir, 'bun'), 'utf8');
    const rustBpmn = fs.readFileSync(bpmnPathOf(rustTrue.dir, 'rust'), 'utf8');
    expect(bunBpmn).toBe(rustBpmn);
    expect(bunBpmn).toContain('cancel: true');

    const falseBpmn = fs.readFileSync(bpmnPathOf(explicitFalse.dir, 'bun'), 'utf8');
    expect(falseBpmn).toContain('cancel: false');
  }, 60_000);

  test('warns when cancel: true is combined with strategy: allsettled', () => {
    const { res, out } = buildFlow({
      'fnet.yml': 'name: par-allsettled\nfeatures:\n  app: false\n',
      'src/index.yml': [
        'main:',
        '  steps:',
        '    - p:',
        '        strategy: allsettled',
        '        cancel: true',
        '        parallel:',
        '          - a:',
        '              return: 1',
        '          - b:',
        '              return: 2',
        '',
      ].join('\n'),
    });
    expect(res.status, out).toBe(0);
    expect(out).toMatch(/allsettled.*no effect/i);
  }, 60_000);

  test('rejects unknown strategy (e.g. allSettled, all-settled) when cancel: true is set', () => {
    for (const bad of ['allSettled', 'all-settled', 'bogus']) {
      const { res, out } = buildFlow({
        'fnet.yml': 'name: par-bad-strat\nfeatures:\n  app: false\n',
        'src/index.yml': [
          'main:',
          '  steps:',
          '    - p:',
          `        strategy: ${bad}`,
          '        cancel: true',
          '        parallel:',
          '          - a:',
          '              return: 1',
          '          - b:',
          '              return: 2',
          '',
        ].join('\n'),
      });
      expect(res.status, `${bad}: ${out}`).not.toBe(0);
      expect(out, bad).toContain('/main/p');
      expect(out, bad).toContain('all, race, any, or allsettled');
    }
  }, 60_000);
});

describe('parallel: cancel Bun runtime (#439 commit b)', () => {
  async function loadGeneratedEngine(files) {
    const { dir, res, out } = buildFlow(files, { args: ['build', '--mode', 'file'] });
    expect(res.status, out).toBe(0);
    const wsNodeModules = path.join(dir, '.workspace', 'bun', 'node_modules');
    if (!fs.existsSync(wsNodeModules)) {
      fs.symlinkSync(path.join(ROOT, 'node_modules'), wsNodeModules, 'junction');
    }
    const enginePath = path.join(dir, '.workspace', 'bun', 'src', 'default', 'index.js');
    const mod = await import(`${enginePath}?t=${Date.now()}-${Math.random()}`);
    return { dir, Engine: mod.default };
  }

  function isPidAlive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err?.code !== 'ESRCH';
    }
  }

  async function runFlowWithRunner(files, runnerScript, { extraSetup } = {}) {
    const { dir, res, out } = buildFlow(files, { args: ['build', '--mode', 'file'] });
    expect(res.status, out).toBe(0);
    if (extraSetup) extraSetup(dir);
    const runnerPath = path.join(dir, '.workspace', 'bun', '__run_439.mjs');
    fs.writeFileSync(runnerPath, runnerScript, 'utf8');
    const run = spawnSync(process.execPath, [runnerPath], {
      cwd: path.join(dir, '.workspace', 'bun'),
      encoding: 'utf8',
      timeout: 30_000,
    });
    const combined = `${run.stdout || ''}\n${run.stderr || ''}`;
    expect(run.status, combined).toBe(0);
    const lastLine = (run.stdout || '').trim().split('\n').pop();
    return { dir, data: JSON.parse(lastLine), stdout: run.stdout || '', stderr: run.stderr || '' };
  }

  test('strategy: race + cancel: true cancels slow sibling (ordered and unordered) and skips queued sibling start', async () => {
    for (const unordered of [false, true]) {
      const { data } = await runFlowWithRunner(
        {
          'fnet.yml': 'name: race-cancel\nfeatures:\n  runtime:\n    type: bun\n  app: false\n',
          'src/index.yml': [
            'main:',
            '  steps:',
            '    - p:',
            `        unordered: ${unordered}`,
            '        strategy: race',
            '        cancel: true',
            '        result: winners',
            '        parallel:',
            '          - fast:',
            '              steps:',
            '                - w:',
            '                    return: "fast"',
            '          - slow:',
            '              steps:',
            '                - s1:',
            '                    sleep: 10000',
            '                    assign:',
            '                      - slowBefore: true',
            '                - s2:',
            '                    assign:',
            '                      - slowAfterSleep: true',
            '                    return: "slow"',
            '    - done:',
            '        return: { winners: v::winners, slowAfterSleep: v::slowAfterSleep ?? null }',
            '',
          ].join('\n'),
        },
        [
          "import Engine from './src/default/index.js';",
          'const t0 = Date.now();',
          'const result = await new Engine().run({});',
          'console.log(JSON.stringify({ result, ms: Date.now() - t0 }));',
        ].join('\n')
      );
      expect(data.result.winners).toEqual([{ type: 'return', value: 'fast' }]);
      expect(data.result.slowAfterSleep).toBeNull();
      expect(data.ms).toBeLessThan(2_000);
    }

    // Ordered synchronous winner: queued sibling must never even start its first step.
    const { data: ordered } = await runFlowWithRunner(
      {
        'fnet.yml': 'name: race-queued\nfeatures:\n  runtime:\n    type: bun\n  app: false\n',
        'src/index.yml': [
          'main:',
          '  steps:',
          '    - p:',
          '        strategy: race',
          '        cancel: true',
          '        result: winners',
          '        parallel:',
          '          - a:',
          '              return: "a"',
          '          - b:',
          '              steps:',
          '                - b1:',
          '                    assign:',
          '                      - queuedRan: true',
          '                    return: "b"',
          '    - done:',
          '        return: { winners: v::winners, queuedRan: v::queuedRan ?? null }',
          '',
        ].join('\n'),
      },
      [
        "import Engine from './src/default/index.js';",
        'const result = await new Engine().run({});',
        'console.log(JSON.stringify({ result }));',
      ].join('\n')
    );
    expect(ordered.result.winners).toEqual([{ type: 'return', value: 'a' }]);
    expect(ordered.result.queuedRan).toBeNull();
  }, 60_000);

  test('strategy: all + cancel: true fails fast with original error and cancels slow sibling', async () => {
    const { data } = await runFlowWithRunner(
      {
        'fnet.yml': 'name: all-cancel\nfeatures:\n  runtime:\n    type: bun\n  app: false\n',
        'src/index.yml': [
          'main:',
          '  steps:',
          '    - t:',
          '        try:',
          '          unordered: true',
          '          strategy: all',
          '          cancel: true',
          '          parallel:',
          '            - bad:',
          '                raise: "boom"',
          '            - slow:',
          '                steps:',
          '                  - s1:',
          '                      sleep: 10000',
          '                      assign:',
          '                        - slowBefore: true',
          '                  - s2:',
          '                      assign:',
          '                        - slowAfterSleep: true',
          '        except:',
          '          return: { message: e::error?.message ?? String(error), code: e::error?.code ?? null, slowAfterSleep: v::slowAfterSleep ?? null }',
          '',
        ].join('\n'),
      },
      [
        "import Engine from './src/default/index.js';",
        'const t0 = Date.now();',
        'const result = await new Engine().run({});',
        'console.log(JSON.stringify({ result, ms: Date.now() - t0 }));',
      ].join('\n')
    );
    expect(data.result.message).toContain('boom');
    expect(data.result.code).not.toBe('RUN_STOPPED');
    expect(data.result.slowAfterSleep).toBeNull();
    expect(data.ms).toBeLessThan(2_000);
  }, 60_000);

  test('strategy: any + cancel: true ignores failing branch and cancels slow sibling on first success', async () => {
    const { data } = await runFlowWithRunner(
      {
        'fnet.yml': 'name: any-cancel\nfeatures:\n  runtime:\n    type: bun\n  app: false\n',
        'src/index.yml': [
          'main:',
          '  steps:',
          '    - p:',
          '        unordered: true',
          '        strategy: any',
          '        cancel: true',
          '        result: winners',
          '        parallel:',
          '          - fail:',
          '              raise: "nope"',
          '          - ok:',
          '              return: "ok"',
          '          - slow:',
          '              steps:',
          '                - s1:',
          '                    sleep: 10000',
          '                    assign:',
          '                      - slowBefore: true',
          '                - s2:',
          '                    assign:',
          '                      - slowAfterSleep: true',
          '    - done:',
          '        return: { winners: v::winners, slowAfterSleep: v::slowAfterSleep ?? null }',
          '',
        ].join('\n'),
      },
      [
        "import Engine from './src/default/index.js';",
        'const t0 = Date.now();',
        'const result = await new Engine().run({});',
        'console.log(JSON.stringify({ result, ms: Date.now() - t0 }));',
      ].join('\n')
    );
    expect(data.result.winners).toEqual([{ type: 'return', value: 'ok' }]);
    expect(data.result.slowAfterSleep).toBeNull();
    expect(data.ms).toBeLessThan(2_000);
  }, 60_000);

  test('strategy: allsettled + cancel: true does not cancel siblings and returns null for failures', async () => {
    const { data } = await runFlowWithRunner(
      {
        'fnet.yml': 'name: allsettled-cancel\nfeatures:\n  runtime:\n    type: bun\n  app: false\n',
        'src/index.yml': [
          'main:',
          '  steps:',
          '    - p:',
          '        unordered: true',
          '        strategy: allsettled',
          '        cancel: true',
          '        result: res',
          '        parallel:',
          '          - ok:',
          '              steps:',
          '                - r:',
          '                    sleep: 30',
          '                    return: "done"',
          '          - bad:',
          '              raise: "fail"',
          '    - done:',
          '        return: v::res',
          '',
        ].join('\n'),
      },
      [
        "import Engine from './src/default/index.js';",
        'const result = await new Engine().run({});',
        'console.log(JSON.stringify({ result }));',
      ].join('\n')
    );
    expect(data.result).toEqual([{ type: 'return', value: 'done' }, null]);
  }, 60_000);

  test('omitted cancel and cancel: false preserve existing race behavior (sibling still finishes)', async () => {
    for (const extra of [[], ['        cancel: false']]) {
      const { data } = await runFlowWithRunner(
        {
          'fnet.yml': 'name: race-nocancel\nfeatures:\n  runtime:\n    type: bun\n  app: false\n',
          'src/index.yml': [
            'main:',
            '  steps:',
            '    - p:',
            '        unordered: true',
            '        strategy: race',
            ...extra,
            '        result: winners',
            '        parallel:',
            '          - fast:',
            '              return: "fast"',
            '          - slow:',
            '              steps:',
            '                - s2:',
            '                    sleep: 40',
            '                    assign:',
            '                      - siblingFinished: true',
            '    - done:',
            '        sleep: 120',
            '        return: { winners: v::winners, siblingFinished: v::siblingFinished ?? null }',
            '',
          ].join('\n'),
        },
        [
          "import Engine from './src/default/index.js';",
          'const result = await new Engine().run({});',
          'console.log(JSON.stringify({ result }));',
        ].join('\n')
      );
      expect(data.result.winners).toEqual([{ type: 'return', value: 'fast' }]);
      expect(data.result.siblingFinished).toBe(true);
    }
  }, 60_000);

  test('http: aborts in-flight request on parallel cancel while preserving timeout error text', async () => {
    let sawAbort = false;
    let resolveAbort;
    let resolveArrived;
    const abortedPromise = new Promise((resolve) => { resolveAbort = resolve; });
    globalThis.__http439Wait = new Promise((resolve) => { resolveArrived = resolve; });
    globalThis.__http439Arrived = () => resolveArrived();
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        req.signal.addEventListener('abort', () => {
          sawAbort = true;
          resolveAbort();
        }, { once: true });
        globalThis.__http439Arrived?.();
        await new Promise(() => {});
      },
    });
    try {
      const { Engine } = await loadGeneratedEngine({
        'fnet.yml': 'name: http-cancel\nfeatures:\n  runtime:\n    type: bun\n  app: false\n',
        'src/wait-req.js': 'export default async function() { await globalThis.__http439Wait; return "won"; }\n',
        'src/index.yml': [
          'main:',
          '  params:',
          '    - mode',
          '    - url',
          '  steps:',
          '    - sw:',
          '        switch:',
          '          - condition: "e::v.mode === \'race\'"',
          '            steps:',
          '              - p:',
          '                  unordered: true',
          '                  strategy: race',
          '                  cancel: true',
          '                  result: winners',
          '                  parallel:',
          '                    - fast:',
          '                        call: src:wait-req',
          '                        return: "won"',
          '                    - slow:',
          '                        http:',
          '                          url: v::url',
          '                          timeout: 10000',
          '              - d:',
          '                  return: v::winners',
          '          - condition: "e::v.mode === \'timeout\'"',
          '            http:',
          '              url: v::url',
          '              timeout: 80',
          '',
        ].join('\n'),
      });
      const url = `http://127.0.0.1:${server.port}/slow`;
      const t0 = Date.now();
      const raceRes = await new Engine().run({ mode: 'race', url });
      expect(raceRes).toEqual([{ type: 'return', value: 'won' }]);
      expect(Date.now() - t0).toBeLessThan(2_000);
      await Promise.race([
        abortedPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('server did not observe abort')), 2_000)),
      ]);
      expect(sawAbort).toBe(true);

      let timeoutErr = null;
      try {
        await new Engine().run({ mode: 'timeout', url });
      } catch (err) {
        timeoutErr = err;
      }
      expect(timeoutErr).not.toBeNull();
      expect(timeoutErr.message).toMatch(/HTTP request timeout after 80ms:/);
      expect(timeoutErr.code).not.toBe('RUN_STOPPED');
    } finally {
      delete globalThis.__http439Wait;
      delete globalThis.__http439Arrived;
      server.stop(true);
    }
  }, 60_000);

  test('shell: teardown is awaited before parallel: resolves so losing child PID is dead', async () => {
    const tmp = makeTempDir('fnet-439-shell-');
    const pidFile = path.join(tmp, 'child.pid');
    const readyFile = path.join(tmp, 'child.ready');
    const childScript = path.join(tmp, 'sleeper.js');
    fs.writeFileSync(
      childScript,
      [
        "import fs from 'node:fs';",
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        `fs.writeFileSync(${JSON.stringify(readyFile)}, 'ready');`,
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8'
    );

    const { dir, res, out } = buildFlow(
      {
        'fnet.yml': 'name: shell-cancel\nfeatures:\n  runtime:\n    type: bun\n  app: false\n',
        'src/index.yml': [
          'main:',
          '  steps:',
          '    - p:',
          '        unordered: true',
          '        strategy: race',
          '        cancel: true',
          '        result: winners',
          '        parallel:',
          '          - waitReady:',
          '              call: src:wait-ready',
          '              return: "won"',
          '          - shellBranch:',
          '              shell:',
          '                commands:',
          `                  - "${process.execPath} ${childScript}"`,
          '    - d:',
          '        return: v::winners',
          '',
        ].join('\n'),
        'src/wait-ready.js': [
          "import fs from 'node:fs';",
          'export default async function() {',
          `  const deadline = Date.now() + 5000;`,
          `  while (!fs.existsSync(${JSON.stringify(readyFile)})) {`,
          '    if (Date.now() > deadline) throw new Error("child did not start");',
          '    await new Promise((r) => setTimeout(r, 15));',
          '  }',
          '  return "ready";',
          '}',
          '',
        ].join('\n'),
      },
      { args: ['build', '--mode', 'file'] }
    );
    expect(res.status, out).toBe(0);
    const wsNodeModules = path.join(dir, '.workspace', 'bun', 'node_modules');
    fs.symlinkSync(path.join(ROOT, 'node_modules'), wsNodeModules, 'junction');
    const runnerPath = path.join(dir, '.workspace', 'bun', '__shell_439.mjs');
    fs.writeFileSync(
      runnerPath,
      [
        "import Engine from './src/default/index.js';",
        'const result = await new Engine().run({});',
        'console.log(JSON.stringify({ result }));',
      ].join('\n'),
      'utf8'
    );
    const run = spawnSync(process.execPath, [runnerPath], {
      cwd: path.join(dir, '.workspace', 'bun'),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
    expect(JSON.parse(run.stdout.trim().split('\n').pop()).result).toEqual([{ type: 'return', value: 'won' }]);
    expect(fs.existsSync(pidFile)).toBe(true);
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    if (isPidAlive(pid)) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
      throw new Error(`Expected shell child PID ${pid} to be dead when parallel: resolved`);
    }
  }, 60_000);

  test('async JS call: uses raceSignal (unlistening call does not hang), try/except rethrows RUN_STOPPED, wait: cancels, nested parallel & outer signal propagate', async () => {
    const { data } = await runFlowWithRunner(
      {
        'fnet.yml': 'name: misc-cancel\nfeatures:\n  runtime:\n    type: bun\n  app: false\n',
        'src/hang.js': 'export default async function() { return new Promise(() => {}); }\n',
        'src/index.yml': [
          'main:',
          '  steps:',
          '    - p:',
          '        unordered: true',
          '        strategy: race',
          '        cancel: true',
          '        result: winners',
          '        parallel:',
          '          - fast:',
          '              steps:',
          '                - f2:',
          '                    sleep: 40',
          '                    return: "ok"',
          '          - hangFn:',
          '              call: src:hang',
          '          - trySleep:',
          '              try:',
          '                sleep: 10000',
          '                assign:',
          '                  - tryBefore: true',
          '              except:',
          '                assign:',
          '                  - exceptRan: true',
          '          - waiter:',
          '              steps:',
          '                - w1:',
          '                    wait: never_fired',
          '                    assign:',
          '                      - waitBefore: true',
          '                - w2:',
          '                    assign:',
          '                      - waitRan: true',
          '          - innerPar:',
          '              parallel:',
          '                - ip1:',
          '                    sleep: 10000',
          '                    assign:',
          '                      - ip1Before: true',
          '                - ip2:',
          '                    steps:',
          '                      - ip2s:',
          '                          sleep: 10000',
          '                          assign:',
          '                            - ip2Before: true',
          '                      - ip2a:',
          '                          assign:',
          '                            - innerRan: true',
          '    - done:',
          '        return: { winners: v::winners, exceptRan: v::exceptRan ?? null, waitRan: v::waitRan ?? null, innerRan: v::innerRan ?? null }',
          '',
        ].join('\n'),
      },
      [
        "import Engine from './src/default/index.js';",
        'const t0 = Date.now();',
        'const result = await new Engine().run({});',
        'console.log(JSON.stringify({ result, ms: Date.now() - t0 }));',
      ].join('\n')
    );
    expect(data.result).toEqual({ winners: [{ type: 'return', value: 'ok' }], exceptRan: null, waitRan: null, innerRan: null });
    expect(data.ms).toBeLessThan(2_000);

    // Outer engine.signal cancels parallel: cancel: true and rejects with RUN_STOPPED.
    const { data: outer } = await runFlowWithRunner(
      {
        'fnet.yml': 'name: outer-signal\nfeatures:\n  runtime:\n    type: bun\n  app: false\n',
        'src/index.yml': [
          'main:',
          '  steps:',
          '    - p:',
          '        unordered: true',
          '        strategy: all',
          '        cancel: true',
          '        parallel:',
          '          - a:',
          '              sleep: 10000',
          '              assign:',
          '                - aBefore: true',
          '          - b:',
          '              sleep: 10000',
          '              assign:',
          '                - bBefore: true',
          '',
        ].join('\n'),
      },
      [
        "import Engine from './src/default/index.js';",
        'const ac = new AbortController();',
        'setTimeout(() => ac.abort(), 30);',
        'let code = null;',
        'const t0 = Date.now();',
        'try { await new Engine({ signal: ac.signal }).run({}); } catch (e) { code = e?.code ?? null; }',
        'console.log(JSON.stringify({ code, ms: Date.now() - t0 }));',
      ].join('\n')
    );
    expect(outer.code).toBe('RUN_STOPPED');
    expect(outer.ms).toBeLessThan(2_000);
  }, 60_000);

  test('prompt: enforces @fnet/prompt ^0.2.19 floor, cancels engine.ask, and waits for terminal prompt cleanup', async () => {
    const cancelBuild = buildFlow(
      {
        'fnet.yml': 'name: prompt-cancel\nfeatures:\n  runtime:\n    type: bun\n  app: false\n',
        'src/index.yml': [
          'main:',
          '  steps:',
          '    - p:',
          '        unordered: true',
          '        strategy: race',
          '        cancel: true',
          '        result: winners',
          '        parallel:',
          '          - fast:',
          '              steps:',
          '                - r:',
          '                    sleep: 30',
          '                    return: "won"',
          '          - ask:',
          '              prompt:',
          '                type: input',
          '                name: who',
          '                message: "Who?"',
          '              result: ans',
          '    - done:',
          '        return: v::winners',
          '',
        ].join('\n'),
      },
      { args: ['build', '--mode', 'file'] }
    );
    expect(cancelBuild.res.status, cancelBuild.out).toBe(0);
    const pkgCancel = JSON.parse(fs.readFileSync(path.join(cancelBuild.dir, '.workspace', 'bun', 'package.json'), 'utf8'));
    expect(pkgCancel.dependencies['@fnet/prompt']).toBe('^0.2.19');

    const nonCancelBuild = buildFlow(
      {
        'fnet.yml': 'name: prompt-nocancel\nfeatures:\n  runtime:\n    type: bun\n  app: false\n',
        'src/index.yml': [
          'main:',
          '  steps:',
          '    - ask:',
          '        prompt:',
          '          type: input',
          '          name: who',
          '          message: "Who?"',
          '        result: ans',
          '',
        ].join('\n'),
      },
      { args: ['build', '--mode', 'file'] }
    );
    expect(nonCancelBuild.res.status, nonCancelBuild.out).toBe(0);
    const pkgNoCancel = JSON.parse(fs.readFileSync(path.join(nonCancelBuild.dir, '.workspace', 'bun', 'package.json'), 'utf8'));
    expect(pkgNoCancel.dependencies['@fnet/prompt']).not.toBe('^0.2.19');

    // engine.ask returning a never-resolving promise cancels cleanly on loss.
    const askRunner = path.join(cancelBuild.dir, '.workspace', 'bun', '__ask_439.mjs');
    fs.writeFileSync(
      askRunner,
      [
        "import Engine from './src/default/index.js';",
        'const t0 = Date.now();',
        'const result = await new Engine({ ask: () => new Promise(() => {}) }).run({});',
        'console.log(JSON.stringify({ result, ms: Date.now() - t0 }));',
      ].join('\n'),
      'utf8'
    );
    const askRun = spawnSync(process.execPath, [askRunner], {
      cwd: path.join(cancelBuild.dir, '.workspace', 'bun'),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(askRun.status, `${askRun.stdout}\n${askRun.stderr}`).toBe(0);
    const askData = JSON.parse(askRun.stdout.trim().split('\n').pop());
    expect(askData.result).toEqual([{ type: 'return', value: 'won' }]);
    expect(askData.ms).toBeLessThan(2_000);

    // Terminal @fnet/prompt shim: verifies { signal } is passed AND parallel waits for cleanup before resolving.
    const wsNm = path.join(cancelBuild.dir, '.workspace', 'bun', 'node_modules');
    fs.mkdirSync(wsNm, { recursive: true });
    for (const entry of fs.readdirSync(path.join(ROOT, 'node_modules'))) {
      if (entry === '@fnet') {
        fs.mkdirSync(path.join(wsNm, '@fnet'), { recursive: true });
        for (const sub of fs.readdirSync(path.join(ROOT, 'node_modules', '@fnet'))) {
          if (sub === 'prompt') continue;
          fs.symlinkSync(path.join(ROOT, 'node_modules', '@fnet', sub), path.join(wsNm, '@fnet', sub), 'junction');
        }
        continue;
      }
      fs.symlinkSync(path.join(ROOT, 'node_modules', entry), path.join(wsNm, entry), 'junction');
    }
    const shimDir = path.join(wsNm, '@fnet', 'prompt');
    fs.mkdirSync(shimDir, { recursive: true });
    fs.writeFileSync(path.join(shimDir, 'package.json'), JSON.stringify({ name: '@fnet/prompt', version: '0.2.19', type: 'module', main: 'index.js' }), 'utf8');
    fs.writeFileSync(
      path.join(shimDir, 'index.js'),
      [
        'export default async function(_args, options = {}) {',
        '  globalThis.__promptSawSignal = Boolean(options?.signal);',
        '  await new Promise((resolve) => {',
        '    if (options?.signal?.aborted) return resolve();',
        "    options?.signal?.addEventListener('abort', resolve, { once: true });",
        '  });',
        '  await new Promise((resolve) => setTimeout(resolve, 60));',
        '  globalThis.__promptCleanedUp = true;',
        "  throw Object.assign(new Error('The run was stopped.'), { code: 'RUN_STOPPED' });",
        '}',
        '',
      ].join('\n'),
      'utf8'
    );
    const termRunner = path.join(cancelBuild.dir, '.workspace', 'bun', '__term_439.mjs');
    fs.writeFileSync(
      termRunner,
      [
        "import Engine from './src/default/index.js';",
        'const result = await new Engine().run({});',
        'console.log(JSON.stringify({ result, sawSignal: Boolean(globalThis.__promptSawSignal), cleanedUp: Boolean(globalThis.__promptCleanedUp) }));',
      ].join('\n'),
      'utf8'
    );
    const termRun = spawnSync(process.execPath, [termRunner], {
      cwd: path.join(cancelBuild.dir, '.workspace', 'bun'),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(termRun.status, `${termRun.stdout}\n${termRun.stderr}`).toBe(0);
    const termData = JSON.parse(termRun.stdout.trim().split('\n').pop());
    expect(termData).toEqual({ result: [{ type: 'return', value: 'won' }], sawSignal: true, cleanedUp: true });
  }, 60_000);

  test('form: stays dead after loss (back: false and back: true), m:: swallows RUN_STOPPED, and withScreen/withSignal compose in both orders', async () => {
    for (const backEnabled of [false, true]) {
      const { data } = await runFlowWithRunner(
        {
          'fnet.yml': `name: form-cancel-${backEnabled}\nfeatures:\n  runtime:\n    type: bun\n  app: true\n  form: true\n`,
          'src/myform.js': 'export default function MyForm() { return null; }\n',
          'src/index.yml': [
            'main:',
            ...(backEnabled ? ['  features:', '    back: true'] : []),
            '  steps:',
            '    - p:',
            '        unordered: true',
            '        strategy: race',
            '        cancel: true',
            '        result: winners',
            '        parallel:',
            '          - fast:',
            '              steps:',
            '                - r:',
            '                    sleep: 40',
            '                    return: "won"',
            '          - ui:',
            '              steps:',
            '                - f1:',
            '                    form: src:myform',
            '                    result: formRes',
            '                    props:',
            '                      ping: m::ping',
            '                    modules:',
            '                      - ping:',
            '                          steps:',
            '                            - pa:',
            '                                sleep: 1000',
            '                                assign:',
            '                                  - moduleRan: true',
            '                - f2:',
            '                    assign:',
            '                      - formAfterLoss: true',
            '    - done:',
            '        return: { winners: v::winners, formAfterLoss: v::formAfterLoss ?? null, moduleRan: v::moduleRan ?? null, formRes: v::formRes ?? null }',
            '',
          ].join('\n'),
        },
        [
          "import Engine from './src/default/index.js';",
          'let captured = null;',
          'const mockApp = {',
          '  async init() {},',
          '  async destroy() {},',
          '  async setActiveForm(ctx) { captured = ctx; },',
          '};',
          'const otherApp = { async init() {}, async destroy() {}, async setActiveForm() {} };',
          'const ac = new AbortController();',
          'const engine = new Engine({ app: mockApp });',
          'const v1 = engine.withScreen(otherApp).withSignal(ac.signal);',
          'const v2 = engine.withSignal(ac.signal).withScreen(otherApp);',
          'const composeOk = v1.app === otherApp && v1.signal === ac.signal && v2.app === otherApp && v2.signal === ac.signal;',
          'const result = await engine.run({});',
          'const hadForm = Boolean(captured?.props);',
          'let threw = null;',
          'try {',
          '  captured?.props?.actionAnswer?.("late");',
          '  captured?.props?.actionClick?.();',
          '  captured?.props?.actionBack?.("late");',
          '  await captured?.props?.ping?.();',
          '} catch (e) { threw = e?.message || String(e); }',
          'console.log(JSON.stringify({ composeOk, hadForm, threw, result }));',
        ].join('\n')
      );
      expect(data.composeOk).toBe(true);
      expect(data.hadForm).toBe(true);
      expect(data.threw).toBeNull();
      expect(data.result).toEqual({
        winners: [{ type: 'return', value: 'won' }],
        formAfterLoss: null,
        moduleRan: null,
        formRes: null,
      });
    }
  }, 60_000);

  test('item 1: deciding branch keeps hearing later outer engine.signal stop', async () => {
    const tmp = makeTempDir('fnet-439-item1-');
    const logFile = path.join(tmp, 'item1.log');
    const readyFile = path.join(tmp, 'left.ready');
    const trapScript = path.join(tmp, 'left.sh');
    fs.writeFileSync(
      trapScript,
      [
        '#!/bin/sh',
        `trap 'echo told-left >> "${logFile}"; sleep 0.1; echo ended-left >> "${logFile}"; exit 0' TERM`,
        `echo ready > "${readyFile}"`,
        'while true; do sleep 0.05; done',
        '',
      ].join('\n'),
      { mode: 0o755 }
    );
    const { dir, res, out } = buildFlow(
      {
        'fnet.yml': 'name: item1-cancel\nfeatures:\n  runtime:\n    type: bun\n  app: false\n',
        'src/wait-ready.js': [
          "import fs from 'node:fs';",
          'export default async function() {',
          '  const deadline = Date.now() + 5000;',
          `  while (!fs.existsSync(${JSON.stringify(readyFile)})) {`,
          '    if (Date.now() > deadline) throw new Error("left did not start");',
          '    await new Promise((r) => setTimeout(r, 15));',
          '  }',
          '  return "ok";',
          '}',
          '',
        ].join('\n'),
        'src/index.yml': [
          'main:',
          '  steps:',
          '    - outer:',
          '        strategy: race',
          '        cancel: true',
          '        parallel:',
          '          - winner:',
          '              steps:',
          '                - inner:',
          '                    unordered: true',
          '                    strategy: race',
          '                    parallel:',
          '                      - fast:',
          '                          call: src:wait-ready',
          '                          return: "inner-win"',
          '                      - left:',
          '                          shell:',
          '                            commands:',
          `                              - "${trapScript}"`,
          '                - wdone:',
          '                    return: "winner"',
          '          - slow:',
          '              sleep: 10000',
          '              assign:',
          '                - late: true',
          '    - after:',
          '        sleep: 1500',
          '        return: "done"',
          '',
        ].join('\n'),
      },
      { args: ['build', '--mode', 'file'] }
    );
    expect(res.status, out).toBe(0);
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, '.workspace', 'bun', 'node_modules'), 'junction');
    const runnerPath = path.join(dir, '.workspace', 'bun', '__item1.mjs');
    fs.writeFileSync(
      runnerPath,
      [
        "import fs from 'node:fs';",
        "import Engine from './src/default/index.js';",
        'const ac = new AbortController();',
        'setTimeout(() => ac.abort(), 350);',
        'await new Engine({ signal: ac.signal }).run({}).catch(() => {});',
        'await new Promise((r) => setTimeout(r, 400));',
        `const log = fs.existsSync(${JSON.stringify(logFile)}) ? fs.readFileSync(${JSON.stringify(logFile)}, 'utf8') : '';`,
        'console.log(JSON.stringify({ log }));',
        'process.exit(0);',
      ].join('\n'),
      'utf8'
    );
    const run = spawnSync(process.execPath, [runnerPath], {
      cwd: path.join(dir, '.workspace', 'bun'),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
    const data = JSON.parse(run.stdout.trim().split('\n').pop());
    expect(data.log).toContain('told-left');
  }, 60_000);

  test('item 2: cancelled branch holding plain parallel: waits for all its branches before after runs', async () => {
    const tmp = makeTempDir('fnet-439-item2-');
    const logFile = path.join(tmp, 'item2.log');
    const quickReady = path.join(tmp, 'quick.ready');
    const slowReady = path.join(tmp, 'slow.ready');
    const makeTrap = (name, ready, delay) => {
      const p = path.join(tmp, `${name}.sh`);
      fs.writeFileSync(
        p,
        [
          '#!/bin/sh',
          `trap 'echo told-${name} >> "${logFile}"; sleep ${delay}; echo ended-${name} >> "${logFile}"; exit 0' TERM`,
          `echo ready > "${ready}"`,
          'while true; do sleep 0.05; done',
          '',
        ].join('\n'),
        { mode: 0o755 }
      );
      return p;
    };
    const quickSh = makeTrap('quick', quickReady, '0');
    const slowSh = makeTrap('slow', slowReady, '0.4');
    const { dir, res, out } = buildFlow(
      {
        'fnet.yml': 'name: item2-cancel\nfeatures:\n  runtime:\n    type: bun\n  app: false\n',
        'src/wait-both.js': [
          "import fs from 'node:fs';",
          'export default async function() {',
          '  const deadline = Date.now() + 5000;',
          `  while (!fs.existsSync(${JSON.stringify(quickReady)}) || !fs.existsSync(${JSON.stringify(slowReady)})) {`,
          '    if (Date.now() > deadline) throw new Error("children did not start");',
          '    await new Promise((r) => setTimeout(r, 15));',
          '  }',
          '  return "ok";',
          '}',
          '',
        ].join('\n'),
        'src/log-after.js': [
          "import fs from 'node:fs';",
          `export default function() { fs.appendFileSync(${JSON.stringify(logFile)}, 'after\\n'); return 'after'; }`,
          '',
        ].join('\n'),
        'src/index.yml': [
          'main:',
          '  steps:',
          '    - outer:',
          '        unordered: true',
          '        strategy: race',
          '        cancel: true',
          '        parallel:',
          '          - winner:',
          '              call: src:wait-both',
          '              return: "winner"',
          '          - loser:',
          '              parallel:',
          '                - q:',
          '                    shell:',
          '                      commands:',
          `                        - "${quickSh}"`,
          '                - s:',
          '                    shell:',
          '                      commands:',
          `                        - "${slowSh}"`,
          '    - after:',
          '        call: src:log-after',
          '        return: "done"',
          '',
        ].join('\n'),
      },
      { args: ['build', '--mode', 'file'] }
    );
    expect(res.status, out).toBe(0);
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, '.workspace', 'bun', 'node_modules'), 'junction');
    const runnerPath = path.join(dir, '.workspace', 'bun', '__item2.mjs');
    fs.writeFileSync(
      runnerPath,
      [
        "import fs from 'node:fs';",
        "import Engine from './src/default/index.js';",
        'await new Engine().run({});',
        `const log = fs.existsSync(${JSON.stringify(logFile)}) ? fs.readFileSync(${JSON.stringify(logFile)}, 'utf8') : '';`,
        'console.log(JSON.stringify({ log }));',
      ].join('\n'),
      'utf8'
    );
    const run = spawnSync(process.execPath, [runnerPath], {
      cwd: path.join(dir, '.workspace', 'bun'),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
    const { log } = JSON.parse(run.stdout.trim().split('\n').pop());
    const idxEnded = log.indexOf('ended-slow');
    const idxAfter = log.indexOf('after');
    expect(idxEnded, log).toBeGreaterThanOrEqual(0);
    expect(idxAfter, log).toBeGreaterThanOrEqual(0);
    expect(idxEnded, log).toBeLessThan(idxAfter);
  }, 60_000);

  test('item 3: already-ended branch leftover program still gets aborted when another branch wins any:', async () => {
    const tmp = makeTempDir('fnet-439-item3-');
    const logFile = path.join(tmp, 'item3.log');
    const readyFile = path.join(tmp, 'lost.ready');
    const trapScript = path.join(tmp, 'lost.sh');
    fs.writeFileSync(
      trapScript,
      [
        '#!/bin/sh',
        `trap 'echo told-lost >> "${logFile}"; sleep 0.05; echo ended-lost >> "${logFile}"; exit 0' TERM`,
        `echo ready > "${readyFile}"`,
        'while true; do sleep 0.05; done',
        '',
      ].join('\n'),
      { mode: 0o755 }
    );
    const { dir, res, out } = buildFlow(
      {
        'fnet.yml': 'name: item3-cancel\nfeatures:\n  runtime:\n    type: bun\n  app: false\n',
        'src/wait-ready.js': [
          "import fs from 'node:fs';",
          'export default async function() {',
          '  const deadline = Date.now() + 5000;',
          `  while (!fs.existsSync(${JSON.stringify(readyFile)})) {`,
          '    if (Date.now() > deadline) throw new Error("lost did not start");',
          '    await new Promise((r) => setTimeout(r, 15));',
          '  }',
          '  return "ok";',
          '}',
          '',
        ].join('\n'),
        'src/index.yml': [
          'main:',
          '  steps:',
          '    - outer:',
          '        unordered: true',
          '        strategy: any',
          '        cancel: true',
          '        parallel:',
          '          - b0:',
          '              steps:',
          '                - inner:',
          '                    unordered: true',
          '                    strategy: race',
          '                    parallel:',
          '                      - iw:',
          '                          call: src:wait-ready',
          '                          return: "inner-win"',
          '                      - lost:',
          '                          shell:',
          '                            commands:',
          `                              - "${trapScript}"`,
          '                - fail:',
          '                    raise: "boom"',
          // b1 may only win after `lost` runs, or a slow start ends it before its trap is set.
          '          - b1:',
          '              steps:',
          '                - started:',
          '                    call: src:wait-ready',
          '                - later:',
          '                    sleep: 250',
          '                    return: "winner"',
          '    - after:',
          '        sleep: 300',
          '        return: "done"',
          '',
        ].join('\n'),
      },
      { args: ['build', '--mode', 'file'] }
    );
    expect(res.status, out).toBe(0);
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, '.workspace', 'bun', 'node_modules'), 'junction');
    const runnerPath = path.join(dir, '.workspace', 'bun', '__item3.mjs');
    fs.writeFileSync(
      runnerPath,
      [
        "import fs from 'node:fs';",
        "import Engine from './src/default/index.js';",
        'await new Engine().run({});',
        `const read = () => (fs.existsSync(${JSON.stringify(logFile)}) ? fs.readFileSync(${JSON.stringify(logFile)}, 'utf8') : '');`,
        "for (const end = Date.now() + 5000; !read().includes('told-lost') && Date.now() < end; ) await new Promise((r) => setTimeout(r, 25));",
        'const log = read();',
        'console.log(JSON.stringify({ log }));',
        'process.exit(0);',
      ].join('\n'),
      'utf8'
    );
    const run = spawnSync(process.execPath, [runnerPath], {
      cwd: path.join(dir, '.workspace', 'bun'),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
    const { log } = JSON.parse(run.stdout.trim().split('\n').pop());
    expect(log).toContain('told-lost');
  }, 60_000);

  test('item 4: unordered parallel without cancel preserves exact microtask order of main', async () => {
    const { data } = await runFlowWithRunner(
      {
        'fnet.yml': 'name: item4-unord\nfeatures:\n  runtime:\n    type: bun\n  app: false\n',
        'src/index.yml': [
          'main:',
          '  steps:',
          '    - p:',
          '        unordered: true',
          '        strategy: any',
          '        parallel:',
          '          - b0:',
          '              steps:',
          '                - s1:',
          '                    assign:',
          '                      - _t: 1',
          '                    print: "b0:1"',
          '                - loop:',
          '                    for:',
          '                      as: i',
          '                      in: [1, 2]',
          '                      steps:',
          '                        - a:',
          '                            assign:',
          '                              - _t: 1',
          '                            print: "b0:a"',
          '                        - b:',
          '                            assign:',
          '                              - _t: 1',
          '                            print: "b0:b"',
          '                - s3:',
          '                    return: "x"',
          '          - b1:',
          '              assign:',
          '                - _t: 1',
          '              print: "b1:1"',
          '    - after:',
          '        assign:',
          '          - _t: 1',
          '        print: "after"',
          '',
        ].join('\n'),
      },
      [
        "import Engine from './src/default/index.js';",
        'const lines = [];',
        'console.log = (...a) => lines.push(a.join(" "));',
        'await new Engine().run({});',
        'process.stdout.write(JSON.stringify({ result: lines }) + "\\n");',
      ].join('\n')
    );
    // Exact order verified on main (a0bb8cd1); fails on 431988d9 due to extra async wrapper.
    expect(data.result).toEqual(['b0:1', 'b1:1', 'b0:a', 'b0:b', 'after', 'b0:a', 'b0:b']);
  }, 60_000);

  test('item 5: try/except still catches external RUN_STOPPED error when engine.signal is not aborted', async () => {
    const { data } = await runFlowWithRunner(
      {
        'fnet.yml': 'name: item5-tryexcept\nfeatures:\n  runtime:\n    type: bun\n  app: false\n',
        'src/throw-stopped.js': [
          'export default function() {',
          "  throw Object.assign(new Error('external stop'), { code: 'RUN_STOPPED' });",
          '}',
          '',
        ].join('\n'),
        'src/index.yml': [
          'main:',
          '  steps:',
          '    - gate:',
          '        strategy: race',
          '        cancel: true',
          '        parallel:',
          '          - g0:',
          '              return: "ok"',
          '    - t:',
          '        try:',
          '          call: src:throw-stopped',
          '        except:',
          '          return: { caught: true, message: e::error?.message ?? String(error), code: e::error?.code ?? null }',
          '',
        ].join('\n'),
      },
      [
        "import Engine from './src/default/index.js';",
        'const result = await new Engine().run({});',
        'console.log(JSON.stringify({ result }));',
      ].join('\n')
    );
    expect(data.result).toEqual({ caught: true, message: 'external stop', code: 'RUN_STOPPED' });
  }, 60_000);

  test('stopped strategy: any returns RUN_STOPPED (not AggregateError) and skips except:, while real all-fail keeps AggregateError', async () => {
    const anyFlowsYaml = (withCancel) => {
      const mkAny = (unordered, wrapTry) => {
        const parStep = {
          strategy: 'any',
          ...(unordered ? { unordered: true } : {}),
          ...(withCancel ? { cancel: true } : {}),
          parallel: [
            { a: { sleep: 300, assign: [{ _a: 1 }] } },
            { b: { sleep: 300, assign: [{ _b: 1 }] } },
          ],
        };
        if (!wrapTry) return { steps: [{ p: parStep }] };
        return {
          steps: [
            {
              t: {
                try: { steps: [{ p: parStep }] },
                except: { assign: [{ _e: 1 }], print: 'EXCEPT-RAN', return: 'caught' },
              },
            },
          ],
        };
      };
      const mkAllFail = (unordered, wrapTry) => {
        const parStep = {
          strategy: 'any',
          ...(unordered ? { unordered: true } : {}),
          ...(withCancel ? { cancel: true } : {}),
          parallel: [
            { a: { raise: 'fail-a' } },
            { b: { raise: 'fail-b' } },
          ],
        };
        if (!wrapTry) return { steps: [{ p: parStep }] };
        return {
          steps: [
            {
              t: {
                try: { steps: [{ p: parStep }] },
                except: { return: { caught: true, name: 'e::error?.name ?? null' } },
              },
            },
          ],
        };
      };
      return JSON.stringify(
        {
          main: { steps: [{ ok: { return: 'ok' } }] },
          ord_stop: mkAny(false, false),
          unord_stop: mkAny(true, false),
          ord_try_stop: mkAny(false, true),
          unord_try_stop: mkAny(true, true),
          ord_all_fail: mkAllFail(false, false),
          unord_all_fail: mkAllFail(true, false),
          ord_try_all_fail: mkAllFail(false, true),
          unord_try_all_fail: mkAllFail(true, true),
        },
        null,
        2
      );
    };

    const runnerScript = [
      "import Engine from './src/default/index.js';",
      'const out = {};',
      'const runStop = async (name) => {',
      '  const logs = [];',
      '  const origLog = console.log;',
      '  console.log = (...a) => logs.push(a.join(" "));',
      '  const ac = new AbortController();',
      '  const t = setTimeout(() => ac.abort(), 80);',
      '  try {',
      '    const val = await new Engine({ signal: ac.signal }).flow(name).run({});',
      '    out[name] = { ok: true, val, logs };',
      '  } catch (e) {',
      '    out[name] = { ok: false, name: e?.name ?? null, code: e?.code ?? null, message: e?.message ?? null, logs };',
      '  } finally {',
      '    clearTimeout(t);',
      '    console.log = origLog;',
      '  }',
      '};',
      'const runNoStop = async (name) => {',
      '  try {',
      '    const val = await new Engine().flow(name).run({});',
      '    out[name] = { ok: true, val };',
      '  } catch (e) {',
      '    out[name] = { ok: false, name: e?.name ?? null, code: e?.code ?? null, message: e?.message ?? null };',
      '  }',
      '};',
      "for (const n of ['ord_stop', 'unord_stop', 'ord_try_stop', 'unord_try_stop']) await runStop(n);",
      "for (const n of ['ord_all_fail', 'unord_all_fail', 'ord_try_all_fail', 'unord_try_all_fail']) await runNoStop(n);",
      'process.stdout.write(JSON.stringify({ result: out }) + "\\n");',
      'process.exit(0);',
    ].join('\n');

    for (const withCancel of [false, true]) {
      const { data } = await runFlowWithRunner(
        {
          'fnet.yml': `name: any-stop-${withCancel ? 'cancel' : 'nocancel'}\nfeatures:\n  runtime:\n    type: bun\n  app: false\n`,
          'fnet/flows.yaml': anyFlowsYaml(withCancel),
        },
        runnerScript
      );
      const r = data.result;
      for (const n of ['ord_stop', 'unord_stop', 'ord_try_stop', 'unord_try_stop']) {
        expect({ withCancel, n, got: r[n] }).toEqual({
          withCancel,
          n,
          got: {
            ok: false,
            name: 'Error',
            code: 'RUN_STOPPED',
            message: 'The run was stopped.',
            logs: [],
          },
        });
      }
      for (const n of ['ord_all_fail', 'unord_all_fail']) {
        expect(r[n].ok).toBe(false);
        expect(r[n].name).toBe('AggregateError');
        expect(r[n].code).toBeNull();
      }
      for (const n of ['ord_try_all_fail', 'unord_try_all_fail']) {
        expect(r[n]).toEqual({ ok: true, val: { caught: true, name: 'AggregateError' } });
      }
    }
  }, 60_000);

  test('unordered parallel branch owner isolation: shapes a, b, c, d, e, g, h and 2-level subflow never bind root flow', async () => {
    let id = 0;
    const st = (...steps) => ({ steps: steps.map((s) => ({ [`z${++id}`]: s })) });
    const A = (p, extra = {}) => ({ assign: [{ x: 1 }], print: p, ...extra });
    const inner = () => ({ parallel: [{ i1: st(A('i1', { sleep: 400 })) }, { i2: st(A('i2', { sleep: 400 })) }] });
    const live = () => ({ parallel: [{ l: st(A('left', { sleep: 700 })) }, { w: st(A('w', { sleep: 30 })) }], strategy: 'race' });

    const flows = {
      main: st({ return: 1 }),
      sub: st(inner(), A('sub-end')),
      sub1: st({ call: 'sub2' }, A('sub1-end')),
      sub2: st(inner(), A('sub2-end')),
      a: st({ parallel: [{ p: st(inner(), A('never')) }, { q: st(live(), A('q-done')) }], strategy: 'race', cancel: true, unordered: true }, A('after'), { return: 'x' }),
      b: st({ parallel: [{ p: st(inner(), A('never')) }, { q: st(A('q-done', { sleep: 30 })) }], strategy: 'race', cancel: true, unordered: true }, A('after'), { return: 'x' }),
      c: st({ parallel: [{ p: st(inner(), A('p-done')) }, { q: st(live(), A('q-done')) }], strategy: 'race', unordered: true }, A('after'), { return: 'x' }),
      d: st({ parallel: [{ p: st({ call: 'sub' }, A('never')) }, { q: st(live(), A('q-done')) }], strategy: 'race', cancel: true, unordered: true }, A('after'), { return: 'x' }),
      e: st({ parallel: [{ p: st({ call: 'sub' }, A('never')) }, { q: st(live(), A('q-done')) }], strategy: 'any', cancel: true, unordered: true }, A('after'), { return: 'x' }),
      f2: st({ parallel: [{ p: st({ call: 'sub1' }, A('never')) }, { q: st(live(), A('q-done')) }], strategy: 'race', cancel: true, unordered: true }, A('after'), { return: 'x' }),
      g: st(live(), { parallel: [{ p: st(inner(), A('never')) }, { q: st(A('q-done', { sleep: 30 })) }], strategy: 'race', cancel: true, unordered: true }, A('after'), { return: 'x' }),
      h: st({ parallel: [{ p: st({ parallel: [{ p2: st(inner(), A('never')) }, { q2: st(A('q2', { sleep: 300 })) }], strategy: 'race', cancel: true, unordered: true }, A('never2')) }, { q: st(live(), A('q-done')) }], strategy: 'race', cancel: true, unordered: true }, A('after'), { return: 'x' }),
    };

    const { data } = await runFlowWithRunner(
      {
        'fnet.yml': 'name: unord-owner\nfeatures:\n  app: false\n  cli: false\n  print_steps: false\n  runtime:\n    type: bun\n',
        'fnet/flows.yaml': JSON.stringify(flows),
      },
      [
        "import Engine from './src/default/index.js';",
        'const out = {};',
        "for (const f of ['a', 'b', 'c', 'd', 'e', 'f2', 'g', 'h']) {",
        '  const logs = [];',
        '  const origLog = console.log;',
        '  console.log = (...x) => logs.push(x.join(" "));',
        '  let res;',
        '  try { await new Engine({}).flow(f).run({}); res = { ok: true }; } catch (e) { res = { ok: false, message: e?.message ?? String(e) }; }',
        '  await new Promise((r) => setTimeout(r, 850));',
        '  console.log = origLog;',
        '  out[f] = { ...res, logs };',
        '}',
        'process.stdout.write(JSON.stringify({ result: out }) + "\\n");',
        'process.exit(0);',
      ].join('\n')
    );

    const r = data.result;
    for (const f of ['a', 'b', 'c', 'd', 'e', 'f2', 'g', 'h']) {
      expect({ f, ok: r[f].ok, message: r[f].message }).toEqual({ f, ok: true, message: undefined });
      expect(r[f].logs, f).toContain('after');
      expect(r[f].logs, f).not.toContain('never');
      expect(r[f].logs, f).not.toContain('sub-end');
      expect(r[f].logs, f).not.toContain('sub1-end');
      expect(r[f].logs, f).not.toContain('sub2-end');
    }
  }, 60_000);

  test('review items 1-4: module call cancels, async iterable for: cancels and closes iterator, stopped unordered allsettled rejects with RUN_STOPPED, and answered form still runs module', async () => {
    let id = 0;
    const st = (...steps) => ({ steps: steps.map((s) => ({ [`z${++id}`]: s })) });
    const A = (p, extra = {}) => ({ assign: [{ x: 1 }], print: p, ...extra });
    const work = () => ({
      modules: {
        work: {
          export: true,
          ...st(A('m1', { sleep: 40 }), A('m2'), { assign: [{ answer: 'late' }], print: 'm3' }),
        },
      },
    });
    const flows = { main: st({ return: 1 }) };
    for (const u of [false, true]) {
      const k = u ? 'u' : 'o';
      const g = { strategy: 'race', cancel: true, ...(u ? { unordered: true } : {}) };
      flows[`mod${k}`] = st(
        { assign: [{ answer: 'init' }] },
        work(),
        { parallel: [{ fast: st(A('fast', { sleep: 20 })) }, { slow: st({ call: 'use:m::work' }, A('never')) }], ...g },
        A('after', { sleep: 100 }),
        { return: 'v::answer' }
      );
      flows[`set${k}`] = st(
        {
          parallel: [
            { fast: st(A('fast', { sleep: 20 })) },
            { slow: st({ parallel: [{ a: st(A('a', { sleep: 200 })) }, { b: st(A('b', { sleep: 200 })) }], unordered: true, strategy: 'allsettled', assign: [{ y: 1 }], print: 'LOSER-MOD' }) },
          ],
          ...g,
        },
        A('after'),
        { return: 'x' }
      );
      flows[`iter${k}`] = st(
        { call: 'reader', result: 'r' },
        { parallel: [{ dl: st(A('deadline', { sleep: 30 })) }, { rd: st({ for: { in: 'v::r', as: 'p', ...st(A('item')) } }) }], ...g },
        A('after'),
        { return: 'x' }
      );
    }
    flows.out = st({ parallel: [{ a: st(A('a', { sleep: 200 })) }, { b: st(A('b', { sleep: 200 })) }], unordered: true, strategy: 'allsettled' });

    const readerSrc = [
      'export default function() {',
      '  return {',
      '    [Symbol.asyncIterator]() {',
      '      return {',
      '        next: () => new Promise(() => {}),',
      "        return: () => { console.log('ITER-CLOSED'); return Promise.reject(new Error('close-err')); },",
      '      };',
      '    },',
      '  };',
      '}',
      '',
    ].join('\n');

    const { data } = await runFlowWithRunner(
      {
        'fnet.yml': 'name: rv2262\nfeatures:\n  app: false\n  cli: false\n  print_steps: false\n  runtime:\n    type: bun\n',
        'src/reader.js': readerSrc,
        'fnet/flows.yaml': JSON.stringify(flows),
      },
      [
        "import Engine from './src/default/index.js';",
        'const unhandled = [];',
        "process.on('unhandledRejection', (e) => unhandled.push(e?.message ?? String(e)));",
        'const origLog = console.log;',
        'const out = {};',
        "for (const f of ['modo', 'modu', 'seto', 'setu', 'itero', 'iteru', 'out']) {",
        '  const logs = [];',
        '  console.log = (...x) => logs.push(x.join(" "));',
        '  const ac = new AbortController();',
        "  const timer = f === 'out' ? setTimeout(() => ac.abort(), 50) : null;",
        '  const t0 = Date.now();',
        '  const r = await Promise.race([',
        '    new Engine({ signal: ac.signal }).flow(f).run({}).then((v) => ({ ok: true, v }), (e) => ({ ok: false, code: e?.code ?? null, message: e?.message ?? null })),',
        "    new Promise((res) => setTimeout(() => res({ ok: false, hang: true }), 1500)),",
        '  ]);',
        '  if (timer) clearTimeout(timer);',
        '  const ms = Date.now() - t0;',
        '  await new Promise((res) => setTimeout(res, 220));',
        '  console.log = origLog;',
        '  out[f] = { r, ms, logs };',
        '}',
        'process.stdout.write(JSON.stringify({ result: { out, unhandled } }) + "\\n");',
        'process.exit(0);',
      ].join('\n')
    );

    const { out, unhandled } = data.result;
    expect(unhandled).toEqual([]);
    for (const f of ['modo', 'modu']) {
      expect(out[f].r, f).toEqual({ ok: true, v: 'init' });
      expect(out[f].logs, f).toContain('fast');
      expect(out[f].logs, f).toContain('after');
      expect(out[f].logs, f).not.toContain('m2');
      expect(out[f].logs, f).not.toContain('m3');
      expect(out[f].logs, f).not.toContain('never');
    }
    for (const f of ['seto', 'setu']) {
      expect(out[f].r, f).toEqual({ ok: true, v: 'x' });
      expect(out[f].logs, f).toContain('fast');
      expect(out[f].logs, f).toContain('after');
      expect(out[f].logs, f).not.toContain('LOSER-MOD');
    }
    for (const f of ['itero', 'iteru']) {
      expect(out[f].r, f).toEqual({ ok: true, v: 'x' });
      expect(out[f].ms, f).toBeLessThan(1000);
      expect(out[f].logs, f).toContain('deadline');
      expect(out[f].logs.filter((x) => x === 'ITER-CLOSED').length, f).toBe(1);
      expect(out[f].logs, f).toContain('after');
    }
    expect(out.out.r).toEqual({ ok: false, code: 'RUN_STOPPED', message: 'The run was stopped.' });

    // Also verify `out` without any `cancel: true` in the project rejects with RUN_STOPPED.
    const { data: outNoCancel } = await runFlowWithRunner(
      {
        'fnet.yml': 'name: rv2262-nocancel\nfeatures:\n  app: false\n  cli: false\n  print_steps: false\n  runtime:\n    type: bun\n',
        'fnet/flows.yaml': JSON.stringify({ main: flows.out }),
      },
      [
        "import Engine from './src/default/index.js';",
        'const ac = new AbortController();',
        'setTimeout(() => ac.abort(), 50);',
        'let r;',
        'try { await new Engine({ signal: ac.signal }).run({}); r = { ok: true }; } catch (e) { r = { ok: false, code: e?.code ?? null, message: e?.message ?? null }; }',
        'process.stdout.write(JSON.stringify({ result: r }) + "\\n");',
        'process.exit(0);',
      ].join('\n')
    );
    expect(outNoCancel.result).toEqual({ ok: false, code: 'RUN_STOPPED', message: 'The run was stopped.' });

    // Item 4: on a non-cancelled form in a project with cancel: true, actionAnswer(v); form.track() still runs track().
    const { data: formRes } = await runFlowWithRunner(
      {
        'fnet.yml': 'name: rv2262-form\nfeatures:\n  app: true\n  cli: false\n  form: true\n  print_steps: false\n  runtime:\n    type: bun\n',
        'src/myform.js': 'export default function MyForm() { return null; }\n',
        'fnet/flows.yaml': [
          'main:',
          '  steps:',
          '    - ask:',
          '        form: src:myform',
          '        props:',
          '          track: m::track',
          '        modules:',
          '          - track:',
          '              export: false',
          '              assign:',
          '                - tracked: true',
          '              print: TRACKED',
          '    - done:',
          '        return: { tracked: v::tracked ?? false }',
          'other:',
          '  steps:',
          '    - p:',
          '        strategy: race',
          '        cancel: true',
          '        parallel:',
          '          - a: { return: 1 }',
          '',
        ].join('\n'),
      },
      [
        "import Engine from './src/default/index.js';",
        'const logs = [];',
        'const origLog = console.log;',
        'console.log = (...x) => logs.push(x.join(" "));',
        'let trackPromise = null;',
        'const app = {',
        '  init: async () => {},',
        '  destroy: async () => {},',
        '  setActiveForm: async ({ props }) => {',
        "    props.actionAnswer('ok');",
        '    trackPromise = props.track();',
        '  },',
        '};',
        'const res = await new Engine({ app }).run({});',
        'if (trackPromise) await trackPromise;',
        'console.log = origLog;',
        'process.stdout.write(JSON.stringify({ result: { res, logs } }) + "\\n");',
        'process.exit(0);',
      ].join('\n')
    );
    expect(formRes.result.logs).toContain('TRACKED');
  }, 60_000);

  test('called library keeps undefined `this` without cancel: (and with cancel:)', async () => {
    const whoSrc = [
      'export default function who() {',
      '  return { isUndefined: this === undefined, isCtx: this?.tag === "CTX", isBlock: Boolean(this && typeof this.run === "function") };',
      '}',
      '',
    ].join('\n');
    const makeFlows = (withCancel) => ({
      main: {
        steps: [
          { noArgs: { call: 'who', result: 'rNoArgs' } },
          { objArgs: { call: 'who', args: { a: 1 }, result: 'rObjArgs' } },
          { arrArgs: { call: 'who', args: [1], result: 'rArrArgs' } },
          { ctxObj: { assign: [{ ctx: { tag: 'CTX' } }] } },
          { withCtx: { call: 'who', context: 'v::ctx', args: { a: 1 }, result: 'rWithCtx' } },
          { withCtxNoArgs: { call: 'who', context: 'v::ctx', result: 'rWithCtxNoArgs' } },
          { mkCtx: { call: 'who', context: 'e::await globalThis.__makeCtx()', args: { a: 1 }, result: 'rEvalCtx' } },
          { mkCtxNoArgs: { call: 'who', context: 'e::await globalThis.__makeCtx()', result: 'rEvalCtxNoArgs' } },
          {
            par: {
              strategy: 'all',
              ...(withCancel ? { cancel: true } : {}),
              parallel: [{ a: { assign: [{ ok: true }] } }],
            },
          },
          {
            done: {
              return: {
                noArgs: 'v::rNoArgs',
                objArgs: 'v::rObjArgs',
                arrArgs: 'v::rArrArgs',
                withCtx: 'v::rWithCtx',
                withCtxNoArgs: 'v::rWithCtxNoArgs',
                evalCtx: 'v::rEvalCtx',
                evalCtxNoArgs: 'v::rEvalCtxNoArgs',
              },
            },
          },
        ],
      },
    });
    for (const withCancel of [false, true]) {
      const { data } = await runFlowWithRunner(
        {
          'fnet.yml': `name: who-this-${withCancel ? 'cancel' : 'nocancel'}\nfeatures:\n  app: false\n  cli: false\n  print_steps: false\n  runtime:\n    type: bun\n`,
          'src/who.js': whoSrc,
          'fnet/flows.yaml': JSON.stringify(makeFlows(withCancel)),
        },
        [
          "import Engine from './src/default/index.js';",
          'let ctxCalls = 0;',
          'globalThis.__makeCtx = async () => { ctxCalls += 1; return { tag: "CTX", n: ctxCalls }; };',
          'const result = await new Engine({}).run({});',
          'process.stdout.write(JSON.stringify({ result: { ...result, ctxCalls } }) + "\\n");',
          'process.exit(0);',
        ].join('\n')
      );
      expect(data.result.noArgs, `cancel=${withCancel} noArgs`).toEqual({ isUndefined: true, isCtx: false, isBlock: false });
      expect(data.result.objArgs, `cancel=${withCancel} objArgs`).toEqual({ isUndefined: true, isCtx: false, isBlock: false });
      expect(data.result.arrArgs, `cancel=${withCancel} arrArgs`).toEqual({ isUndefined: false, isCtx: false, isBlock: true });
      expect(data.result.withCtx, `cancel=${withCancel} withCtx`).toEqual({ isUndefined: false, isCtx: true, isBlock: false });
      expect(data.result.withCtxNoArgs, `cancel=${withCancel} withCtxNoArgs`).toEqual({ isUndefined: false, isCtx: true, isBlock: false });
      expect(data.result.evalCtx, `cancel=${withCancel} evalCtx`).toEqual({ isUndefined: false, isCtx: true, isBlock: false });
      expect(data.result.evalCtxNoArgs, `cancel=${withCancel} evalCtxNoArgs`).toEqual({ isUndefined: false, isCtx: true, isBlock: false });
      expect(data.result.ctxCalls, `cancel=${withCancel} ctxCalls`).toBe(2);
    }
  }, 60_000);

  test('for: with cancel: true stops on pending promised element and preserves uncancelled iterator parity', async () => {
    const iterSrc = [
      'export default function makeIter(mode) {',
      '  if (mode === "pending-list") return [1, new Promise(() => {})];',
      '  if (mode === "not-iterable") return { plain: true };',
      '  return {',
      '    [Symbol.asyncIterator]() {',
      '      let i = 0;',
      '      return {',
      '        next() {',
      '          if (mode === "next-sync-throw") throw new Error("NEXT-SYNC");',
      '          if (mode === "next-async-throw") return Promise.reject(new Error("NEXT-ASYNC"));',
      '          if (i++ === 0) return Promise.resolve({ value: "item1", done: false });',
      '          return Promise.resolve({ value: undefined, done: true });',
      '        },',
      '        return() {',
      '          console.log("RET-START");',
      '          return new Promise((res) => setTimeout(() => { console.log("RET-DONE"); res({ done: true }); }, 60));',
      '        },',
      '      };',
      '    },',
      '  };',
      '}',
      '',
    ].join('\n');
    const boomSrc = 'export default function boom() { throw new Error("BODY-BOOM"); }\n';
    const flows = {
      main: { steps: [{ r: { return: 1 } }] },
      pending: {
        steps: [
          { mk: { call: 'iter', args: ['pending-list'], result: 'xs' } },
          {
            par: {
              strategy: 'race',
              cancel: true,
              parallel: [
                { dl: { steps: [{ s: { sleep: 30, assign: [{ d: 1 }], print: 'DEADLINE' } }] } },
                { rd: { steps: [{ lp: { for: { in: 'v::xs', as: 'x', steps: [{ p: { assign: [{ d: 1 }], print: 'v::x' } }] } } }] } },
              ],
            },
          },
          { after: { assign: [{ d: 2 }], print: 'AFTER', return: 'ok' } },
        ],
      },
      retEarly: {
        steps: [
          { mk: { call: 'iter', args: ['ok'], result: 'xs' } },
          { lp: { for: { in: 'v::xs', as: 'x', steps: [{ r: { print: 'BODY', return: 'early' } }] } } },
        ],
      },
      bodyThrow: {
        steps: [
          { mk: { call: 'iter', args: ['ok'], result: 'xs' } },
          {
            t: {
              try: {
                steps: [{ lp: { for: { in: 'v::xs', as: 'x', steps: [{ b: { call: 'boom' } }] } } }],
              },
              except: { steps: [{ e: { assign: [{ d: 1 }], print: 'CAUGHT' } }] },
            },
          },
          { after: { assign: [{ d: 2 }], print: 'AFTER', return: 'ok' } },
        ],
      },
      nextSync: {
        steps: [
          { mk: { call: 'iter', args: ['next-sync-throw'], result: 'xs' } },
          { lp: { for: { in: 'v::xs', as: 'x', steps: [{ p: { assign: [{ d: 1 }], print: 'NEVER' } }] } } },
        ],
      },
      nextAsync: {
        steps: [
          { mk: { call: 'iter', args: ['next-async-throw'], result: 'xs' } },
          { lp: { for: { in: 'v::xs', as: 'x', steps: [{ p: { assign: [{ d: 1 }], print: 'NEVER' } }] } } },
        ],
      },
      notIter: {
        steps: [
          { mk: { call: 'iter', args: ['not-iterable'], result: 'xs' } },
          { lp: { for: { in: 'v::xs', as: 'x', steps: [{ p: { assign: [{ d: 1 }], print: 'NEVER' } }] } } },
        ],
      },
    };
    const { data } = await runFlowWithRunner(
      {
        'fnet.yml': 'name: for-parity-439\nfeatures:\n  app: false\n  cli: false\n  print_steps: false\n  runtime:\n    type: bun\n',
        'src/iter.js': iterSrc,
        'src/boom.js': boomSrc,
        'fnet/flows.yaml': JSON.stringify(flows),
      },
      [
        "import Engine from './src/default/index.js';",
        'const origLog = console.log;',
        'let nativeMsg = null;',
        'try { for await (const _ of { plain: true }) {} } catch (e) { nativeMsg = e?.message ?? String(e); }',
        'const out = {};',
        "for (const [label, opts] of [['nosig', () => ({})], ['sig', () => ({ signal: new AbortController().signal })]]) {",
        '  out[label] = {};',
        "  for (const f of ['pending', 'retEarly', 'bodyThrow', 'nextSync', 'nextAsync', 'notIter']) {",
        '    const logs = [];',
        '    console.log = (...x) => logs.push(x.join(" "));',
        '    const t0 = Date.now();',
        '    const r = await Promise.race([',
        '      new Engine(opts()).flow(f).run({}).then((v) => ({ ok: true, v }), (e) => ({ ok: false, message: e?.message ?? String(e) })),',
        '      new Promise((res) => setTimeout(() => res({ ok: false, hang: true }), 1500)),',
        '    ]);',
        '    const ms = Date.now() - t0;',
        '    await new Promise((res) => setTimeout(res, 100));',
        '    console.log = origLog;',
        '    out[label][f] = { r, ms, logs };',
        '  }',
        '}',
        'process.stdout.write(JSON.stringify({ result: { out, nativeMsg } }) + "\\n");',
        'process.exit(0);',
      ].join('\n')
    );
    const { out, nativeMsg } = data.result;
    for (const label of ['nosig', 'sig']) {
      const o = out[label];
      expect(o.pending.r, label).toEqual({ ok: true, v: 'ok' });
      expect(o.pending.ms, label).toBeLessThan(1000);
      expect(o.pending.logs, label).toContain('DEADLINE');
      expect(o.pending.logs, label).toContain('AFTER');

      // Uncancelled early return waits for iterator.return() before finishing.
      expect(o.retEarly.r, label).toEqual({ ok: true, v: 'early' });
      expect(o.retEarly.logs, label).toEqual(['BODY', 'RET-START', 'RET-DONE']);

      // Uncancelled body throw waits for iterator.return() before except/after run.
      expect(o.bodyThrow.r, label).toEqual({ ok: true, v: 'ok' });
      expect(o.bodyThrow.logs, label).toEqual(['RET-START', 'RET-DONE', 'CAUGHT', 'AFTER']);

      // When next() itself throws, iterator.return() is NOT called.
      expect(o.nextSync.r, label).toEqual({ ok: false, message: 'NEXT-SYNC' });
      expect(o.nextSync.logs, label).toEqual([]);
      expect(o.nextAsync.r, label).toEqual({ ok: false, message: 'NEXT-ASYNC' });
      expect(o.nextAsync.logs, label).toEqual([]);

      // Non-iterable error message matches the engine's own `for await`.
      expect(o.notIter.r.ok, label).toBe(false);
      expect(o.notIter.r.message, label).toBe(nativeMsg);
    }
  }, 60_000);
});

describe('shared conformance/parallel-cancel corpus (Bun)', () => {
  const CORPUS_DIR = path.join(ROOT, 'conformance', 'parallel-cancel');
  const PROJECT_DIR = path.join(CORPUS_DIR, 'project');
  const EXPECTED = yaml.parse(fs.readFileSync(path.join(CORPUS_DIR, 'expected.yml'), 'utf8'));

  const unwrapSlot = (v) => (v && typeof v === 'object' && v.type === 'return' && 'value' in v ? v.value : v === undefined ? null : v);
  const normalizeResult = (v) => (Array.isArray(v) ? v.map(unwrapSlot) : v === undefined ? null : v);

  let runnerPath = '';
  let workDir = '';

  beforeAll(() => {
    const dir = makeTempDir('fnet-439-conf-bun-');
    fs.cpSync(PROJECT_DIR, dir, { recursive: true });
    const build = spawnSync(process.execPath, [FNET_CLI, 'build', '--mode', 'file'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(build.status, `${build.stdout}\n${build.stderr}`).toBe(0);
    workDir = path.join(dir, '.workspace', 'bun');
    runnerPath = path.join(workDir, '__conf_run.mjs');
    fs.writeFileSync(
      runnerPath,
      [
        "import Engine from './src/default/index.js';",
        'const flowName = process.argv[2];',
        'const trace = [];',
        'const origLog = console.log;',
        'console.log = (...args) => trace.push(args.join(" "));',
        'const ac = new AbortController();',
        'const engine = new Engine({ signal: ac.signal });',
        'let result = null;',
        'try {',
        '  result = await Promise.race([',
        '    engine.flow(flowName).run({}),',
        '    new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 4000)),',
        '  ]);',
        '} finally {',
        '  ac.abort();',
        '}',
        'origLog(JSON.stringify({ trace, result: result === undefined ? null : result }));',
        'process.exit(0);',
      ].join('\n'),
      'utf8'
    );
  }, 60_000);

  for (const c of EXPECTED.cases) {
    test(`conformance: ${c.id}`, () => {
      const run = spawnSync(process.execPath, [runnerPath, c.flow], {
        cwd: workDir,
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(run.status, `${c.id}: ${run.stdout}\n${run.stderr}`).toBe(0);
      const line = run.stdout.trim().split('\n').pop();
      const { trace, result } = JSON.parse(line);
      if (c.exact_trace) expect(trace).toEqual(c.exact_trace);
      for (const tok of c.must_contain || []) expect(trace).toContain(tok);
      for (const tok of c.must_not_contain || []) expect(trace).not.toContain(tok);
      if (c.max_occurrences) {
        for (const [tok, max] of Object.entries(c.max_occurrences)) {
          expect(trace.filter((t) => t === tok).length).toBeLessThanOrEqual(max);
        }
      }
      if (c.silent_after) {
        const idx = trace.indexOf(c.silent_after.marker);
        expect(idx).toBeGreaterThanOrEqual(0);
        const after = trace.slice(idx + 1);
        for (const tok of c.silent_after.forbidden) expect(after).not.toContain(tok);
      }
      if (Object.hasOwn(c, 'expected_result')) {
        expect(normalizeResult(result)).toEqual(c.expected_result);
      }
    }, 20_000);
  }
});
