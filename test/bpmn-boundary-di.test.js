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
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-337-bpmn-di-')));
  TMP_DIRS.push(dir);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    'name: bpmn-boundary-di-test\nfeatures:\n  s::runtime.type: bun\n',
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

async function inspectBpmnDiagrams(xml) {
  const moddle = new BpmnModdle({ atom: atomJson, flownet: flownetJson });
  const { rootElement, warnings } = await moddle.fromXML(xml);
  expect(warnings).toEqual([]);

  const boundaries = [];
  for (const diagram of rootElement.diagrams || []) {
    const planeElements = diagram.plane?.planeElement || [];
    const shapes = planeElements.filter((e) => e.$type === 'bpmndi:BPMNShape');
    const edges = planeElements.filter((e) => e.$type === 'bpmndi:BPMNEdge');
    const shapeByElId = new Map();

    for (const s of shapes) {
      expect(s.bounds.width).toBeGreaterThan(0);
      expect(s.bounds.height).toBeGreaterThan(0);
      shapeByElId.set(s.bpmnElement.id, s);
    }

    // No non-boundary shape overlaps on the same plane.
    for (let i = 0; i < shapes.length; i += 1) {
      for (let j = i + 1; j < shapes.length; j += 1) {
        if (
          shapes[i].bpmnElement?.$type === 'bpmn:BoundaryEvent' ||
          shapes[j].bpmnElement?.$type === 'bpmn:BoundaryEvent'
        ) {
          continue;
        }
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

    // Assert every boundary event is anchored on its host's bottom edge with orthogonal outgoing edges.
    for (const s of shapes) {
      if (s.bpmnElement?.$type !== 'bpmn:BoundaryEvent') continue;
      const host = s.bpmnElement.attachedToRef;
      expect(host).toBeDefined();
      const hostShape = shapeByElId.get(host.id);
      expect(hostShape).toBeDefined();

      const b = s.bounds;
      const hb = hostShape.bounds;
      const cx = b.x + b.width / 2;
      const cy = b.y + b.height / 2;

      expect(Math.abs(cy - (hb.y + hb.height))).toBeLessThanOrEqual(0.5);
      expect(cx).toBeGreaterThanOrEqual(hb.x);
      expect(cx).toBeLessThanOrEqual(hb.x + hb.width);

      // Named boundary events (e.g. "until") get explicit label bounds to the right of the circle
      // and below the host bottom edge so the outgoing edge does not run through the label.
      if (s.bpmnElement.name) {
        const lb = s.label?.bounds;
        expect(lb).toBeDefined();
        expect(lb.x).toBeGreaterThan(b.x + b.width);
        expect(lb.y).toBeGreaterThan(hb.y + hb.height);
        expect(lb.width).toBeGreaterThan(0);
        expect(lb.height).toBeGreaterThan(0);
      } else {
        expect(s.label?.bounds).toBeUndefined();
      }

      // Normal outgoing edges from the boundary host must also be strictly orthogonal.
      const hostNormalEdges = edges.filter((e) => e.bpmnElement?.sourceRef?.id === host.id);
      for (const edge of hostNormalEdges) {
        const pts = edge.waypoint || [];
        expect(pts.length).toBeGreaterThanOrEqual(2);
        for (let k = 1; k < pts.length; k += 1) {
          const dx = Math.abs(pts[k].x - pts[k - 1].x);
          const dy = Math.abs(pts[k].y - pts[k - 1].y);
          expect(dx < 0.5 || dy < 0.5).toBe(true);
        }
      }

      const outgoingEdges = edges.filter((e) => e.bpmnElement?.sourceRef?.id === s.bpmnElement.id);
      expect(outgoingEdges.length).toBeGreaterThan(0);

      for (const edge of outgoingEdges) {
        const pts = edge.waypoint || [];
        expect(pts.length).toBeGreaterThanOrEqual(2);
        expect(pts[0].x).toBe(cx);
        expect(pts[0].y).toBe(b.y + b.height);
        for (let k = 1; k < pts.length; k += 1) {
          const dx = Math.abs(pts[k].x - pts[k - 1].x);
          const dy = Math.abs(pts[k].y - pts[k - 1].y);
          expect(dx < 0.5 || dy < 0.5).toBe(true);
        }
      }

      boundaries.push({
        id: s.bpmnElement.id,
        eventDef: s.bpmnElement.eventDefinitions?.[0]?.$type,
        hostId: host.id,
        cx,
        cy,
        hostCenterX: hb.x + hb.width / 2,
        outgoingWaypoints: outgoingEdges.map((e) => e.waypoint),
      });
    }
  }

  return { rootElement, boundaries };
}

afterAll(() => {
  for (const d of TMP_DIRS) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe('BPMN boundary-event DI placement (#337)', () => {
  test('try:/except: error boundary event attaches to try SubProcess bottom edge with orthogonal edge', async () => {
    const xml = buildBpmn(`main:
  steps:
    - guarded:
        try:
          steps:
            - work:
                assign:
                  - x: 1
        except:
          steps:
            - recover:
                assign:
                  - x: 0
    - finish:
        return: v::x
`);
    const { boundaries } = await inspectBpmnDiagrams(xml);
    expect(boundaries.length).toBe(1);
    expect(boundaries[0].eventDef).toBe('bpmn:ErrorEventDefinition');
  }, 60_000);

  test('onerror: sugar error boundary event attaches to primary SubProcess bottom edge', async () => {
    const xml = buildBpmn(`main:
  steps:
    - price:
        call: bin:quote-bun
        args: { qty: 1 }
        onerror:
          call: bin:quote-fallback
          args: { qty: 1 }
    - done:
        return: { ok: true }
`);
    const { boundaries } = await inspectBpmnDiagrams(xml);
    expect(boundaries.length).toBe(1);
    expect(boundaries[0].eventDef).toBe('bpmn:ErrorEventDefinition');
  }, 60_000);

  test('receive: until: timer boundary event attaches to receive task bottom edge for both task and end targets', async () => {
    const xml = buildBpmn(`main:
  steps:
    - wait_for_decision:
        receive:
          ask:
            of: reviewer
            say: Approve?
            answers:
              - name: approve
                label: Approve
          until: e::new Date(Date.now() + 60000)
          as: decision
    - expired:
        if::e::v.decision === null:
          return: { expired: true }
    - wait_until_end:
        receive:
          message: ack
          until: e::new Date(Date.now() + 1000)
          as: ack
    - done:
        return: { ok: true }
`);
    const { boundaries } = await inspectBpmnDiagrams(xml);
    expect(boundaries.length).toBe(2);
    for (const b of boundaries) {
      expect(b.eventDef).toBe('bpmn:TimerEventDefinition');
      // Host also has a normal outgoing edge straight down, so the timer offsets right of center.
      expect(b.cx).toBeGreaterThan(b.hostCenterX);
    }
    // First receive -> SubProcess (wide target): straight vertical parallel arrow (2 waypoints).
    expect(boundaries[0].outgoingWaypoints[0].length).toBe(2);
    // Second receive -> EndEvent (36x36 narrow target): clean 90-degree elbow into right side (3 waypoints).
    expect(boundaries[1].outgoingWaypoints[0].length).toBe(3);
  }, 60_000);

  test('non-boundary flows produce valid zero-warning, zero-overlap diagrams', async () => {
    const xml = buildBpmn(`main:
  steps:
    - init:
        assign:
          - n: 2
    - branch:
        if::e::v.n > 1:
          return: { big: true }
    - fallback:
        return: { big: false }
`);
    const { boundaries } = await inspectBpmnDiagrams(xml);
    expect(boundaries.length).toBe(0);
  }, 60_000);
});
