import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from '@babel/parser';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const TEST_DIR = path.join(REPO_ROOT, 'test');

/**
 * Audited legacy fixed-sleep counts per file on `main` (ratchet-only: counts may shrink to 0
 * as tests are migrated to explicit polling/deadlines, but may NEVER grow and no new files
 * may be added).
 */
const LEGACY_FIXED_SLEEP_ALLOWLIST = new Map([
  ['test/bun-webhook-ws-fixes.test.js', 1],
  ['test/call-bin.test.js', 1],
  ['test/pipeline-block.test.js', 1],
  ['test/receive-ask-a2a.test.js', 4],
  ['test/receive-ask-local.test.js', 1],
  ['test/rust-cli-mode-mcp-http.test.js', 1],
  ['test/rust-cli-mode-mcp-stdio.test.js', 1],
  ['test/rust-cli-mode-websocket.test.js', 4],
  ['test/rust-flow-calls.test.js', 1],
  ['test/rust-flow-mcp-prompts.test.js', 1],
  ['test/rust-flow-mcp-resources.test.js', 1],
  ['test/rust-print-stream-parity.test.js', 1],
]);

/**
 * Legacy non-`rust-*.test.js` files that still run Cargo/Rust builds in the Bun-only lane
 * (ratchet-only: entries may only be removed as tests are renamed/split into `test/rust-*.test.js`).
 */
const LEGACY_NON_RUST_CARGO_ALLOWLIST = new Set([
  'test/bun-warnings-572-573.test.js',
  'test/cargo-target-dir.test.js',
  'test/default-loopback-host.test.js',
  'test/flow-ends-its-programs.test.js',
  'test/group5-cleanup-and-parity.test.js',
  'test/parallel-order-rust.test.js',
  'test/pipe-handle-reuse-575.test.js',
]);

const CARGO_BUILD_SUBCMDS = new Set(['build', 'check', 'test', 'run', 'clippy', 'rustc']);

function isStringLiteralValue(node) {
  if (!node) return null;
  if (node.type === 'StringLiteral') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis.map((q) => q.value.cooked ?? q.value.raw).join('');
  }
  return null;
}

function findRustBuildIndicators(src, relPath) {
  const base = path.posix.basename(relPath);
  if (
    base.startsWith('rust-') ||
    base === 'test-hygiene-guard.test.js' ||
    base === 'cargo-target-helper.test.js'
  ) {
    return [];
  }

  const hits = new Set();
  const ast = parse(src, { sourceType: 'module', plugins: ['jsx', 'typescript'] });

  walkAst(ast, [], (node) => {
    if (
      node.type === 'ImportDeclaration' &&
      typeof node.source?.value === 'string' &&
      node.source.value.includes('helpers/cargo-target')
    ) {
      hits.add('imports helpers/cargo-target');
    }

    if (node.type === 'CallExpression') {
      const args = node.arguments || [];
      if (isStringLiteralValue(args[0]) === 'cargo' && args[1]?.type === 'ArrayExpression') {
        const sub = isStringLiteralValue(args[1].elements?.[0]);
        if (sub && CARGO_BUILD_SUBCMDS.has(sub)) {
          hits.add(`cargo ${sub}`);
        }
      }
      if (node.callee?.type === 'Identifier' && node.callee.name === 'buildRustProject') {
        hits.add('buildRustProject()');
      }
    }
  });

  if (
    hits.size === 0 &&
    /(?:s::runtime\.type:\s*rust|\btype:\s*rust\b)/.test(src) &&
    /['"]build['"]/.test(src) &&
    !/--mode['"]?\s*,\s*['"]file['"]/.test(src)
  ) {
    hits.add('runtime.type: rust with build');
  }

  return [...hits].sort();
}

function findCargoOfflineCalls(src, relPath) {
  const hits = [];
  const ast = parse(src, { sourceType: 'module', plugins: ['jsx', 'typescript'] });

  walkAst(ast, [], (node) => {
    if (node.type !== 'CallExpression') return;
    const args = node.arguments || [];
    if (isStringLiteralValue(args[0]) !== 'cargo' || args[1]?.type !== 'ArrayExpression') return;
    const elems = args[1].elements || [];
    for (const el of elems) {
      if (isStringLiteralValue(el) === '--offline') {
        hits.push(`${relPath}:${node.loc?.start?.line ?? 0}`);
        break;
      }
    }
  });

  return hits;
}

function walkAst(node, parents, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node, parents);
  parents.push(node);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'comments' || key === 'tokens') {
      continue;
    }
    const val = node[key];
    if (Array.isArray(val)) {
      for (const item of val) walkAst(item, parents, visit);
    } else if (val && typeof val === 'object' && val.type) {
      walkAst(val, parents, visit);
    }
  }
  parents.pop();
}

function isPollingLoop(node) {
  return (
    node.type === 'WhileStatement' ||
    node.type === 'ForStatement' ||
    node.type === 'DoWhileStatement'
  );
}

function isPromiseRaceCall(node) {
  return (
    node.type === 'CallExpression' &&
    node.callee?.type === 'MemberExpression' &&
    !node.callee.computed &&
    node.callee.object?.type === 'Identifier' &&
    node.callee.object.name === 'Promise' &&
    node.callee.property?.type === 'Identifier' &&
    node.callee.property.name === 'race'
  );
}

function isBareSetTimeoutPromise(node) {
  if (!node || node.type !== 'NewExpression') return false;
  if (node.callee?.type !== 'Identifier' || node.callee.name !== 'Promise') return false;
  const exec = node.arguments?.[0];
  if (!exec || (exec.type !== 'ArrowFunctionExpression' && exec.type !== 'FunctionExpression')) {
    return false;
  }
  const body = exec.body;
  let expr = null;
  if (body.type === 'CallExpression') {
    expr = body;
  } else if (body.type === 'BlockStatement' && body.body.length === 1) {
    const only = body.body[0];
    if (only.type === 'ExpressionStatement') expr = only.expression;
    else if (only.type === 'ReturnStatement') expr = only.argument;
  }
  if (!expr || expr.type !== 'CallExpression') return false;
  return expr.callee?.type === 'Identifier' && expr.callee.name === 'setTimeout';
}

function isBunSleepCall(node) {
  return (
    Boolean(node) &&
    node.type === 'CallExpression' &&
    node.callee?.type === 'MemberExpression' &&
    !node.callee.computed &&
    node.callee.object?.type === 'Identifier' &&
    node.callee.object.name === 'Bun' &&
    node.callee.property?.type === 'Identifier' &&
    node.callee.property.name === 'sleep'
  );
}

function isTestOrItCall(node) {
  if (!node || node.type !== 'CallExpression') return false;
  const c = node.callee;
  if (c.type === 'Identifier' && (c.name === 'test' || c.name === 'it')) return true;
  if (
    c.type === 'CallExpression' &&
    c.callee?.type === 'MemberExpression' &&
    !c.callee.computed &&
    c.callee.object?.type === 'Identifier' &&
    (c.callee.object.name === 'test' || c.callee.object.name === 'it')
  ) {
    return true;
  }
  if (
    c.type === 'MemberExpression' &&
    !c.computed &&
    c.object?.type === 'Identifier' &&
    (c.object.name === 'test' || c.object.name === 'it')
  ) {
    return true;
  }
  return false;
}

/**
 * Finds bare fixed sleeps outside polling loops and Promise.race timeout guards,
 * including local helper functions defined as a bare sleep wrapper.
 */
export function findFixedSleeps(source, relPath) {
  const ast = parse(source, { sourceType: 'module', plugins: ['importAttributes'] });

  // Detect local helper functions whose body is a bare fixed sleep (e.g. `const sleep = (ms) => new Promise(r => setTimeout(r, ms))`)
  const sleepHelperNames = new Set();
  const fnIsBareSleep = (fnNode) => {
    if (!fnNode) return false;
    const body = fnNode.body;
    if (isBunSleepCall(body) || isBareSetTimeoutPromise(body)) return true;
    if (body?.type === 'BlockStatement' && body.body.length === 1) {
      const only = body.body[0];
      const expr = only.type === 'ReturnStatement' ? only.argument : only.type === 'ExpressionStatement' ? only.expression : null;
      if (isBunSleepCall(expr) || isBareSetTimeoutPromise(expr)) return true;
    }
    return false;
  };
  walkAst(ast, [], (n) => {
    if (n.type === 'FunctionDeclaration' && n.id?.name && fnIsBareSleep(n)) {
      sleepHelperNames.add(n.id.name);
    } else if (
      n.type === 'VariableDeclarator' &&
      n.id?.type === 'Identifier' &&
      (n.init?.type === 'ArrowFunctionExpression' || n.init?.type === 'FunctionExpression') &&
      fnIsBareSleep(n.init)
    ) {
      sleepHelperNames.add(n.id.name);
    }
  });

  const hits = [];
  walkAst(ast, [], (n, parents) => {
    // Skip the definition of the sleep helper itself; report its call sites instead.
    if (
      parents.some(
        (p) =>
          (p.type === 'FunctionDeclaration' && sleepHelperNames.has(p.id?.name)) ||
          (p.type === 'VariableDeclarator' && sleepHelperNames.has(p.id?.name))
      )
    ) {
      return;
    }

    const isHelperCall =
      n.type === 'CallExpression' &&
      n.callee?.type === 'Identifier' &&
      sleepHelperNames.has(n.callee.name);

    if (!isBunSleepCall(n) && !isBareSetTimeoutPromise(n) && !isHelperCall) {
      return;
    }

    const inLoop = parents.some(isPollingLoop);
    const inRace = parents.some(isPromiseRaceCall);
    if (!inLoop && !inRace) {
      const kind = isBunSleepCall(n)
        ? 'Bun.sleep'
        : isHelperCall
          ? `${n.callee.name}()`
          : 'new Promise(setTimeout)';
      hits.push({
        file: relPath,
        line: n.loc?.start?.line ?? 0,
        kind,
      });
    }
  });

  return hits;
}

/**
 * Finds order-dependent shared state in test files:
 *  1. Top-level or describe-scoped `let` mutated in one test() and referenced/mutated in another test().
 *  2. `process.chdir(...)` or `process.env.X = ...` / `delete process.env.X` outside a `try ... finally`
 *     block when the enclosing scope has no `afterEach` / `afterAll` hook.
 */
export function findSharedStateViolations(source, relPath) {
  const ast = parse(source, { sourceType: 'module', plugins: ['importAttributes'] });
  const violations = [];

  // 1. Check module-level and describe-level `let` bindings mutated across test() calls.
  function checkScopeBlock(statements, scopeLabel) {
    const scopeLets = new Map();
    const testBodies = [];

    for (const stmt of statements) {
      if (stmt.type === 'VariableDeclaration' && stmt.kind === 'let') {
        for (const decl of stmt.declarations) {
          if (decl.id?.type === 'Identifier') {
            scopeLets.set(decl.id.name, decl.loc?.start?.line ?? 0);
          }
        }
      }
      if (stmt.type === 'ExpressionStatement') {
        const expr = stmt.expression;
        if (isTestOrItCall(expr)) {
          const fn = expr.arguments?.find(
            (a) => a.type === 'ArrowFunctionExpression' || a.type === 'FunctionExpression'
          );
          if (fn) testBodies.push(fn);
        } else if (
          expr.type === 'CallExpression' &&
          ((expr.callee?.type === 'Identifier' && expr.callee.name === 'describe') ||
            (expr.callee?.type === 'MemberExpression' && expr.callee.object?.name === 'describe'))
        ) {
          const fn = expr.arguments?.find(
            (a) => a.type === 'ArrowFunctionExpression' || a.type === 'FunctionExpression'
          );
          if (fn?.body?.type === 'BlockStatement') {
            checkScopeBlock(fn.body.body, 'describe');
          }
        }
      }
    }

    if (scopeLets.size === 0 || testBodies.length < 2) return;

    for (const [name, line] of scopeLets) {
      let mutTests = 0;
      let refTests = 0;
      for (const tb of testBodies) {
        let mut = false;
        let ref = false;
        walkAst(tb, [], (n) => {
          if (n.type === 'AssignmentExpression' && n.left?.type === 'Identifier' && n.left.name === name) {
            mut = true;
          } else if (n.type === 'UpdateExpression' && n.argument?.type === 'Identifier' && n.argument.name === name) {
            mut = true;
          }
          if (n.type === 'Identifier' && n.name === name) {
            ref = true;
          }
        });
        if (mut) mutTests++;
        if (ref) refTests++;
      }
      if (mutTests >= 1 && refTests >= 2) {
        violations.push(
          `${relPath}:${line} — ${scopeLabel}-scoped 'let ${name}' is mutated in ${mutTests} test(s) and shared across ${refTests} tests (order-dependent shared state)`
        );
      }
    }
  }

  checkScopeBlock(ast.program.body, 'module');

  // 2. Check process.chdir / process.env mutation outside try/finally (when file has no afterEach/afterAll).
  let hasCleanupHook = false;
  walkAst(ast, [], (n) => {
    if (
      n.type === 'CallExpression' &&
      n.callee?.type === 'Identifier' &&
      (n.callee.name === 'afterEach' || n.callee.name === 'afterAll')
    ) {
      hasCleanupHook = true;
    }
  });

  if (!hasCleanupHook) {
    walkAst(ast, [], (n, parents) => {
      const isChdir =
        n.type === 'CallExpression' &&
        n.callee?.type === 'MemberExpression' &&
        !n.callee.computed &&
        n.callee.object?.name === 'process' &&
        n.callee.property?.name === 'chdir';
      const isEnvAssign =
        n.type === 'AssignmentExpression' &&
        n.left?.type === 'MemberExpression' &&
        n.left.object?.type === 'MemberExpression' &&
        n.left.object.object?.name === 'process' &&
        n.left.object.property?.name === 'env';
      const isEnvDelete =
        n.type === 'UnaryExpression' &&
        n.operator === 'delete' &&
        n.argument?.type === 'MemberExpression' &&
        n.argument.object?.type === 'MemberExpression' &&
        n.argument.object.object?.name === 'process' &&
        n.argument.object.property?.name === 'env';

      if (!isChdir && !isEnvAssign && !isEnvDelete) return;

      const insideTryWithFinally = parents.some(
        (p) => p.type === 'TryStatement' && Boolean(p.finalizer)
      );
      if (!insideTryWithFinally) {
        const what = isChdir ? 'process.chdir()' : 'process.env mutation';
        violations.push(
          `${relPath}:${n.loc?.start?.line ?? 0} — ${what} outside try/finally without afterEach/afterAll restore`
        );
      }
    });
  }

  return violations;
}

describe('Test hygiene guard (no new fixed sleeps, no order-dependent shared state)', () => {
  const testFiles = fs
    .readdirSync(TEST_DIR)
    .filter((f) => f.endsWith('.test.js') && f !== 'test-hygiene-guard.test.js')
    .sort();

  test('no test in test/**/*.test.js introduces a new fixed sleep outside polling loops or Promise.race timeouts', () => {
    const violations = [];
    const seenCounts = new Map();

    for (const file of testFiles) {
      const rel = `test/${file}`;
      const src = fs.readFileSync(path.join(TEST_DIR, file), 'utf8');
      const hits = findFixedSleeps(src, rel);
      seenCounts.set(rel, hits.length);
      const allowed = LEGACY_FIXED_SLEEP_ALLOWLIST.get(rel) ?? 0;
      if (hits.length > allowed) {
        const lines = hits.map((h) => `L${h.line} (${h.kind})`).join(', ');
        violations.push(
          `${rel}: found ${hits.length} fixed sleep(s) (budget=${allowed}): ${lines}. Use an explicit polling loop with deadline or Promise.race timeout instead.`
        );
      }
    }

    // Ratchet check: if a legacy file reduced its fixed sleeps, remind us to tighten the allowlist.
    for (const [rel, allowed] of LEGACY_FIXED_SLEEP_ALLOWLIST) {
      const actual = seenCounts.get(rel) ?? 0;
      if (actual < allowed) {
        violations.push(
          `${rel}: legacy sleep budget is ${allowed} but file now has only ${actual} — tighten LEGACY_FIXED_SLEEP_ALLOWLIST in test/test-hygiene-guard.test.js.`
        );
      }
    }

    expect(violations).toEqual([]);
  });

  test('no test in test/**/*.test.js has order-dependent shared let mutations or unguarded process.chdir/process.env mutations', () => {
    const violations = [];
    for (const file of testFiles) {
      const rel = `test/${file}`;
      const src = fs.readFileSync(path.join(TEST_DIR, file), 'utf8');
      violations.push(...findSharedStateViolations(src, rel));
    }
    expect(violations).toEqual([]);
  });

  test('detector catches bare fixed sleeps & shared state while allowing polling loops, Promise.race timeouts, and finally-restored chdir', () => {
    const badSleep = `
      import { test } from 'bun:test';
      const delay = (ms) => new Promise((r) => setTimeout(r, ms));
      test('bad', async () => {
        await Bun.sleep(200);
        await new Promise((r) => setTimeout(r, 150));
        await delay(100);
      });
    `;
    const badHits = findFixedSleeps(badSleep, 'virtual-bad.test.js');
    expect(badHits.map((h) => h.kind)).toEqual(['Bun.sleep', 'new Promise(setTimeout)', 'delay()']);

    const goodSleep = `
      import { test } from 'bun:test';
      test('good', async () => {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          await Bun.sleep(25);
        }
        await Promise.race([Promise.resolve(), new Promise((r) => setTimeout(r, 2000))]);
      });
    `;
    expect(findFixedSleeps(goodSleep, 'virtual-good.test.js')).toEqual([]);

    const badShared = `
      import { describe, test } from 'bun:test';
      describe('suite', () => {
        let sharedToken = null;
        test('first', () => { sharedToken = 'abc'; });
        test('second', () => { console.log(sharedToken); });
      });
      test('env leak', () => { process.env.FOO = '1'; process.chdir('/tmp'); });
    `;
    const sharedHits = findSharedStateViolations(badShared, 'virtual-shared.test.js');
    expect(sharedHits.length).toBe(3);

    const goodShared = `
      import { describe, test } from 'bun:test';
      describe('suite', () => {
        const FIXTURE = 'constant';
        test('first', () => {
          const prev = process.cwd();
          try { process.chdir('/tmp'); } finally { process.chdir(prev); }
          console.log(FIXTURE);
        });
        test('second', () => { console.log(FIXTURE); });
      });
    `;
    expect(findSharedStateViolations(goodShared, 'virtual-clean.test.js')).toEqual([]);
  });

  test('no non-rust-*.test.js file introduces a Cargo/Rust build (keep the Bun-only lane free of cargo builds)', () => {
    const violations = [];
    const seenRustBuilders = new Set();

    for (const file of testFiles) {
      const rel = `test/${file}`;
      const src = fs.readFileSync(path.join(TEST_DIR, file), 'utf8');
      const hits = findRustBuildIndicators(src, rel);
      if (hits.length > 0) {
        seenRustBuilders.add(rel);
        if (!LEGACY_NON_RUST_CARGO_ALLOWLIST.has(rel)) {
          violations.push(
            `${rel}: builds Rust (${hits.join(', ')}) outside the Rust lane — name it rust-*.test.js`
          );
        }
      }
    }

    for (const allowed of LEGACY_NON_RUST_CARGO_ALLOWLIST) {
      if (!seenRustBuilders.has(allowed)) {
        violations.push(
          `${allowed}: allowlisted in LEGACY_NON_RUST_CARGO_ALLOWLIST but no longer builds Rust — shrink the allowlist in test/test-hygiene-guard.test.js.`
        );
      }
    }

    expect(violations).toEqual([]);
  });

  test('findRustBuildIndicators catches planted Rust builds and ignores pure Bun or --mode file tests', () => {
    const badCargo = `
      import { spawnSync } from 'node:child_process';
      spawnSync('cargo', ['build']);
    `;
    expect(findRustBuildIndicators(badCargo, 'test/planted-cargo.test.js')).toContain('cargo build');

    const badTarget = `
      import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';
      resolveTestCargoTargetDir('x-');
    `;
    expect(findRustBuildIndicators(badTarget, 'test/planted-target.test.js')).toContain('imports helpers/cargo-target');

    const goodRustName = `
      import { spawnSync } from 'node:child_process';
      spawnSync('cargo', ['build']);
    `;
    expect(findRustBuildIndicators(goodRustName, 'test/rust-planted.test.js')).toEqual([]);

    const goodModeFile = `
      const yml = 'features:\\n  runtime:\\n    type: rust\\n';
      spawnSync(bun, [cli, 'build', '--mode', 'file']);
    `;
    expect(findRustBuildIndicators(goodModeFile, 'test/planted-codegen.test.js')).toEqual([]);
  });

  test('no test in test/**/*.test.js calls cargo with --offline', () => {
    const violations = [];
    for (const file of testFiles) {
      const rel = `test/${file}`;
      const src = fs.readFileSync(path.join(TEST_DIR, file), 'utf8');
      violations.push(...findCargoOfflineCalls(src, rel));
    }
    expect(violations).toEqual([]);
  });

  test('findCargoOfflineCalls catches cargo --offline and ignores online cargo calls', () => {
    const bad = `
      import { spawnSync } from 'node:child_process';
      spawnSync('cargo', ['build', '--offline', '--quiet']);
    `;
    expect(findCargoOfflineCalls(bad, 'test/planted-offline.test.js')).toEqual(['test/planted-offline.test.js:3']);

    const good = `
      import { spawnSync } from 'node:child_process';
      spawnSync('cargo', ['build', '--quiet']);
    `;
    expect(findCargoOfflineCalls(good, 'test/planted-online.test.js')).toEqual([]);
  });
});
