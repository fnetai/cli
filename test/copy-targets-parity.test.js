import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPartialEnv, renderPartialFile } from '../src/builder/common/render-template.js';
import copyTargets from '../src/builder/common/copy-targets.js';

const TEMPLATE_DIR = path.resolve(import.meta.dir, '..', 'template', 'fnode', 'bun', 'build');
const TEMPLATE_PATH = path.join(TEMPLATE_DIR, 'copy-targets.js.njk');

function snapshotTree(rootDir) {
  const out = {};
  const walk = (dir, rel = '') => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, r);
      else out[r] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(rootDir);
  return out;
}

function seedFixture(dir) {
  fs.mkdirSync(path.join(dir, 'assets', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'assets', 'keep.txt'), 'kept\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'assets', 'drop.txt'), 'dropped\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'assets', '.hidden'), 'dot\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'assets', 'one.dat'), 'data\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'assets', 'sub', 'deep.txt'), 'deep\n', 'utf8');
}

describe('copy-targets.js vs copy-targets.js.njk parity (#639)', () => {
  test('both implementations produce identical trees and warnings for the same targets', async () => {
    const targets = [
      { src: ['assets/*.txt', '!assets/drop.txt'], dest: 'out/glob' },
      { src: 'assets/.*', dest: 'out/dot-on', dot: true },
      { src: 'assets/.*', dest: 'out/dot-off', dot: false },
      { src: 'assets/one.dat', dest: ['out/r1', 'out/r2'], rename: 'two.dat' },
      { src: 'assets/sub', dest: 'out/dir' },
      { src: 'assets/missing.nope', dest: 'out/miss' },
    ];

    const dirShared = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-copy-shared-'));
    const dirTpl = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-copy-tpl-'));
    try {
      seedFixture(dirShared);
      seedFixture(dirTpl);

      const sharedWarns = [];
      await copyTargets(targets, { cwd: dirShared, warn: (m) => sharedWarns.push(m) });

      const env = createPartialEnv(TEMPLATE_DIR, { autoescape: false });
      const rendered = await renderPartialFile(
        TEMPLATE_PATH,
        env,
        { buildView: { copyTargets: targets, cliAppEnabled: false, pageOnly: false } },
        'copy-targets.js.njk'
      );
      const script = [
        "import fs from 'node:fs';",
        "import { join } from 'node:path';",
        rendered,
        'await copyTargets();',
      ].join('\n');
      const scriptPath = path.join(dirTpl, '_run_copy.mjs');
      fs.writeFileSync(scriptPath, script, 'utf8');
      const res = Bun.spawnSync([process.execPath, scriptPath], {
        cwd: dirTpl,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect({ status: res.exitCode, stderr: res.stderr.toString('utf8') }).toMatchObject({ status: 0 });
      const tplWarns = res.stderr.toString('utf8').trim().split('\n').filter(Boolean);

      expect(snapshotTree(path.join(dirTpl, 'out'))).toEqual(snapshotTree(path.join(dirShared, 'out')));
      expect(tplWarns).toEqual(sharedWarns);
    } finally {
      fs.rmSync(dirShared, { recursive: true, force: true });
      fs.rmSync(dirTpl, { recursive: true, force: true });
    }
  }, 60_000);

  test('folder ! exclusions work identically when cwd is spelled differently from script realpath', async () => {
    const targets = [
      { src: ['./assets', '!./assets/drop.txt', '!assets/sub/*'], dest: 'out/folder' },
      { src: ['./assets'], dest: 'out/all' },
    ];

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-copy-alias-'));
    const dirShared = path.join(root, 'shared');
    const dirReal = path.join(root, 'tpl-real');
    const dirAlias = path.join(root, 'tpl-alias');
    try {
      seedFixture(dirShared);
      seedFixture(dirReal);
      if (process.platform === 'win32') {
        const j = Bun.spawnSync(['cmd', '/c', 'mklink', '/J', dirAlias, dirReal], { stdout: 'pipe', stderr: 'pipe' });
        expect(j.exitCode).toBe(0);
      } else {
        fs.symlinkSync(dirReal, dirAlias);
      }

      await copyTargets(targets, { cwd: dirAlias, destRoot: path.join(dirShared, 'dest'), warn: () => {} });

      const env = createPartialEnv(TEMPLATE_DIR, { autoescape: false });
      const rendered = await renderPartialFile(
        TEMPLATE_PATH,
        env,
        { buildView: { copyTargets: targets, cliAppEnabled: false, pageOnly: false } },
        'copy-targets.js.njk'
      );
      const script = [
        "import fs from 'node:fs';",
        "import { join } from 'node:path';",
        rendered,
        'await copyTargets();',
      ].join('\n');
      const scriptPath = path.join(dirReal, '_run_copy.mjs');
      fs.writeFileSync(scriptPath, script, 'utf8');

      const res = Bun.spawnSync([process.execPath, scriptPath], {
        cwd: dirAlias,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect({ status: res.exitCode, stderr: res.stderr.toString('utf8') }).toMatchObject({ status: 0 });

      expect(Object.keys(snapshotTree(path.join(dirReal, 'out/folder'))).sort()).toEqual([
        'assets/.hidden',
        'assets/keep.txt',
        'assets/one.dat',
      ]);
      expect(Object.keys(snapshotTree(path.join(dirReal, 'out/all'))).sort()).toEqual([
        'assets/.hidden',
        'assets/drop.txt',
        'assets/keep.txt',
        'assets/one.dat',
        'assets/sub/deep.txt',
      ]);
      expect(snapshotTree(path.join(dirReal, 'out'))).toEqual(snapshotTree(path.join(dirShared, 'dest/out')));
    } finally {
      if (process.platform === 'win32' && fs.existsSync(dirAlias)) {
        Bun.spawnSync(['cmd', '/c', 'rmdir', dirAlias], { stdout: 'ignore', stderr: 'ignore' });
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});
