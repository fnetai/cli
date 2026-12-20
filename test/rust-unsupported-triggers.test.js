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
  test('refuses flow-level resource:, prompt-template:, skill:, agent:, and tool changes:', () => {
    expect(() =>
      validateRustFlowIR(makeFlowIR({ resource: { flow: 'main', uri: 'cafe://menu', name: 'menu' } }))
    ).toThrow(/Flow 'main' uses 'resource:' \(MCP resource\), which is not supported in the Rust flow runtime yet\./);

    expect(() =>
      validateRustFlowIR(makeFlowIR({ promptTemplate: { flow: 'main', name: 'review' } }))
    ).toThrow(/Flow 'main' uses 'prompt-template:' \(MCP prompt template\), which is not supported in the Rust flow runtime yet\./);

    expect(() =>
      validateRustFlowIR(makeFlowIR({ skill: { flow: 'main', id: 'order' } }))
    ).toThrow(/Flow 'main' uses 'skill:' \(A2A skill\), which is not supported in the Rust flow runtime yet\./);

    expect(() =>
      validateRustFlowIR(makeFlowIR({ agentDesk: { flow: 'main' } }))
    ).toThrow(/Flow 'main' uses 'agent:' \(A2A front desk\), which is not supported in the Rust flow runtime yet\./);

    expect(() =>
      validateRustFlowIR(makeFlowIR({
        tool: { flow: 'main', name: 'place_order', changes: [{ uri: 'cafe://menu', variables: [], lists: false }] },
      }))
    ).toThrow(/Flow 'main' uses 'changes:' \(MCP resource change notifications\), which is not supported in the Rust flow runtime yet\./);
  });

  test('continues to accept flow-level tool: without changes:', () => {
    expect(() =>
      validateRustFlowIR(makeFlowIR({ tool: { flow: 'main', name: 'ping' } }))
    ).not.toThrow();
  });

  test('refuses step-level page: modifier', () => {
    expect(() =>
      validateRustFlowIR(makeFlowIR({}, { page: { title: 'Demo' } }))
    ).toThrow(/Step \/main\/s1 uses 'page:', which requires a browser UI and is not supported in the Rust runtime\./);
  });

  test('initFeaturesRust refuses cli.a2a: true and cli.a2a: { enabled: true }, accepts false', async () => {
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

    await expect(initFeaturesRust(makeCtx(true))).rejects.toThrow(
      /Feature 'cli\.a2a' \(A2A agent mode\) is not supported in the Rust runtime yet\./
    );
    await expect(initFeaturesRust(makeCtx({ enabled: true }))).rejects.toThrow(
      /Feature 'cli\.a2a' \(A2A agent mode\) is not supported in the Rust runtime yet\./
    );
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
