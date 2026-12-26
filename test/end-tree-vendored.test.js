// A flow gets the built file of @fnet/end-tree as it is (template/common/end-tree.js), so that it needs no package
// for it and runs the version this CLI was tried with. A new version is taken by both at once: the exact number in
// package.json, and a copy of node_modules/@fnet/end-tree/dist/default/esm/index.js.
// Constants in src/builder/common/process-spec.json are checked equal to @fnet/end-tree's SPEC export (GAP-8).
import { test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { SPEC } from '@fnet/end-tree';

const ROOT = path.resolve(import.meta.dir, '..');

test('the template holds the published file, and package.json names its exact version', () => {
  const { dependencies, devDependencies } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  expect(devDependencies?.['@fnet/end-tree']).toBeUndefined();
  expect(dependencies['@fnet/end-tree']).toMatch(/^\d+\.\d+\.\d+$/);
  const published = path.join(ROOT, 'node_modules', '@fnet', 'end-tree');
  expect(JSON.parse(fs.readFileSync(path.join(published, 'package.json'), 'utf8')).version).toBe(dependencies['@fnet/end-tree']);
  expect(fs.readFileSync(path.join(ROOT, 'template', 'common', 'end-tree.js'), 'utf8')).toBe(fs.readFileSync(path.join(published, 'dist', 'default', 'esm', 'index.js'), 'utf8'));
});

test('process-spec.json matches @fnet/end-tree SPEC export exactly (GAP-8)', () => {
  const spec = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'builder', 'common', 'process-spec.json'), 'utf8'));
  expect(SPEC).toEqual(spec);
});
