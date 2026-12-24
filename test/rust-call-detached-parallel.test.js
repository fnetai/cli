import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const EXE_EXT = process.platform === 'win32' ? '.exe' : '';
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;

const SHARED_TARGET_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-354-rust-target-'));
const TMP_DIRS = [SHARED_TARGET_DIR];

function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

function cleanupTmpDirs() {
  while (TMP_DIRS.length > 0) {
    const dir = TMP_DIRS.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

function buildTwin(name, runtime, flowsYaml) {
  const dir = makeTempDir(`fnet-354-${runtime}-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  app: false\n  print_steps: false\n  s::runtime.type: ${runtime}\n`,
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  const env = runtime === 'rust'
    ? { ...process.env, CARGO_TARGET_DIR: SHARED_TARGET_DIR, RUSTFLAGS: '-Dwarnings' }
    : { ...process.env };
  const build = spawnSync(process.execPath, [FNET_CLI, 'build'], {
    cwd: dir,
    env,
    encoding: 'utf8',
    timeout: 240_000,
  });
  expect({ name, runtime, step: 'build', status: build.status, err: build.stderr }).toMatchObject({ status: 0 });
  if (runtime === 'rust') {
    const compile = spawnSync(process.execPath, [FNET_CLI, 'cli:compile:dev'], {
      cwd: dir,
      env,
      encoding: 'utf8',
      timeout: 240_000,
    });
    expect({ name, runtime, step: 'compile', status: compile.status, err: compile.stderr }).toMatchObject({
      status: 0,
    });
    return { dir, binPath: path.join(dir, '.workspace', 'rust', '.bin', `${name}${EXE_EXT}`) };
  }
  return { dir, entry: path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js') };
}

function runTarget(target, args, input) {
  if (target.binPath) {
    return spawnSync(target.binPath, args, { cwd: target.dir, input, encoding: 'utf8', timeout: 30_000 });
  }
  return spawnSync(process.execPath, [target.entry, ...args], {
    cwd: target.dir,
    input,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

describe('Bun–Rust twin tests: --cli-mode call drains detached parallel siblings (#354)', () => {
  afterAll(cleanupTmpDirs);

  test.if(HAS_CARGO)('Bun and Rust twins both drain detached parallel siblings in default and call modes', () => {
    const markerDir = makeTempDir('fnet-354-twin-markers-');
    const touchScript = path.join(markerDir, 'touch.mjs');
    fs.writeFileSync(
      touchScript,
      `import fs from 'node:fs';
fs.writeFileSync(process.argv[2], process.argv[3] || 'done', 'utf8');
process.stdout.write(JSON.stringify({ ok: true }) + '\\n');
`,
      'utf8',
    );

    const flowYaml = (runtime) => {
      const winExpr = runtime === 'rust'
        ? 'e::v::out[0]["value"].clone()'
        : 'e::v::out[0]?.value';
      return `main:
  params:
    - scenario: race
    - marker: ""
  steps:
    - route:
        switch:
          - condition: e::v::scenario == "race"
            steps:
              - r:
                  strategy: race
                  parallel:
                    - fast:
                        return: fast-win
                    - slow:
                        sleep: 250
                        pipeline: ${JSON.stringify(process.execPath)}
                        args:
                          - ${JSON.stringify(touchScript)}
                          - v::marker
                          - race-done
                  result: out
              - done:
                  return:
                    winner: ${winExpr}
          - condition: e::v::scenario == "all-uncaught"
            steps:
              - p:
                  parallel:
                    - fail_fast:
                        sleep: 20
                        raise: fast-boom
                    - slow:
                        sleep: 200
                        pipeline: ${JSON.stringify(process.execPath)}
                        args:
                          - ${JSON.stringify(touchScript)}
                          - v::marker
                          - uncaught-done
          - condition: e::v::scenario == "race-late-double-fault"
            steps:
              - r:
                  strategy: race
                  parallel:
                    - fast:
                        return: fast-win
                    - slow_fault:
                        steps:
                          - arm:
                              assign:
                                - armed: ${runtime === 'rust' ? '"e::{ let _ = tokio::spawn(async { tokio::time::sleep(std::time::Duration::from_millis(80)).await; panic!(\\"late-fault-1\\"); }); let _ = tokio::spawn(async { tokio::time::sleep(std::time::Duration::from_millis(160)).await; panic!(\\"late-fault-2\\"); }); serde_json::json!(1) }"' : '"e::(setTimeout(() => { throw new Error(\'late-fault-1\'); }, 80), setTimeout(() => { throw new Error(\'late-fault-2\'); }, 160), 1)"'}
                          - finish:
                              sleep: 350
                              pipeline: ${JSON.stringify(process.execPath)}
                              args:
                                - ${JSON.stringify(touchScript)}
                                - v::marker
                                - double-fault-done
                  result: out
              - done:
                  return:
                    winner: ${winExpr}
          - condition: e::v::scenario == "race-early-fault"
            steps:
              - r:
                  strategy: race
                  parallel:
                    - fast:
                        return: fast-win
                    - slow_loser:
                        sleep: 600
                        pipeline: ${JSON.stringify(process.execPath)}
                        args:
                          - ${JSON.stringify(touchScript)}
                          - v::marker
                          - race-early-done
                  result: out
              - trigger_fault:
                  assign:
                    - faulted: ${runtime === 'rust' ? '"e::{ if true { panic!(\\"race-early-fault-err\\"); } serde_json::json!(1) }"' : '"e::(setTimeout(() => { throw new Error(\'race-early-fault-err\'); }, 80), 1)"'}
              - main_done:
                  sleep: 250
                  return: main-ok
`;
    };

    const bunTarget = buildTwin('twin-detach', 'bun', flowYaml('bun'));
    const rustTarget = buildTwin('twin-detach', 'rust', flowYaml('rust'));

    for (const [label, target] of [['bun', bunTarget], ['rust', rustTarget]]) {
      // race in both default and call modes
      for (const mode of ['default', 'call']) {
        const m = path.join(markerDir, `${label}-race-${mode}.txt`);
        const res = mode === 'call'
          ? runTarget(target, ['--cli-mode', 'call'], `${JSON.stringify({ scenario: 'race', marker: m })}\n`)
          : runTarget(target, ['--scenario', 'race', '--marker', m, '--stdout-format', 'json']);
        expect({ label, mode, status: res.status, err: res.stderr }).toMatchObject({ status: 0 });
        expect(JSON.parse(res.stdout.trim())).toEqual({ winner: 'fast-win' });
        expect(fs.existsSync(m)).toBe(true);
        expect(fs.readFileSync(m, 'utf8')).toBe('race-done');
      }

      // uncaught parallel: all in call mode (exit 1)
      const mErr = path.join(markerDir, `${label}-all-uncaught.txt`);
      const errRes = runTarget(
        target,
        ['--cli-mode', 'call'],
        `${JSON.stringify({ scenario: 'all-uncaught', marker: mErr })}\n`,
      );
      expect({ label, status: errRes.status }).toMatchObject({ status: 1 });
      expect(JSON.parse(errRes.stdout.trim()).error.message).toContain('fast-boom');
      expect(fs.existsSync(mErr)).toBe(true);
      expect(fs.readFileSync(mErr, 'utf8')).toBe('uncaught-done');

      // B1 twin: two late uncaught faults during race-loser drain preserve exit 0 + single stdout envelope
      const mFault = path.join(markerDir, `${label}-double-fault.txt`);
      const faultRes = runTarget(
        target,
        ['--cli-mode', 'call'],
        `${JSON.stringify({ scenario: 'race-late-double-fault', marker: mFault })}\n`,
      );
      expect({ label, status: faultRes.status }).toMatchObject({ status: 0 });
      const faultLines = faultRes.stdout.trim().split('\n');
      expect(faultLines).toHaveLength(1);
      expect(JSON.parse(faultLines[0])).toEqual({ winner: 'fast-win' });
      expect(fs.existsSync(mFault)).toBe(true);
      expect(fs.readFileSync(mFault, 'utf8')).toBe('double-fault-done');

      // Early fault while race loser is still running: exactly one error line on stdout, exit 1, loser drained
      const mRaceEarly = path.join(markerDir, `${label}-race-early.txt`);
      const raceEarlyRes = runTarget(
        target,
        ['--cli-mode', 'call'],
        `${JSON.stringify({ scenario: 'race-early-fault', marker: mRaceEarly })}\n`,
      );
      expect({ label, status: raceEarlyRes.status }).toMatchObject({ status: 1 });
      const raceEarlyLines = raceEarlyRes.stdout.trim().split('\n');
      expect(raceEarlyLines).toHaveLength(1);
      expect(JSON.parse(raceEarlyLines[0]).error.message).toContain('race-early-fault-err');
      expect(raceEarlyRes.stdout).not.toContain('main-ok');
      expect(fs.existsSync(mRaceEarly)).toBe(true);
      expect(fs.readFileSync(mRaceEarly, 'utf8')).toBe('race-early-done');
    }
  }, 300_000);
});
