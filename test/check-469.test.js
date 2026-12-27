import { describe, test, expect, afterAll } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertBunCheckVersion,
  buildBunCheckArgs,
  isBunVersionAtLeast,
} from '../src/builder/api/run-bun-check/index.js';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(REPO_ROOT, 'src', 'fnode-cli', 'index.js');
const FNET_CLI = path.join(REPO_ROOT, 'src', 'fnet-cli', 'index.js');

const tmpDirs = [];

function makeProject(prefix, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

function runCli(cliEntry, args, cwd, timeout = 120_000) {
  return spawnSync(process.execPath, [cliEntry, ...args], {
    cwd,
    encoding: 'utf8',
    timeout,
    env: { ...process.env, NO_COLOR: '1' },
  });
}

afterAll(() => {
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe('Type checking with bun check (#469, Bun)', () => {
  test('Bun version guard requires 1.5.0+ and features.check rejects non-booleans', async () => {
    expect(isBunVersionAtLeast('1.5.0')).toBe(true);
    expect(isBunVersionAtLeast('1.5.1')).toBe(true);
    expect(isBunVersionAtLeast('2.0.0')).toBe(true);
    expect(isBunVersionAtLeast('v1.5.0-canary.1')).toBe(true);
    expect(isBunVersionAtLeast('1.4.9')).toBe(false);
    expect(isBunVersionAtLeast('1.4.99')).toBe(false);
    expect(isBunVersionAtLeast('')).toBe(false);
    expect(isBunVersionAtLeast('nope')).toBe(false);

    await expect(assertBunCheckVersion(process.execPath, { versionOverride: '1.4.9' })).rejects.toThrow(/1\.5\.0/);
    await expect(assertBunCheckVersion(process.execPath, { versionOverride: '1.5.0' })).resolves.toBeUndefined();

    expect(buildBunCheckArgs([])).toEqual({
      useCheckConfig: true,
      args: ['check', '-p', 'tsconfig.check.json'],
    });
    expect(buildBunCheckArgs(['--no-pretty'])).toEqual({
      useCheckConfig: true,
      args: ['check', '-p', 'tsconfig.check.json', '--no-pretty'],
    });
    expect(buildBunCheckArgs(['--types', 'node'])).toEqual({
      useCheckConfig: true,
      args: ['check', '-p', 'tsconfig.check.json', '--types', 'node'],
    });
    expect(buildBunCheckArgs(['--strict', 'false'])).toEqual({
      useCheckConfig: true,
      args: ['check', '-p', 'tsconfig.check.json', '--strict', 'false'],
    });
    expect(buildBunCheckArgs(['-p', 'custom.json'])).toEqual({
      useCheckConfig: false,
      args: ['check', '-p', 'custom.json'],
    });
    expect(buildBunCheckArgs(['../../src/index.ts'])).toEqual({
      useCheckConfig: false,
      args: ['check', '--types', 'bun', '../../src/index.ts'],
    });
    expect(buildBunCheckArgs(['src/helper.mts'])).toEqual({
      useCheckConfig: false,
      args: ['check', '--types', 'bun', 'src/helper.mts'],
    });
    const probeWs = makeProject('fnet-check-pos-', { 'src/a.js': '' });
    expect(buildBunCheckArgs(['src'], { projectDir: probeWs })).toEqual({
      useCheckConfig: false,
      args: ['check', '--types', 'bun', 'src'],
    });
    expect(buildBunCheckArgs(['--help'])).toEqual({
      useCheckConfig: false,
      args: ['check', '--help'],
    });

    const badDir = makeProject('fnet-check-bad-', {
      'fnode.yml': `name: bad-check\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  check: "yes"\n`,
      'src/index.js': `export default async () => ({ ok: true });\n`,
    });
    const res = runCli(FNODE_CLI, ['build', '--mode', 'file'], badDir, 60_000);
    expect(res.status).not.toBe(0);
    expect(`${res.stdout}\n${res.stderr}`).toContain('features.check');
  }, 60_000);

  test('TS node importing node:fs, process.env, and typed dep yaml passes via tsconfig.check.json, fails build before dist/ on 1 error, and fnode check installs @types/bun when missing', () => {
    const cleanSrc = [
      'import fs from "node:fs";',
      'import { parse } from "yaml";',
      'function format(n: number): string { return String(n) + String(parse("a: 1") ? "" : "") + (process.env.TAG || "") + String(fs.existsSync(".")); }',
      'export default async ({ n }: { n: number }) => ({ out: format(n) });',
      '',
    ].join('\n');
    const brokenSrc = [
      'import fs from "node:fs";',
      'import { parse } from "yaml";',
      'function format(n: number): string { return String(n) + String(parse(123) ? "" : "") + (process.env.TAG || "") + String(fs.existsSync(".")); }',
      'export default async ({ n }: { n: number }) => ({ out: format(n) });',
      '',
    ].join('\n');

    const dir = makeProject('fnode-check-ts-', {
      'fnode.yml': `name: check-ts-node\nentry: src/index.ts\ndependencies:\n  - package: yaml\n    version: "^2"\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  check: true\n`,
      'src/index.ts': cleanSrc,
    });
    const ws = path.join(dir, '.workspace', 'bun');
    const pkgPath = path.join(ws, 'package.json');
    const distDir = path.join(ws, 'dist');

    // 1. Missing workspace fails cleanly
    const missing = runCli(FNODE_CLI, ['check'], makeProject('fnode-check-miss-', {
      'fnode.yml': `name: miss-ws\nfeatures:\n  runtime:\n    type: bun\n  app: false\n`,
    }), 30_000);
    expect(missing.status).not.toBe(0);
    expect(`${missing.stdout}\n${missing.stderr}`).toContain("Run 'fnode build' first.");

    // 2. Clean build with features.check: true adds @types/bun to workspace devDependencies, passes, writes dist/
    const okBuild = runCli(FNODE_CLI, ['build'], dir);
    expect(okBuild.status).toBe(0);
    const pkgCheckOn = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    expect(pkgCheckOn.devDependencies?.['@types/bun']).toBeTruthy();
    expect(fs.existsSync(distDir)).toBe(true);

    // 3. One wrong argument fails build with ONLY that 1 error and leaves no fresh dist/
    fs.rmSync(distDir, { recursive: true, force: true });
    fs.writeFileSync(path.join(dir, 'src', 'index.ts'), brokenSrc, 'utf8');
    const failBuild = runCli(FNODE_CLI, ['build'], dir);
    expect(failBuild.status).not.toBe(0);
    const failOut = `${failBuild.stdout}\n${failBuild.stderr}`;
    expect(failOut).toContain('TS2345');
    expect(failOut).toContain('Found 1 error');
    expect(fs.existsSync(distDir)).toBe(false);

    // 4. Without features.check, @types/bun is omitted from package.json; fnode check installs it on demand
    fs.writeFileSync(path.join(dir, 'fnode.yml'), `name: check-ts-node\nentry: src/index.ts\ndependencies:\n  - package: yaml\n    version: "^2"\nfeatures:\n  runtime:\n    type: bun\n  app: false\n`, 'utf8');
    fs.writeFileSync(path.join(dir, 'src', 'index.ts'), cleanSrc, 'utf8');
    const noCheckBuild = runCli(FNODE_CLI, ['build', '--mode', 'file'], dir, 60_000);
    expect(noCheckBuild.status).toBe(0);
    const pkgCheckOff = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    expect(pkgCheckOff.devDependencies?.['@types/bun']).toBeUndefined();
    expect(fs.readFileSync(path.join(ws, 'fnode.yml'), 'utf8')).not.toContain('check_enabled');

    fs.rmSync(path.join(ws, 'node_modules', '@types', 'bun'), { recursive: true, force: true });
    const onDemandOk = runCli(FNODE_CLI, ['check', '--no-pretty'], dir);
    expect(onDemandOk.status).toBe(0);
    expect(onDemandOk.stderr).toContain('Installing @types/bun into');

    // 5. Re-introduce 1 wrong argument -> fnode check --no-pretty exits 1 with only that 1 error
    fs.writeFileSync(path.join(dir, 'src', 'index.ts'), brokenSrc, 'utf8');
    const onDemandFail = runCli(FNODE_CLI, ['check', '--no-pretty'], dir);
    expect(onDemandFail.status).toBe(1);
    expect(`${onDemandFail.stdout}\n${onDemandFail.stderr}`).toContain('TS2345');
    expect(`${onDemandFail.stdout}\n${onDemandFail.stderr}`).toContain('Found 1 error');
  }, 180_000);

  test('fnet check validates // @ts-check helper in a Bun flow and strips --ftag/--fworkspace', () => {
    const dir = makeProject('fnet-check-flow-', {
      'fnet.yml': `name: check-flow\nfeatures:\n  runtime:\n    type: bun\n  app: false\n`,
      'fnet/flows.yaml': `main:\n  steps:\n    - s1:\n        call: src:helper\n        return: v::s1\n`,
      'src/helper.js': `// @ts-check\n/** @param {number} n */\nfunction twice(n) { return n * 2; }\nexport default async () => twice(21);\n`,
    });
    const build = runCli(FNET_CLI, ['build'], dir);
    expect(build.status).toBe(0);

    const ok = runCli(FNET_CLI, ['check', '--fworkspace', 'bun', '--ftag', 'dev', '--no-pretty'], dir);
    expect(ok.status).toBe(0);

    fs.writeFileSync(
      path.join(dir, 'src', 'helper.js'),
      `// @ts-check\n/** @param {number} n */\nfunction twice(n) { return n * 2; }\nexport default async () => twice("nope");\n`,
      'utf8'
    );
    const bad = runCli(FNET_CLI, ['check', '--no-pretty'], dir);
    expect(bad.status).toBe(1);
    expect(`${bad.stdout}\n${bad.stderr}`).toContain('TS2345');
  }, 120_000);
});
