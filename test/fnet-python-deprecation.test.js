import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');

const TMP_DIRS = [];
function makeFlowProject(runtimeType) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `fnet-flow-${runtimeType}-`));
  TMP_DIRS.push(dir);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: flow-${runtimeType}\nfeatures:\n  runtime:\n    type: ${runtimeType}\n  app: false\n`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'fnet', 'flows.yaml'),
    `main:\n  steps:\n    - hi:\n        return: { ok: true }\n`,
    'utf8'
  );
  return dir;
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('fnet flow with runtime.type: python deprecation warning (fnetai/cli#253 Phase 1.4)', () => {
  test('emits a single deprecation warning on stderr (without node migrate advice) and still builds as node', () => {
    const dir = makeFlowProject('python');
    const r = spawnSync(process.execPath, [FNET_CLI, 'build', '--mode', 'file'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 60_000,
    });

    expect(r.status).toBe(0);
    expect(r.stderr).toMatch(/Warning:.*features\.runtime\.type: python/i);
    expect(r.stderr).toMatch(/deprecated/i);
    expect(r.stderr).toMatch(/Flownet 2\.0/i);
    // Shared deprecation `said` flag must prevent the second node-runtime `fnet migrate` warning
    expect(r.stderr).not.toContain('fnet migrate');
    expect((r.stderr.match(/^Warning:/gm) || []).length).toBe(1);
    expect(fs.existsSync(path.join(dir, '.workspace', 'rollup.config.mjs'))).toBe(true);
  });

  test('honours FNET_NODE_RUNTIME_QUIET=1', () => {
    const dir = makeFlowProject('python');
    const r = spawnSync(process.execPath, [FNET_CLI, 'build', '--mode', 'file'], {
      cwd: dir,
      env: { ...process.env, FNET_NODE_RUNTIME_QUIET: '1' },
      encoding: 'utf8',
      timeout: 60_000,
    });

    expect(r.status).toBe(0);
    expect(r.stderr).not.toMatch(/Warning:.*features\.runtime\.type: python/i);
    expect(fs.existsSync(path.join(dir, '.workspace', 'rollup.config.mjs'))).toBe(true);
  });

  test('does not emit python warning when building a bun flow project', () => {
    const dir = makeFlowProject('bun');
    const r = spawnSync(process.execPath, [FNET_CLI, 'build', '--mode', 'file'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 60_000,
    });

    expect(r.status).toBe(0);
    expect(r.stderr).not.toMatch(/features\.runtime\.type: python/i);
    expect(fs.existsSync(path.join(dir, '.workspace', 'build.js'))).toBe(true);
  });
});
