import { describe, expect, test } from 'bun:test';
import {
  STEP_CAPABILITIES,
  buildLibraryView,
  buildStepView,
  getStepCapabilities,
} from '../src/builder/runtimes/bun/block-views.js';
import { sealStrictViews } from '../src/builder/common/render-template.js';

function assertNoUndefined(val, path = 'stepView') {
  if (val === undefined) {
    throw new Error(`Found undefined at ${path}`);
  }
  if (Array.isArray(val)) {
    val.forEach((item, i) => assertNoUndefined(item, `${path}[${i}]`));
    return;
  }
  if (val && typeof val === 'object') {
    for (const [k, v] of Object.entries(val)) {
      assertNoUndefined(v, `${path}.${k}`);
    }
  }
}

const baseFlowView = {
  formEnabled: true,
  backEnabled: false,
  historyEnabled: false,
  secretsEnabled: false,
  receiveAskEnabled: false,
  printSteps: false,
  printStepsTimestamp: false,
  printRunners: false,
  printFormMounts: false,
  printModuleFinalNext: false,
  cjsCompat: false,
};

function makeNode(type, extra = {}) {
  return {
    type,
    name: `s_${type}`,
    indexKey: `/main/s_${type}`,
    codeKey: `B_0_0_${type}`,
    typeId: `T_${type}`,
    parent: { typeId: 'T_parent' },
    workflow: { name: 'main' },
    childs: [],
    hasEndModifiers: false,
    endIsPassed: false,
    hasModules: false,
    definesAfterWait: false,
    context: {
      transform: {},
      ...(extra.context || {}),
    },
    ...(extra.node || {}),
  };
}

describe('Bun flow block-views (#536 Step b)', () => {
  test('STEP_CAPABILITIES covers all 21 kinds with closed 7-group flags', () => {
    const kinds = Object.keys(STEP_CAPABILITIES).sort();
    expect(kinds).toEqual([
      'assign', 'call', 'for', 'form', 'http', 'modules', 'new', 'next',
      'output', 'parallel', 'pipeline', 'raise', 'receive', 'retry', 'return',
      'schedule', 'signal', 'steps', 'switch', 'tryexcept', 'wait',
    ]);

    const simple = ['assign', 'modules', 'next', 'output', 'return', 'signal', 'wait'];
    for (const k of simple) {
      expect(STEP_CAPABILITIES[k].template).toBe('simple');
      expect(STEP_CAPABILITIES[k].goesOn).toBe(true);
      expect(STEP_CAPABILITIES[k].hasResult).toBe(false);
    }

    for (const k of ['call', 'http', 'new', 'parallel', 'pipeline']) {
      expect(STEP_CAPABILITIES[k].hasResult).toBe(true);
      expect(STEP_CAPABILITIES[k].goesOn).toBe(true);
    }

    for (const k of ['retry', 'schedule']) {
      expect(STEP_CAPABILITIES[k].assigns).toBe(false);
      expect(STEP_CAPABILITIES[k].signals).toBe(false);
      expect(STEP_CAPABILITIES[k].goesOn).toBe(true);
    }

    expect(STEP_CAPABILITIES.form.goesOn).toBe(false);
    expect(STEP_CAPABILITIES.form.waitForNext).toBe(true);
    expect(STEP_CAPABILITIES.form.answers).toBe(true);
    expect(STEP_CAPABILITIES.steps.endsWithChildren).toBe(true);
    expect(STEP_CAPABILITIES.raise.goesOn).toBe(false);
    expect(STEP_CAPABILITIES.receive.goesOn).toBe(false);
    expect(() => getStepCapabilities('bogus')).toThrow(/Unknown Bun flow step kind/);
  });

  test('buildStepView produces complete undefined-free views with per-kind payloads', () => {
    for (const kind of Object.keys(STEP_CAPABILITIES)) {
      const view = buildStepView(makeNode(kind), { flowView: baseFlowView });
      assertNoUndefined(view);
      const sealed = sealStrictViews({ stepView: view }, `${kind}.js.njk`);
      expect(() => sealed.stepView.nonExistentKey).toThrow(/Unknown key "nonExistentKey"/);
      if (kind === 'call' || kind === 'new' || kind === 'form') {
        expect(Object.hasOwn(view, 'library')).toBe(true);
      } else {
        expect(Object.hasOwn(view, 'library')).toBe(false);
      }
    }
  });

  test('hasNew and hasContext distinguish empty string from absent', () => {
    const absent = buildStepView(makeNode('call'), { flowView: baseFlowView });
    expect(absent.payload.hasNew).toBe(false);
    expect(absent.payload.hasContext).toBe(false);

    const empty = buildStepView(
      makeNode('call', { context: { transform: { new: '', context: '""' } } }),
      { flowView: baseFlowView }
    );
    expect(empty.payload.hasNew).toBe(true);
    expect(empty.payload.newTruthy).toBe(false);
    expect(empty.payload.hasContext).toBe(true);
  });

  test('buildLibraryView computes importKind and defaultMode for #148/#157 and use:', () => {
    const cjsFlow = { ...baseFlowView, cjsCompat: true };

    const readsPart = buildLibraryView(
      makeNode('call', {
        context: {
          lib: { type: 'atom', atom: { protocol: 'npm:', name: 'pkg', relativePath: 'pkg' } },
          transform: { import: 'npm:pkg', libExp: 'LIBRARY.foo', libMember: 'foo' },
        },
      }),
      cjsFlow
    );
    expect(readsPart.importKind).toBe('default');
    expect(readsPart.defaultMode).toBe('reads-part');

    const unwrap = buildLibraryView(
      makeNode('call', {
        context: {
          lib: { type: 'atom', atom: { protocol: 'npm:', name: 'pkg', relativePath: 'pkg' } },
          transform: {},
        },
      }),
      cjsFlow
    );
    expect(unwrap.importKind).toBe('default');
    expect(unwrap.defaultMode).toBe('unwrap-default');

    const useNode = makeNode('call', {
      node: { target: { atom: { protocol: 'use:' } } },
      context: { lib: { type: 'atom', atom: { protocol: 'use:', name: 'e::Date' } }, transform: {} },
    });
    const useView = buildStepView(useNode, { flowView: baseFlowView });
    expect(useView.library.importKind).toBe('use');
    expect(useView.payload.targetIsUseProtocol).toBe(true);
  });

  test('wait decisions preserve Bun semantics including raise and form', () => {
    const stepsWait = buildStepView(
      makeNode('steps', {
        node: { hasEndModifiers: true, endIsPassed: true },
        context: { transform: { wait: 'sig' }, next: { indexKey: '/main/b', codeKey: 'B', definition: {} } },
      }),
      { flowView: baseFlowView }
    );
    expect(stepsWait.wait.waitsOnSteps).toBe(true);
    expect(stepsWait.wait.waitsAtEnd).toBe(true);
    expect(stepsWait.handsOn).toBe(true);

    const formWait = buildStepView(makeNode('form'), { flowView: baseFlowView });
    expect(formWait.wait.waits).toBe(true);
    expect(formWait.wait.waitsOnSteps).toBe(false);
    expect(formWait.caps.goesOn).toBe(false);

    const raiseWait = buildStepView(
      makeNode('raise', {
        context: { transform: { wait: 'sig' }, next: { indexKey: '/main/b', codeKey: 'B', definition: {} } },
      }),
      { flowView: baseFlowView }
    );
    expect(raiseWait.wait.waits).toBe(true);
  });
});
