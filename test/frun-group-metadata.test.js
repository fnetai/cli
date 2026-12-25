// description: and usage: belong to a command group, not to a step (fnetai/cli#543).
import { test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FRUN = path.resolve(import.meta.dir, '..', 'src', 'frun-cli', 'index.js');

function frun(group, commands) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frun-meta-'));
  try {
    fs.writeFileSync(path.join(dir, 'fnode.yml'), `name: frun-meta\ncommands:\n${commands}`);
    const run = Bun.spawnSync([process.execPath, FRUN, ...group], { cwd: dir, stdout: 'pipe', stderr: 'pipe' });
    return { status: run.exitCode, out: run.stdout.toString(), all: run.stdout.toString() + run.stderr.toString() };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a group with description and usage runs without a warning', () => {
  const run = frun(['hello'], '  hello:\n    description: Say it\n    usage: frun hello\n    steps:\n      - echo it-ran\n');
  expect(run.all).toContain('it-ran');
  expect(run.all).not.toContain('Unknown step key');
  expect(run.status).toBe(0);
}, 60_000);

test('an unknown key of a group is still reported', () => {
  const run = frun(['hello'], '  hello:\n    description: Say it\n    stepz: 1\n    steps:\n      - echo it-ran\n');
  expect(run.all).toContain('Unknown step key "stepz"');
  expect(run.all).not.toContain('"description"');
}, 60_000);

test('groups written as a list or as one command run as before', () => {
  expect(frun(['list'], '  list:\n    - echo from-list\n').out).toContain('from-list');
  expect(frun(['one'], '  one: echo from-one\n').out).toContain('from-one');
}, 60_000);
