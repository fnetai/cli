import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const TMP_DIRS = [];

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

function buildBunFlow(name, flowsYaml) {
  const dir = makeTempDir(`fnet-354-bun-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  app: false\n  print_steps: false\n  s::runtime.type: bun\n`,
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  const build = spawnSync(process.execPath, [FNET_CLI, 'build'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 120_000,
  });
  expect({ name, status: build.status, err: build.stderr }).toMatchObject({ status: 0 });
  return dir;
}

function runBunFlow(dir, args = [], input) {
  return spawnSync(process.execPath, [path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js'), ...args], {
    cwd: dir,
    input,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

describe('Bun --cli-mode call drains detached parallel siblings (#354)', () => {
  afterAll(cleanupTmpDirs);

  test('parallel: race, all+except, uncaught all, losing-branch error, and nested parallel all drain before exit in call mode', () => {
    const markerDir = makeTempDir('fnet-354-markers-');
    const writeMarkerHelper = path.join(markerDir, 'touch.mjs');
    fs.writeFileSync(
      writeMarkerHelper,
      `import fs from 'node:fs';
fs.writeFileSync(process.argv[2], process.argv[3] || 'done', 'utf8');
process.stdout.write(JSON.stringify({ ok: true }) + '\\n');
`,
      'utf8',
    );

    const flowDir = buildBunFlow(
      'call-detach',
      `main:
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
                        pipeline: ${JSON.stringify(process.execPath)}
                        sleep: 250
                        args:
                          - ${JSON.stringify(writeMarkerHelper)}
                          - v::marker
                          - race-slow-done
                  result: out
              - done:
                  return:
                    winner: e::v::out[0]?.value
          - condition: e::v::scenario == "race-loser-throws"
            steps:
              - r:
                  strategy: race
                  parallel:
                    - fast:
                        return: fast-win
                    - slow_fail:
                        steps:
                          - mark:
                              sleep: 150
                              pipeline: ${JSON.stringify(process.execPath)}
                              args:
                                - ${JSON.stringify(writeMarkerHelper)}
                                - v::marker
                                - loser-ran-before-throw
                          - boom:
                              raise: loser-late-error
                  result: out
              - done:
                  return:
                    winner: e::v::out[0]?.value
          - condition: e::v::scenario == "all-caught"
            steps:
              - t:
                  try:
                    parallel:
                      - fail_fast:
                          sleep: 20
                          raise: fast-err
                      - slow_sib:
                          sleep: 200
                          pipeline: ${JSON.stringify(process.execPath)}
                          args:
                            - ${JSON.stringify(writeMarkerHelper)}
                            - v::marker
                            - all-caught-done
                  except:
                    return:
                      caught: true
          - condition: e::v::scenario == "all-uncaught"
            steps:
              - p:
                  parallel:
                    - fail_fast:
                        sleep: 20
                        raise: uncaught-fast-err
                    - slow_sib:
                        sleep: 200
                        pipeline: ${JSON.stringify(process.execPath)}
                        args:
                          - ${JSON.stringify(writeMarkerHelper)}
                          - v::marker
                          - all-uncaught-done
          - condition: e::v::scenario == "nested"
            steps:
              - outer:
                  strategy: race
                  parallel:
                    - fast:
                        return: outer-fast
                    - slow_outer:
                        sleep: 100
                        strategy: race
                        parallel:
                          - inner_fast:
                              return: inner-fast
                          - inner_slow:
                              sleep: 150
                              pipeline: ${JSON.stringify(process.execPath)}
                              args:
                                - ${JSON.stringify(writeMarkerHelper)}
                                - v::marker
                                - nested-done
                  result: out
              - done:
                  return:
                    winner: e::v::out[0]?.value
          - condition: e::v::scenario == "double-late-uncaught"
            steps:
              - r:
                  strategy: race
                  parallel:
                    - fast:
                        return: fast-win
                    - slow_double_throw:
                        steps:
                          - arm:
                              assign:
                                - armed: "e::(setTimeout(() => { throw new Error('late-uncaught-1'); }, 80), setTimeout(() => { throw new Error('late-uncaught-2'); }, 160), 1)"
                          - finish:
                              sleep: 350
                              pipeline: ${JSON.stringify(process.execPath)}
                              args:
                                - ${JSON.stringify(writeMarkerHelper)}
                                - v::marker
                                - double-late-done
                  result: out
              - done:
                  return:
                    winner: e::v::out[0]?.value
          - condition: e::v::scenario == "uncaught-before-result"
            steps:
              - p:
                  parallel:
                    - bomb:
                        steps:
                          - arm:
                              assign:
                                - armed: "e::(setTimeout(() => { throw new Error('early-uncaught-boom'); }, 50), 1)"
                          - linger:
                              sleep: 350
                              return: never
                    - slow_sib:
                        sleep: 220
                        pipeline: ${JSON.stringify(process.execPath)}
                        args:
                          - ${JSON.stringify(writeMarkerHelper)}
                          - v::marker
                          - early-uncaught-done
          - condition: e::v::scenario == "race-early-uncaught"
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
                          - ${JSON.stringify(writeMarkerHelper)}
                          - v::marker
                          - race-early-done
                  result: out
              - arm_early:
                  assign:
                    - armed: "e::(setTimeout(() => { throw new Error('race-early-uncaught-err'); }, 80), 1)"
              - main_done:
                  sleep: 250
                  return: main-ok
`,
    );

    // 1. race in default mode AND call mode both write marker
    for (const mode of ['default', 'call']) {
      const m = path.join(markerDir, `race-${mode}.txt`);
      const res = mode === 'call'
        ? runBunFlow(flowDir, ['--cli-mode', 'call'], `${JSON.stringify({ scenario: 'race', marker: m })}\n`)
        : runBunFlow(flowDir, ['--scenario', 'race', '--marker', m, '--stdout-format', 'json']);
      expect({ mode, status: res.status, err: res.stderr }).toMatchObject({ status: 0 });
      expect(JSON.parse(res.stdout.trim())).toEqual({ winner: 'fast-win' });
      expect(fs.existsSync(m)).toBe(true);
      expect(fs.readFileSync(m, 'utf8')).toBe('race-slow-done');
    }

    // 2. race where losing branch throws after winning: marker written, exit 0, no unhandledRejection
    const mThrow = path.join(markerDir, 'race-throw.txt');
    const rThrow = runBunFlow(
      flowDir,
      ['--cli-mode', 'call'],
      `${JSON.stringify({ scenario: 'race-loser-throws', marker: mThrow })}\n`,
    );
    expect({ status: rThrow.status, err: rThrow.stderr }).toMatchObject({ status: 0 });
    expect(JSON.parse(rThrow.stdout.trim())).toEqual({ winner: 'fast-win' });
    expect(fs.existsSync(mThrow)).toBe(true);
    expect(fs.readFileSync(mThrow, 'utf8')).toBe('loser-ran-before-throw');

    // 3. parallel: all with fast error caught in except: (exit 0)
    const mCaught = path.join(markerDir, 'all-caught.txt');
    const rCaught = runBunFlow(
      flowDir,
      ['--cli-mode', 'call'],
      `${JSON.stringify({ scenario: 'all-caught', marker: mCaught })}\n`,
    );
    expect({ status: rCaught.status, err: rCaught.stderr }).toMatchObject({ status: 0 });
    expect(JSON.parse(rCaught.stdout.trim())).toEqual({ caught: true });
    expect(fs.existsSync(mCaught)).toBe(true);
    expect(fs.readFileSync(mCaught, 'utf8')).toBe('all-caught-done');

    // 4. parallel: all with uncaught fast error (exit 1) still drains sibling
    const mUncaught = path.join(markerDir, 'all-uncaught.txt');
    const rUncaught = runBunFlow(
      flowDir,
      ['--cli-mode', 'call'],
      `${JSON.stringify({ scenario: 'all-uncaught', marker: mUncaught })}\n`,
    );
    expect(rUncaught.status).toBe(1);
    expect(JSON.parse(rUncaught.stdout.trim()).error.message).toContain('uncaught-fast-err');
    expect(fs.existsSync(mUncaught)).toBe(true);
    expect(fs.readFileSync(mUncaught, 'utf8')).toBe('all-uncaught-done');

    // 5. nested parallel spawned by a detached sibling also drains before exit
    const mNested = path.join(markerDir, 'nested.txt');
    const rNested = runBunFlow(
      flowDir,
      ['--cli-mode', 'call'],
      `${JSON.stringify({ scenario: 'nested', marker: mNested })}\n`,
    );
    expect({ status: rNested.status, err: rNested.stderr }).toMatchObject({ status: 0 });
    expect(JSON.parse(rNested.stdout.trim())).toEqual({ winner: 'outer-fast' });
    expect(fs.existsSync(mNested)).toBe(true);
    expect(fs.readFileSync(mNested, 'utf8')).toBe('nested-done');

    // 6. B1: multiple late uncaught exceptions during drain log to stderr and preserve exit 0 + single envelope
    const mDoubleLate = path.join(markerDir, 'double-late.txt');
    const rDoubleLate = runBunFlow(
      flowDir,
      ['--cli-mode', 'call'],
      `${JSON.stringify({ scenario: 'double-late-uncaught', marker: mDoubleLate })}\n`,
    );
    expect(rDoubleLate.status).toBe(0);
    const doubleLines = rDoubleLate.stdout.trim().split('\n');
    expect(doubleLines).toHaveLength(1);
    expect(JSON.parse(doubleLines[0])).toEqual({ winner: 'fast-win' });
    expect(rDoubleLate.stderr).toContain('late-uncaught-1');
    expect(rDoubleLate.stderr).toContain('late-uncaught-2');
    expect(fs.existsSync(mDoubleLate)).toBe(true);
    expect(fs.readFileSync(mDoubleLate, 'utf8')).toBe('double-late-done');

    // 7. uncaught exception BEFORE resultWritten still writes error envelope and drains parallel sibling
    const mEarly = path.join(markerDir, 'early-uncaught.txt');
    const rEarly = runBunFlow(
      flowDir,
      ['--cli-mode', 'call'],
      `${JSON.stringify({ scenario: 'uncaught-before-result', marker: mEarly })}\n`,
    );
    expect(rEarly.status).toBe(1);
    const earlyLines = rEarly.stdout.trim().split('\n');
    expect(earlyLines).toHaveLength(1);
    expect(JSON.parse(earlyLines[0]).error.message).toContain('early-uncaught-boom');
    expect(fs.existsSync(mEarly)).toBe(true);
    expect(fs.readFileSync(mEarly, 'utf8')).toBe('early-uncaught-done');

    // 8. early uncaught during race-loser drain prevents writeAndExit from emitting a second stdout line or exiting 0
    const mRaceEarly = path.join(markerDir, 'race-early-uncaught.txt');
    const rRaceEarly = runBunFlow(
      flowDir,
      ['--cli-mode', 'call'],
      `${JSON.stringify({ scenario: 'race-early-uncaught', marker: mRaceEarly })}\n`,
    );
    expect(rRaceEarly.status).toBe(1);
    const raceEarlyLines = rRaceEarly.stdout.trim().split('\n');
    expect(raceEarlyLines).toHaveLength(1);
    expect(JSON.parse(raceEarlyLines[0]).error.message).toContain('race-early-uncaught-err');
    expect(rRaceEarly.stdout).not.toContain('main-ok');
    expect(fs.existsSync(mRaceEarly)).toBe(true);
    expect(fs.readFileSync(mRaceEarly, 'utf8')).toBe('race-early-done');
  }, 60_000);

  test('flows without parallel: do not emit detached drain plumbing in call mode', () => {
    const dir = buildBunFlow('no-parallel', `main:\n  steps:\n    - done:\n        return: ok\n`);
    const cliSrc = fs.readFileSync(path.join(dir, '.workspace', 'bun', 'src', 'cli', 'index.js'), 'utf8');
    expect(cliSrc).not.toContain('fnet.parallel.detached');
  }, 60_000);
});
