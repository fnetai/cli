// #486: an atom target says who answers the asks of the flows it lets run (params.roles,
// params.direct) and binds the secrets the project declares (params.secrets), in the same
// PUT …/runs (AS3, VT5 of fnetai/atom); and the deploy warns, before sending anything, of an
// ask role it does not map and a declared secret it does not bind.
import { describe, test, expect } from 'bun:test';
import { askedOf, asksOf, planOf, warningsOf } from '../src/builder/deploy/atom/asked.js';

const target = (params) => ({ name: 'atom', params: { name: '@demo/hello', ...params } });
const doc = {
  entries: { host: { file: 'dist/host/esm/index.js', flows: ['greet', 'approve', 'secret-check'] } },
  secrets: ['demo_secret'],
};

describe('askedOf: roles, direct, secrets', () => {
  test('read with runs', () => {
    const asked = askedOf(target({
      runs: ['approve'],
      roles: { 'demo-approver': ['group:group/administrators'], finance: 'user:1uWfK5VM5jRF' },
      direct: true,
      secrets: { demo_secret: 'demo-secret', other: { secret: 'x', version: 2 } },
    }));
    expect(asked.roles).toEqual({ 'demo-approver': ['group:group/administrators'], finance: ['user:1uWfK5VM5jRF'] });
    expect(asked.direct).toBe(true);
    expect(asked.secrets).toEqual({ demo_secret: 'demo-secret', other: { secret: 'x', version: 2 } });
  });

  test('a target without them reads as before', () => {
    const asked = askedOf(target({ runs: true }));
    expect(asked).toEqual({ runs: true, addresses: [] });
  });

  test('they go with runs', () => {
    expect(() => askedOf(target({ roles: { a: ['group:x'] } }))).toThrow(/params.roles and no params.runs/);
    expect(() => askedOf(target({ secrets: {} }))).toThrow(/params.secrets and no params.runs/);
  });

  test('each form an Atom refuses is refused here', () => {
    for (const roles of [[], 'a', {}, { Finance: ['group:x'] }, { a: [] }, { a: ['administrators'] }, { a: ['user:x', 'user:x'] }]) {
      expect(() => askedOf(target({ runs: true, roles }))).toThrow(/params.roles/);
    }
    expect(() => askedOf(target({ runs: true, direct: 'yes' }))).toThrow(/params.direct/);
    for (const secrets of [[], 'x', { 'Bad-Name': 'x' }, { a: '' }, { a: { secret: 'x' } }, { a: { secret: 'x', version: 1, more: 1 } }]) {
      expect(() => askedOf(target({ runs: true, secrets }))).toThrow(/params.secrets/);
    }
  });
});

describe('planOf', () => {
  test('carries them into runs', () => {
    const asked = askedOf(target({ runs: ['approve', 'secret-check'], roles: { r: ['group:group/administrators'] }, secrets: { demo_secret: 'demo-secret' } }));
    const plan = planOf({ target: target({}), asked, name: '@demo/hello', doc });
    expect(plan.runs).toEqual({
      file: 'package/dist/host/esm/index.js',
      flows: ['approve', 'secret-check'],
      roles: { r: ['group:group/administrators'] },
      secrets: { demo_secret: 'demo-secret' },
    });
  });

  test('a secret the project does not declare is refused before anything is sent', () => {
    const asked = askedOf(target({ runs: true, secrets: { pay_key: 'x' } }));
    expect(() => planOf({ target: target({}), asked, name: '@demo/hello', doc })).toThrow(/binds "pay_key" in params.secrets, which the project does not declare.*declares "demo_secret"/);
  });
});

describe('asksOf and warningsOf', () => {
  const content = {
    $play: { steps: [] },
    greet: { steps: [{ build: { return: 1 } }] },
    approve: { steps: [{ approval: { receive: { ask: { of: 'demo-approver', say: 'ok?' } } } }] },
    'two-asks': { steps: [{ a: { receive: { ask: { of: ['finance', 'e::v.who', 'user:abc'] } } } }] },
  };

  test('asksOf finds the roles a flow names, not an expression', () => {
    const asks = asksOf(content);
    expect(asks.get('approve')).toEqual(['demo-approver']);
    expect(asks.get('two-asks')).toEqual(['finance', 'user:abc']);
    expect(asks.has('greet')).toBe(false);
  });

  test('an unmapped role and an unbound secret are warned of', () => {
    const asked = askedOf(target({ runs: ['approve'] }));
    const plan = planOf({ target: target({}), asked, name: '@demo/hello', doc });
    const lines = warningsOf({ target: target({}), plan, asks: asksOf(content), doc });
    expect(lines.length).toBe(2);
    expect(lines[0]).toMatch(/lets approve run, whose ask is of the role demo-approver, and params.roles does not map it/);
    expect(lines[1]).toMatch(/does not bind "demo_secret"/);
  });

  test('nothing is warned of when all is said', () => {
    const asked = askedOf(target({ runs: ['approve'], roles: { 'demo-approver': ['group:group/administrators'] }, secrets: { demo_secret: 'demo-secret' } }));
    const plan = planOf({ target: target({}), asked, name: '@demo/hello', doc });
    expect(warningsOf({ target: target({}), plan, asks: asksOf(content), doc })).toEqual([]);
  });

  test('an ask that names user: itself needs direct: true', () => {
    const docTwo = { entries: { host: { file: 'dist/host/esm/index.js', flows: ['two-asks'] } } };
    const asked = askedOf(target({ runs: ['two-asks'], roles: { finance: ['group:x'] } }));
    const plan = planOf({ target: target({}), asked, name: '@demo/hello', doc: docTwo });
    expect(warningsOf({ target: target({}), plan, asks: asksOf(content), doc: docTwo })).toEqual([
      "atom: the target 'atom' lets two-asks run, whose ask names user:abc itself, and does not say direct: true: the run will fail where it asks.",
    ]);
    const direct = planOf({ target: target({}), asked: askedOf(target({ runs: ['two-asks'], roles: { finance: ['group:x'] }, direct: true })), name: '@demo/hello', doc: docTwo });
    expect(warningsOf({ target: target({}), plan: direct, asks: asksOf(content), doc: docTwo })).toEqual([]);
  });

  test('a target that lets nothing run is not warned of', () => {
    const plan = planOf({ target: target({}), asked: askedOf(target({})), name: '@demo/hello', doc });
    expect(warningsOf({ target: target({}), plan, asks: asksOf(content), doc })).toEqual([]);
  });
});
