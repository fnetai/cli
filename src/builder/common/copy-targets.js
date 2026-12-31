import fs from 'node:fs';
import { cp } from 'node:fs/promises';
import path from 'node:path';

const hasWildcard = (text) => /[*?[\]{}]/.test(text);

const normDir = (d) => String(d).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');

/**
 * Split copy targets into those whose `dest` lies under `appDir` (to be copied before embedding
 * page assets) and all other targets. When `writtenSrcKey` is provided, page targets restore the
 * original project-root-relative `src` so a nested `.page/` build re-resolves it cleanly.
 */
export function splitCopyTargetsForApp(targets, appDir, { writtenSrcKey } = {}) {
  const normAppDir = normDir(appDir || './dist/app/esm');
  const isUnder = (d) => {
    const n = normDir(d);
    return n === normAppDir || n.startsWith(`${normAppDir}/`);
  };
  const pageTargets = [];
  const otherTargets = [];
  for (const target of Array.isArray(targets) ? targets : []) {
    if (!target || typeof target !== 'object') continue;
    const dests = [].concat(target.dest ?? []);
    const pageDests = dests.filter(isUnder);
    const otherDests = dests.filter((d) => !isUnder(d));
    if (pageDests.length > 0) {
      const src = writtenSrcKey && Object.hasOwn(target, writtenSrcKey)
        ? (Array.isArray(target[writtenSrcKey]) ? [...target[writtenSrcKey]] : target[writtenSrcKey])
        : target.src;
      pageTargets.push({
        ...target,
        src,
        dest: pageDests.length === 1 ? pageDests[0] : pageDests,
      });
    }
    if (otherDests.length > 0) {
      otherTargets.push({
        ...target,
        dest: otherDests.length === 1 ? otherDests[0] : otherDests,
      });
    }
  }
  return { pageTargets, otherTargets };
}

export async function findSources(pattern, dot, cwd, { includeDangling = false } = {}) {
  const full = path.resolve(cwd, pattern);
  if (fs.existsSync(full)) return [pattern];
  if (includeDangling) {
    // lstat catches dangling symlinks that fs.existsSync reports as false.
    try {
      fs.lstatSync(full);
      return [pattern];
    } catch {}
  }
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
export default async function copyTargets(targets, { cwd, destRoot = cwd, warn = console.warn } = {}) {
  if (!Array.isArray(targets) || targets.length === 0) return;
  const copyBase = path.resolve(cwd);
  for (const target of targets) {
    const all = [].concat(target.src ?? []).map(String);
    const sources = all.filter((pattern) => !pattern.startsWith('!'));
    const without = all
      .filter((pattern) => pattern.startsWith('!'))
      .map((pattern) => new Bun.Glob(pattern.slice(1)));
    const dests = [].concat(target.dest ?? []).map(String);
    const dot = target.dot === true;
    const filter = without.length === 0 ? undefined : (s) => {
      const r = path.relative(copyBase, path.resolve(copyBase, s)).split(path.sep).join('/');
      return !without.some((glob) => glob.match(r) || glob.match(`./${r}`));
    };

    for (const pattern of sources) {
      const found = await findSources(pattern, dot, copyBase);
      if (found.length === 0) warn(`Warning: copy: nothing is at ${pattern}`);
      for (const from of found) {
        if (without.some((glob) => glob.match(from))) continue;
        for (const dest of dests) {
          const to = path.join(destRoot, dest, typeof target.rename === 'string' ? target.rename : path.basename(from));
          await cp(path.resolve(copyBase, from), to, {
            recursive: true,
            filter,
          });
        }
      }
    }
  }
}
