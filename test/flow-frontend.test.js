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
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-8a1-frontend-')));
  TMP_DIRS.push(dir);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'fnet.yml'), fnetYml, 'utf8');
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  return dir;
}

async function compileStandalone(dir, argv = { mode: 'file', bpmn: true }) {
  const origCwd = process.cwd();
  process.chdir(dir);
  try {
    const context = await createContext(argv, { build: true });
    const frontend = new FlowFrontend(context);
    const compiled = await frontend.compile({ buildMode: argv.mode === 'build' });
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

afterAll(() => {
  for (const d of TMP_DIRS) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe('Phase 8a.1: FlowFrontend extraction, serialisable tree & builder BPMN path', () => {
  test('compiles a multi-flow project without Bun builder and produces a JSON-serialisable indexKey tree', async () => {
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
    // Must round-trip through JSON with zero circular references
    const roundTripped = JSON.parse(JSON.stringify(graph));
    expect(roundTripped).toEqual(graph);
    expect(roundTripped.project.name).toBe('frontend-unit-test');
    expect(roundTripped.flows).toEqual(['/main', '/helper']);
    expect(roundTripped.nodes['/main/guard'].kind).toBe('tryexcept');
    expect(roundTripped.nodes['/main/guard'].sugar).toBe('onerror');
    expect(roundTripped.nodes['/main/guard'].children).toEqual(['/main/guard/try', '/main/guard/except']);
    expect(roundTripped.nodes['/main/guard'].next).toBeUndefined();
    expect(roundTripped.nodes['/helper/calc'].kind).toBe('assign');
  });

  test('builder path emits valid zero-warning BPMN with complete sequence flows across branches and error boundaries', async () => {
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

    const { diagramXML } = await buildBpmnViaBuilder(dir);
    const moddle = new BpmnModdle({ atom: atomJson, flownet: flownetJson });
    const { rootElement, warnings } = await moddle.fromXML(diagramXML);
    expect(warnings).toEqual([]);
    const proc = rootElement.rootElements.find((e) => e.$type === 'bpmn:Process' && e.name === 'main');
    expect(proc).toBeDefined();

    const edges = [];
    const collectFlows = (container, prefix = '') => {
      for (const el of container.flowElements || []) {
        if (el.$type === 'bpmn:SequenceFlow') {
          edges.push(`${prefix}${el.sourceRef?.name || el.sourceRef?.$type} -> ${el.targetRef?.name || el.targetRef?.$type}`);
        }
        if (el.flowElements) collectFlows(el, `${prefix}${el.name}/`);
      }
    };
    collectFlows(proc);

    // Verify top-level edges, if/else branch exits, and error boundary -> except -> finish
    expect(edges).toContain('bpmn:StartEvent -> decide');
    expect(edges).toContain('decide -> guard');
    expect(edges).toContain('guard -> finish');
    expect(edges).toContain('decide/e::v.x > 0 -> /main/guard');
    expect(edges).toContain('decide/default -> /main/guard');
    expect(edges).toContain('guard/try -> /main/finish');
    expect(edges).toContain('guard/bpmn:BoundaryEvent -> except');
    expect(edges).toContain('guard/except -> /main/finish');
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
