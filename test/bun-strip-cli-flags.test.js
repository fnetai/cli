import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const TEST_TIMEOUT = 120_000;

describe('Bun CLI strips reserved --stdout-format / --cli-mode flags (#321)', () => {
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
    'Bun node with additionalProperties: false accepts --stdout-format and --cli-mode without leaking into Core input',
    () => {
      const dir = makeTempDir('fnet-321-bun-node-strict-', {
        'fnode.yml': `name: strict-node
features:
  s::runtime.type: bun
  app: false
input:
  type: object
  additionalProperties: false
  required: [name]
  properties:
    name: { type: string }
`,
        'src/index.js': 'export default async (args) => ({ keys: Object.keys(args).sort(), args });\n',
      });

      const built = spawnSync(process.execPath, [FNODE_CLI, 'build', '--dev'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 120_000,
      });
      expect(built.status).toBe(0);
      const cli = path.join(dir, '.workspace', 'dist', 'cli', 'esm', 'index.js');

      const variants = [
        ['--name', 'Ada', '--stdout-format', 'json'],
        ['--name', 'Ada', '--stdout-format=json', '--cli-mode=default'],
        ['--cli-mode', 'default', '--name', 'Ada', '--stdout_format', 'json'],
        ['--cli_mode=default', '--name', 'Ada', '--stdout_format=json'],
      ];
      for (const args of variants) {
        const res = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 30_000 });
        expect(res.status).toBe(0);
        expect(JSON.parse(res.stdout)).toEqual({ keys: ['name'], args: { name: 'Ada' } });
      }

      // Flag-like value for a declared string property is preserved
      const flagVal = spawnSync(
        process.execPath,
        [cli, '--name=--stdout-format', '--stdout-format', 'json'],
        { encoding: 'utf8', timeout: 30_000 }
      );
      expect(flagVal.status).toBe(0);
      expect(JSON.parse(flagVal.stdout)).toEqual({
        keys: ['name'],
        args: { name: '--stdout-format' },
      });

      // Genuinely unknown extra property is still rejected by additionalProperties: false
      const extra = spawnSync(
        process.execPath,
        [cli, '--name', 'Ada', '--extra', 'nope', '--stdout-format', 'json'],
        { encoding: 'utf8', timeout: 30_000 }
      );
      expect(extra.status).toBe(1);
    },
    TEST_TIMEOUT
  );

  test(
    'Bun node without input: schema (enableJsonFlag=false) also strips --stdout-format and --cli-mode',
    () => {
      const dir = makeTempDir('fnet-321-bun-node-noschema-', {
        'fnode.yml': `name: noschema-node
features:
  s::runtime.type: bun
  app: false
`,
        'src/index.js': 'export default async (args) => ({ keys: Object.keys(args).sort(), args });\n',
      });

      const built = spawnSync(process.execPath, [FNODE_CLI, 'build', '--dev'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 120_000,
      });
      expect(built.status).toBe(0);
      const cli = path.join(dir, '.workspace', 'dist', 'cli', 'esm', 'index.js');

      const res = spawnSync(
        process.execPath,
        [cli, '--name', 'Grace', '--stdout-format', 'json', '--cli-mode', 'default'],
        { encoding: 'utf8', timeout: 30_000 }
      );
      expect(res.status).toBe(0);
      expect(JSON.parse(res.stdout)).toEqual({
        keys: ['name'],
        args: { name: 'Grace' },
      });
    },
    TEST_TIMEOUT
  );

  test(
    'Bun flow with additionalProperties: false strips --stdout-format and --cli-mode from input and $params',
    () => {
      const dir = makeTempDir('fnet-321-bun-flow-', {
        'fnet.yml': `name: strict-flow
features:
  s::runtime.type: bun
  app: false
input:
  type: object
  additionalProperties: false
  required: [name]
  properties:
    name: { type: string }
`,
        'src/index.yml': `main:
  params:
    - name
  steps:
    - done:
        return:
          name: v::name
          paramKeys: e::Object.keys(v.$params).sort()
`,
      });

      const built = spawnSync(process.execPath, [FNET_CLI, 'build', '--dev'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 120_000,
      });
      expect(built.status).toBe(0);
      const cli = path.join(dir, '.workspace', 'dist', 'cli', 'esm', 'index.js');

      const res = spawnSync(
        process.execPath,
        [cli, '--name', 'Ada', '--stdout-format', 'json', '--cli-mode', 'default'],
        { encoding: 'utf8', timeout: 30_000 }
      );
      expect(res.status).toBe(0);
      expect(JSON.parse(res.stdout)).toEqual({
        name: 'Ada',
        paramKeys: ['name'],
      });
    },
    TEST_TIMEOUT
  );

  test(
    'deprecated node runtime input.args.js stays unchanged (zero diff)',
    () => {
      const dir = makeTempDir('fnet-321-node-legacy-', {
        'fnode.yml': `name: legacy-node
features:
  s::runtime.type: node
  app: false
input:
  type: object
  additionalProperties: false
  properties:
    name: { type: string }
`,
        'src/index.js': 'export default async (args) => args;\n',
      });
      const built = spawnSync(process.execPath, [FNODE_CLI, 'build', '--mode', 'file'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 60_000,
      });
      expect(built.status).toBe(0);
      const src = fs.readFileSync(
        path.join(dir, '.workspace', 'src', 'default', 'input.args.js'),
        'utf8'
      );
      expect(src).not.toContain('isReservedCliFlag');
    },
    TEST_TIMEOUT
  );
});
