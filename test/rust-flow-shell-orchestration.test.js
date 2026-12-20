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
    cwd: path.join(dir, '.workspace'),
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
  return { dir, entry: path.join(dir, '.workspace', 'dist', 'cli', 'esm', 'index.js') };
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
      [{ 'json::parse::out': '{}' }, 'json::'],
      [{ 'pipe::res': ['txt::uppercase::u'] }, 'txt::'],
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
      JSON.stringify({ payload: [{ parallel: [{ 'json::parse::out': '{}' }], onError: 'continue' }] }),
    ]);
    expect(parBad.status).not.toBe(0);
    expect(`${parBad.stderr}\n${parBad.stdout}`).toContain('json::');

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
});
