import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import BpmnModdle from 'bpmn-moddle';
import atomJson from '../src/builder/bpmn/atom.json' with { type: 'json' };
import flownetJson from '../src/builder/bpmn/flownet.json' with { type: 'json' };

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const TMP_DIRS = [];

function buildBpmn(flowsYaml) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-331-bpmn-')));
  TMP_DIRS.push(dir);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    'name: bpmn-try-test\nfeatures:\n  s::runtime.type: bun\n',
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  const res = spawnSync('bun', [FNET_CLI, 'build', '--mode', 'file', '--bpmn'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 60_000,
  });
  expect({ status: res.status, out: res.stdout, err: res.stderr }).toMatchObject({ status: 0 });
  const bpmnPath = path.join(dir, 'fnet', 'flows.bpmn');
  expect(fs.existsSync(bpmnPath)).toBe(true);
  return fs.readFileSync(bpmnPath, 'utf8');
}

async function parseAndValidateBpmn(xml) {
  const moddle = new BpmnModdle({ atom: atomJson, flownet: flownetJson });
  const { rootElement, warnings } = await moddle.fromXML(xml);
  expect(warnings).toEqual([]);
  for (const diagram of rootElement.diagrams || []) {
    const shapes = (diagram.plane?.planeElement || []).filter((e) => e.$type === 'bpmndi:BPMNShape');
    for (const s of shapes) {
      expect(s.bounds.width).toBeGreaterThan(0);
      expect(s.bounds.height).toBeGreaterThan(0);
    }
    for (let i = 0; i < shapes.length; i += 1) {
      for (let j = i + 1; j < shapes.length; j += 1) {
        const aType = shapes[i].bpmnElement?.$type;
        const bType = shapes[j].bpmnElement?.$type;
        if (aType === 'bpmn:BoundaryEvent' || bType === 'bpmn:BoundaryEvent') continue;
        const a = shapes[i].bounds;
        const b = shapes[j].bounds;
        const overlaps =
          a.x < b.x + b.width &&
          a.x + a.width > b.x &&
          a.y < b.y + b.height &&
          a.y + a.height > b.y;
        expect(overlaps).toBe(false);
      }
    }
  }
  return rootElement;
}

afterAll(() => {
  for (const d of TMP_DIRS) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe('BPMN generation for single-step try:/except:/onerror: blocks (#331)', () => {
  test('single-step try: and except: calling bin:<name> emit ServiceTask with flownet:call inside SubProcesses + BoundaryEvent', async () => {
    const xml = buildBpmn(`main:
  steps:
    - guarded:
        try:
          call: bin:tax-rust
          args:
            subtotal: 10
        except:
          call: bin:fallback-py
          args:
            err: e::error.message
`);
    expect(xml).toContain('xmlns:flownet="http://flownet.ai/bpmn"');
    expect(xml).toContain('name="try"');
    expect(xml).toContain('name="except"');
    expect(xml).toContain('flownet:call="bin:tax-rust"');
    expect(xml).toContain('flownet:call="bin:fallback-py"');
    expect(xml).toContain('<bpmn:boundaryEvent');
    expect(xml).toContain('<bpmn:errorEventDefinition');

    const root = await parseAndValidateBpmn(xml);
    const proc = root.rootElements.find((e) => e.$type === 'bpmn:Process');
    const guarded = proc.flowElements.find((e) => e.$type === 'bpmn:SubProcess' && e.name === 'guarded');
    expect(guarded).toBeDefined();
    const trySp = guarded.flowElements.find((e) => e.$type === 'bpmn:SubProcess' && e.name === 'try');
    const exceptSp = guarded.flowElements.find((e) => e.$type === 'bpmn:SubProcess' && e.name === 'except');
    const boundary = guarded.flowElements.find((e) => e.$type === 'bpmn:BoundaryEvent');
    expect(boundary?.attachedToRef?.id).toBe(trySp?.id);

    const tryTask = trySp.flowElements.find((e) => e.$type === 'bpmn:ServiceTask');
    const exceptTask = exceptSp.flowElements.find((e) => e.$type === 'bpmn:ServiceTask');
    expect(tryTask?.name).toBe('tax-rust');
    expect(tryTask?.get('flownet:call')).toBe('bin:tax-rust');
    expect(exceptTask?.name).toBe('fallback-py');
    expect(exceptTask?.get('flownet:call')).toBe('bin:fallback-py');
  }, 60_000);

  test('onerror: sugar preserves both primary and recovery call: bin: tasks in BPMN', async () => {
    const xml = buildBpmn(`main:
  steps:
    - price:
        call: bin:quote-bun
        args: { qty: 1 }
        onerror:
          call: bin:quote-fallback
          args: { qty: 1 }
`);
    expect(xml).toContain('flownet:call="bin:quote-bun"');
    expect(xml).toContain('flownet:call="bin:quote-fallback"');
    await parseAndValidateBpmn(xml);
  }, 60_000);

  test('single-step try: subflow call, assign, return, and raise (in try and in except) keep real BPMN types and attributes', async () => {
    const xml = buildBpmn(`main:
  steps:
    - step-call:
        try:
          call: helper
        except:
          return: { fallback: true }
    - step-assign:
        try:
          assign:
            - x: 1
        except:
          raise:
            name: bad.state
            code: E_BAD
            message: failed
    - step-raise:
        try:
          raise: boom
        except:
          assign:
            - recovered: true

helper:
  steps:
    - done:
        return: { ok: true }
`);
    const root = await parseAndValidateBpmn(xml);
    const mainProc = root.rootElements.find((e) => e.$type === 'bpmn:Process' && e.name === 'main');

    const stepCall = mainProc.flowElements.find((e) => e.name === 'step-call');
    const callTry = stepCall.flowElements.find((e) => e.name === 'try');
    const callExcept = stepCall.flowElements.find((e) => e.name === 'except');
    const callActivity = callTry.flowElements.find((e) => e.$type === 'bpmn:CallActivity');
    expect(callActivity?.calledElement).toBe('helper');
    expect(callActivity?.name).toBe('helper');
    expect(callExcept.flowElements.some((e) => e.$type === 'bpmn:EndEvent')).toBe(true);

    const stepAssign = mainProc.flowElements.find((e) => e.name === 'step-assign');
    const assignTry = stepAssign.flowElements.find((e) => e.name === 'try');
    const assignExcept = stepAssign.flowElements.find((e) => e.name === 'except');
    expect(assignTry.flowElements.some((e) => e.$type === 'bpmn:ScriptTask')).toBe(true);
    const exceptRaise = assignExcept.flowElements.find((e) => e.$type === 'bpmn:EndEvent');
    expect(exceptRaise?.eventDefinitions?.[0]?.$type).toBe('bpmn:ErrorEventDefinition');
    expect(exceptRaise?.eventDefinitions?.[0]?.errorRef?.name).toBe('bad.state');

    const stepRaise = mainProc.flowElements.find((e) => e.name === 'step-raise');
    const raiseTry = stepRaise.flowElements.find((e) => e.name === 'try');
    const raiseExcept = stepRaise.flowElements.find((e) => e.name === 'except');
    // Existing try + raise IntermediateThrowEvent preserved
    expect(raiseTry.flowElements.some((e) => e.$type === 'bpmn:IntermediateThrowEvent')).toBe(true);
    expect(raiseExcept.flowElements.some((e) => e.$type === 'bpmn:ScriptTask')).toBe(true);
  }, 60_000);
});
