import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const FNET_CLI = path.resolve(import.meta.dir, '..', 'dist', 'fnet', 'index.js');

function runFnet(args, cwd, timeout = 180_000) {
  try {
    const out = execFileSync(process.execPath, [FNET_CLI, ...args], {
      cwd,
      encoding: 'utf8',
      timeout,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NO_COLOR: '1' },
    });
    return { status: 0, stdout: out, stderr: '' };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: String(err.stdout || ''),
      stderr: String(err.stderr || ''),
    };
  }
}

function runFnetCaptureStderr(args, cwd, timeout = 180_000) {
  const res = Bun.spawnSync([process.execPath, FNET_CLI, ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, NO_COLOR: '1' },
  });
  return {
    status: res.exitCode,
    stdout: res.stdout.toString('utf8'),
    stderr: res.stderr.toString('utf8'),
  };
}

describe('cli:compile unknown flags (#639)', () => {
  test('warns on stderr naming unknown flags on Bun and still compiles cleanly', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-compile-flag-bun-'));
    try {
      fs.writeFileSync(
        path.join(dir, 'fnet.yml'),
        'name: flag-bun\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: true\n',
        'utf8'
      );
      fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'fnet', 'flows.yaml'),
        'main:\n  steps:\n    - ok:\n        return: hi\n',
        'utf8'
      );

      const build = runFnet(['build'], dir);
      expect({ status: build.status, stderr: build.stderr }).toMatchObject({ status: 0 });

      const comp = runFnetCaptureStderr(['cli:compile', '--bogus-flag', '--other=123'], dir);
      expect({ status: comp.status, stderr: comp.stderr }).toMatchObject({ status: 0 });
      expect(comp.stderr).toContain("Warning: cli:compile does not recognize flag '--bogus-flag' (ignored).");
      expect(comp.stderr).toContain("Warning: cli:compile does not recognize flag '--other' (ignored).");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  test('does not emit cli:compile unknown-flag warning on Rust (forwarded to Cargo)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-compile-flag-rust-'));
    try {
      fs.writeFileSync(
        path.join(dir, 'fnet.yml'),
        'name: flag-rust\nfeatures:\n  runtime:\n    type: rust\n  app: false\n  cli: true\n',
        'utf8'
      );
      fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'fnet', 'flows.yaml'),
        'main:\n  steps:\n    - ok:\n        return: hi\n',
        'utf8'
      );

      const build = runFnet(['build'], dir);
      expect({ status: build.status, stderr: build.stderr }).toMatchObject({ status: 0 });

      const comp = runFnetCaptureStderr(['cli:compile', '--locked'], dir);
      expect({ status: comp.status, stderr: comp.stderr }).toMatchObject({ status: 0 });
      expect(comp.stderr).not.toContain('does not recognize flag');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 240_000);
});
