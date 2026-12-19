import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from '@babel/parser';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const TEST_DIR = path.join(REPO_ROOT, 'test');

const SPAWN_CALLEES = new Set([
  'spawnSync',
  'spawn',
  'execSync',
  'execFileSync',
  'exec',
  'execFile',
]);

function walkAst(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'comments' || key === 'tokens') {
      continue;
    }
    const val = node[key];
    if (Array.isArray(val)) {
      for (const item of val) walkAst(item, visit);
    } else if (val && typeof val === 'object' && val.type) {
      walkAst(val, visit);
    }
  }
}

function isSpawnCall(node) {
  if (!node || node.type !== 'CallExpression') return false;
  const c = node.callee;
  if (c.type === 'Identifier' && SPAWN_CALLEES.has(c.name)) return true;
  if (c.type === 'MemberExpression' && !c.computed && c.property?.type === 'Identifier') {
    if (
      c.object?.type === 'Identifier' &&
      c.object.name === 'Bun' &&
      (c.property.name === 'spawn' || c.property.name === 'spawnSync')
    ) {
      return true;
    }
    if (SPAWN_CALLEES.has(c.property.name)) return true;
  }
  return false;
}

function isTestCall(node) {
  if (!node || node.type !== 'CallExpression') return false;
  const c = node.callee;
  if (c.type === 'Identifier' && (c.name === 'test' || c.name === 'it')) return true;
  if (
    c.type === 'CallExpression' &&
    c.callee?.type === 'MemberExpression' &&
    !c.callee.computed
  ) {
    const obj = c.callee.object;
    const prop = c.callee.property;
    if (
      obj?.type === 'Identifier' &&
      (obj.name === 'test' || obj.name === 'it') &&
      (prop.name === 'if' || prop.name === 'skipIf' || prop.name === 'each')
    ) {
      return true;
    }
  }
  if (
    c.type === 'MemberExpression' &&
    !c.computed &&
    c.object?.type === 'Identifier' &&
    (c.object.name === 'test' || c.object.name === 'it') &&
    ['only', 'skip', 'todo', 'concurrent'].includes(c.property?.name)
  ) {
    return true;
  }
  return false;
}

function hasExplicitTimeoutArg(arg) {
  if (!arg) return false;
  if (arg.type === 'NumericLiteral') return arg.value > 0;
  if (arg.type === 'Identifier' || arg.type === 'BinaryExpression' || arg.type === 'MemberExpression') {
    return true;
  }
  if (arg.type === 'ObjectExpression') {
    return arg.properties.some(
      (p) =>
        p.type === 'ObjectProperty' &&
        !p.computed &&
        ((p.key.type === 'Identifier' && p.key.name === 'timeout') ||
          (p.key.type === 'StringLiteral' && p.key.value === 'timeout'))
    );
  }
  return false;
}

function findSpawningTestsWithoutTimeout(source, relPath) {
  const ast = parse(source, { sourceType: 'module', plugins: ['importAttributes'] });

  // Map local helper function definitions so tests calling e.g. runCli() / buildFlow()
  // are detected transitively even when spawnSync / Bun.spawn lives in a helper.
  const fnDefs = new Map();
  walkAst(ast, (n) => {
    if (n.type === 'FunctionDeclaration' && n.id?.name) {
      fnDefs.set(n.id.name, n);
    } else if (
      n.type === 'VariableDeclarator' &&
      n.id?.type === 'Identifier' &&
      (n.init?.type === 'ArrowFunctionExpression' || n.init?.type === 'FunctionExpression')
    ) {
      fnDefs.set(n.id.name, n.init);
    }
  });

  const directSpawnFns = new Set();
  const callsMap = new Map();
  for (const [name, fnNode] of fnDefs) {
    const called = new Set();
    walkAst(fnNode, (n) => {
      if (isSpawnCall(n)) directSpawnFns.add(name);
      if (n.type === 'CallExpression' && n.callee?.type === 'Identifier') {
        called.add(n.callee.name);
      }
    });
    callsMap.set(name, called);
  }

  const spawnFns = new Set(directSpawnFns);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, called] of callsMap) {
      if (spawnFns.has(name)) continue;
      for (const calleeName of called) {
        if (spawnFns.has(calleeName)) {
          spawnFns.add(name);
          changed = true;
          break;
        }
      }
    }
  }

  const violations = [];
  walkAst(ast, (n) => {
    if (!isTestCall(n) || n.arguments.length < 2) return;
    const [nameArg, fnArg, timeoutArg] = n.arguments;
    if (!fnArg || (fnArg.type !== 'ArrowFunctionExpression' && fnArg.type !== 'FunctionExpression')) {
      return;
    }
    let usesSpawn = false;
    walkAst(fnArg, (inner) => {
      if (isSpawnCall(inner)) usesSpawn = true;
      if (inner.type === 'CallExpression' && inner.callee?.type === 'Identifier' && spawnFns.has(inner.callee.name)) {
        usesSpawn = true;
      }
    });
    if (!usesSpawn) return;
    if (!hasExplicitTimeoutArg(timeoutArg)) {
      const label =
        nameArg.type === 'StringLiteral'
          ? nameArg.value
          : nameArg.type === 'TemplateLiteral'
            ? nameArg.quasis.map((q) => q.value.raw).join('${...}')
            : '<dynamic>';
      violations.push({
        file: relPath,
        line: n.loc?.start?.line ?? 0,
        label,
      });
    }
  });

  return violations;
}

function collectTestFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.workspace') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTestFiles(full));
    } else if (entry.name.endsWith('.test.js')) {
      out.push(full);
    }
  }
  return out.sort();
}

describe('Spawn-test timeout guard', () => {
  test('every test in test/**/*.test.js that spawns a subprocess specifies an explicit timeout', () => {
    const files = collectTestFiles(TEST_DIR);
    expect(files.length).toBeGreaterThan(0);

    const violations = [];
    for (const full of files) {
      const rel = path.relative(REPO_ROOT, full).replace(/\\/g, '/');
      const src = fs.readFileSync(full, 'utf8');
      violations.push(...findSpawningTestsWithoutTimeout(src, rel));
    }

    if (violations.length > 0) {
      const formatted = violations
        .map((v) => `  - ${v.file}:${v.line} — ${JSON.stringify(v.label)}`)
        .join('\n');
      throw new Error(
        `Found ${violations.length} subprocess-spawning test(s) without an explicit bun:test timeout.\n` +
          `Pass an explicit timeout (e.g. \`, 60_000\` or \`, { timeout: 60_000 }\`) so CI runners do not hit Bun's 5 s default:\n${formatted}`
      );
    }
    expect(violations).toEqual([]);
  });

  test('detector catches direct spawnSync/Bun.spawn, transitive helpers, and test.if() while allowing explicit timeouts and pure unit tests', () => {
    const sample = `
      import { test } from 'bun:test';
      const runCli = () => Bun.spawn(['bun', '--version']);
      function buildHelper() { return runCli(); }

      test('pure unit test', () => { expect(1).toBe(1); });
      test('direct spawnSync ok', () => { spawnSync('echo', ['hi']); }, 60_000);
      test('object timeout ok', () => { Bun.spawn(['echo', 'hi']); }, { timeout: 30_000 });
      test('missing direct spawnSync', () => { spawnSync('echo', ['hi']); });
      test('missing direct Bun.spawn', () => { Bun.spawn(['echo', 'hi']); });
      test('missing transitive helper', () => { buildHelper(); });
      test.if(true)('missing test.if helper', () => { runCli(); });
    `;
    const found = findSpawningTestsWithoutTimeout(sample, 'synthetic.test.js');
    expect(found.map((v) => v.label)).toEqual([
      'missing direct spawnSync',
      'missing direct Bun.spawn',
      'missing transitive helper',
      'missing test.if helper',
    ]);
  });
});
