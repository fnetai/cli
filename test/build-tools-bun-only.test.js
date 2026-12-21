import { test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import needBun from '../src/builder/common/need-bun.js';
import formatFiles from '../src/builder/api/format-files/index.js';

// Flownet builds on Bun alone (fnetai/cli#470): the build's tools run with bun, never npm, npx
// or node, and the fnode/fnet commands npm, node and npx are gone.

const REPO = path.resolve(import.meta.dir, '..');
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-bun-only-')));
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

test('without bun on the PATH a build says it needs Bun, and falls back to nothing', () => {
  const saved = process.env.PATH;
  process.env.PATH = path.join(ROOT, 'empty');
  try {
    expect(() => needBun('to format the files it wrote')).toThrow('Building needs Bun (to format the files it wrote), and bun is not on the PATH.');
  } finally {
    process.env.PATH = saved;
  }
});

test('the build formats with bun fmt: src/** and the top-level files prettier formatted, nothing else', async () => {
  const ws = path.join(ROOT, 'ws');
  fs.mkdirSync(path.join(ws, 'src', 'default'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'node_modules', 'x'), { recursive: true });
  const messy = 'const  a={b:1}\n';
  fs.writeFileSync(path.join(ws, 'src', 'default', 'index.js'), messy);
  fs.writeFileSync(path.join(ws, 'build.js'), messy);
  fs.writeFileSync(path.join(ws, 'node_modules', 'x', 'i.js'), messy);
  fs.writeFileSync(path.join(ws, 'fnode.yml'), 'name:   x\n');
  // A fmt script of the generated package is not run in the formatter's place.
  fs.writeFileSync(path.join(ws, 'package.json'), '{"name":"x",   "scripts":{"fmt":"echo SCRIPT"}}\n');

  await formatFiles({ setProgress: async () => {}, context: { projectDir: ws } });

  expect(fs.readFileSync(path.join(ws, 'src', 'default', 'index.js'), 'utf8')).toBe('const a = { b: 1 };\n');
  expect(fs.readFileSync(path.join(ws, 'build.js'), 'utf8')).toBe('const a = { b: 1 };\n');
  // As prettier 3.8.4 wrote it (json-stringify for package.json): checked byte for byte when this moved.
  expect(fs.readFileSync(path.join(ws, 'package.json'), 'utf8')).toBe('{\n  "name": "x",\n  "scripts": {\n    "fmt": "echo SCRIPT"\n  }\n}\n');
  expect(fs.readFileSync(path.join(ws, 'node_modules', 'x', 'i.js'), 'utf8')).toBe(messy);
  expect(fs.readFileSync(path.join(ws, 'fnode.yml'), 'utf8')).toBe('name:   x\n');
});

test('fnode and fnet no longer have the commands npm, node and npx', () => {
  for (const cli of ['fnode', 'fnet']) {
    const child = Bun.spawnSync(['bun', path.join(REPO, 'src', `${cli}-cli`, 'index.js'), '--help'], { stdout: 'pipe', stderr: 'pipe' });
    const help = `${child.stdout}${child.stderr}`;
    expect(help).toContain(`${cli} bun`);
    for (const gone of ['npm', 'node', 'npx']) expect(help).not.toMatch(new RegExp(`^\\s*${cli} ${gone}(\\s|$)`, 'm'));
  }
}, 60_000);
