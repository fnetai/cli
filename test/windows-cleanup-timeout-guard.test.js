// Guard: every test file the Windows CI job runs gives its afterAll cleanup a timeout of its own.
// Removing a test's folder on a Windows runner can outlast a hook's default 5 s, and a cleanup cut
// short failed runs whose tests had passed (call-bin (windows) on #488 with a Cargo target folder,
// on #592 with the plain folder of call-bin.test.js: 5.2 s, where it takes about 1 s as a rule).
import { test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');

test('Windows-run tests time their cleanup', () => {
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/regression.yml'), 'utf8');
  const start = workflow.indexOf('unit-call-bin-windows:');
  expect(start).toBeGreaterThan(-1);
  const afterJob = workflow.slice(start + 'unit-call-bin-windows:'.length);
  const nextJob = afterJob.match(/\n  [a-zA-Z0-9_-]+:/);
  const block = nextJob ? afterJob.slice(0, nextJob.index) : afterJob;
  const files = [...new Set(block.match(/test\/[a-z0-9-]+\.test\.js/g) ?? [])];
  expect(files.length).toBeGreaterThan(0);
  const untimed = files.filter(file => {
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
    return /afterAll\(/.test(source) && !/\}, CLEANUP_TIMEOUT_MS\);/.test(source);
  });
  expect(untimed).toEqual([]);
});
