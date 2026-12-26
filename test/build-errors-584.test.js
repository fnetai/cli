import { describe, test, expect, afterAll } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(REPO_ROOT, 'src', 'fnet-cli', 'index.js');

const tmpDirs = [];
function makeTmpProject(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-build-err-584-'));
  tmpDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

function runFnetBuild(cwd) {
  const res = spawnSync(process.execPath, [FNET_CLI, 'build', '--mode', 'file'], {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, NO_COLOR: '1' },
  });
  return {
    status: res.status,
    output: `${res.stdout || ''}\n${res.stderr || ''}`,
  };
}

afterAll(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe('Clear build errors for malformed list blocks and main: (#584)', () => {
  test('parallel: given a map reports step path, kind and keys without leaking values', () => {
    const dir = makeTmpProject({
      'fnet.yml': `name: err-parallel\nfeatures:\n  runtime:\n    type: bun\n  app: false\n`,
      'fnet/flows.yaml': `main:\n  steps:\n    - fanout:\n        parallel:\n          branches:\n            - a:\n                assign:\n                  - x: SECRET_VAL_1\n`,
    });
    const res = runFnetBuild(dir);
    expect(res.status).not.toBe(0);
    expect(res.output).toContain('/main/fanout');
    expect(res.output).toContain('parallel:');
    expect(res.output).toContain('list');
    expect(res.output).toContain('a map with keys branches');
    expect(res.output).not.toContain('SECRET_VAL_1');
  }, 60_000);

  test('steps: given a map at top level reports flow, kind and keys without leaking values', () => {
    const dir = makeTmpProject({
      'fnet.yml': `name: err-steps-top\nfeatures:\n  runtime:\n    type: bun\n  app: false\n`,
      'fnet/flows.yaml': `main:\n  steps:\n    first:\n      assign:\n        - secret: SECRET_VAL_2\n`,
    });
    const res = runFnetBuild(dir);
    expect(res.status).not.toBe(0);
    expect(res.output).toContain("flow 'main'");
    expect(res.output).toContain('must be a list');
    expect(res.output).toContain('a map with keys first');
    expect(res.output).not.toContain('SECRET_VAL_2');
  }, 60_000);

  test('steps: given a map inside try: reports step path, kind and keys without leaking values', () => {
    const dir = makeTmpProject({
      'fnet.yml': `name: err-steps-nested\nfeatures:\n  runtime:\n    type: bun\n  app: false\n`,
      'fnet/flows.yaml': `main:\n  steps:\n    - wrap:\n        try:\n          steps:\n            inner:\n              assign:\n                - secret: SECRET_VAL_2B\n        except:\n          return: failed\n`,
    });
    const res = runFnetBuild(dir);
    expect(res.status).not.toBe(0);
    expect(res.output).toContain('/main/wrap/try');
    expect(res.output).toContain('steps:');
    expect(res.output).toContain('a map with keys inner');
    expect(res.output).not.toContain('SECRET_VAL_2B');
  }, 60_000);

  test('switch: given a map reports step path, kind and keys without leaking values', () => {
    const dir = makeTmpProject({
      'fnet.yml': `name: err-switch\nfeatures:\n  runtime:\n    type: bun\n  app: false\n`,
      'fnet/flows.yaml': `main:\n  steps:\n    - choose:\n        switch:\n          case1:\n            condition: SECRET_VAL_3\n`,
    });
    const res = runFnetBuild(dir);
    expect(res.status).not.toBe(0);
    expect(res.output).toContain('/main/choose');
    expect(res.output).toContain('switch:');
    expect(res.output).toContain('list');
    expect(res.output).toContain('a map with keys case1');
    expect(res.output).not.toContain('SECRET_VAL_3');
  }, 60_000);

  test('main: in fnet.yml given an inline flow map mentions main:, keys, and flows: without leaking values', () => {
    const dir = makeTmpProject({
      'fnet.yml': `name: err-main-obj\nfeatures:\n  runtime:\n    type: bun\n  app: false\nmain:\n  steps:\n    - s:\n        return: SECRET_VAL_4\n`,
    });
    const res = runFnetBuild(dir);
    expect(res.status).not.toBe(0);
    expect(res.output).toContain('main:');
    expect(res.output).toContain('fnet.yml');
    expect(res.output).toContain('a map with keys steps');
    expect(res.output).toContain('flows:');
    expect(res.output).not.toContain('SECRET_VAL_4');
  }, 60_000);

  test('main: in fnet.yml given a number or list reports kind without leaking values', () => {
    const numDir = makeTmpProject({
      'fnet.yml': `name: err-main-num\nfeatures:\n  runtime:\n    type: bun\n  app: false\nmain: 987654\n`,
    });
    const numRes = runFnetBuild(numDir);
    expect(numRes.status).not.toBe(0);
    expect(numRes.output).toContain('main:');
    expect(numRes.output).toContain('a number');
    expect(numRes.output).not.toContain('987654');

    const listDir = makeTmpProject({
      'fnet.yml': `name: err-main-list\nfeatures:\n  runtime:\n    type: bun\n  app: false\nmain:\n  - SECRET_LIST_A\n  - SECRET_LIST_B\n`,
    });
    const listRes = runFnetBuild(listDir);
    expect(listRes.status).not.toBe(0);
    expect(listRes.output).toContain('main:');
    expect(listRes.output).toContain('a list');
    expect(listRes.output).not.toContain('SECRET_LIST_A');
    expect(listRes.output).not.toContain('SECRET_LIST_B');
  }, 60_000);

  test('falsy parallel values (false, "", 0) and main: false keep building as on main', () => {
    for (const val of ['false', '""', '0']) {
      const dir = makeTmpProject({
        'fnet.yml': `name: ok-falsy-par\nfeatures:\n  runtime:\n    type: bun\n  app: false\n`,
        'fnet/flows.yaml': `main:\n  steps:\n    - fanout:\n        parallel: ${val}\n`,
      });
      const res = runFnetBuild(dir);
      expect(res.status).toBe(0);
    }

    const mainFalseDir = makeTmpProject({
      'fnet.yml': `name: ok-main-false\nfeatures:\n  runtime:\n    type: bun\n  app: false\nmain: false\n`,
      'fnet/flows.yaml': `main:\n  steps:\n    - done:\n        return: ok\n`,
    });
    const mainFalseRes = runFnetBuild(mainFalseDir);
    expect(mainFalseRes.status).toBe(0);
  }, 60_000);
});
