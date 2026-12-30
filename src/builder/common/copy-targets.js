import fs from 'node:fs';
import { cp } from 'node:fs/promises';
import path from 'node:path';

const hasWildcard = (text) => /[*?[\]{}]/.test(text);

async function findSources(pattern, dot, cwd) {
  const full = path.resolve(cwd, pattern);
  if (fs.existsSync(full)) return [pattern];
  if (!hasWildcard(pattern)) return [];
  const parts = pattern.split('/');
  const first = parts.findIndex(hasWildcard);
  const baseRel = parts.slice(0, first).join('/') || '.';
  const baseDir = path.resolve(cwd, baseRel);
  if (!fs.existsSync(baseDir)) return [];
  const found = [];
  for await (const entry of new Bun.Glob(parts.slice(first).join('/')).scan({
    cwd: baseDir,
    onlyFiles: false,
    dot,
  })) {
    found.push(baseRel === '.' ? entry : `${baseRel}/${entry}`);
  }
  return found.sort();
}

/**
 * Copy `features.copy.options.targets` into the workspace directory (`cwd`) at build time.
 * Mirrors `template/fnode/bun/build/copy-targets.js.njk` so Rust and Bun share identical
 * glob, negation (`!`), `dot`, and `rename` semantics.
 */
export default async function copyTargets(targets, { cwd, warn = console.warn } = {}) {
  if (!Array.isArray(targets) || targets.length === 0) return;
  for (const target of targets) {
    const all = [].concat(target.src ?? []).map(String);
    const sources = all.filter((pattern) => !pattern.startsWith('!'));
    const without = all
      .filter((pattern) => pattern.startsWith('!'))
      .map((pattern) => new Bun.Glob(pattern.slice(1)));
    const dests = [].concat(target.dest ?? []).map(String);
    const dot = target.dot === true;

    for (const pattern of sources) {
      const found = await findSources(pattern, dot, cwd);
      if (found.length === 0) warn(`Warning: copy: nothing is at ${pattern}`);
      for (const from of found) {
        if (without.some((glob) => glob.match(from))) continue;
        for (const dest of dests) {
          const to = path.join(cwd, dest, typeof target.rename === 'string' ? target.rename : path.basename(from));
          await cp(path.resolve(cwd, from), to, { recursive: true });
        }
      }
    }
  }
}
