import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// page: { title } on a step sets the title of the document (fnetai/cli#546). One flow is built
// as files and run with a document and without one.

const REPO = path.resolve(import.meta.dir, '..');
const CLI = path.join(REPO, 'src', 'fnet-cli', 'index.js');

const FLOWS = `main:
  params:
    - order: 7
    - page: null
  steps:
    - fixed:
        page: { title: Your order }
        assign:
          - titles: "e::[globalThis.document?.title]"
    - kept:
        assign:
          - titles: "e::[...v::titles, globalThis.document?.title]"
    - computed:
        page: { title: "e::\`Paid, order \${v::order}\`" }
        assign:
          - titles: "e::[...v::titles, globalThis.document?.title]"
    - whole:
        page: v::page
        assign:
          - titles: "e::[...v::titles, globalThis.document?.title]"
    - untitled:
        page: { note: no title here }
        return: "e::[...v::titles, globalThis.document?.title]"
`;

let dir;
let entry;

function run(before, args) {
  const code = `
    ${before}
    const { default: Engine } = await import(${JSON.stringify(entry)});
    console.log(JSON.stringify(await new Engine().run(${JSON.stringify(args)})));
  `;
  const p = Bun.spawnSync([process.execPath, '-e', code], { cwd: dir, stdout: 'pipe', stderr: 'pipe', timeout: 20_000 });
  expect({ code: p.exitCode, said: p.stderr.toString() }).toEqual({ code: 0, said: '' });
  return JSON.parse(p.stdout.toString().trim());
}

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-page-title-'));
  fs.writeFileSync(path.join(dir, 'fnet.yml'), 'name: page-title\nfeatures:\n  runtime:\n    type: bun\nflows: g::file://./flows.yml\n');
  fs.writeFileSync(path.join(dir, 'flows.yml'), FLOWS);
  const built = Bun.spawnSync([process.execPath, CLI, 'build', '--mode', 'file'], { cwd: dir, stdout: 'pipe', stderr: 'pipe', timeout: 50_000 });
  expect({ code: built.exitCode, said: built.stderr.toString() }).toEqual({ code: 0, said: '' });
  entry = path.join(dir, '.workspace', 'bun', 'src', 'default', 'index.js');
}, 60_000);

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('page: on a step', () => {
  test('sets the title of the document, and keeps it until another step sets it', () => {
    expect(run(`globalThis.document = { title: 'project' };`, {})).toEqual([
      'Your order', 'Your order', 'Paid, order 7', 'Paid, order 7', 'Paid, order 7',
    ]);
  }, 30_000);

  test('can be an expression as a whole', () => {
    expect(run(`globalThis.document = { title: 'project' };`, { page: { title: 'Given' } }).slice(3)).toEqual(['Given', 'Given']);
  }, 30_000);

  test('does nothing where there is no document', () => {
    expect(run('', {})).toEqual([null, null, null, null, null]);
  }, 30_000);
});
