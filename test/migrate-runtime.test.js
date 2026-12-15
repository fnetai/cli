import { test, expect } from 'bun:test';
import yaml from 'yaml';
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

test('block-form runtime with sibling keys puts s::cjs: true after the runtime block, keeping valid YAML', () => {
  const text = 'features:\n  runtime:\n    type: node\n    template: node\n  app: false\n';
  const { text: out } = rewriteProjectFile(text, { cjs: true });
  expect(out).toBe('features:\n  runtime:\n    type: bun\n    template: node\n  s::cjs: true\n  app: false\n');
  expect(yaml.parse(out)).toEqual({
    features: {
      runtime: { type: 'bun', template: 'node' },
      's::cjs': true,
      app: false,
    },
  });
});

test('a project file with no features gets them', () => {
  expect(rewriteProjectFile('name: x\n', { cjs: false }).text).toBe('name: x\nfeatures:\n  s::runtime.type: bun\n');
});

test('features: with an inline comment or empty {} does not append a duplicate features key', () => {
  const withComment = 'name: x\nfeatures: # build features\n  app: false\n';
  const r1 = rewriteProjectFile(withComment, { cjs: false });
  expect(r1.text).toBe('name: x\nfeatures: # build features\n  s::runtime.type: bun\n  app: false\n');
  expect(yaml.parse(r1.text)).toEqual({ name: 'x', features: { 's::runtime.type': 'bun', app: false } });

  const emptyMap = 'name: x\nfeatures: {}\n';
  const r2 = rewriteProjectFile(emptyMap, { cjs: true });
  expect(r2.text).toBe('name: x\nfeatures:\n  s::runtime.type: bun\n  s::cjs: true\n');
  expect(yaml.parse(r2.text)).toEqual({ name: 'x', features: { 's::runtime.type': 'bun', 's::cjs': true } });
});

test('--no-cjs (cjs: false) turns off an existing cjs: true line and preserves comments', () => {
  const text = 'features:\n  s::runtime.type: node\n  cjs: true # keep cjs\n';
  const r1 = rewriteProjectFile(text, { cjs: false });
  expect(r1.text).toBe('features:\n  s::runtime.type: bun\n  cjs: false # keep cjs\n');
  expect(r1.changed).toEqual(['s::runtime.type: bun', 'cjs: false # keep cjs']);

  const offText = 'features:\n  s::runtime.type: node\n  cjs: false # kept off\n';
  const r2 = rewriteProjectFile(offText, { cjs: true });
  expect(r2.text).toBe('features:\n  s::runtime.type: bun\n  cjs: true # kept off\n');
});

test('top-level s::features.runtime.type is detected and rewritten in place', () => {
  expect(readRuntime('name: x\ns::features.runtime.type: bun\n').type).toBe('bun');
  expect(readRuntime('name: x\ns::features.runtime.type: python\n').type).toBe('python');
  const nodeTop = 'name: x\ns::features.runtime.type: node\n';
  expect(readRuntime(nodeTop).type).toBe('node');
  expect(rewriteProjectFile(nodeTop, { cjs: true }).text).toBe('name: x\ns::features.runtime.type: bun\ns::features.cjs: true\n');
});

test('CRLF line endings are preserved', () => {
  const text = 'name: x\r\nfeatures:\r\n  s::runtime.type: node\r\n  app: false\r\n';
  const { text: out } = rewriteProjectFile(text, { cjs: true });
  expect(out).toBe('name: x\r\nfeatures:\r\n  s::runtime.type: bun\r\n  s::cjs: true\r\n  app: false\r\n');
});

test('a tagged runtime and a commented one are not the project runtime', () => {
  const text = 'features:\n  # s::runtime.type: "bun"\n  t::py::s::runtime.type: "python"\n';
  expect(readRuntime(text).type).toBe(null);
});

test('cjs: of another key deeper down is not the project cjs', () => {
  const text = 'features:\n  app: false\n  rollup:\n    cjs: false\n';
  expect(rewriteProjectFile(text, { cjs: true }).text).toBe('features:\n  s::runtime.type: bun\n  s::cjs: true\n  app: false\n  rollup:\n    cjs: false\n');
});
