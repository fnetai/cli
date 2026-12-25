import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { validateRustFlowIR } from '../src/builder/runtimes/rust/flow-codegen.js';
import initFeaturesRust from '../src/builder/runtimes/rust/api/init-features.js';

function makeFlowIR(flowTriggers = {}, stepCommon = {}) {
  return {
    version: 1,
    project: { name: 'demo', runtime: 'rust' },
    flows: ['/main'],
    libs: [],
    nodes: {
      '/main': {
        kind: 'workflow',
        name: 'main',
        indexKey: '/main',
        params: [],
        ...(Object.keys(flowTriggers).length > 0 ? { triggers: flowTriggers } : {}),
        entryStep: '/main/s1',
        children: ['/main/s1'],
      },
      '/main/s1': {
        kind: 'return',
        name: 's1',
        indexKey: '/main/s1',
        next: null,
        children: [],
        payload: {},
        common: { return: 'ok', ...stepCommon },
      },
    },
  };
}

describe('Rust flow build-time refusals for unsupported triggers & keys (#460 Step 0)', () => {
  test('accepts flow-level skill: and agent:', () => {
    expect(() =>
      validateRustFlowIR(makeFlowIR({ skill: { flow: 'main', id: 'order' } }))
    ).not.toThrow();

    expect(() =>
      validateRustFlowIR(makeFlowIR({ agentDesk: { flow: 'main' } }))
    ).not.toThrow();
  });

  test('accepts flow-level tool:, resource:, prompt-template:, and tool changes:', () => {
    expect(() =>
      validateRustFlowIR(makeFlowIR({ tool: { flow: 'main', name: 'ping' } }))
    ).not.toThrow();

    expect(() =>
      validateRustFlowIR(makeFlowIR({ resource: { flow: 'main', uri: 'cafe://menu', name: 'menu' } }))
    ).not.toThrow();

    expect(() =>
      validateRustFlowIR(makeFlowIR({ promptTemplate: { flow: 'main', name: 'review' } }))
    ).not.toThrow();

    expect(() =>
      validateRustFlowIR(makeFlowIR({
        tool: { flow: 'main', name: 'place_order', changes: [{ uri: 'cafe://menu', variables: [], lists: false }] },
      }))
    ).not.toThrow();
  });

  test('refuses step-level page: modifier', () => {
    expect(() =>
      validateRustFlowIR(makeFlowIR({}, { page: { title: 'Demo' } }))
    ).toThrow(/Step \/main\/s1 uses 'page:', which requires a browser UI and is not supported in the Rust runtime\./);
  });

  test('initFeaturesRust accepts cli.a2a: true, { enabled: true }, and false on flows', async () => {
    const makeCtx = (a2a) => ({
      atom: {
        id: 'demo',
        type: 'workflow',
        doc: {
          name: 'demo',
          features: {
            runtime: { type: 'rust', async: true },
            cli: { a2a },
          },
        },
      },
      context: { dev: true, project: {} },
      setProgress: () => {},
    });

    await expect(initFeaturesRust(makeCtx(true))).resolves.toBeUndefined();
    await expect(initFeaturesRust(makeCtx({ enabled: true }))).resolves.toBeUndefined();
    await expect(initFeaturesRust(makeCtx(false))).resolves.toBeUndefined();
    await expect(initFeaturesRust(makeCtx({ enabled: false }))).resolves.toBeUndefined();
  });

  test('every FlowProgramIR flow trigger and step common key is explicitly supported or refused in Rust', () => {
    const irSource = fs.readFileSync(
      path.resolve(import.meta.dir, '../src/builder/flow-frontend/ir.js'),
      'utf8'
    );

    // Every flow trigger key serialized by serializeFlowNode()
    const flowTriggerBlock = irSource.match(/const triggers = omitUndefined\(\{([\s\S]*?)\}\);/);
    expect(flowTriggerBlock).not.toBeNull();
    const emittedTriggers = [...flowTriggerBlock[1].matchAll(/^\s*(\w+)\s*:/gm)].map((m) => m[1]).sort();
    expect(emittedTriggers).toEqual(['agentDesk', 'promptTemplate', 'resource', 'skill', 'tool']);

    // Every step common key serialized by serializeCommon()
    const commonBlock = irSource.match(/function serializeCommon\(node\) \{([\s\S]*?)return common;\n\}/);
    expect(commonBlock).not.toBeNull();
    const emittedCommon = [...commonBlock[1].matchAll(/common\.(\w+)\s*=/g)].map((m) => m[1]).sort();
    expect(emittedCommon).toEqual([
      'assert',
      'assign',
      'export',
      'output',
      'page',
      'print',
      'result',
      'return',
      'signal',
      'sleep',
      'wait',
    ]);
  });
});
