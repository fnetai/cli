import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const CLEANUP_TIMEOUT_MS = 180_000;

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const CLI_ENTRY = path.join(REPO_ROOT, 'src', 'fnet-cli', 'index.js');
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-rust-flow-step5a-target-');
const SHARED_CARGO_TARGET = CARGO_TARGET.dir;
const IS_WIN = process.platform === 'win32';
const TMP_DIRS = CARGO_TARGET.owned ? [SHARED_CARGO_TARGET] : [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_DIRS.push(dir);
  return dir;
}

function makeChildEnv(extra = {}) {
  const baseEnv = { ...process.env };
  const existingPath = baseEnv.PATH || baseEnv.Path || '';
  if (IS_WIN) delete baseEnv.Path;
  const bunBinDir = path.dirname(process.execPath);
  const env = {
    ...baseEnv,
    PATH: [bunBinDir, existingPath].filter(Boolean).join(path.delimiter),
    ...extra,
  };
  for (const k of Object.keys(env)) {
    if (k.startsWith('FNET_TEST_')) delete env[k];
  }
  return env;
}

function buildRustFlow(name, flowsYaml, { extraArgs = [] } = {}) {
  const dir = makeTempDir(`fnet-sh5a-rs-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  runtime:\n    type: rust\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');

  const env = makeChildEnv({ CARGO_TARGET_DIR: SHARED_CARGO_TARGET });
  const gen = spawnSync(process.execPath, [CLI_ENTRY, 'build', '--mode', 'file', ...extraArgs], {
    cwd: dir,
    encoding: 'utf8',
    env,
    timeout: 60_000,
  });
  if (gen.status !== 0) {
    throw new Error(`rust fnet build --mode file failed (${name}):\n${gen.stdout}\n${gen.stderr}`);
  }
  const cargo = spawnSync('cargo', ['build'], {
    cwd: path.join(dir, '.workspace', 'rust'),
    encoding: 'utf8',
    env,
    timeout: 240_000,
  });
  if (cargo.status !== 0) {
    throw new Error(`cargo build failed (${name}):\n${cargo.stdout}\n${cargo.stderr}`);
  }
  const ext = IS_WIN ? '.exe' : '';
  return { dir, binPath: path.join(SHARED_CARGO_TARGET, 'debug', `${name}${ext}`) };
}

function buildBunFlow(name, flowsYaml, { extraArgs = [] } = {}) {
  const dir = makeTempDir(`fnet-sh5a-bun-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  runtime:\n    type: bun\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');

  const build = spawnSync(process.execPath, [CLI_ENTRY, 'build', '--mode', 'build', ...extraArgs], {
    cwd: dir,
    encoding: 'utf8',
    env: makeChildEnv(),
    timeout: 120_000,
  });
  if (build.status !== 0) {
    throw new Error(`bun fnet build failed (${name}):\n${build.stdout}\n${build.stderr}`);
  }
  return { dir, entry: path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js') };
}

function runFlow(rt, built, argv = []) {
  const cmd = rt === 'rust' ? built.binPath : process.execPath;
  const fullArgv = rt === 'rust' ? argv : [built.entry, ...argv];
  const res = spawnSync(cmd, fullArgv, {
    cwd: built.dir,
    encoding: 'utf8',
    env: makeChildEnv(),
    timeout: 30_000,
  });
  return res;
}

// Cross-platform command using `bun -e` (works identically on macOS, Linux, and Windows).
// Uses single quotes around JS string inside double-quoted shell arg; wrap full YAML value with yamlStr().
const bunPrint = (text) => `bun -e "process.stdout.write('${text}')"`;
const yamlStr = (s) => JSON.stringify(s);

describe('Rust flow @fnet/shell-flow Step 5a orchestration, templates, npm alias & BPMN (#460 Step 5a)', () => {
  afterAll(() => {
    for (const dir of TMP_DIRS) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  }, CLEANUP_TIMEOUT_MS);

  test('Bun-vs-Rust twin: templates, steps, useScript, parallel, fork, when, each, pipe, retry::, sleep, npm:@fnet/shell-flow alias, and byte-identical BPMN', () => {
    const markerDir = makeTempDir('fnet-sh5a-retry-');
    const retryFile = path.join(markerDir, 'tries.txt').replace(/\\/g, '/');
    const retryScript = `const fs=require('fs');const p='${retryFile}';const n=(fs.existsSync(p)?Number(fs.readFileSync(p,'utf8')):0)+1;fs.writeFileSync(p,String(n));if(n<2)process.exit(1);process.stdout.write('ok-'+n);`;

    // Upstream @fnet/shell-flow@0.4.3 calls spawn("cmd.exe", [scriptPath], { shell: true }) without /C on Windows,
    // which opens an interactive nested cmd.exe and hangs. Run useScript in the Bun–Rust twin on POSIX, and test
    // Rust's Windows script.rs.njk path separately below so all other 14 fields stay twin-compared on Windows too.
    const twinScriptCmd = IS_WIN
      ? ''
      : `            - steps:
                - ${yamlStr(bunPrint('from-script'))}
              useScript: true
              captureName: scr\n`;
    const twinScriptReturn = IS_WIN
      ? ''
      : `          scr_out: v::core_res.scr.stdout
          scr_code: v::core_res.scr.code\n`;

    const twinSleepCmd = IS_WIN ? '' : '            - sleep: 0.02\n';

    const flowsYaml = `main:
  steps:
    - core:
        shell:
          context:
            who: flownet
            n: 7
            list:
              - x
              - y
          commands:
            - ${yamlStr(`capture::g::${bunPrint('hi-{{who}}')}`)}
            - ${yamlStr(`capture::ref::${bunPrint('{{$.g.items[0].stdout}}|{{missing || def}}|{{who ? yes}}')}`)}
            - when:
                gte:
                  - "{{n}}"
                  - 7
              steps:
                - ${yamlStr(bunPrint('step-a'))}
                - ${yamlStr(bunPrint('step-b'))}
              captureName: grp
            - when:
                lt:
                  - "{{n}}"
                  - 5
              steps:
                - ${yamlStr(`capture::skipped::${bunPrint('nope')}`)}
${twinScriptCmd}            - parallel:
                - ${yamlStr(`capture::p1::${bunPrint('p-one')}`)}
                - ${yamlStr(`capture::p2::${bunPrint('p-two')}`)}
            - each::it::list:
                - ${yamlStr(`capture::e_{{it}}::${bunPrint('v-{{it}}')}`)}
            - pipe::piped:
                - ${yamlStr(`bun -e "process.stdout.write('piped-val\\n')"`)}
            - ${yamlStr(`capture::after_pipe::${bunPrint('got={{$.piped}}')}`)}
${twinSleepCmd}            - ${yamlStr(`capture::retried::retry::2::bun -e "${retryScript}"`)}
        result: core_res
    - alias_step:
        call: npm:@fnet/shell-flow
        args:
          context:
            mode: direct
          commands:
            - ${yamlStr(`capture::a::${bunPrint('alias-{{mode}}')}`)}
        result: alias_res
    - done:
        return:
          g: v::core_res.g.items[0].stdout
          ref: v::core_res.ref.items[0].stdout
          grp0: v::core_res.grp.items[0].stdout
          grp1: v::core_res.grp.items[1].stdout
          skipped: v::core_res.skipped
${twinScriptReturn}          p1: v::core_res.p1.items[0].stdout
          p2: v::core_res.p2.items[0].stdout
          ex: v::core_res.e_x.items[0].stdout
          ey: v::core_res.e_y.items[0].stdout
          piped_dollar: v::core_res.$.piped
          piped_top: v::core_res.piped
          after_pipe: v::core_res.after_pipe.items[0].stdout
          retried_fail_code: v::core_res.retried.items[0].code
          retried_ok: v::core_res.retried.items[1].stdout
          alias_a: v::alias_res.a.items[0].stdout
`;

    const rsBuilt = buildRustFlow('sh5a-twin', flowsYaml, { extraArgs: ['--bpmn'] });
    const bnBuilt = buildBunFlow('sh5a-twin', flowsYaml, { extraArgs: ['--bpmn'] });

    // BPMN byte-identical check
    const rsBpmn = fs.readFileSync(path.join(rsBuilt.dir, 'fnet', 'flows.bpmn'), 'utf8');
    const bnBpmn = fs.readFileSync(path.join(bnBuilt.dir, 'fnet', 'flows.bpmn'), 'utf8');
    expect(rsBpmn).toBe(bnBpmn);

    // Run Rust first, reset retry counter file, then run Bun
    const rsRun = runFlow('rust', rsBuilt, ['--stdout-format', 'json']);
    if (rsRun.status !== 0) {
      throw new Error(`rust run failed (${rsRun.status}):\nstdout=${rsRun.stdout}\nstderr=${rsRun.stderr}`);
    }
    try { fs.unlinkSync(retryFile); } catch {}
    const bnRun = runFlow('bun', bnBuilt, ['--stdout-format', 'json']);
    if (bnRun.status !== 0) {
      throw new Error(`bun run failed (${bnRun.status}):\nstdout=${bnRun.stdout}\nstderr=${bnRun.stderr}`);
    }

    const rsJson = JSON.parse(rsRun.stdout);
    const bnJson = JSON.parse(bnRun.stdout);
    expect(rsJson).toEqual(bnJson);
    const expected = {
      g: 'hi-flownet',
      ref: 'hi-flownet|def|yes',
      grp0: 'step-a',
      grp1: 'step-b',
      ...(IS_WIN ? {} : { scr_out: 'from-script', scr_code: 0 }),
      p1: 'p-one',
      p2: 'p-two',
      ex: 'v-x',
      ey: 'v-y',
      piped_dollar: 'piped-val',
      after_pipe: 'got=piped-val',
      retried_fail_code: 1,
      retried_ok: 'ok-2',
      alias_a: 'alias-direct',
    };
    expect(rsJson).toEqual(expected);

    if (IS_WIN) {
      // Verify Rust's Windows script.rs.njk (.bat via cmd.exe /d /s /c + raw_arg) and native
      // tokio::time::sleep (builtins.rs.njk) directly. Upstream @fnet/shell-flow@0.4.3 executeSleep
      // runs POSIX `sleep <n>` via cmd.exe and fails on Windows.
      const winScriptYaml = `main:
  steps:
    - core:
        shell:
          commands:
            - sleep: 0.02
            - steps:
                - ${yamlStr(`@${bunPrint('from-script')}`)}
              useScript: true
              captureName: scr
        result: core_res
    - done:
        return:
          scr_out: v::core_res.scr.stdout
          scr_code: v::core_res.scr.code
`;
      const rsWinScript = buildRustFlow('sh5a-win-script', winScriptYaml);
      const rsWinRun = runFlow('rust', rsWinScript, ['--stdout-format', 'json']);
      if (rsWinRun.status !== 0) {
        throw new Error(`rust win useScript failed (${rsWinRun.status}):\nstdout=${rsWinRun.stdout}\nstderr=${rsWinRun.stderr}`);
      }
      expect(JSON.parse(rsWinRun.stdout)).toEqual({
        scr_out: 'from-script',
        scr_code: 0,
      });
    }
  }, 240_000);

  test('runtime defense-in-depth refuses dynamic Step 5b builtins (json::, pipe:: txt::, filemap:)', () => {
    const dynFlows = `main:
  params:
    - payload: null
  steps:
    - s:
        shell: v::payload
        result: out
    - done:
        return: v::out
`;
    const rsBuilt = buildRustFlow('sh5a-dyn-refuse', dynFlows);

    const badPayloads = [
      [{ 'prompt::confirm::ok': 'Continue?' }, 'prompt::'],
      [{ 'pipe::res': ['prompt::confirm::ok'] }, 'prompt::'],
      [{ filemap: { target: 'out' } }, 'filemap:'],
      [{ pause: true }, 'pause:'],
    ];

    for (const [entry, expected] of badPayloads) {
      const jsonArg = JSON.stringify({ payload: [entry] });
      const res = runFlow('rust', rsBuilt, ['--json', jsonArg]);
      expect(res.status).not.toBe(0);
      const errOut = `${res.stderr}\n${res.stdout}`;
      expect(errOut).toContain(expected);
      expect(errOut).toContain('not supported in Rust flows yet');
    }

    // Also verify InputError propagates out of parallel: with onError: continue and top-level fork:
    const parBad = runFlow('rust', rsBuilt, [
      '--json',
      JSON.stringify({ payload: [{ parallel: [{ 'prompt::confirm::ok': 'Continue?' }], onError: 'continue' }] }),
    ]);
    expect(parBad.status).not.toBe(0);
    expect(`${parBad.stderr}\n${parBad.stdout}`).toContain('prompt::');

    const forkBad = runFlow('rust', rsBuilt, [
      '--json',
      JSON.stringify({ payload: [{ 'each::x::items': ['echo hi'], filemap: {} }] }),
    ]);
    expect(forkBad.status).not.toBe(0);
    expect(`${forkBad.stderr}\n${forkBad.stdout}`).toContain('not supported in Rust flows yet');

    // Huge finite float in sleep: must error cleanly (no Rust Duration::from_secs_f64 panic)
    const hugeSleep = runFlow('rust', rsBuilt, [
      '--json',
      JSON.stringify({ payload: [{ sleep: 1e30 }] }),
    ]);
    expect(hugeSleep.status).toBe(1);
    expect(`${hugeSleep.stderr}\n${hugeSleep.stdout}`).not.toContain('panicked');
  }, 180_000);

  test('B1 compatibility & Parity #1/#2/#3/#4/#5/#8 regressions (#498 review)', () => {
    // 1. B1: Rust command: form preserves root+command env merge, explicit "250ms" timeout, and code 124 (Design I #531 reverses #512)
    const b1Flows = `main:
  steps:
    - merged:
        shell:
          env:
            A_V: root
          commands:
            - command: ${yamlStr(`bun -e "process.stdout.write((process.env.A_V||'')+'-'+(process.env.B_V||''))"`)}
              env:
                B_V: cmd
              captureName: env_out
        result: env_res
    - timed_cont:
        shell:
          onError: continue
          commands:
            - command: ${yamlStr(`bun -e "setTimeout(()=>{}, 5000)"`)}
              timeout: "250ms"
        result: to_res
    - timed_bare:
        shell:
          onError: continue
          commands:
            - command: ${yamlStr(`bun -e "setTimeout(()=>{}, 5000)"`)}
              timeout: 0.5
        result: to_bare
    - done:
        return:
          env_pair: v::env_res.env_out.items[0].stdout
          to_code: v::to_res.error.code
          to_msg: v::to_res.error.message
          bare_code: v::to_bare.error.code
          bare_msg: v::to_bare.error.message
`;
    const rsB1 = buildRustFlow('sh5a-b1-compat', b1Flows);
    const bnB1 = buildBunFlow('sh5a-b1-compat', b1Flows);
    const b1Run = runFlow('rust', rsB1, ['--stdout-format', 'json']);
    if (b1Run.status !== 0) {
      throw new Error(`rust b1 failed (${b1Run.status}):\nstdout=${b1Run.stdout}\nstderr=${b1Run.stderr}`);
    }
    const bnB1Run = spawnSync(process.execPath, [bnB1.entry, '--stdout-format', 'json'], { encoding: 'utf8', env: makeChildEnv(), timeout: 30_000 });
    if (bnB1Run.status !== 0) {
      throw new Error(`bun b1 failed (${bnB1Run.status}):\nstdout=${bnB1Run.stdout}\nstderr=${bnB1Run.stderr}`);
    }
    const b1Json = JSON.parse(b1Run.stdout);
    const bnB1Json = JSON.parse(bnB1Run.stdout);
    expect(b1Json).toEqual({
      env_pair: 'root-cmd',
      to_code: 124,
      to_msg: 'Command timed out after 250ms',
      bare_code: 124,
      bare_msg: 'Command timed out after 0.5s',
    });
    expect(bnB1Json).toEqual(b1Json);

    const b1StopFlows = `main:
  steps:
    - timed_stop:
        shell:
          commands:
            - command: ${yamlStr(`bun -e "setTimeout(()=>{}, 5000)"`)}
              timeout: "250ms"
`;
    const rsB1Stop = buildRustFlow('sh5a-b1-stop', b1StopFlows);
    const bnB1Stop = buildBunFlow('sh5a-b1-stop', b1StopFlows);
    const b1StopRun = runFlow('rust', rsB1Stop, ['--stdout-format', 'json']);
    const bnB1StopRun = spawnSync(process.execPath, [bnB1Stop.entry, '--stdout-format', 'json'], { encoding: 'utf8', env: makeChildEnv(), timeout: 30_000 });
    expect(b1StopRun.status).toBe(bnB1StopRun.status);
    expect(b1StopRun.status).toBe(124);

    // 2. Parity #1: nested fork: is aborted and tree-killed when run_shell returns (no 42s hang, no late print)
    const forkFlows = `main:
  steps:
    - run:
        shell:
          commands:
            - fork:
                - ${yamlStr(`bun -e "setTimeout(()=>{process.stdout.write('LATE_FORK')}, 42000)"`)}
            - ${yamlStr(`capture::main_out::${bunPrint('main-ok')}`)}
        result: res
    - done:
        return:
          main_out: v::res.main_out.items[0].stdout
`;
    const rsFork = buildRustFlow('sh5a-fork-abort', forkFlows);
    const t0 = Date.now();
    const forkRun = runFlow('rust', rsFork, ['--stdout-format', 'json']);
    const elapsedMs = Date.now() - t0;
    if (forkRun.status !== 0) {
      throw new Error(`rust fork abort failed (${forkRun.status}):\nstdout=${forkRun.stdout}\nstderr=${forkRun.stderr}`);
    }
    expect(elapsedMs).toBeLessThan(8_000);
    expect(forkRun.stdout).not.toContain('LATE_FORK');
    expect(JSON.parse(forkRun.stdout)).toEqual({ main_out: 'main-ok' });

    // 3. Parity #2, #3, #4, #5, #8 twin vs Bun
    const markerDir = makeTempDir('fnet-sh5a-parity-');
    const codesFile = path.join(markerDir, 'codes-empty.txt').replace(/\\/g, '/');
    const numFile = path.join(markerDir, 'retry-num.txt').replace(/\\/g, '/');
    const countScript = (f) =>
      `const fs=require('fs');const p='${f}';const n=(fs.existsSync(p)?Number(fs.readFileSync(p,'utf8')):0)+1;fs.writeFileSync(p,String(n));process.exit(1);`;

    const echoCmd = IS_WIN ? '' : `            - env:\n                ECHO_V: expanded\n              steps:\n                - echo: "$ECHO_V"\n`;

    const parityFlows = `main:
  steps:
    - p:
        shell:
          onError: continue
          context:
            who: flownet
            list:
              - a
              - b
            m:
              k: kv
          commands:
            - capture::grp:
                steps:
                  - ${yamlStr(bunPrint('inner-out'))}
            - ${yamlStr(`capture::tpl::${bunPrint('len={{list.length}}|mk={{m[\'k\']}}|q={{who?}}')}`)}
            - when: []
              steps:
                - ${yamlStr(`capture::w_empty::${bunPrint('nope')}`)}
${echoCmd}            - steps:
                - ${yamlStr(`bun -e "${countScript(codesFile)}"`)}
              retry:
                attempts: 3
                delay: 10
                codes: []
            - steps:
                - ${yamlStr(`bun -e "${countScript(numFile)}"`)}
              retry: 5
        result: res
    - done:
        return:
          grp: v::res.grp
          tpl: v::res.tpl.items[0].stdout
          w_empty: v::res.w_empty
`;
    const rsPar = buildRustFlow('sh5a-parity', parityFlows);
    const bnPar = buildBunFlow('sh5a-parity', parityFlows);

    const rsParRun = runFlow('rust', rsPar, ['--stdout-format', 'json']);
    if (rsParRun.status !== 0) {
      throw new Error(`rust parity failed (${rsParRun.status}):\nstdout=${rsParRun.stdout}\nstderr=${rsParRun.stderr}`);
    }
    const rsCodesCount = Number(fs.readFileSync(codesFile, 'utf8'));
    const rsNumCount = Number(fs.readFileSync(numFile, 'utf8'));
    try { fs.unlinkSync(codesFile); } catch {}
    try { fs.unlinkSync(numFile); } catch {}

    const bnParRun = runFlow('bun', bnPar, ['--stdout-format', 'json']);
    if (bnParRun.status !== 0) {
      throw new Error(`bun parity failed (${bnParRun.status}):\nstdout=${bnParRun.stdout}\nstderr=${bnParRun.stderr}`);
    }
    const bnCodesCount = Number(fs.readFileSync(codesFile, 'utf8'));
    const bnNumCount = Number(fs.readFileSync(numFile, 'utf8'));

    const parseTrailingJson = (stdout) => {
      const idx = stdout.indexOf('{');
      if (idx === -1) throw new Error(`No JSON object found in stdout: ${JSON.stringify(stdout)}`);
      return JSON.parse(stdout.slice(idx));
    };

    expect(parseTrailingJson(rsParRun.stdout)).toEqual(parseTrailingJson(bnParRun.stdout));
    expect(parseTrailingJson(rsParRun.stdout)).toEqual({ tpl: 'len=2|mk=|q=' });
    if (!IS_WIN) {
      // capture::grp object prints inner output; echo: "$ECHO_V" expands env var on POSIX
      expect(rsParRun.stdout.slice(0, rsParRun.stdout.indexOf('{'))).toContain('inner-out');
      expect(rsParRun.stdout.slice(0, rsParRun.stdout.indexOf('{'))).toContain('expanded');
      expect(bnParRun.stdout.slice(0, bnParRun.stdout.indexOf('{'))).toContain('inner-out');
      expect(bnParRun.stdout.slice(0, bnParRun.stdout.indexOf('{'))).toContain('expanded');
    }
    expect(rsCodesCount).toBe(1);
    expect(bnCodesCount).toBe(1);
    expect(rsNumCount).toBe(3);
    expect(bnNumCount).toBe(3);
  }, 240_000);

  test('#501: timeout warnings (single emission, zero/unitless, silent dynamic), env merge edges, top-level ms timeout, when exists cwd, template edges, and scoped fork wait', () => {
    // 1. Build-time warnings: exactly once per site; zero/negative and unitless strings warn "has no effect";
    //    explicit duration strings, steps: seconds, and dynamic v::/e:: values stay silent.
    const runBuildWarn = (name, flowsYaml) => {
      const dir = makeTempDir(`fnet-sh501-warn-${name}-`);
      fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'fnet.yml'), `name: ${name}\nfeatures:\n  runtime:\n    type: rust\n`, 'utf8');
      fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
      const res = spawnSync(process.execPath, [CLI_ENTRY, 'build', '--mode', 'file'], {
        cwd: dir,
        encoding: 'utf8',
        env: makeChildEnv(),
        timeout: 60_000,
      });
      if (res.status !== 0) {
        throw new Error(`fnet build --mode file failed (${name}):\n${res.stdout}\n${res.stderr}`);
      }
      return `${res.stdout}\n${res.stderr}`;
    };

    const cmdWarn = runBuildWarn('w-cmd', `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - command: ${yamlStr(bunPrint('ok'))}\n              timeout: 250\n`);
    expect(cmdWarn.match(/bare-number timeout 250 on command:/g) || []).toHaveLength(1);
    expect(cmdWarn).toContain('means 250 seconds');
    expect(cmdWarn).toContain('"250ms" or "250s"');
    expect(cmdWarn).toContain('changed from milliseconds in #512');

    const topWarn = runBuildWarn('w-top', `main:\n  steps:\n    - s:\n        shell:\n          timeout: 250\n          commands:\n            - ${yamlStr(bunPrint('ok'))}\n`);
    expect(topWarn.match(/bare-number timeout 250 on top-level shell:/g) || []).toHaveLength(1);
    expect(topWarn).toContain('means 250 seconds');
    expect(topWarn).toContain('"250ms" or "250s"');

    const zeroWarn = runBuildWarn('w-zero', `main:\n  steps:\n    - s:\n        shell:\n          timeout: 0\n          commands:\n            - command: ${yamlStr(bunPrint('ok'))}\n              timeout: "307"\n            - command: ${yamlStr(bunPrint('ok'))}\n              timeout: "0s"\n            - command: ${yamlStr(bunPrint('ok'))}\n              timeout: "5sec"\n`);
    expect(zeroWarn.match(/timeout 0 on top-level shell: has no effect/g) || []).toHaveLength(1);
    expect(zeroWarn.match(/timeout "307" on command: is not a valid positive duration and has no effect/g) || []).toHaveLength(1);
    expect(zeroWarn.match(/timeout "0s" on command: is not a valid positive duration and has no effect/g) || []).toHaveLength(1);
    expect(zeroWarn.match(/timeout "5sec" on command: is not a valid positive duration and has no effect/g) || []).toHaveLength(1);

    const noWarn = runBuildWarn('w-none', `main:\n  params:\n    - dyn_to: "250ms"\n  steps:\n    - s:\n        shell:\n          timeout: v::dyn_to\n          commands:\n            - command: ${yamlStr(bunPrint('ok'))}\n              timeout: e::"250ms"\n            - command: ${yamlStr(bunPrint('ok'))}\n              timeout: "250ms"\n            - steps:\n                - ${yamlStr(bunPrint('ok'))}\n              timeout: 0.2\n`);
    expect(noWarn).not.toContain('shell: bare-number timeout');
    expect(noWarn).not.toContain('has no effect');

    // 2. Env merge edges (null C_V unsets root C_V; root override of process env survives command env:)
    //    + 3. Top-level ms timeout (code "TIMEOUT", message "Shell command timed out after 250ms")
    const edgeFlows = `main:
  steps:
    - env_edge:
        shell:
          env:
            C_V: keep
            OVER_V: from-root
          commands:
            - command: ${yamlStr(`bun -e "process.stdout.write((process.env.C_V||'')+'|'+(process.env.OVER_V||'')+'|'+(process.env.B_V||''))"`)}
              env:
                C_V: null
                B_V: cmd
              captureName: e
        result: env_res
    - top_timeout:
        shell:
          timeout: "250ms"
          onError: continue
          commands:
            - ${yamlStr(`bun -e "setTimeout(()=>{}, 5000)"`)}
        result: to_res
    - done:
        return:
          env_val: v::env_res.e.items[0].stdout
          to_code: v::to_res.error.code
          to_msg: v::to_res.error.message
`;
    const rsEdge = buildRustFlow('sh501-edges', edgeFlows);
    const edgeRes = spawnSync(rsEdge.binPath, ['--stdout-format', 'json'], {
      cwd: rsEdge.dir,
      encoding: 'utf8',
      env: makeChildEnv({ OVER_V: 'from-proc' }),
      timeout: 30_000,
    });
    if (edgeRes.status !== 0) {
      throw new Error(`sh501-edges failed (${edgeRes.status}):\n${edgeRes.stdout}\n${edgeRes.stderr}`);
    }
    expect(JSON.parse(edgeRes.stdout)).toEqual({
      env_val: '|from-root|cmd',
      to_code: 124,
      to_msg: 'Command timed out after 250ms',
    });

    // 4. when: {exists} against process cwd vs wdir + 5. Template edges ({{who.0}}, {{ }}, {{}}) twin vs Bun
    const cwdDir = makeTempDir('fnet-sh501-cwd-');
    const wdirOnlyDir = makeTempDir('fnet-sh501-wdir-');
    fs.writeFileSync(path.join(cwdDir, 'in-cwd.txt'), 'ok', 'utf8');
    fs.writeFileSync(path.join(wdirOnlyDir, 'in-wdir.txt'), 'ok', 'utf8');
    const wdirYamlPath = JSON.stringify(wdirOnlyDir.replace(/\\/g, '/'));

    const tplWhenFlows = `main:
  steps:
    - tw:
        shell:
          wdir: ${wdirYamlPath}
          context:
            who: flownet
          commands:
            - when:
                exists: in-cwd.txt
              steps:
                - ${yamlStr(`capture::cwd_hit::${bunPrint('yes')}`)}
            - when:
                exists: in-wdir.txt
              steps:
                - ${yamlStr(`capture::wdir_hit::${bunPrint('no')}`)}
            - ${yamlStr(`capture::tpl::${bunPrint('{{who.0}}|{{ }}|{{}}')}`)}
        result: res
    - done:
        return:
          cwd_hit: v::res.cwd_hit.items[0].stdout
          wdir_hit: v::res.wdir_hit
          tpl: v::res.tpl.items[0].stdout
`;
    const rsTw = buildRustFlow('sh501-tpl-when', tplWhenFlows);
    const bnTw = buildBunFlow('sh501-tpl-when', tplWhenFlows);
    const rsTwRun = spawnSync(rsTw.binPath, ['--stdout-format', 'json'], { cwd: cwdDir, encoding: 'utf8', env: makeChildEnv(), timeout: 30_000 });
    const bnTwRun = spawnSync(process.execPath, [bnTw.entry, '--stdout-format', 'json'], { cwd: cwdDir, encoding: 'utf8', env: makeChildEnv(), timeout: 30_000 });
    if (rsTwRun.status !== 0) throw new Error(`rsTwRun failed: ${rsTwRun.stderr}`);
    if (bnTwRun.status !== 0) throw new Error(`bnTwRun failed: ${bnTwRun.stderr}`);
    expect(JSON.parse(rsTwRun.stdout)).toEqual(JSON.parse(bnTwRun.stdout));
    expect(JSON.parse(rsTwRun.stdout)).toEqual({ cwd_hit: 'yes', tpl: 'f||{{}}' });

    // 6. Scoped fork lingering wait: on POSIX, a sibling branch's SIGTERM-trapping child is
    //    still ending (~200ms..4200ms); the quick branch's exited fork must NOT wait for that.
    //    (The fork orphan race itself is tracked in #515.)
    if (!IS_WIN) {
      const forkScopedFlows = `main:
  steps:
    - p:
        parallel:
          - linger:
              shell:
                timeout: "200ms"
                onError: continue
                commands:
                  - ${yamlStr(`bun -e "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 4000)); setTimeout(() => {}, 10000);"`)}
              result: linger_res
          - quick:
              steps:
                - pause:
                    assign:
                      - _waited: true
                    sleep: 350
                - mark0:
                    shell:
                      commands:
                        - ${yamlStr(`capture::t0::bun -e "process.stdout.write(String(Date.now()))"`)}
                    result: m0
                - qstep:
                    shell:
                      gracefulTimeout: 5000
                      commands:
                        - fork:
                            - ${yamlStr(`bun -e "setTimeout(() => {}, 10000)"`)}
                        - ${yamlStr(`capture::q::${bunPrint('quick-ok')}`)}
                    result: qr
                - mark1:
                    shell:
                      commands:
                        - ${yamlStr(`capture::t1::bun -e "process.stdout.write(String(Date.now()))"`)}
                    result: m1
              result: quick_res
        result: p_res
    - done:
        return:
          q: v::qr.q.items[0].stdout
          t0: v::m0.t0.items[0].stdout
          t1: v::m1.t1.items[0].stdout
`;
      const rsForkScoped = buildRustFlow('sh501-fork-scoped', forkScopedFlows);
      const fsRes = runFlow('rust', rsForkScoped, ['--stdout-format', 'json']);
      if (fsRes.status !== 0) {
        throw new Error(`sh501-fork-scoped failed: ${fsRes.stderr}`);
      }
      const out = JSON.parse(fsRes.stdout);
      expect(out.q).toBe('quick-ok');
      expect(Number(out.t1) - Number(out.t0)).toBeLessThan(2_500);
    } else {
      const forkWinFlows = `main:
  steps:
    - qstep:
        shell:
          commands:
            - fork:
                - ${yamlStr(`bun -e "setTimeout(() => {}, 10000)"`)}
            - ${yamlStr(`capture::q::${bunPrint('quick-ok')}`)}
        result: qr
    - done:
        return:
          q: v::qr.q.items[0].stdout
`;
      const rsForkWin = buildRustFlow('sh501-fork-scoped', forkWinFlows);
      const fwRes = runFlow('rust', rsForkWin, ['--stdout-format', 'json']);
      if (fwRes.status !== 0) {
        throw new Error(`sh501-fork-scoped (win) failed: ${fwRes.stderr}`);
      }
      expect(JSON.parse(fwRes.stdout)).toEqual({ q: 'quick-ok' });
    }
  }, 240_000);

  test('inner group onError: throw under outer onError: continue records at both levels (Bun vs Rust parity)', () => {
    const flowsYaml = `main:
  steps:
    - s:
        shell:
          onError: continue
          commands:
            - onError: throw
              steps:
                - ${yamlStr(`bun -e "process.exit(7)"`)}
        result: res
    - done:
        return:
          error: v::res.error
          errors: v::res.errors
`;
    const rsBuilt = buildRustFlow('sh-nested-onerror-parity', flowsYaml);
    const bnBuilt = buildBunFlow('sh-nested-onerror-parity', flowsYaml);
    const rsRun = spawnSync(rsBuilt.binPath, ['--stdout-format', 'json'], { encoding: 'utf8', env: makeChildEnv(), timeout: 30_000 });
    const bnRun = spawnSync(process.execPath, [bnBuilt.entry, '--stdout-format', 'json'], { encoding: 'utf8', env: makeChildEnv(), timeout: 30_000 });
    if (rsRun.status !== 0) throw new Error(`rsRun failed (${rsRun.status}): ${rsRun.stderr}`);
    if (bnRun.status !== 0) throw new Error(`bnRun failed (${bnRun.status}): ${bnRun.stderr}`);
    const rsOut = JSON.parse(rsRun.stdout);
    const bnOut = JSON.parse(bnRun.stdout);
    expect(rsOut.errors).toHaveLength(2);
    expect(bnOut.errors).toHaveLength(2);
    expect(rsOut.errors.map((e) => e.onError)).toEqual(['throw', 'continue']);
    expect(bnOut.errors.map((e) => e.onError)).toEqual(['throw', 'continue']);
    expect(rsOut.error.onError).toBe('continue');
    expect(bnOut.error.onError).toBe('continue');
    expect(rsOut.error.code).toBe(bnOut.error.code);
    expect(rsOut.error.code).toBe(7);
  }, 180_000);
});
