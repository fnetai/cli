import { test, expect } from 'bun:test';
import { readRuntime, rewriteProjectFile } from '../src/utils/migrate-runtime.js';

// The project file is edited line by line: only the lines migrate needs change.
test('no runtime said: the node runtime, and runtime.type: bun goes first under features', () => {
  const text = 'name: x\n\nfeatures:\n  # a comment\n  cli: false\n  t::py::s::runtime.type: python\n';
  expect(readRuntime(text).type).toBe(null);
  const { text: out, changed } = rewriteProjectFile(text, { cjs: false });
  expect(out).toBe('name: x\n\nfeatures:\n  s::runtime.type: bun\n  # a comment\n  cli: false\n  t::py::s::runtime.type: python\n');
  expect(changed).toEqual(['s::runtime.type: bun']);
});

test('runtime.type: node, flat or quoted, becomes bun in place, and cjs: true goes after it', () => {
  const text = 'features:\n  s::runtime.type: "node"\n  app: false\n';
  expect(readRuntime(text).type).toBe('node');
  expect(rewriteProjectFile(text, { cjs: true }).text).toBe('features:\n  s::runtime.type: bun\n  s::cjs: true\n  app: false\n');
});

test('the block form (runtime: type:) is changed in place', () => {
  const text = 'features:\n  runtime:\n    type: node\n  cjs: false\n';
  expect(readRuntime(text).type).toBe('node');
  expect(rewriteProjectFile(text, { cjs: true }).text).toBe('features:\n  runtime:\n    type: bun\n  cjs: true\n');
});

test('a project file with no features gets them', () => {
  expect(rewriteProjectFile('name: x\n', { cjs: false }).text).toBe('name: x\nfeatures:\n  s::runtime.type: bun\n');
});

test('a tagged runtime and a commented one are not the project runtime', () => {
  const text = 'features:\n  # s::runtime.type: "bun"\n  t::py::s::runtime.type: "python"\n';
  expect(readRuntime(text).type).toBe(null);
});

test('cjs: of another key deeper down is not the project cjs', () => {
  const text = 'features:\n  app: false\n  rollup:\n    cjs: false\n';
  expect(rewriteProjectFile(text, { cjs: true }).text).toBe('features:\n  s::runtime.type: bun\n  s::cjs: true\n  app: false\n  rollup:\n    cjs: false\n');
});
