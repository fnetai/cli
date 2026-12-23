// A flow that needs what only Node.js has gets no page, unless it asks for one: the rest is built, and that is said.
// The bundler says it in more than one way: `require` of a module of Node.js, and a name that the stand-in for
// the browser does not have (@fnet/shell-flow 0.6.0 stopped the build of every flow with a `shell:` step by it).
import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const FNET_CLI = path.resolve(import.meta.dir, '..', 'src', 'fnet-cli', 'index.js');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-page-out-')));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function build(name, step, features = '') {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'fnet.yml'), `name: ${name}\nfeatures:\n  runtime:\n    type: bun\n${features}`);
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), `main:\n  steps:\n    - s:\n${step}`);
  const { status, stdout, stderr } = spawnSync(process.execPath, [FNET_CLI, 'build'], { cwd: dir, encoding: 'utf8', timeout: 120_000 });
  const has = (file) => fs.existsSync(path.join(dir, '.workspace', 'bun', 'dist', file));
  return { status, said: `${stdout}\n${stderr}`, program: has('cli/esm/index.js'), page: has('app') };
}

const steps = {
  'a shell: step': '        shell:\n          commands:\n            - "true"\n',
  'a package that takes `node:os` whole': '        call: npm:@fnet/filemap\n        args:\n          patterns: []\n',
};

describe('a flow that cannot be a page', () => {
  for (const [what, step] of Object.entries(steps)) {
    test(`${what}: the page is left out, and that is said`, () => {
      const { said, ...built } = build(what.replace(/\W+/g, '-').toLowerCase(), step);
      expect({ ...built, said: built.status === 0 ? '' : said }).toEqual({ status: 0, program: true, page: false, said: '' });
      expect(said).toContain('the page of this project (dist/app) was not built');
    }, 180_000);
  }

  test('with `app: true` the build stops', () => {
    expect(build('asked-for', steps['a shell: step'], '  app: true\n').status).toBe(1);
  }, 180_000);
});
