import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, test } from 'bun:test';
import { formatBuildError, shouldPrintErrorStack } from '../src/builder/common/report.js';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(REPO_ROOT, 'src', 'fnode-cli', 'index.js');

describe('fnode build/deploy error output (#370)', () => {
  test('shouldPrintErrorStack is off by default and enabled only by --verbose or debug logging', () => {
    expect(shouldPrintErrorStack({ env: {} })).toBe(false);
    expect(shouldPrintErrorStack({ env: { FNET_LOG_LEVEL: 'info' } })).toBe(false);
    expect(shouldPrintErrorStack({ env: { FNET_LOG_CATEGORIES: 'tree,bpmn' } })).toBe(false);

    expect(shouldPrintErrorStack({ verbose: true, env: {} })).toBe(true);
    expect(shouldPrintErrorStack({ env: { FNET_LOG_LEVEL: 'debug' } })).toBe(true);
    expect(shouldPrintErrorStack({ env: { FNET_LOG_LEVEL: 'verbose' } })).toBe(true);
    expect(shouldPrintErrorStack({ env: { FNET_LOG_CATEGORIES: 'tree,stack' } })).toBe(true);
    expect(shouldPrintErrorStack({ env: { FNET_LOG_CATEGORIES: 'debug' } })).toBe(true);
  });

  test('formatBuildError includes distinct cause and gates stack trace on debug/verbose', () => {
    const cause = new Error('ENOENT: missing token');
    const err = new Error('Deploy target failed', { cause });

    const quiet = formatBuildError('Building library failed!', err, { env: {} });
    expect(quiet).toBe('Building library failed! Deploy target failed\nCaused by: ENOENT: missing token');
    expect(quiet).not.toMatch(/^\s+at /m);

    const verbose = formatBuildError('Building library failed!', err, { verbose: true, env: {} });
    expect(verbose).toContain('Building library failed! Deploy target failed');
    expect(verbose).toContain('Caused by: ENOENT: missing token');
    expect(verbose).toMatch(/^\s+at /m);
  });

  test('fnode deploy prints clean error message without stack trace by default, and includes stack under --verbose or debug logging', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnode-err-370-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'src', 'default'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, 'fnode.yml'),
        [
          'name: demo-err-370',
          'features:',
          '  runtime:',
          '    type: bun',
          '  app: false',
          '  cli: false',
          'targets:',
          '  desktop:',
          '    type: nonexistent',
          '    enabled: true',
          '',
        ].join('\n'),
        'utf8',
      );
      fs.writeFileSync(
        path.join(tmpDir, 'src', 'default', 'index.js'),
        'export default async () => ({ ok: true });\n',
        'utf8',
      );

      const baseEnv = { ...process.env, NO_COLOR: '1' };
      delete baseEnv.FNET_LOG_LEVEL;
      delete baseEnv.FNET_LOG_CATEGORIES;

      // Default: clean message, no stack trace on stdout or stderr
      const quiet = spawnSync('bun', [FNODE_CLI, 'deploy'], {
        cwd: tmpDir,
        encoding: 'utf8',
        env: baseEnv,
      });
      expect(quiet.status).toBe(1);
      expect(quiet.stderr).toContain("Building library failed! Unsupported deploy target type 'nonexistent'");
      expect(quiet.stdout).not.toMatch(/^\s+at /m);
      expect(quiet.stderr).not.toMatch(/^\s+at /m);

      // --verbose: prints message + stack trace to stderr
      const withVerbose = spawnSync('bun', [FNODE_CLI, 'deploy', '--verbose'], {
        cwd: tmpDir,
        encoding: 'utf8',
        env: baseEnv,
      });
      expect(withVerbose.status).toBe(1);
      expect(withVerbose.stderr).toContain("Unsupported deploy target type 'nonexistent'");
      expect(withVerbose.stderr).toMatch(/^\s+at /m);

      // FNET_LOG_LEVEL=debug: prints stack trace to stderr
      const withDebug = spawnSync('bun', [FNODE_CLI, 'deploy'], {
        cwd: tmpDir,
        encoding: 'utf8',
        env: { ...baseEnv, FNET_LOG_LEVEL: 'debug' },
      });
      expect(withDebug.status).toBe(1);
      expect(withDebug.stderr).toContain("Unsupported deploy target type 'nonexistent'");
      expect(withDebug.stderr).toMatch(/^\s+at /m);

      // FNET_LOG_CATEGORIES=stack: prints stack trace to stderr
      const withCat = spawnSync('bun', [FNODE_CLI, 'deploy'], {
        cwd: tmpDir,
        encoding: 'utf8',
        env: { ...baseEnv, FNET_LOG_CATEGORIES: 'stack' },
      });
      expect(withCat.status).toBe(1);
      expect(withCat.stderr).toContain("Unsupported deploy target type 'nonexistent'");
      expect(withCat.stderr).toMatch(/^\s+at /m);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60_000);
});
