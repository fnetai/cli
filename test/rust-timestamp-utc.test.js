import { describe, test, expect, afterAll } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(REPO_ROOT, 'src', 'fnet-cli', 'index.js');
const SHARED_TARGET_DIR = path.join(os.tmpdir(), 'fnet-rust-timestamp-utc-target');

describe('Bun–Rust twin: !!timestamp under e:: is UTC ISO and TZ-independent (#348)', () => {
  const tmpDirs = [];

  function makeTempDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  }

  afterAll(() => {
    for (const dir of tmpDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });

  function setupProject(name, runtime, flowsYaml) {
    const dir = makeTempDir(`fnet-348-${runtime}-${name}-`);
    fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'fnet.yml'),
      `name: ${name}\nfeatures:\n  app: false\n  print_steps: false\n  s::runtime.type: ${runtime}\n`,
      'utf8'
    );
    fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
    return dir;
  }

  test('Bun and Rust emit byte-identical code across time zones and produce identical runtime JSON', () => {
    const flowsYaml = `main:
  steps:
    - a:
        assign:
          - o: { e::when: !!timestamp 2020-01-02, e::offset: !!timestamp 2020-01-02T10:00:00+02:00, list: [ !!timestamp 2021-01-01T00:00:00Z ] }
    - done:
        return: v::o
`;
    const zones = ['UTC', 'Europe/Berlin', 'America/New_York'];

    const bunBlocks = [];
    const bunIrs = [];
    const rustWorkflows = [];
    const rustIrs = [];
    let rustUtcDir;
    let rustBerlinDir;
    let bunUtcDir;
    let bunBerlinDir;

    for (const tz of zones) {
      const bunDir = setupProject('ts-bun', 'bun', flowsYaml);
      const bRes = spawnSync(process.execPath, [FNET_CLI, 'build', '--mode', 'file', '--emit-ir'], {
        cwd: bunDir,
        encoding: 'utf8',
        env: { ...process.env, TZ: tz },
      });
      if (bRes.status !== 0) {
        throw new Error(`bun file build (${tz}) failed (${bRes.status}):\n${bRes.stdout}\n${bRes.stderr}`);
      }
      bunBlocks.push(fs.readFileSync(path.join(bunDir, '.workspace', 'bun', 'src', 'default', 'blocks', 'B_0_0_assign.js'), 'utf8'));
      bunIrs.push(fs.readFileSync(path.join(bunDir, '.workspace', 'bun', 'flow.ir.json'), 'utf8'));
      if (tz === 'UTC') bunUtcDir = bunDir;
      if (tz === 'Europe/Berlin') bunBerlinDir = bunDir;

      const rustDir = setupProject('ts-rust', 'rust', flowsYaml);
      const rRes = spawnSync(process.execPath, [FNET_CLI, 'build', '--mode', 'file', '--emit-ir'], {
        cwd: rustDir,
        encoding: 'utf8',
        env: { ...process.env, TZ: tz },
      });
      if (rRes.status !== 0) {
        throw new Error(`rust file build (${tz}) failed (${rRes.status}):\n${rRes.stdout}\n${rRes.stderr}`);
      }
      rustWorkflows.push(fs.readFileSync(path.join(rustDir, '.workspace', 'rust', 'src', 'flows', 'b_0_workflow.rs'), 'utf8'));
      rustIrs.push(fs.readFileSync(path.join(rustDir, '.workspace', 'rust', 'flow.ir.json'), 'utf8'));
      if (tz === 'UTC') rustUtcDir = rustDir;
      if (tz === 'Europe/Berlin') rustBerlinDir = rustDir;
    }

    // Generated code & IR are byte-identical across all 3 time zones
    for (let i = 1; i < zones.length; i++) {
      expect(bunBlocks[i]).toBe(bunBlocks[0]);
      expect(bunIrs[i]).toBe(bunIrs[0]);
      expect(rustWorkflows[i]).toBe(rustWorkflows[0]);
      expect(rustIrs[i]).toBe(rustIrs[0]);
    }
    expect(bunBlocks[0]).toContain('when: "2020-01-02T00:00:00.000Z"');
    expect(bunBlocks[0]).not.toContain('GMT');
    expect(rustWorkflows[0]).toContain('"2020-01-02T00:00:00.000Z"');
    expect(rustWorkflows[0]).not.toContain('GMT');

    // Compile and run both runtimes built under UTC and Europe/Berlin, comparing raw JSON bytes
    const runBun = (dir, tz) => {
      const b = spawnSync(process.execPath, [FNET_CLI, 'build'], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, TZ: tz },
      });
      if (b.status !== 0) throw new Error(`bun full build (${tz}) failed:\n${b.stdout}\n${b.stderr}`);
      const entry = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');
      const r = spawnSync(process.execPath, [entry, '--stdout-format', 'json'], {
        encoding: 'utf8',
        env: { ...process.env, TZ: tz },
      });
      if (r.status !== 0) throw new Error(`bun run (${tz}) failed (${r.status}): ${r.stderr}`);
      return r.stdout.trim();
    };

    const runRust = (dir, tz) => {
      const cargo = spawnSync('cargo', ['build', '--bin', 'ts-rust'], {
        cwd: path.join(dir, '.workspace', 'rust'),
        encoding: 'utf8',
        env: { ...process.env, TZ: tz, CARGO_TARGET_DIR: SHARED_TARGET_DIR },
      });
      if (cargo.status !== 0) throw new Error(`cargo build (${tz}) failed:\n${cargo.stdout}\n${cargo.stderr}`);
      const ext = process.platform === 'win32' ? '.exe' : '';
      const binPath = path.join(SHARED_TARGET_DIR, 'debug', `ts-rust${ext}`);
      const r = spawnSync(binPath, ['--stdout-format', 'json'], {
        encoding: 'utf8',
        env: { ...process.env, TZ: tz },
      });
      if (r.status !== 0) throw new Error(`rust run (${tz}) failed (${r.status}): ${r.stderr}`);
      return r.stdout.trim();
    };

    const bunUtcOut = runBun(bunUtcDir, 'UTC');
    const bunBerlinOut = runBun(bunBerlinDir, 'Europe/Berlin');
    const rustUtcOut = runRust(rustUtcDir, 'UTC');
    const rustBerlinOut = runRust(rustBerlinDir, 'Europe/Berlin');

    expect(bunUtcOut).toBe(bunBerlinOut);
    expect(rustUtcOut).toBe(rustBerlinOut);
    expect(rustUtcOut).toBe(bunUtcOut);
    expect(JSON.parse(bunUtcOut)).toEqual({
      list: ['2021-01-01T00:00:00.000Z'],
      when: '2020-01-02T00:00:00.000Z',
      offset: '2020-01-02T08:00:00.000Z',
    });
  }, 180_000);
});
