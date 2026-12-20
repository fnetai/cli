import { test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import yaml from 'yaml';
import { readRuntime, rewriteProjectFile } from '../src/utils/migrate-runtime.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const TMP_DIRS = [];

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The project file is edited line by line: only the lines migrate needs change.
test('no runtime said: the node runtime, and runtime.type: bun goes first under features', () => {
  const text = 'name: x\n\nfeatures:\n  # a comment\n  cli: false\n  t::rs::s::runtime.type: rust\n';
  expect(readRuntime(text).type).toBe(null);
  const { text: out, changed } = rewriteProjectFile(text, { cjs: false });
  expect(out).toBe('name: x\n\nfeatures:\n  s::runtime.type: bun\n  # a comment\n  cli: false\n  t::rs::s::runtime.type: rust\n');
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
  expect(readRuntime('name: x\ns::features.runtime.type: rust\n').type).toBe('rust');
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
  const text = 'features:\n  # s::runtime.type: "bun"\n  t::rs::s::runtime.type: "rust"\n';
  expect(readRuntime(text).type).toBe(null);
});

test('cjs: of another key deeper down is not the project cjs', () => {
  const text = 'features:\n  app: false\n  rollup:\n    cjs: false\n';
  expect(rewriteProjectFile(text, { cjs: true }).text).toBe('features:\n  s::runtime.type: bun\n  s::cjs: true\n  app: false\n  rollup:\n    cjs: false\n');
});

test('fnode migrate keeps CJS by default, allows disabling-only removed keys (iife: false), supports --no-cjs, preserves cjs: false, and accepts hidden --yes (#470)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-migrate-e2e-'));
  TMP_DIRS.push(dir);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  const initialYml = 'name: legacy-mig\nfeatures:\n  s::runtime.type: node\n  iife: false\n  app: false\n  cli: false\n';
  fs.writeFileSync(path.join(dir, 'fnode.yml'), initialYml, 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'index.js'), 'export default async ({ x = 1 } = {}) => ({ x });\n', 'utf8');

  const rDry = spawnSync(process.execPath, [FNODE_CLI, 'migrate', '--dry-run'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 60_000,
  });
  expect(rDry.status, rDry.stderr + rDry.stdout).toBe(0);
  expect(fs.readFileSync(path.join(dir, 'fnode.yml'), 'utf8')).toBe(initialYml);

  const rHelp = spawnSync(process.execPath, [FNODE_CLI, 'migrate', '--help'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 30_000,
  });
  expect(rHelp.status).toBe(0);
  expect(rHelp.stdout).not.toContain('--yes');

  const rRun = spawnSync(process.execPath, [FNODE_CLI, 'migrate', '--yes'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 60_000,
  });
  expect(rRun.status, rRun.stderr + rRun.stdout).toBe(0);
  const updated = fs.readFileSync(path.join(dir, 'fnode.yml'), 'utf8');
  expect(updated).toContain('s::runtime.type: bun');
  expect(updated).toContain('s::cjs: true');
  expect(updated).not.toContain('s::runtime.type: node');

  const rAgain = spawnSync(process.execPath, [FNODE_CLI, 'migrate'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 30_000,
  });
  expect(rAgain.status, rAgain.stderr + rAgain.stdout).toBe(0);
  expect(rAgain.stdout).toContain('already says runtime.type: bun');

  // --no-cjs omits s::cjs: true
  const noCjsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-migrate-nocjs-'));
  TMP_DIRS.push(noCjsDir);
  fs.mkdirSync(path.join(noCjsDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(noCjsDir, 'fnode.yml'), 'name: legacy-nocjs\nfeatures:\n  s::runtime.type: node\n  app: false\n  cli: false\n', 'utf8');
  fs.writeFileSync(path.join(noCjsDir, 'src', 'index.js'), 'export default async () => ({ ok: true });\n', 'utf8');
  const rNoCjs = spawnSync(process.execPath, [FNODE_CLI, 'migrate', '--no-cjs'], {
    cwd: noCjsDir,
    encoding: 'utf8',
    timeout: 60_000,
  });
  expect(rNoCjs.status, rNoCjs.stderr + rNoCjs.stdout).toBe(0);
  const noCjsYml = fs.readFileSync(path.join(noCjsDir, 'fnode.yml'), 'utf8');
  expect(noCjsYml).toContain('s::runtime.type: bun');
  expect(noCjsYml).not.toContain('cjs: true');

  // Existing cjs: false is preserved by default
  const keepOffDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-migrate-keepoff-'));
  TMP_DIRS.push(keepOffDir);
  fs.mkdirSync(path.join(keepOffDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(keepOffDir, 'fnode.yml'), 'name: legacy-keepoff\nfeatures:\n  s::runtime.type: node\n  cjs: false\n  app: false\n  cli: false\n', 'utf8');
  fs.writeFileSync(path.join(keepOffDir, 'src', 'index.js'), 'export default async () => ({ ok: true });\n', 'utf8');
  const rKeepOff = spawnSync(process.execPath, [FNODE_CLI, 'migrate'], {
    cwd: keepOffDir,
    encoding: 'utf8',
    timeout: 60_000,
  });
  expect(rKeepOff.status, rKeepOff.stderr + rKeepOff.stdout).toBe(0);
  const keepOffYml = fs.readFileSync(path.join(keepOffDir, 'fnode.yml'), 'utf8');
  expect(keepOffYml).toContain('s::runtime.type: bun');
  expect(keepOffYml).toContain('cjs: false');
}, 180_000);
