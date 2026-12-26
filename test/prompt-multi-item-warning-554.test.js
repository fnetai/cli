import { describe, test, expect, afterAll } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FNET_CLI = path.resolve(import.meta.dir, '../src/fnet-cli/index.js');
const TMP_DIRS = [];

function makeProject(name, runtime, flowsYaml) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `fnet-554-${runtime}-${name}-`)));
  TMP_DIRS.push(dir);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  runtime:\n    type: ${runtime}\n  app: false\n  cli: false\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  return dir;
}

function buildFile(dir) {
  return spawnSync(process.execPath, [FNET_CLI, 'build', '--mode', 'file'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 60_000,
  });
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe('fnetai/cli#554: warn on Bun and refuse on Rust for multi-item top-level prompt: list', () => {
  test('Bun warns on prompt: [q1, q2] shorthand without failing build', () => {
    const dir = makeProject(
      'p554short',
      'bun',
      `main:\n  steps:\n    - ask_two:\n        prompt:\n          - { type: input, name: a, message: "A?" }\n          - { type: input, name: b, message: "B?" }\n        result: ans\n    - done: { return: v::ans }\n`
    );
    const res = buildFile(dir);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toContain('Warning: Step /main/ask_two: prompt: received 2 top-level list items');
    expect(res.stderr).toContain('prompt: [[q1, q2, ...]]');
    expect(res.stderr).toContain('Only the first question is asked.');
  }, 60_000);

  test('Bun warns on call: npm:@fnet/prompt with multi-item args: list without failing build', () => {
    const dir = makeProject(
      'p554call',
      'bun',
      `main:\n  steps:\n    - ask_call:\n        call: npm:@fnet/prompt\n        args:\n          - { type: input, name: a, message: "A?" }\n          - { type: input, name: b, message: "B?" }\n        result: ans\n    - done: { return: v::ans }\n`
    );
    const res = buildFile(dir);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toContain('Warning: Step /main/ask_call: prompt: received 2 top-level list items');
    expect(res.stderr).toContain('prompt: [[q1, q2, ...]]');
    expect(res.stderr).toContain('Only the first question is asked.');
  }, 60_000);

  test('Bun emits no multi-item warning for prompt: [[q1, q2]] or single prompt object', () => {
    const dir = makeProject(
      'p554ok',
      'bun',
      `main:\n  steps:\n    - ask_nested:\n        prompt:\n          - - { type: input, name: a, message: "A?" }\n            - { type: input, name: b, message: "B?" }\n        result: two\n    - ask_one:\n        prompt: { type: input, name: c, message: "C?" }\n        result: one\n    - done: { return: { two: v::two, one: v::one } }\n`
    );
    const res = buildFile(dir);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).not.toContain('top-level list items');
  }, 60_000);

  test('Rust still refuses prompt: [q1, q2] at build time with the same shared message', () => {
    const dir = makeProject(
      'p554rust',
      'rust',
      `main:\n  steps:\n    - ask_two:\n        prompt:\n          - { type: input, name: a, message: "A?" }\n          - { type: input, name: b, message: "B?" }\n        result: ans\n    - done: { return: v::ans }\n`
    );
    const res = buildFile(dir);
    expect(res.status).not.toBe(0);
    const combined = `${res.stdout}\n${res.stderr}`;
    expect(combined).toContain('Step /main/ask_two: prompt: received 2 top-level list items');
    expect(combined).toContain('prompt: [[q1, q2, ...]]');
    expect(combined).not.toContain('Only the first question is asked.');
  }, 60_000);
});
