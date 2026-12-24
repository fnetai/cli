import { test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readFormatterError } from '../src/builder/api/format-files/read-error.js';

// A step the build cannot write as JavaScript is found by the formatter, the first to read the
// generated files. The build then names the step, not only the generated file (fnetai/cli#160).
// What the formatter says is read as text, so this runs the real one.

const FNET = path.resolve(import.meta.dir, '..', 'src', 'fnet-cli', 'index.js');
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-unwritten-step-')));
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

function build(name, steps, env = {}) {
  const dir = path.join(ROOT, name);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'fnet.yml'), `name: ${name}\nfeatures:\n  s::runtime.type: bun\nflows: g::file://./src/index.yml\n`);
  fs.writeFileSync(path.join(dir, 'src', 'index.yml'), `main:\n  steps:\n${steps}`);
  const child = Bun.spawnSync(['bun', FNET, 'build', '--mode', 'file'], { cwd: dir, env: { ...process.env, ...env }, stdout: 'pipe', stderr: 'pipe' });
  return { code: child.exitCode, said: `${child.stdout}${child.stderr}` };
}

test('a step with an expression that is not JavaScript is named, with the line it wrote', () => {
  const { code, said } = build('bad-expression', '    - fine:\n        assign:\n          - a: 1\n    - broken:\n        assign:\n          - b: e::1 +* 2\n');
  expect(code).not.toBe(0);
  expect(said).toMatch(/Step \/main\/broken \(assign\) could not be written as JavaScript: .+, at line \d+ of \.workspace\/bun\/src\/default\/blocks\/\w+\.js\./);
  expect(said).toContain('flow.set("b",1 +* 2);');
  expect(said).not.toContain('The files the build wrote could not be formatted');
}, 60_000);

test('the same with colours asked for', () => {
  const { said } = build('bad-condition', '    - pick:\n        if::e::(1 +:\n          return: 1\n', { FORCE_COLOR: '1' });
  expect(said).toContain('Step /main/pick (switch) could not be written as JavaScript');
}, 60_000);

test('what the formatter says is read whole or not at all', () => {
  const said = '1 | const = {\n          ^\nerror: Variable declaration expected.\n    at src\\default\\index.js:1:7\n\n9 | x\nerror: Other.\n    at b.js:9:1\n';
  expect(readFormatterError(said)).toEqual({ file: 'src/default/index.js', line: '1', reason: 'Variable declaration expected', code: 'const = {' });
  expect(readFormatterError('error: Out of memory.')).toBeUndefined();
  expect(readFormatterError('')).toBeUndefined();
});
