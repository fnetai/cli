import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from '@babel/parser';
import { linkRepoNodeModules, unlinkRepoNodeModules } from './helpers/bun-workspace.js';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const TEST_DIR = path.join(REPO_ROOT, 'test');

const SPAWN_CALLEES = new Set(['spawnSync', 'spawn', 'execFileSync', 'execFile']);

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

function isBunExecutableExpr(node) {
  if (!node) return false;
  if (node.type === 'StringLiteral' && (node.value === 'bun' || node.value.endsWith('/bun'))) {
    return true;
  }
  if (
    node.type === 'MemberExpression' &&
    !node.computed &&
    node.object?.type === 'Identifier' &&
    node.object.name === 'process' &&
    node.property?.type === 'Identifier' &&
    node.property.name === 'execPath'
  ) {
    return true;
  }
  return false;
}

function getBunSpawnArgsNode(callNode) {
  if (!callNode || callNode.type !== 'CallExpression') return null;
  const c = callNode.callee;

  // Bun.spawn([cmd, ...args], opts) / Bun.spawnSync([cmd, ...args], opts)
  if (
    c.type === 'MemberExpression' &&
    !c.computed &&
    c.object?.type === 'Identifier' &&
    c.object.name === 'Bun' &&
    (c.property?.name === 'spawn' || c.property?.name === 'spawnSync')
  ) {
    const argvNode = callNode.arguments?.[0];
    if (argvNode?.type === 'ArrayExpression' && argvNode.elements.length > 0 && isBunExecutableExpr(argvNode.elements[0])) {
      return argvNode;
    }
    return null;
  }

  // spawnSync(cmd, args, opts) / spawn(cmd, args, opts) / execFileSync(cmd, args, opts)
  const isNodeSpawn =
    (c.type === 'Identifier' && SPAWN_CALLEES.has(c.name)) ||
    (c.type === 'MemberExpression' && !c.computed && SPAWN_CALLEES.has(c.property?.name));
  if (isNodeSpawn && isBunExecutableExpr(callNode.arguments?.[0])) {
    return callNode.arguments?.[1] || null;
  }
  return null;
}

function exprDirectlyReferencesWorkspaceSrc(node) {
  let found = false;
  function visit(n) {
    if (found || !n || typeof n !== 'object') return;
    // Ignore object literal property keys (e.g., fixture maps like `makeTempDir('x', { '.workspace/src/lib.rs': ... })`).
    if (n.type === 'ObjectProperty') {
      if (n.computed) visit(n.key);
      visit(n.value);
      return;
    }
    if (n.type === 'StringLiteral' && /\.workspace[\\/]+(?:(?:bun|rust)[\\/]+)?src\b/.test(n.value)) {
      found = true;
      return;
    }
    if (n.type === 'TemplateElement' && /\.workspace[\\/]+(?:(?:bun|rust)[\\/]+)?src\b/.test(n.value?.raw || '')) {
      found = true;
      return;
    }
    // path.join(..., '.workspace', 'src', ...)
    if (n.type === 'CallExpression' && n.arguments?.length >= 3) {
      const lits = n.arguments.map((a) => (a.type === 'StringLiteral' ? a.value : null));
      for (let i = 0; i < lits.length - 1; i++) {
        if (lits[i] === '.workspace' && (lits[i + 1] === 'src' || ((lits[i + 1] === 'bun' || lits[i + 1] === 'rust') && lits[i + 2] === 'src'))) {
          found = true;
          return;
        }
      }
    }
    for (const key of Object.keys(n)) {
      if (key === 'loc' || key === 'start' || key === 'end' || key === 'comments' || key === 'tokens') continue;
      const val = n[key];
      if (Array.isArray(val)) for (const item of val) visit(item);
      else if (val && typeof val === 'object' && val.type) visit(val);
    }
  }
  visit(node);
  return found;
}

function exprReferencesAnyVar(node, varSet) {
  let found = false;
  function visit(n) {
    if (found || !n || typeof n !== 'object') return;
    if (n.type === 'Identifier' && varSet.has(n.name)) {
      found = true;
      return;
    }
    if (n.type === 'MemberExpression') {
      visit(n.object);
      if (n.computed) visit(n.property);
      return;
    }
    if (n.type === 'ObjectProperty') {
      if (n.computed) visit(n.key);
      visit(n.value);
      return;
    }
    for (const key of Object.keys(n)) {
      if (key === 'loc' || key === 'start' || key === 'end' || key === 'comments' || key === 'tokens') continue;
      const val = n[key];
      if (Array.isArray(val)) for (const item of val) visit(item);
      else if (val && typeof val === 'object' && val.type) visit(val);
    }
  }
  visit(node);
  return found;
}

function argsIncludeNoInstall(argsNode, noInstallVars) {
  let ok = false;
  walkAst(argsNode, (n) => {
    if (ok) return;
    if (n.type === 'StringLiteral' && n.value === '--no-install') {
      ok = true;
      return;
    }
    if (n.type === 'CallExpression' && n.callee?.type === 'Identifier' && n.callee.name === 'bunNoInstallArgs') {
      ok = true;
      return;
    }
    if (n.type === 'Identifier' && noInstallVars.has(n.name)) {
      ok = true;
    }
  });
  return ok;
}

/**
 * Finds Bun subprocess spawns (`Bun.spawn`/`Bun.spawnSync`/`spawn`/`spawnSync`/`execFile*`)
 * that execute or `-e` import raw `.workspace/src` files without passing `--no-install`
 * (or `bunNoInstallArgs(...)`). Running raw `--mode file` output without `--no-install`
 * lets Bun's implicit runtime auto-installer trigger on missing `node_modules`, causing
 * flaky Windows `Slow filesystem detected` stderr warnings (#442).
 */
export function findRawWorkspaceSpawnsWithoutNoInstall(source, relPath) {
  if (!source.includes('.workspace')) return [];
  const ast = parse(source, { sourceType: 'module', plugins: ['importAttributes'] });

  // Collect variables whose initializers directly or transitively reference `.workspace/src`,
  // and variables initialized with `bunNoInstallArgs(...)` or `'--no-install'`.
  const varInits = [];
  walkAst(ast, (n) => {
    if (n.type === 'VariableDeclarator' && n.id?.type === 'Identifier' && n.init) {
      varInits.push({ name: n.id.name, init: n.init });
    }
  });

  const workspaceSrcVars = new Set();
  const noInstallVars = new Set();
  for (const { name, init } of varInits) {
    if (exprDirectlyReferencesWorkspaceSrc(init)) workspaceSrcVars.add(name);
    if (argsIncludeNoInstall(init, noInstallVars)) noInstallVars.add(name);
  }
  // Fixed-point propagation for e.g. `const runner = \`import Engine from ${enginePath}\`;`
  let changed = true;
  while (changed) {
    changed = false;
    for (const { name, init } of varInits) {
      if (!workspaceSrcVars.has(name) && exprReferencesAnyVar(init, workspaceSrcVars)) {
        workspaceSrcVars.add(name);
        changed = true;
      }
      if (!noInstallVars.has(name) && argsIncludeNoInstall(init, noInstallVars)) {
        noInstallVars.add(name);
        changed = true;
      }
    }
  }

  const offenders = [];
  walkAst(ast, (n) => {
    const argsNode = getBunSpawnArgsNode(n);
    if (!argsNode) return;
    const touchesWorkspaceSrc =
      exprDirectlyReferencesWorkspaceSrc(argsNode) || exprReferencesAnyVar(argsNode, workspaceSrcVars);
    if (!touchesWorkspaceSrc) return;
    if (argsIncludeNoInstall(argsNode, noInstallVars)) return;
    offenders.push({
      file: relPath,
      line: n.loc?.start?.line ?? 0,
    });
  });

  return offenders;
}

/**
 * Finds test files that call `linkRepoNodeModules(...)` without a matching
 * `unlinkRepoNodeModules(...)` call in the same file (preventing recursive rmSync
 * over a linked/junctioned repo `node_modules`).
 */
export function findUnpairedNodeModulesLinks(source, relPath) {
  if (!source.includes('linkRepoNodeModules')) return [];
  const ast = parse(source, { sourceType: 'module', plugins: ['importAttributes'] });
  const linkLines = [];
  let hasUnlink = false;
  walkAst(ast, (n) => {
    if (n.type !== 'CallExpression') return;
    const name =
      n.callee?.type === 'Identifier'
        ? n.callee.name
        : n.callee?.type === 'MemberExpression' && !n.callee.computed
          ? n.callee.property?.name
          : null;
    if (name === 'linkRepoNodeModules') {
      linkLines.push(n.loc?.start?.line ?? 0);
    } else if (name === 'unlinkRepoNodeModules') {
      hasUnlink = true;
    }
  });
  if (linkLines.length > 0 && !hasUnlink) {
    return linkLines.map((line) => ({ file: relPath, line }));
  }
  return [];
}

function listTestFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTestFiles(full));
    else if (entry.name.endsWith('.test.js')) out.push(full);
  }
  return out.sort();
}

function scanRawWorkspaceSpawns(testDir = TEST_DIR) {
  const offenders = [];
  for (const file of listTestFiles(testDir)) {
    const rel = path.relative(REPO_ROOT, file);
    const src = fs.readFileSync(file, 'utf8');
    offenders.push(...findRawWorkspaceSpawnsWithoutNoInstall(src, rel));
  }
  return offenders;
}

function scanUnpairedNodeModulesLinks(testDir = TEST_DIR) {
  const offenders = [];
  for (const file of listTestFiles(testDir)) {
    const rel = path.relative(REPO_ROOT, file);
    const src = fs.readFileSync(file, 'utf8');
    offenders.push(...findUnpairedNodeModulesLinks(src, rel));
  }
  return offenders;
}

describe('Raw .workspace/src --no-install guard (#442)', () => {
  test('every test spawning Bun against raw .workspace/src passes --no-install or bunNoInstallArgs', () => {
    expect(scanRawWorkspaceSpawns()).toEqual([]);
  }, 30_000);

  test('detector catches direct and transitive .workspace/src Bun spawns without --no-install while allowing safe calls', () => {
    const sample = `
      import path from 'node:path';
      import { spawnSync } from 'node:child_process';
      import { bunNoInstallArgs } from './helpers/bun-workspace.js';

      function badDirect(flowDir) {
        const enginePath = path.join(flowDir, '.workspace', 'src', 'default', 'index.js');
        return spawnSync('bun', [enginePath]);
      }

      function badEval(flowDir) {
        const enginePath = path.join(flowDir, '.workspace', 'src', 'default', 'index.js');
        const runner = \`import E from \${JSON.stringify(enginePath)}; await new E().run();\`;
        return Bun.spawnSync([process.execPath, '-e', runner]);
      }

      function okHelper(flowDir) {
        const enginePath = path.join(flowDir, '.workspace', 'src', 'default', 'index.js');
        const runner = \`import E from \${JSON.stringify(enginePath)};\`;
        return Bun.spawnSync([process.execPath, ...bunNoInstallArgs(['-e', runner])]);
      }

      function okExplicitFlag(flowDir) {
        const callBin = path.join(flowDir, '.workspace', 'src', 'default', 'call-bin.js');
        return spawnSync(process.execPath, ['--no-install', '-e', 'import(process.argv[1])', callBin]);
      }

      function okBuiltDist(flowDir) {
        const cliDist = path.join(flowDir, '.workspace', 'dist', 'cli', 'esm', 'index.js');
        return Bun.spawnSync([process.execPath, cliDist]);
      }
    `;
    const offenders = findRawWorkspaceSpawnsWithoutNoInstall(sample, 'sample.test.js');
    expect(offenders.length).toBe(2);
    expect(offenders.map((o) => o.line)).toEqual([8, 14]);
  });

  test('every test calling linkRepoNodeModules pairs it with unlinkRepoNodeModules before cleanup', () => {
    expect(scanUnpairedNodeModulesLinks()).toEqual([]);

    const bad = `
      import { linkRepoNodeModules } from './helpers/bun-workspace.js';
      linkRepoNodeModules('/tmp/x');
    `;
    expect(findUnpairedNodeModulesLinks(bad, 'bad.test.js')).toEqual([{ file: 'bad.test.js', line: 3 }]);

    const good = `
      import { linkRepoNodeModules, unlinkRepoNodeModules } from './helpers/bun-workspace.js';
      linkRepoNodeModules('/tmp/x');
      unlinkRepoNodeModules('/tmp/x');
    `;
    expect(findUnpairedNodeModulesLinks(good, 'good.test.js')).toEqual([]);
  }, 30_000);

  test('directory scans detect an offending test file inside the scanned directory', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-guard-probe-'));
    const badFile = path.join(tmpDir, 'bad-probe.test.js');
    const badRel = path.relative(REPO_ROOT, badFile);
    fs.writeFileSync(
      badFile,
      [
        "import path from 'node:path';",
        "import { spawnSync } from 'node:child_process';",
        "import { linkRepoNodeModules } from './helpers/bun-workspace.js';",
        "const entry = path.join('/tmp/x', '.workspace', 'src', 'default', 'index.js');",
        "spawnSync('bun', [entry]);",
        "linkRepoNodeModules('/tmp/x');",
      ].join('\n'),
      'utf8'
    );
    try {
      expect(scanRawWorkspaceSpawns(tmpDir)).toEqual([{ file: badRel, line: 5 }]);
      expect(scanUnpairedNodeModulesLinks(tmpDir)).toEqual([{ file: badRel, line: 6 }]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);

  test('linkRepoNodeModules + unlinkRepoNodeModules + recursive rmSync leaves repo node_modules intact', () => {
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-link-safety-')));
    let removed = false;
    try {
      const linkPath = linkRepoNodeModules(tmpRoot);
      expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
      expect(fs.existsSync(path.join(linkPath, 'dot-prop'))).toBe(true);

      // Exact cleanup path used by tests: unlink ONLY the link, then recursively remove tmpRoot.
      expect(unlinkRepoNodeModules(tmpRoot)).toBe(true);
      expect(fs.existsSync(linkPath)).toBe(false);
      // Idempotent second call
      expect(unlinkRepoNodeModules(tmpRoot)).toBe(false);

      fs.rmSync(tmpRoot, { recursive: true, force: true });
      removed = true;

      // Repo's node_modules and its packages MUST still be intact!
      const repoNm = path.join(REPO_ROOT, 'node_modules');
      expect(fs.existsSync(repoNm)).toBe(true);
      expect(fs.existsSync(path.join(repoNm, 'dot-prop'))).toBe(true);
    } finally {
      if (!removed) {
        try { unlinkRepoNodeModules(tmpRoot); } catch {}
        try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
      }
    }
  });
});
