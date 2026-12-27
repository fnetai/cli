import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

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
});
