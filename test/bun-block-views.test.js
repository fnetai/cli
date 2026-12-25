import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  STEP_CAPABILITIES,
  buildLibraryView,
  buildStepView,
  getStepCapabilities,
} from '../src/builder/runtimes/bun/block-views.js';
import { sealStrictViews } from '../src/builder/common/render-template.js';

const CLI_ENTRY = path.resolve(import.meta.dir, '..', 'src', 'fnet-cli', 'index.js');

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

const makeChild = (key = 'c0') => ({
  name: key,
  indexKey: `/main/${key}`,
  codeKey: `B_0_0_${key}`,
  definition: {},
  context: { transform: {} },
});

function makeNode(type, extra = {}) {
  const defaultAtomLib = { type: 'atom', atom: { protocol: 'src:', name: 'src:x', relativePath: './x.js' } };
  const defaultsByType = {
    call: { context: { lib: defaultAtomLib, transform: {} } },
    new: { context: { lib: defaultAtomLib, transform: { new: '[]' } } },
    form: { context: { lib: defaultAtomLib, transform: {} } },
    http: { context: { transform: { http: { url: '"http://x"', method: 'GET', headers: '{}', timeout: 30000 } } } },
    pipeline: { context: { binaryName: 'cat', pipelineFormat: 'json', transform: {} } },
    for: { context: { transform: { for: { as: 'item', in: '[]' } } } },
    parallel: { context: { transform: { strategy: 'all' } } },
    retry: {
      node: { childs: [makeChild('body')] },
      context: { transform: { retry: { attempts: 3, delay: 1000, backoff: 'exponential' } } },
    },
    schedule: {
      node: { childs: [makeChild('task')] },
      context: { transform: { schedule: { cron: '"* * * * *"', enabled: true } } },
    },
    raise: { context: { transform: { raise: '"boom"' } } },
    tryexcept: { context: { try: makeChild('try'), except: makeChild('except'), transform: {} } },
  };
  const d = defaultsByType[type] || {};
  return {
    type,
    name: `s_${type}`,
    indexKey: `/main/s_${type}`,
    codeKey: `B_0_0_${type}`,
    typeId: `T_${type}`,
    parent: { typeId: 'T_parent' },
    workflow: { name: 'main' },
    childs: d.node?.childs || [],
    hasEndModifiers: false,
    endIsPassed: false,
    hasModules: false,
    definesAfterWait: false,
    context: {
      transform: {},
      ...(d.context || {}),
      ...(extra.context || {}),
    },
    ...(extra.node || {}),
  };
}

describe('Bun flow block-views (#536)', () => {
  test('STEP_CAPABILITIES covers all 21 kinds with closed 7-group flags and closesWayBack', () => {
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
      expect(STEP_CAPABILITIES[k].closesWayBack).toBe(true);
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
    expect(STEP_CAPABILITIES.form.closesWayBack).toBe(false);
    expect(STEP_CAPABILITIES.schedule.closesWayBack).toBe(false);
    expect(STEP_CAPABILITIES.steps.endsWithChildren).toBe(true);
    expect(STEP_CAPABILITIES.raise.goesOn).toBe(false);
    expect(STEP_CAPABILITIES.receive.goesOn).toBe(false);
    expect(() => getStepCapabilities('bogus')).toThrow(/Unknown Bun flow step kind/);
  });

  test('buildStepView produces complete undefined-free views with per-kind payloads', () => {
    for (const kind of Object.keys(STEP_CAPABILITIES)) {
      const view = buildStepView(makeNode(kind), { flowView: baseFlowView });
      assertNoUndefined(view);
      expect(Object.hasOwn(view, 'hasPageTitle')).toBe(false);
      expect(Object.hasOwn(view, 'backFalse')).toBe(false);
      const sealed = sealStrictViews({ stepView: view }, `${kind}.js.njk`);
      expect(() => sealed.stepView.nonExistentKey).toThrow(/Unknown key "nonExistentKey"/);
      if (kind === 'call' || kind === 'new' || kind === 'form') {
        expect(Object.hasOwn(view, 'library')).toBe(true);
      } else {
        expect(Object.hasOwn(view, 'library')).toBe(false);
      }
      if (kind === 'form') {
        expect(view.payload.backFalse).toBe(false);
      }
    }
  });

  test('need() throws on missing required fields instead of emitting null or defaults', () => {
    expect(() => buildStepView(makeNode('http', { context: { transform: { http: {} } } }), { flowView: baseFlowView })).toThrow(/has no http\.url/);
    expect(() => buildStepView(makeNode('for', { context: { transform: { for: { as: 'x' } } } }), { flowView: baseFlowView })).toThrow(/has no for\.in/);
    expect(() => buildStepView(makeNode('parallel', { context: { transform: {} } }), { flowView: baseFlowView })).toThrow(/has no strategy/);
    expect(() => buildStepView(makeNode('retry', { node: { childs: [] }, context: { transform: { retry: { attempts: 2, delay: 10, backoff: 'fixed' } } } }), { flowView: baseFlowView })).toThrow(/has no child/);
    expect(() => buildStepView(makeNode('schedule', { node: { childs: [] }, context: { transform: { schedule: { cron: '"* * * * *"', enabled: true } } } }), { flowView: baseFlowView })).toThrow(/has no child/);
    expect(() => buildStepView(makeNode('tryexcept', { context: { try: null, except: makeChild('e'), transform: {} } }), { flowView: baseFlowView })).toThrow(/has no try child/);
    expect(() => buildStepView(makeNode('raise', { context: { transform: {} } }), { flowView: baseFlowView })).toThrow(/has no raise/);
    expect(() => buildStepView(makeNode('pipeline', { context: { binaryName: undefined, pipelineFormat: 'json', transform: {} } }), { flowView: baseFlowView })).toThrow(/has no binaryName/);
  });

  test('hasNew and hasContext distinguish empty string from absent', () => {
    const absent = buildStepView(makeNode('call'), { flowView: baseFlowView });
    expect(absent.payload.hasNew).toBe(false);
    expect(absent.payload.hasContext).toBe(false);

    const empty = buildStepView(
      makeNode('call', { context: { lib: { type: 'atom', atom: { protocol: 'src:', name: 'src:x', relativePath: './x.js' } }, transform: { new: '', context: '""' } } }),
      { flowView: baseFlowView }
    );
    expect(empty.payload.hasNew).toBe(true);
    expect(empty.payload.newTruthy).toBe(false);
    expect(empty.payload.hasContext).toBe(true);
  });

  test('buildLibraryView computes importKind/defaultMode, handles use:, and throws on unknown/missing libs', () => {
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

    // `call: use:e::Date` has ctx.lib undefined after lowering and target.atom.protocol === 'use:'
    const useNoLib = makeNode('call', {
      node: { target: { atom: { protocol: 'use:', name: 'e::Date' } } },
      context: { lib: undefined, transform: {} },
    });
    const useView = buildStepView(useNoLib, { flowView: baseFlowView });
    expect(useView.library.type).toBe('inline-use');
    expect(useView.library.importKind).toBe('none');
    expect(useView.payload.targetIsUseProtocol).toBe(true);

    expect(() => buildLibraryView(makeNode('form', { context: { lib: undefined, transform: {} } }), baseFlowView)).toThrow(/no resolved library/);
    expect(() => buildLibraryView(makeNode('call', { context: { lib: { type: 'bogus' }, transform: {} } }), baseFlowView)).toThrow(/unsupported library type/);
    expect(() => buildLibraryView(makeNode('form', { context: { lib: { type: 'subworkflow', indexKey: '/sub', codeKey: 'B_1' }, transform: {} } }), baseFlowView)).toThrow(/cannot target subworkflow/);
    expect(() => buildLibraryView(makeNode('call', { context: { lib: { type: 'atom', atom: { protocol: 'ac:', name: 'old' } }, transform: {} } }), baseFlowView)).toThrow(/no relativePath/);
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

    const formWait = buildStepView(makeNode('form', { context: { lib: { type: 'atom', atom: { protocol: 'src:', name: 'src:f', relativePath: './f.js' } }, transform: { back: false } } }), { flowView: { ...baseFlowView, backEnabled: true } });
    expect(formWait.wait.waits).toBe(true);
    expect(formWait.wait.waitsOnSteps).toBe(false);
    expect(formWait.caps.goesOn).toBe(false);
    expect(formWait.closesWayBack).toBe(false);
    expect(formWait.payload.backFalse).toBe(true);

    const raiseWait = buildStepView(
      makeNode('raise', {
        context: { transform: { wait: 'sig', raise: '"boom"' }, next: { indexKey: '/main/b', codeKey: 'B', definition: {} } },
      }),
      { flowView: baseFlowView }
    );
    expect(raiseWait.wait.waits).toBe(true);
  });

  test('sealStrictViews seals list items on closed stepView arrays', () => {
    const callNode = makeNode('call', {
      node: { childs: [{ ...makeChild('mod0'), module: true }, makeChild('own0')] },
      context: {
        lib: { type: 'atom', atom: { protocol: 'src:', name: 'src:x', relativePath: './x.js' } },
        transform: { assign: [{ key: '"a"', value: '1' }], result: [{ key: '"r"', value: 'result' }] },
      },
    });
    const sealedCall = sealStrictViews({ stepView: buildStepView(callNode, { flowView: baseFlowView }) }, 'call.js.njk');
    expect(() => sealedCall.stepView.modules[0].typo).toThrow(/Unknown key "typo" on stepView\.modules\[0\]/);
    expect(() => sealedCall.stepView.ownChildren[0].typo).toThrow(/Unknown key "typo" on stepView\.ownChildren\[0\]/);
    expect(() => sealedCall.stepView.after.assign[0].typo).toThrow(/Unknown key "typo" on stepView\.after\.assign\[0\]/);
    expect(() => sealedCall.stepView.after.result[0].typo).toThrow(/Unknown key "typo" on stepView\.after\.result\[0\]/);

    const parNode = makeNode('parallel', {
      node: { childs: [makeChild('b0')] },
      context: { transform: { strategy: 'all' } },
    });
    const sealedPar = sealStrictViews({ stepView: buildStepView(parNode, { flowView: baseFlowView }) }, 'parallel.js.njk');
    expect(() => sealedPar.stepView.payload.children[0].typo).toThrow(/Unknown key "typo" on stepView\.payload\.children\[0\]/);
  });

  test('findNodeCallTarget ignores subworkflows only when from: or import: is truthy (#536)', () => {
    const buildCallStep = (flowsYaml, blockFile = 'B_0_0_call.js') => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-call-target-'));
      try {
        fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
        fs.writeFileSync(
          path.join(dir, 'fnet.yml'),
          'name: call-target-chk\nfeatures:\n  s::runtime.type: bun\n  app: false\n  cli: false\n'
        );
        fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml);
        execFileSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: dir, stdio: 'pipe' });
        return fs.readFileSync(path.join(dir, '.workspace', 'bun', 'src', 'default', 'blocks', blockFile), 'utf8');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    };

    const orderFlow = 'order:\n  steps:\n    - one:\n        return: 1\n';

    // 1. import: npm:dayjs (package used nowhere else), call: order -> imports order from dayjs
    const case1 = buildCallStep(`main:\n  steps:\n    - s:\n        import: npm:dayjs\n        call: order\n${orderFlow}`);
    expect(case1).toContain('import { order as LIBRARY } from "dayjs";');
    expect(case1).toContain('const lib = LIBRARY;');

    // 2. import: npm:dayjs (package also used by another step), call: order -> imports order from dayjs
    const case2 = buildCallStep(`main:\n  steps:\n    - s:\n        import: npm:dayjs\n        call: order\n    - other:\n        call: npm:dayjs\n${orderFlow}`);
    expect(case2).toContain('import { order as LIBRARY } from "dayjs";');
    expect(case2).toContain('const lib = LIBRARY;');

    // 3. new: [] + import: npm:dayjs, call: order -> imports default from dayjs and instantiates it
    const case3 = buildCallStep(`main:\n  steps:\n    - s:\n        new: []\n        import: npm:dayjs\n        call: order\n${orderFlow}`);
    expect(case3).toContain('import { default as LIBRARY } from "dayjs";');
    expect(case3).toContain('const LibClass = LIBRARY;');
    expect(case3).not.toContain('unsupported lib type');

    // 4. from: left empty (null), call: order -> still calls the subworkflow order
    const case4 = buildCallStep(`main:\n  steps:\n    - s:\n        from:\n        call: order\n${orderFlow}`);
    expect(case4).toContain('import { default as B_1_subworkflow } from "../B_1_subworkflow.js";');
    expect(case4).toContain('const lib = B_1_subworkflow;');

    // 5. import: '' (empty string), call: order -> still calls the subworkflow order
    const case5 = buildCallStep(`main:\n  steps:\n    - s:\n        import: ""\n        call: order\n${orderFlow}`);
    expect(case5).toContain('import { default as B_1_subworkflow } from "../B_1_subworkflow.js";');
    expect(case5).toContain('const lib = B_1_subworkflow;');
  }, 60_000);
});
