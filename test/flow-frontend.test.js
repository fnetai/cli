import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import BpmnModdle from 'bpmn-moddle';
import { createContext } from '../src/fnet-cli/context.js';
import FlowFrontend from '../src/builder/flow-frontend/index.js';
import BunFlowBuilder from '../src/builder/runtimes/bun/flow-builder.js';
import atomJson from '../src/builder/bpmn/atom.json' with { type: 'json' };
import flownetJson from '../src/builder/bpmn/flownet.json' with { type: 'json' };

const TMP_DIRS = [];

function makeProject(flowsYaml, fnetYml = 'name: frontend-unit-test\nfeatures:\n  s::runtime.type: bun\n') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-8a2-frontend-')));
  TMP_DIRS.push(dir);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'fnet.yml'), fnetYml, 'utf8');
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  return dir;
}

async function compileStandalone(dir, argv = { mode: 'file', bpmn: true }, { resolve = true } = {}) {
  const origCwd = process.cwd();
  process.chdir(dir);
  try {
    const context = await createContext(argv, { build: true });
    const frontend = new FlowFrontend(context);
    const compiled = await frontend.compile({ buildMode: argv.mode === 'build' });
    if (resolve) await frontend.resolve();
    return { frontend, compiled };
  } finally {
    process.chdir(origCwd);
  }
}

async function buildBpmnViaBuilder(dir, argv = { mode: 'bpmn', bpmn: true }) {
  const origCwd = process.cwd();
  process.chdir(dir);
  try {
    const context = await createContext(argv, { build: true });
    const builder = new BunFlowBuilder(context);
    await builder.init();
    return await builder.createNetwork();
  } finally {
    process.chdir(origCwd);
  }
}

function collectBpmnEdges(proc) {
  const edges = [];
  const walk = (container, prefix = '') => {
    for (const el of container.flowElements || []) {
      if (el.$type === 'bpmn:SequenceFlow') {
        edges.push(`${prefix}${el.sourceRef?.name || el.sourceRef?.$type} -> ${el.targetRef?.name || el.targetRef?.$type}`);
      }
      if (el.flowElements) walk(el, `${prefix}${el.name}/`);
    }
  };
  walk(proc);
  return edges;
}

afterAll(() => {
  for (const d of TMP_DIRS) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe('Phase 8a: FlowFrontend standalone compile + resolve, serialisable graph & BPMN', () => {
  test('compiles and resolves a multi-flow project without Bun builder and produces a JSON-serialisable indexKey graph', async () => {
    const dir = makeProject(`main:
  params:
    - x
  steps:
    - guard:
        call: helper
        args: { x: v::x }
        onerror:
          return: { fallback: true }
    - done:
        return: { ok: true }
helper:
  params:
    - x
  steps:
    - calc:
        assign:
          - y: e::v.x + 1
        return: v::y
`);

    const { frontend, compiled } = await compileStandalone(dir);
    expect(compiled.root.type).toBe('root');
    expect(compiled.root.index).toBe(0);
    expect(compiled.root.block_child_auto_jump_to_parent).toBe(true);
    expect(compiled.root.block_child_auto_jump_to_sibling).toBe(true);
    expect(compiled.root.childs.map((f) => f.name)).toEqual(['main', 'helper']);
    expect(Object.keys(compiled.flowsAsWritten)).toEqual(['main', 'helper']);

    const graph = frontend.toSerializableGraph();
    const roundTripped = JSON.parse(JSON.stringify(graph));
    expect(roundTripped).toEqual(graph);
    expect(roundTripped.project.name).toBe('frontend-unit-test');
    expect(roundTripped.flows).toEqual(['/main', '/helper']);
    expect(roundTripped.nodes['/main/guard'].kind).toBe('tryexcept');
    expect(roundTripped.nodes['/main/guard'].sugar).toBe('onerror');
    expect(roundTripped.nodes['/main/guard'].children).toEqual(['/main/guard/try', '/main/guard/except']);
    expect(roundTripped.nodes['/main/guard/try'].next).toBe('/main/done');
    expect(roundTripped.nodes['/helper/calc'].kind).toBe('assign');
  });

  test('standalone FlowFrontend.generateBpmn() after resolve() matches builder-path BPMN sequence flows', async () => {
    const dir = makeProject(`main:
  params:
    - x
  steps:
    - decide:
        if::e::v.x > 0:
          assign:
            - label: positive
        else:
          assign:
            - label: non-positive
    - guard:
        call: use:e::Number
        args: v::x
        onerror:
          assign:
            - label: error
    - finish:
        return: v::label
`);

    const moddle = new BpmnModdle({ atom: atomJson, flownet: flownetJson });

    const { frontend } = await compileStandalone(dir);
    const standalone = await frontend.generateBpmn();
    const viaBuilder = await buildBpmnViaBuilder(dir);

    const parsedStandalone = await moddle.fromXML(standalone.diagramXML);
    const parsedBuilder = await moddle.fromXML(viaBuilder.diagramXML);
    expect(parsedStandalone.warnings).toEqual([]);
    expect(parsedBuilder.warnings).toEqual([]);

    const procStandalone = parsedStandalone.rootElement.rootElements.find((e) => e.$type === 'bpmn:Process' && e.name === 'main');
    const procBuilder = parsedBuilder.rootElement.rootElements.find((e) => e.$type === 'bpmn:Process' && e.name === 'main');

    const standaloneEdges = collectBpmnEdges(procStandalone);
    const builderEdges = collectBpmnEdges(procBuilder);
    expect(standaloneEdges).toEqual(builderEdges);
    expect(standaloneEdges).toContain('bpmn:StartEvent -> decide');
    expect(standaloneEdges).toContain('decide -> guard');
    expect(standaloneEdges).toContain('guard -> finish');
    expect(standaloneEdges).toContain('decide/e::v.x > 0 -> /main/guard');
    expect(standaloneEdges).toContain('decide/default -> /main/guard');
    expect(standaloneEdges).toContain('guard/try -> /main/finish');
    expect(standaloneEdges).toContain('guard/bpmn:BoundaryEvent -> except');
    expect(standaloneEdges).toContain('guard/except -> /main/finish');
  });

  test('FlowFrontend enforces front-end validation and preserves exact error messages for non-map flows', async () => {
    const emptyMainDir = makeProject(`main:\n`);
    await expect(compileStandalone(emptyMainDir)).rejects.toThrow(
      "Flow 'main' must have keys under it, such as steps; check its indentation."
    );

    const scalarFlowDir = makeProject(`main:\n  steps:\n    - ok:\n        return: 1\nother: 5\n`);
    await expect(compileStandalone(scalarFlowDir)).rejects.toThrow(
      "Flow 'other' must have keys under it, such as steps; check its indentation."
    );

    const noMainDir = makeProject(`helper:\n  steps:\n    - ok:\n        return: 1\n`);
    await expect(compileStandalone(noMainDir, { mode: 'build' })).rejects.toThrow("no 'main' flow");

    const badReceiveDir = makeProject(`main:
  steps:
    - bad:
        call: waiter
waiter:
  steps:
    - w:
        receive:
          message: ping
          as: m
`);
    await expect(compileStandalone(badReceiveDir)).rejects.toThrow('waits for a message');
  });
});
