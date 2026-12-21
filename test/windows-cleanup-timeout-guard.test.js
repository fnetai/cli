// Guard: every Rust test the Windows CI job runs gives its afterAll cleanup a timeout of its own.
// Removing a Cargo target folder on a Windows runner can outlast a hook's default time, and a
// cleanup cut short failed a run whose tests had passed (call-bin (windows) on #488).
import { test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');

test('Windows-run Rust tests time their cleanup', () => {
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/regression.yml'), 'utf8');
  const start = workflow.indexOf('call-bin (windows)');
  expect(start).toBeGreaterThan(-1);
  const files = [...new Set(workflow.slice(start).match(/test\/rust-[a-z0-9-]+\.test\.js/g) ?? [])];
  expect(files.length).toBeGreaterThan(0);
  const untimed = files.filter(file => {
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
    return /afterAll\(/.test(source) && !/\}, CLEANUP_TIMEOUT_MS\);/.test(source);
  });
  expect(untimed).toEqual([]);
});
