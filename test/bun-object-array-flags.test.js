import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const TEST_TIMEOUT = 120_000;

describe('Bun CLI object JSON string flags and single-value array flags (#272)', () => {
  const tmpDirs = [];

  function makeTempDir(prefix, files = {}) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    tmpDirs.push(dir);
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }
    return dir;
  }

  afterAll(() => {
    for (const dir of tmpDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test(
    'Bun fnode parses JSON object flags (with & without --json), wraps single-value array flags, preserves leading space before [, and rejects invalid JSON on stderr',
    () => {
      const dir = makeTempDir('fnet-272-bun-node-', {
        'fnode.yml': `name: obj-arr-node
features:
  s::runtime.type: bun
  app: false
input:
  type: object
  properties:
    opts:
      type: object
      properties:
        a: { type: number }
        b:
          type: object
          properties:
            c: { type: number }
            d: { type: number }
    tags:
      type: array
      items: { type: string }
    ns:
      type: array
      items: { type: number }
`,
        'src/index.js': 'export default async (args) => args;\n',
      });

      const built = spawnSync(process.execPath, [FNODE_CLI, 'build', '--dev'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 120_000,
      });
      expect(built.status, built.stderr).toBe(0);
      const cli = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');

      const run = (argv) =>
        spawnSync(process.execPath, [cli, ...argv, '--stdout-format', 'json'], {
          encoding: 'utf8',
          timeout: 15_000,
        });

      // 1. Deep-merge --opts JSON string over --json (no char-by-char corruption)
      const rMerge = run(['--json', '{"opts":{"b":{"d":2}}}', '--opts', '{"a":5,"b":{"c":1}}']);
      expect(rMerge.status, rMerge.stderr).toBe(0);
      expect(JSON.parse(rMerge.stdout)).toEqual({ opts: { a: 5, b: { c: 1, d: 2 } } });

      // 2. Standalone --opts JSON string without --json
      const rSolo = run(['--opts', '{"a":5}']);
      expect(rSolo.status, rSolo.stderr).toBe(0);
      expect(JSON.parse(rSolo.stdout)).toEqual({ opts: { a: 5 } });

      // 3. Single-value array wrap, repeated + JSON array + digit string, leading-space literal, number items
      const rSingle = run(['--tags', 'x']);
      expect(rSingle.status, rSingle.stderr).toBe(0);
      expect(JSON.parse(rSingle.stdout)).toEqual({ tags: ['x'] });

      const rCombo = run(['--tags', 'a', '--tags', '["b","c"]', '--tags', '007']);
      expect(rCombo.status, rCombo.stderr).toBe(0);
      expect(JSON.parse(rCombo.stdout)).toEqual({ tags: ['a', 'b', 'c', '007'] });

      const rLeadSpace = run(['--tags', ' ["a","b"]']);
      expect(rLeadSpace.status, rLeadSpace.stderr).toBe(0);
      expect(JSON.parse(rLeadSpace.stdout)).toEqual({ tags: [' ["a","b"]'] });

      const rNums = run(['--ns', '1', '--ns', '2']);
      expect(rNums.status, rNums.stderr).toBe(0);
      expect(JSON.parse(rNums.stdout)).toEqual({ ns: [1, 2] });

      const rNumSingle = run(['--ns', '1.5']);
      expect(rNumSingle.status, rNumSingle.stderr).toBe(0);
      expect(JSON.parse(rNumSingle.stdout)).toEqual({ ns: [1.5] });

      // 4. Invalid JSON on object flag exits 1 with empty stdout and Validation Errors on stderr
      for (const argv of [
        ['--opts', '{not-json'],
        ['--json', '{"opts":{"a":1}}', '--opts', '{not-json'],
      ]) {
        const bad = run(argv);
        expect(bad.status).toBe(1);
        expect(bad.stdout).toBe('');
        expect(bad.stderr).toContain('Validation Errors:');
        expect(bad.stderr).toContain('instancePath: /opts');
      }
    },
    TEST_TIMEOUT
  );
});
