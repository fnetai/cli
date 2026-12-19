import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import BpmnModdle from 'bpmn-moddle';
import yaml from 'yaml';
import atomJson from '../src/builder/bpmn/atom.json' with { type: 'json' };
import flownetJson from '../src/builder/bpmn/flownet.json' with { type: 'json' };

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const TMP_DIRS = [];

function buildBpmn(flowsYaml, { perFlow = false } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-337-payloads-')));
  TMP_DIRS.push(dir);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  const features = perFlow
    ? 'name: bpmn-payload-test\nfeatures:\n  s::runtime.type: bun\n  bpmn:\n    per_flow: true\n'
    : 'name: bpmn-payload-test\nfeatures:\n  s::runtime.type: bun\n';
  fs.writeFileSync(path.join(dir, 'fnet.yml'), features, 'utf8');
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  const res = spawnSync('bun', [FNET_CLI, 'build', '--mode', 'file', '--bpmn'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 60_000,
  });
  expect({ status: res.status, out: res.stdout, err: res.stderr }).toMatchObject({ status: 0 });
  const bpmnPath = path.join(dir, 'fnet', 'flows.bpmn');
  expect(fs.existsSync(bpmnPath)).toBe(true);
  return {
    dir,
    xml: fs.readFileSync(bpmnPath, 'utf8'),
  };
}

function getExt(el, type) {
  return (el?.extensionElements?.values || []).find((v) => v.$type === type);
}

afterAll(() => {
  for (const d of TMP_DIRS) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe('BPMN additive <flownet:step> and <flownet:flow> payloads (#337)', () => {
  test('emits <flownet:flow> and <flownet:step> with key order preserved, child containers stripped, and 0 moddle warnings', async () => {
    const { xml } = buildBpmn(`main:
  params:
    - subtotal
    - currency
  features:
    debug: false
  steps:
    - compute_tax:
        title: Compute Tax
        call: bin:tax-rust
        args:
          subtotal: v::subtotal
          currency: v::currency
        timeout: 15s
        result: tax
    - loop_items:
        for:
          in: e::[1, 2, 3]
          as: item
          steps:
            - bump:
                assign:
                  - total: e::v.item + 1
    - finish:
        return:
          tax: v::tax
          ok: true
`);

    const moddle = new BpmnModdle({ atom: atomJson, flownet: flownetJson });
    const { rootElement, warnings } = await moddle.fromXML(xml);
    expect(warnings).toEqual([]);

    const proc = rootElement.rootElements.find((e) => e.$type === 'bpmn:Process' && e.name === 'main');
    const flowExt = getExt(proc, 'flownet:Flow');
    expect(flowExt).toBeDefined();
    const flowData = yaml.parse(flowExt.body);
    expect(Object.keys(flowData)).toEqual(['params', 'features']);
    expect(flowData).toEqual({
      params: ['subtotal', 'currency'],
      features: { debug: false },
    });

    // Step with custom title keeps exact YAML step key in flownet:step key="..." and preserves key order
    const computeTask = proc.flowElements.find((e) => e.name === 'Compute Tax');
    expect(computeTask?.$type).toBe('bpmn:ServiceTask');
    expect(computeTask?.get('flownet:call')).toBe('bin:tax-rust');
    const computeStep = getExt(computeTask, 'flownet:Step');
    expect(computeStep?.key).toBe('compute_tax');
    expect(computeStep?.sugar).toBeUndefined();
    const computeData = yaml.parse(computeStep.body);
    expect(Object.keys(computeData)).toEqual(['title', 'call', 'args', 'timeout', 'result']);
    expect(computeData.args).toEqual({ subtotal: 'v::subtotal', currency: 'v::currency' });

    // for: step strips for.steps so BPMN owns the child graph, while keeping for.in and for.as in order
    const loopSp = proc.flowElements.find((e) => e.name === 'loop_items');
    const loopStep = getExt(loopSp, 'flownet:Step');
    expect(loopStep?.key).toBe('loop_items');
    const loopData = yaml.parse(loopStep.body);
    expect(loopData).toEqual({ for: { in: 'e::[1, 2, 3]', as: 'item' } });
    expect(Object.keys(loopData.for)).toEqual(['in', 'as']);

    const bumpTask = loopSp.flowElements.find((e) => e.name === 'bump');
    const bumpStep = getExt(bumpTask, 'flownet:Step');
    expect(bumpStep?.key).toBe('bump');
    expect(yaml.parse(bumpStep.body)).toEqual({ assign: [{ total: 'e::v.item + 1' }] });
  }, 60_000);

  test('marks onerror: object vs string shorthand (onerror vs onerror-next), preserves inline for: key order, and keeps single-step inner names', async () => {
    const { xml } = buildBpmn(`main:
  steps:
    - price:
        call: bin:quote-bun
        args:
          qty: 1
        onerror:
          title: Fallback Quote
          call: bin:quote-fallback
          args:
            qty: 1
    - jump_on_err:
        call: bin:quote-bun
        onerror: recover
    - inline_for:
        for:
          in: e::[1, 2]
          as: n
          assign:
            - sum: e::v.n
    - recover:
        return: { recovered: true }
    - explicit:
        try:
          assign:
            - x: 1
        except:
          return: { failed: true }
`);

    const moddle = new BpmnModdle({ atom: atomJson, flownet: flownetJson });
    const { rootElement, warnings } = await moddle.fromXML(xml);
    expect(warnings).toEqual([]);

    const proc = rootElement.rootElements.find((e) => e.$type === 'bpmn:Process');
    const priceSp = proc.flowElements.find((e) => e.name === 'price');
    const priceStep = getExt(priceSp, 'flownet:Step');
    expect(priceStep?.key).toBe('price');
    expect(priceStep?.sugar).toBe('onerror');
    expect(priceStep?.body).toBeUndefined();

    const priceTry = priceSp.flowElements.find((e) => e.$type === 'bpmn:SubProcess' && e.name === 'try');
    const priceExcept = priceSp.flowElements.find((e) => e.$type === 'bpmn:SubProcess' && e.name === 'Fallback Quote');
    expect(getExt(priceTry, 'flownet:Step')?.key).toBe('try');
    expect(yaml.parse(getExt(priceTry, 'flownet:Step').body)).toEqual({
      call: 'bin:quote-bun',
      args: { qty: 1 },
    });
    // Single-step inner tasks keep title || old target/type name and do not duplicate <flownet:step>
    const innerTryTask = priceTry.flowElements.find((e) => e.$type === 'bpmn:ServiceTask');
    expect(innerTryTask?.name).toBe('quote-bun');
    expect(getExt(innerTryTask, 'flownet:Step')).toBeUndefined();

    const innerExceptTask = priceExcept.flowElements.find((e) => e.$type === 'bpmn:ServiceTask');
    expect(innerExceptTask?.name).toBe('Fallback Quote');
    expect(getExt(innerExceptTask, 'flownet:Step')).toBeUndefined();

    // String shorthand `onerror: recover` gets sugar="onerror-next"
    const jumpSp = proc.flowElements.find((e) => e.name === 'jump_on_err');
    const jumpStep = getExt(jumpSp, 'flownet:Step');
    expect(jumpStep?.key).toBe('jump_on_err');
    expect(jumpStep?.sugar).toBe('onerror-next');

    // Inline for: preserves source key order (`in` before `as`)
    const inlineForSp = proc.flowElements.find((e) => e.name === 'inline_for');
    const inlineForData = yaml.parse(getExt(inlineForSp, 'flownet:Step').body);
    expect(Object.keys(inlineForData.for)).toEqual(['in', 'as']);

    // Explicit try/except does NOT get sugar
    const explicitSp = proc.flowElements.find((e) => e.name === 'explicit');
    const explicitStep = getExt(explicitSp, 'flownet:Step');
    expect(explicitStep?.key).toBe('explicit');
    expect(explicitStep?.sugar).toBeUndefined();
  }, 60_000);

  test('per_flow: true emits <flownet:flow> and <flownet:step> in per-flow BPMN files', async () => {
    const { dir } = buildBpmn(`main:
  params:
    - x
  steps:
    - run_helper:
        call: helper
        args: { x: v::x }
        return: v::result
helper:
  params:
    - x
  steps:
    - double:
        return: e::v.x * 2
`, { perFlow: true });

    const helperBpmn = fs.readFileSync(path.join(dir, 'fnet', 'bpmn', 'helper.bpmn'), 'utf8');
    const moddle = new BpmnModdle({ atom: atomJson, flownet: flownetJson });
    const { rootElement, warnings } = await moddle.fromXML(helperBpmn);
    expect(warnings).toEqual([]);
    const proc = rootElement.rootElements.find((e) => e.$type === 'bpmn:Process' && e.name === 'helper');
    expect(yaml.parse(getExt(proc, 'flownet:Flow').body)).toEqual({ params: ['x'] });
    const doubleNode = proc.flowElements.find((e) => e.name === 'double');
    expect(getExt(doubleNode, 'flownet:Step')?.key).toBe('double');
    expect(yaml.parse(getExt(doubleNode, 'flownet:Step').body)).toEqual({ return: 'e::v.x * 2' });
  }, 60_000);

  test('tool changes: keeps exact step key in <flownet:step key="..."> while preserving display label', async () => {
    const { xml } = buildBpmn(`main:
  steps:
    - ok:
        return: true
place-order:
  tool: Places an order.
  changes: ["cafe://menu"]
  steps:
    - place:
        return: { placed: true }
menu:
  resource: cafe://menu
  steps:
    - list:
        return: []
`);
    const moddle = new BpmnModdle({ atom: atomJson, flownet: flownetJson });
    const { rootElement, warnings } = await moddle.fromXML(xml);
    expect(warnings).toEqual([]);
    const proc = rootElement.rootElements.find((e) => e.$type === 'bpmn:Process' && e.name === 'place-order');
    expect(yaml.parse(getExt(proc, 'flownet:Flow').body)).toEqual({
      tool: 'Places an order.',
      changes: ['cafe://menu'],
    });
    const placeEnd = proc.flowElements.find((e) => e.$type === 'bpmn:EndEvent');
    expect(placeEnd?.name).toBe('place (changed: cafe://menu)');
    expect(getExt(placeEnd, 'flownet:Step')?.key).toBe('place');
    expect(yaml.parse(getExt(placeEnd, 'flownet:Step').body)).toEqual({ return: { placed: true } });
  }, 60_000);
});
