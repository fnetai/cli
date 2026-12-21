// #487: an atom target writes triggers that run its flows by a time (every, at) or by a change
// (on), after its addresses; checked for their form (TR2, TR3, TR15 of fnetai/atom) before any
// target runs, and against the build before anything is sent.
import { describe, test, expect } from 'bun:test';
import { askedOf, asksToRun, planOf } from '../src/builder/deploy/atom/asked.js';

const target = (params) => ({ name: 'atom', params: { name: '@demo/hello', ...params } });
const doc = { entries: { host: { file: 'dist/host/esm/index.js', flows: ['greet', 'on-change'] } } };

describe('askedOf: triggers', () => {
  test('one trigger, or a list', () => {
    expect(askedOf(target({ runs: true, triggers: { name: 'hello-every-minute', flow: 'greet', every: 60 } })).triggers)
      .toEqual([{ name: 'hello-every-minute', flow: 'greet', every: 60 }]);
    const asked = askedOf(target({
      runs: true,
      triggers: [
        { name: 'nightly', flow: 'greet', every: 86400, at: 10800, params: { name: 'night' }, version: '^0.1.0', off: false },
        { name: 'changes', flow: 'on-change', on: { under: 'ZCRTBeL5GpQe', kinds: ['created'], types: ['atom.folder'] }, replace: true },
      ],
    }));
    expect(asked.triggers).toEqual([
      { name: 'nightly', flow: 'greet', every: 86400, at: 10800, params: { name: 'night' }, version: '^0.1.0', off: false },
      { name: 'changes', flow: 'on-change', on: { under: 'ZCRTBeL5GpQe', kinds: ['created'], types: ['atom.folder'] }, replace: true },
    ]);
  });

  test('a trigger asks a token that names flow.run', () => {
    expect(asksToRun(askedOf(target({ triggers: { name: 't', flow: 'greet', every: 60 } })))).toBe(true);
    expect(asksToRun(askedOf(target({})))).toBe(false);
  });

  test('each form an Atom refuses is refused here', () => {
    const bad = [
      [{ flow: 'greet', every: 60 }, /name:/],
      [{ name: 'a/b', flow: 'greet', every: 60 }, /name:/],
      [{ name: 't', every: 60 }, /no flow/],
      [{ name: 't', flow: 'greet' }, /does not say when it fires/],
      [{ name: 't', flow: 'greet', every: 60, on: { under: 'x' } }, /says both every: and on:/],
      [{ name: 't', flow: 'greet', every: 59 }, /every: 59/],
      [{ name: 't', flow: 'greet', every: 3600, at: 3600 }, /at: 3600/],
      [{ name: 't', flow: 'greet', on: { under: 'x' }, at: 0 }, /at belongs to a trigger by a time/],
      [{ name: 't', flow: 'greet', on: { where: 'x' } }, /on:/],
      [{ name: 't', flow: 'greet', on: { under: 'x', kinds: ['made'] } }, /on.kinds/],
      [{ name: 't', flow: 'greet', on: { under: 'x', types: [] } }, /on.types/],
      [{ name: 't', flow: 'greet', every: 60, params: [] }, /params:/],
      [{ name: 't', flow: 'greet', every: 60, version: 1.1 }, /Write it in quotes/],
      [{ name: 't', flow: 'greet', every: 60, version: 'v1' }, /neither a version nor a range/],
      [{ name: 't', flow: 'greet', every: 60, off: 'yes' }, /off:/],
      [{ name: 't', flow: 'greet', every: 60, cron: '* * * * *' }, /"cron", which a trigger of a target does not have/],
    ];
    for (const [trigger, message] of bad) expect(() => askedOf(target({ runs: true, triggers: trigger }))).toThrow(message);
    expect(() => askedOf(target({ runs: true, triggers: [{ name: 't', flow: 'greet', every: 60 }, { name: 't', flow: 'greet', every: 120 }] }))).toThrow(/names the trigger t twice/);
  });
});

describe('planOf: triggers', () => {
  test('what is written: the package, the flow, when', () => {
    const asked = askedOf(target({ runs: true, triggers: [
      { name: 'nightly', flow: 'greet', every: 86400, at: 10800, params: { name: 'night' } },
      { name: 'changes', flow: 'on-change', on: { under: 'ZCRTBeL5GpQe' }, off: true },
    ] }));
    const plan = planOf({ target: target({}), asked, name: '@demo/hello', doc });
    expect(plan.triggers).toEqual([
      { name: 'nightly', what: 'runs greet every 86400 s at 10800 s', replace: false, write: { name: 'nightly', runs: { of: '@demo/hello', flow: 'greet', params: { name: 'night' } }, every: 86400, at: 10800 } },
      { name: 'changes', what: 'runs on-change when an atom changes under ZCRTBeL5GpQe (off)', replace: false, write: { name: 'changes', runs: { of: '@demo/hello', flow: 'on-change' }, on: { under: 'ZCRTBeL5GpQe' }, off: true } },
    ]);
  });

  test('a flow the build cannot run, or runs does not let run, is refused before anything is sent', () => {
    expect(() => planOf({ target: target({}), asked: askedOf(target({ runs: true, triggers: { name: 't', flow: 'app', every: 60 } })), name: '@demo/hello', doc }))
      .toThrow(/trigger \(t\) that runs "app", which the build cannot run/);
    expect(() => planOf({ target: target({}), asked: askedOf(target({ runs: ['greet'], triggers: { name: 't', flow: 'on-change', every: 60 } })), name: '@demo/hello', doc }))
      .toThrow(/params.runs does not let that flow run/);
    expect(() => planOf({ target: target({}), asked: askedOf(target({ triggers: { name: 't', flow: 'greet', every: 60 } })), name: '@demo/hello', doc: {} }))
      .toThrow(/the build has no file an Atom runs/);
  });

  test('a target without triggers plans none', () => {
    expect(planOf({ target: target({}), asked: askedOf(target({ runs: true })), name: '@demo/hello', doc }).triggers).toEqual([]);
  });
});
