import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const TEST_TIMEOUT = 120_000;
const ANSI_RE = /\x1b\[/;

describe('Bun validation errors go to stderr without ANSI when piped (#265)', () => {
  const tmpDirs = [];

  function makeTempDir(prefix, files = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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
    'Bun fnode writes validation errors (header + details) to stderr, leaves stdout empty, and omits ANSI when piped',
    () => {
      const dir = makeTempDir('fnet-265-bun-node-', {
        'fnode.yml': `name: val-stderr-node
features:
  s::runtime.type: bun
  app: false
input:
  type: object
  required: [name]
  properties:
    name:
      type: string
    count:
      type: integer
      minimum: 1
      default: 1
`,
        'src/index.js': 'export default async (args) => ({ ok: true, name: args.name, count: args.count });\n',
      });

      const built = spawnSync(process.execPath, [FNODE_CLI, 'build', '--dev'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 120_000,
      });
      expect(built.status).toBe(0);
      const cli = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');

      const run = (argv) =>
        spawnSync(process.execPath, [cli, ...argv], {
          encoding: 'utf8',
          timeout: 15_000,
        });

      // Missing required property
      const missing = run(['--count', '2']);
      expect(missing.status).toBe(1);
      expect(missing.stdout).toBe('');
      expect(missing.stderr).toContain('Validation Errors:');
      expect(missing.stderr).toContain('- instancePath:');
      expect(missing.stderr).toContain('  keyword: required');
      expect(missing.stderr).toContain('  message:');
      expect(ANSI_RE.test(missing.stderr)).toBe(false);

      // Minimum constraint violation
      const badMin = run(['--name', 'Ada', '--count', '0']);
      expect(badMin.status).toBe(1);
      expect(badMin.stdout).toBe('');
      expect(badMin.stderr).toContain('Validation Errors:');
      expect(badMin.stderr).toContain('- instancePath: /count');
      expect(badMin.stderr).toContain('  keyword: minimum');
      expect(ANSI_RE.test(badMin.stderr)).toBe(false);

      // Valid input still prints clean JSON on stdout with empty stderr
      const ok = run(['--name', 'Ada', '--count', '2', '--stdout-format', 'json']);
      expect(ok.status).toBe(0);
      expect(ok.stderr).toBe('');
      expect(JSON.parse(ok.stdout)).toEqual({ ok: true, name: 'Ada', count: 2 });
    },
    TEST_TIMEOUT
  );

  test(
    'Bun fnet flow writes validation errors to stderr and leaves stdout empty',
    () => {
      const dir = makeTempDir('fnet-265-bun-flow-', {
        'fnet.yml': `name: val-stderr-flow
features:
  s::runtime.type: bun
  app: false
input:
  type: object
  required: [name]
  properties:
    name:
      type: string
`,
        'src/index.yml': `main:
  steps:
    - done:
        return:
          ok: true
`,
      });

      const built = spawnSync(process.execPath, [FNET_CLI, 'build', '--dev'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 120_000,
      });
      expect(built.status).toBe(0);
      const cli = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');

      const missing = spawnSync(process.execPath, [cli], {
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(missing.status).toBe(1);
      expect(missing.stdout).toBe('');
      expect(missing.stderr).toContain('Validation Errors:');
      expect(missing.stderr).toContain('  keyword: required');
      expect(ANSI_RE.test(missing.stderr)).toBe(false);
    },
    TEST_TIMEOUT
  );
});
