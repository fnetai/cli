import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');

const TMP_DIRS = [];
function makeTempDir(prefix, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_DIRS.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Bun --fargs and --ftag stripping and = form (#619)', () => {
  test('strips --fargs/--ftag from validated argv under additionalProperties: false, supports = form, and stops at --', () => {
    const dir = makeTempDir('fnet-bun-619-p14-', {
      'fnode.yml': `name: bun-p14
features:
  s::runtime.type: bun
  app: false
  cli:
    fargs:
      enabled: true
input:
  type: object
  additionalProperties: false
  required: [name]
  properties:
    name: { type: string }
    env: { type: string }
    note: { type: string }
`,
      '.fnet/base.fnet': `name: FromBase
env: default
"t::prod::s::env": production
`,
      'src/index.js': 'export default async (args) => args;\n',
    });

    const build = spawnSync(process.execPath, [FNODE_CLI, 'build', '--dev'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 120_000,
    });
    expect(build.status, `${build.stdout}\n${build.stderr}`).toBe(0);
    const cliEntry = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');

    // 1. Space form (--fargs base --ftag prod) must not leak into a closed schema
    const spaceRes = spawnSync(process.execPath, [cliEntry, '--fargs', 'base', '--ftag', 'prod', '--stdout-format', 'json'], {
      cwd: dir,
      encoding: 'utf8',
    });
    expect(spaceRes.status, spaceRes.stderr).toBe(0);
    expect(JSON.parse(spaceRes.stdout)).toEqual({ name: 'FromBase', env: 'production' });

    // 2. Equals form (--fargs=base --ftag=prod) must load the config and strip both flags
    const eqRes = spawnSync(process.execPath, [cliEntry, '--fargs=base', '--ftag=prod', '--stdout-format', 'json'], {
      cwd: dir,
      encoding: 'utf8',
    });
    expect(eqRes.status, eqRes.stderr).toBe(0);
    expect(JSON.parse(eqRes.stdout)).toEqual({ name: 'FromBase', env: 'production' });

    // 3. --fargs after a literal -- must NOT be treated as a config loader flag (required `name` remains missing).
    // Pass `--` twice because `bun <script> -- ...` strips the first separator before setting process.argv.
    const afterDash = spawnSync(process.execPath, [cliEntry, '--', '--', '--fargs', 'base'], {
      cwd: dir,
      encoding: 'utf8',
    });
    expect(afterDash.status, afterDash.stderr).toBe(1);
    expect(afterDash.stderr).toContain("must have required property 'name'");
  }, 120_000);
});
