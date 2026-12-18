import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const TEMPLATE_ROOT = path.join(ROOT, 'template');

function walkNjk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkNjk(full));
    else if (entry.name.endsWith('.njk')) out.push(full);
  }
  return out.sort();
}

function toPosixRel(absPath) {
  return path.relative(ROOT, absPath).split(path.sep).join('/');
}

/**
 * Resolves a Nunjucks include/import/from target from `sourceFile`:
 * - Relative (`./`, `../`): resolved from `path.dirname(sourceFile)`.
 * - Root-relative (used by Bun/Node templates via `nunjucks.configure(templateDir)`):
 *   resolved from the runtime root (`template/<kind>/<runtime>`).
 */
function resolveDirectiveTarget(sourceFile, target) {
  if (target.startsWith('./') || target.startsWith('../')) {
    return path.resolve(path.dirname(sourceFile), target);
  }
  const sibling = path.resolve(path.dirname(sourceFile), target);
  if (fs.existsSync(sibling)) return sibling;
  const rel = toPosixRel(sourceFile);
  const parts = rel.split('/');
  const runtimeRoot = path.join(ROOT, ...parts.slice(0, 3));
  return path.resolve(runtimeRoot, target);
}

describe('Template include & git-tracking guard (#356)', () => {
  test('every {% include/import/from %} target under template/** exists, stays inside template/, is git-tracked, and is not git-ignored', () => {
    const allNjk = walkNjk(TEMPLATE_ROOT);
    expect(allNjk.length).toBeGreaterThan(100);

    // Collect every tracked path under template/ in one git call
    const trackedOut = execFileSync('git', ['ls-files', '-z', 'template'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    const tracked = new Set(trackedOut.split('\0').filter(Boolean));

    const commentRe = /\{#[\s\S]*?#\}/g;
    const directiveRe = /\{%-?\s*(?:include|import|from)\s+["']([^"']+)["']/g;
    const missing = [];
    const escaped = [];
    const referencedTargets = new Set();
    let directiveCount = 0;

    for (const file of allNjk) {
      const src = fs.readFileSync(file, 'utf8').replace(commentRe, '');
      for (const match of src.matchAll(directiveRe)) {
        directiveCount++;
        const rawTarget = match[1];
        const resolved = resolveDirectiveTarget(file, rawTarget);
        const relSource = toPosixRel(file);
        const relTarget = toPosixRel(resolved);

        if (!resolved.startsWith(TEMPLATE_ROOT + path.sep)) {
          escaped.push(`${relSource} -> ${rawTarget} (${relTarget})`);
          continue;
        }
        if (!fs.existsSync(resolved)) {
          missing.push(`${relSource} -> ${rawTarget} (${relTarget})`);
          continue;
        }
        referencedTargets.add(relTarget);
      }
    }

    expect(directiveCount).toBeGreaterThan(100);
    expect(escaped).toEqual([]);
    expect(missing).toEqual([]);

    // Every referenced include target AND every .njk file under template/ must be tracked by git
    const untrackedTargets = [...referencedTargets].filter((rel) => !tracked.has(rel));
    expect(untrackedTargets).toEqual([]);

    const untrackedNjk = allNjk.map(toPosixRel).filter((rel) => !tracked.has(rel));
    expect(untrackedNjk).toEqual([]);

    // None of the referenced targets or .njk files may match a .gitignore rule
    const allPathsToCheck = [...new Set([...referencedTargets, ...allNjk.map(toPosixRel)])].sort();
    let ignored = [];
    try {
      const out = execFileSync('git', ['check-ignore', '--no-index', '--stdin', '-z'], {
        cwd: ROOT,
        input: allPathsToCheck.join('\0') + '\0',
        encoding: 'utf8',
      });
      ignored = out.split('\0').filter(Boolean);
    } catch (err) {
      // git check-ignore exits 1 when NO path is ignored — the desired outcome!
      if (err.status !== 1) throw err;
    }
    expect(ignored).toEqual([]);
  });
});
