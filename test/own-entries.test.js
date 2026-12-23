import { test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A project with a cli/index.js and an app/index.js runs them as its program and its page. The
// compare of the generated code builds these fixtures too; here they are built in full and run.

const REPO = path.resolve(import.meta.dir, '..');
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-own-entries-')));
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

for (const [kind, cli] of [['node', 'fnode'], ['flow', 'fnet']]) {
  test(`${kind}: cli/index.js is the program and app/index.js the page; extend: false leaves them out`, async () => {
    const dir = path.join(ROOT, kind);
    fs.cpSync(path.join(REPO, 'test', 'fixtures', 'own-entries', kind), dir, { recursive: true });
    const run = (...args) => {
      const child = Bun.spawnSync(['bun', ...args], { cwd: dir, stdout: 'pipe', stderr: 'pipe' });
      if (child.exitCode !== 0) throw new Error(`${args.join(' ')} ended with ${child.exitCode}:\n${child.stderr}\n${child.stdout}`);
      return child.stdout.toString().trim();
    };
    const build = (tag) => run(path.join(REPO, 'src', `${cli}-cli`, 'index.js'), 'build', '--ftag', tag);
    const program = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');
    const page = path.join(dir, '.workspace', 'bun', 'dist', 'app', 'esm', 'index.js');

    build('extended');
    expect(run(program, '--name', 'Ada')).toBe('Hello, Ada!');
    const { createApp } = await import(`${page}?extended`);
    const container = {};
    expect(await createApp({ container })).toBe('Hello, world!');
    expect(container.textContent).toBe('Hello, world!');

    // The program prints its text even when asked for JSON: what it prints is its own.
    expect(run(program, '--name', 'Ada', '--stdout-format', 'json')).toBe('Hello, Ada!');
    build('plain');
    expect(JSON.parse(run(program, '--name', 'Ada', '--stdout-format', 'json'))).toEqual(kind === 'node' ? { message: 'Hello, Ada!' } : 'Hello, Ada!');
  }, 120_000);
}
