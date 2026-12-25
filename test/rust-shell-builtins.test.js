import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import yaml from 'yaml';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const CLI_ENTRY = path.join(REPO_ROOT, 'src', 'fnet-cli', 'index.js');
const TABLE_PATH = path.join(REPO_ROOT, 'conformance', 'shell-builtins', 'json-txt.yml');
const TABLE2_PATH = path.join(REPO_ROOT, 'conformance', 'shell-builtins', 'encode-hash-time-assert.yml');
const MERGED_SHELL_FLOW = process.env.FNET_MERGED_SHELL_FLOW || '';
const IS_WIN = process.platform === 'win32';
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-shell-5b-target-');
const SHARED_CARGO_TARGET = CARGO_TARGET.dir;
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
  return {
    ...baseEnv,
    PATH: [bunBinDir, existingPath].filter(Boolean).join(path.delimiter),
    ...extra,
  };
}

function generateRustShellProject(name, flowsYaml) {
  const dir = makeTempDir(`fnet-sh5b-rs-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  runtime:\n    type: rust\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');

  const env = makeChildEnv({ CARGO_TARGET_DIR: SHARED_CARGO_TARGET });
  const gen = spawnSync(process.execPath, [CLI_ENTRY, 'build', '--mode', 'file'], {
    cwd: dir,
    encoding: 'utf8',
    env,
    timeout: 60_000,
  });
  if (gen.status !== 0) {
    throw new Error(`rust fnet build --mode file failed (${name}):\n${gen.stdout}\n${gen.stderr}`);
  }
  const rsRoot = path.join(dir, '.workspace', 'rust');
  return {
    dir,
    cargoToml: fs.readFileSync(path.join(rsRoot, 'Cargo.toml'), 'utf8'),
    callBinRs: fs.readFileSync(path.join(rsRoot, 'src', 'call_bin.rs'), 'utf8'),
    rsRoot,
  };
}

function buildRustShellRunner(name, flowsYaml) {
  const proj = generateRustShellProject(name, flowsYaml);
  const env = makeChildEnv({ CARGO_TARGET_DIR: SHARED_CARGO_TARGET });
  const cargo = spawnSync('cargo', ['build'], {
    cwd: proj.rsRoot,
    encoding: 'utf8',
    env,
    timeout: 240_000,
  });
  if (cargo.status !== 0) {
    throw new Error(`cargo build failed (${name}):\n${cargo.stdout}\n${cargo.stderr}`);
  }
  const ext = IS_WIN ? '.exe' : '';
  return {
    ...proj,
    binPath: path.join(SHARED_CARGO_TARGET, 'debug', `${name}${ext}`),
  };
}

function buildBunShellRunner(name, flowsYaml) {
  const dir = makeTempDir(`fnet-sh5b-bun-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  runtime:\n    type: bun\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');

  const build = spawnSync(process.execPath, [CLI_ENTRY, 'build', '--mode', 'build'], {
    cwd: dir,
    encoding: 'utf8',
    env: makeChildEnv(),
    timeout: 120_000,
  });
  if (build.status !== 0) {
    throw new Error(`bun fnet build failed (${name}):\n${build.stdout}\n${build.stderr}`);
  }
  return {
    dir,
    entry: path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js'),
  };
}

function runPayload(rt, built, payload, { expectFail = false, cwd = built.dir, env = {} } = {}) {
  const cmd = rt === 'rust' ? built.binPath : process.execPath;
  const args = rt === 'rust'
    ? ['--stdout-format', 'json', '--json', JSON.stringify({ payload })]
    : [built.entry, '--stdout-format', 'json', '--json', JSON.stringify({ payload })];
  const res = spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    env: makeChildEnv(env),
    timeout: 30_000,
  });
  const expectedStatus = expectFail ? 1 : 0;
  if (res.status !== expectedStatus) {
    throw new Error(`${rt} runner exited ${res.status} (expected ${expectedStatus}):\nstdout=${res.stdout}\nstderr=${res.stderr}`);
  }
  return JSON.parse(res.stdout);
}

function runPayloadAsync(binPath, cwd, payload) {
  return new Promise((resolve, reject) => {
    const child = spawn(binPath, ['--stdout-format', 'json', '--json', JSON.stringify({ payload })], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: makeChildEnv(),
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error(`rust runner exited ${code}\nstdout=${stdout}\nstderr=${stderr}`));
      }
    });
  });
}

function runMergedShellFlow(payload, { expectFail = false, cwd, env = {} } = {}) {
  const code = `
    import sf from ${JSON.stringify(MERGED_SHELL_FLOW)};
    const res = await sf(${JSON.stringify(payload)});
    console.log(JSON.stringify(res));
  `;
  const res = spawnSync(process.execPath, ['-e', code], {
    ...(cwd ? { cwd } : {}),
    encoding: 'utf8',
    env: makeChildEnv(env),
    timeout: 30_000,
  });
  const expectedStatus = expectFail ? 1 : 0;
  if (res.status !== expectedStatus) {
    throw new Error(`merged shell-flow exited ${res.status} (expected ${expectedStatus}):\nstdout=${res.stdout}\nstderr=${res.stderr}`);
  }
  return JSON.parse(res.stdout);
}

function normalizeDiffRecord(x) {
  const clean = JSON.parse(JSON.stringify(x));
  const m = clean.error?.message;
  return JSON.stringify({
    code: clean.exitCode,
    $: clean.$ ?? {},
    err: m
      ? (/^JSON parse failed|Invalid regular exp|Invalid flags/.test(m)
          ? m.split(':').slice(0, m.includes('regular') || m.includes('flags') ? 2 : 1).join(':')
          : m)
      : undefined,
  });
}

function assertCaseResult(c, res) {
  if (c.expect_error_contains) {
    expect(res.error?.message || '', `${c.id} error.message`).toContain(c.expect_error_contains);
  }
  if (c.expect_dollar) {
    for (const [k, expected] of Object.entries(c.expect_dollar)) {
      expect(res.$?.[k], `${c.id} $.${k}`).toEqual(expected);
    }
  }
  if (c.expect_absent) {
    for (const k of c.expect_absent) {
      expect(Boolean(res.$ && Object.prototype.hasOwnProperty.call(res.$, k)), `${c.id} $.${k} absent`).toBe(false);
    }
  }
}

const table = yaml.parse(fs.readFileSync(TABLE_PATH, 'utf8'));
const table2 = yaml.parse(fs.readFileSync(TABLE2_PATH, 'utf8'));

const DYN_FLOWS = `main:
  params:
    - payload: null
  steps:
    - run:
        call: npm:@fnet/shell-flow
        args: v::payload
        result: out
    - done:
        return: v::out
`;

let rustDyn;
let bunDyn;

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);

describe('shell: Step 5b json:: & txt:: conformance', () => {
  test('dynamic shell: builds both Rust (with all 10 families + crates) and Bun runners', () => {
    rustDyn = buildRustShellRunner('sh5b-dyn', DYN_FLOWS);
    expect(rustDyn.cargoToml).toContain('regress = ');
    expect(rustDyn.cargoToml).toContain('jiff = ');
    expect(rustDyn.cargoToml).toContain('md-5 = ');
    expect(rustDyn.cargoToml).toContain('sha2 = ');
    expect(rustDyn.cargoToml).toContain('reqwest = ');
    expect(rustDyn.cargoToml).toContain('"fs"');
    expect(rustDyn.callBinRs).toContain('fn op_json_parse');
    expect(rustDyn.callBinRs).toContain('fn op_txt_upper');
    expect(rustDyn.callBinRs).toContain('fn ops_encode');
    expect(rustDyn.callBinRs).toContain('fn hash_sha256_hex');
    expect(rustDyn.callBinRs).toContain('fn hash_md5_hex');
    expect(rustDyn.callBinRs).toContain('fn op_time_format');
    expect(rustDyn.callBinRs).toContain('fn op_assert_equal');
    expect(rustDyn.callBinRs).toContain('fn op_env_get');
    expect(rustDyn.callBinRs).toContain('fn op_file_read');
    expect(rustDyn.callBinRs).toContain('fn ops_http');
    bunDyn = buildBunShellRunner('sh5b-dyn', DYN_FLOWS);
  }, 240_000);

  test('per-family and per-crate gating omits unused families and crates', () => {
    const echoOnly = generateRustShellProject(
      'sh5b-echo-only',
      `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - echo: "hi"\n`
    );
    expect(echoOnly.cargoToml).not.toContain('regress');
    expect(echoOnly.cargoToml).not.toContain('jiff');
    expect(echoOnly.cargoToml).not.toContain('md-5');
    expect(echoOnly.cargoToml).not.toContain('sha2');
    expect(echoOnly.cargoToml).not.toContain('reqwest');
    expect(echoOnly.cargoToml).not.toContain('"fs"');
    expect(echoOnly.callBinRs).not.toContain('fn op_json_parse');
    expect(echoOnly.callBinRs).not.toContain('fn op_txt_upper');
    expect(echoOnly.callBinRs).not.toContain('fn ops_encode');
    expect(echoOnly.callBinRs).not.toContain('fn hash_sha256_hex');
    expect(echoOnly.callBinRs).not.toContain('fn hash_md5_hex');
    expect(echoOnly.callBinRs).not.toContain('fn op_time_format');
    expect(echoOnly.callBinRs).not.toContain('fn op_assert_equal');
    expect(echoOnly.callBinRs).not.toContain('fn op_env_get');
    expect(echoOnly.callBinRs).not.toContain('fn op_file_read');
    expect(echoOnly.callBinRs).not.toContain('fn ops_http');

    const jsonOnly = generateRustShellProject(
      'sh5b-json-only',
      `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - json::parse::obj: '{"x":1}'\n`
    );
    expect(jsonOnly.cargoToml).not.toContain('regress');
    expect(jsonOnly.cargoToml).not.toContain('jiff');
    expect(jsonOnly.cargoToml).not.toContain('md-5');
    expect(jsonOnly.cargoToml).not.toContain('sha2');
    expect(jsonOnly.cargoToml).not.toContain('reqwest');
    expect(jsonOnly.cargoToml).not.toContain('"fs"');
    expect(jsonOnly.callBinRs).toContain('fn op_json_parse');
    expect(jsonOnly.callBinRs).not.toContain('fn op_txt_upper');

    const txtUpperOnly = generateRustShellProject(
      'sh5b-txt-only',
      `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - txt::upper::u: "hi"\n`
    );
    expect(txtUpperOnly.cargoToml).not.toContain('regress');
    expect(txtUpperOnly.callBinRs).not.toContain('fn op_json_parse');
    expect(txtUpperOnly.callBinRs).toContain('fn op_txt_upper');

    const shaOnly = generateRustShellProject(
      'sh5b-sha-only',
      `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - hash::sha256::h: "hi"\n`
    );
    expect(shaOnly.cargoToml).toContain('sha2 = ');
    expect(shaOnly.cargoToml).not.toContain('md-5');
    expect(shaOnly.cargoToml).not.toContain('jiff');
    expect(shaOnly.cargoToml).not.toContain('reqwest');
    expect(shaOnly.cargoToml).not.toContain('regress');
    expect(shaOnly.cargoToml).not.toContain('"fs"');
    expect(shaOnly.callBinRs).toContain('fn hash_sha256_hex');
    expect(shaOnly.callBinRs).not.toContain('fn hash_md5_hex');

    const md5Only = generateRustShellProject(
      'sh5b-md5-only',
      `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - hash::md5::h: "hi"\n`
    );
    expect(md5Only.cargoToml).toContain('md-5 = ');
    expect(md5Only.cargoToml).not.toContain('sha2');
    expect(md5Only.callBinRs).toContain('fn hash_md5_hex');
    expect(md5Only.callBinRs).not.toContain('fn hash_sha256_hex');

    const timeOnly = generateRustShellProject(
      'sh5b-time-only',
      `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - time::now::t: ""\n`
    );
    expect(timeOnly.cargoToml).toContain('jiff = ');
    expect(timeOnly.cargoToml).not.toContain('regress');
    expect(timeOnly.cargoToml).not.toContain('reqwest');
    expect(timeOnly.cargoToml).not.toContain('"fs"');
    expect(timeOnly.callBinRs).toContain('fn op_time_format');

    const fileOnly = generateRustShellProject(
      'sh5b-file-only',
      `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - file::exists::e: "a.txt"\n`
    );
    expect(fileOnly.cargoToml).toContain('"fs"');
    expect(fileOnly.cargoToml).not.toContain('reqwest');
    expect(fileOnly.cargoToml).not.toContain('jiff');
    expect(fileOnly.callBinRs).toContain('fn op_file_read');

    const httpOnly = generateRustShellProject(
      'sh5b-http-only',
      `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - http::get::r: "http://127.0.0.1:9"\n`
    );
    expect(httpOnly.cargoToml).toContain('reqwest = ');
    expect(httpOnly.cargoToml).not.toContain('jiff');
    expect(httpOnly.cargoToml).not.toContain('"fs"');
    expect(httpOnly.callBinRs).toContain('fn ops_http');

    const envOnly = generateRustShellProject(
      'sh5b-env-only',
      `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - env::list::l: "FOO*"\n`
    );
    expect(envOnly.cargoToml).toContain('regress = ');
    expect(envOnly.cargoToml).not.toContain('jiff');
    expect(envOnly.callBinRs).toContain('fn op_env_get');

    const encOnly = generateRustShellProject(
      'sh5b-enc-only',
      `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - encode::base64::e: "hi"\n`
    );
    expect(encOnly.cargoToml).not.toContain('regress');
    expect(encOnly.cargoToml).not.toContain('jiff');
    expect(encOnly.cargoToml).not.toContain('sha2');
    expect(encOnly.cargoToml).not.toContain('md-5');
    expect(encOnly.cargoToml).not.toContain('reqwest');
    expect(encOnly.cargoToml).not.toContain('"fs"');
    expect(encOnly.callBinRs).toContain('fn ops_encode');

    const assertOnly = generateRustShellProject(
      'sh5b-assert-only',
      `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - assert::equal::a: ["x", "x"]\n`
    );
    expect(assertOnly.cargoToml).not.toContain('regress');
    expect(assertOnly.cargoToml).not.toContain('jiff');
    expect(assertOnly.cargoToml).not.toContain('reqwest');
    expect(assertOnly.callBinRs).toContain('fn op_assert_equal');

    const dynPipe = generateRustShellProject(
      'sh5b-dyn-pipe',
      `main:\n  params:\n    - stepExpr: "echo ok"\n  steps:\n    - s:\n        shell:\n          commands:\n            - pipe::out:\n                - "echo hi"\n                - "{{stepExpr}}"\n`
    );
    expect(dynPipe.cargoToml).toContain('regress = ');
    expect(dynPipe.cargoToml).toContain('jiff = ');
    expect(dynPipe.cargoToml).toContain('md-5 = ');
    expect(dynPipe.cargoToml).toContain('sha2 = ');
    expect(dynPipe.cargoToml).toContain('reqwest = ');
    expect(dynPipe.cargoToml).toContain('"fs"');
    expect(dynPipe.callBinRs).toContain('fn op_json_parse');
    expect(dynPipe.callBinRs).toContain('fn ops_http');
  }, 120_000);

  for (const c of table.cases) {
    const payload = {
      commands: c.commands,
      ...(c.context ? { context: c.context } : {}),
      ...(c.onError ? { onError: c.onError } : {}),
    };
    const isMergedOnly = c.requires_shell_flow === 'merged';
    const expectFail = Boolean(c.expect_error_contains) && c.onError !== 'continue';
    test(`conformance [${c.id}] (${isMergedOnly ? 'rust + FNET_MERGED_SHELL_FLOW' : 'rust vs published bun'})`, () => {
      const rsRes = runPayload('rust', rustDyn, payload, { expectFail });
      assertCaseResult(c, rsRes);

      if (isMergedOnly) {
        if (MERGED_SHELL_FLOW) {
          const sfRes = runMergedShellFlow(payload, { expectFail });
          assertCaseResult(c, sfRes);
        }
      } else {
        const bunRes = runPayload('bun', bunDyn, payload, { expectFail });
        assertCaseResult(c, bunRes);
      }
    }, 60_000);
  }

  for (const c of table2.cases) {
    const payload = {
      commands: c.commands,
      ...(c.context ? { context: c.context } : {}),
      ...(c.onError ? { onError: c.onError } : {}),
    };
    const isMergedOnly = c.requires_shell_flow === 'merged';
    const expectFail = Boolean(c.expect_error_contains) && c.onError !== 'continue';
    const tzEnv = { TZ: 'America/New_York' };
    test(`conformance [${c.id}] (${isMergedOnly ? 'rust + FNET_MERGED_SHELL_FLOW' : 'rust vs published bun'})`, () => {
      const rsRes = runPayload('rust', rustDyn, payload, { expectFail, env: tzEnv });
      assertCaseResult(c, rsRes);

      if (isMergedOnly) {
        if (MERGED_SHELL_FLOW) {
          const sfRes = runMergedShellFlow(payload, { expectFail, env: tzEnv });
          assertCaseResult(c, sfRes);
        }
      } else {
        const bunRes = runPayload('bun', bunDyn, payload, { expectFail, env: tzEnv });
        assertCaseResult(c, bunRes);
      }
    }, 60_000);
  }

  test('time::now returns epoch ms and time::format locale is refused statically & dynamically', () => {
    const before = Date.now();
    const rsNow = runPayload('rust', rustDyn, { commands: [{ 'time::now::t': '' }] });
    const after = Date.now();
    expect(typeof rsNow.$.t).toBe('number');
    expect(rsNow.$.t).toBeGreaterThanOrEqual(before - 1000);
    expect(rsNow.$.t).toBeLessThanOrEqual(after + 1000);

    const dynLocale = runPayload('rust', rustDyn, {
      commands: [{ 'time::format::f': { timestamp: 1736937000000, format: 'locale' } }],
    }, { expectFail: true });
    expect(dynLocale.error?.message || '').toContain("format: 'locale' is not supported in Rust flows");

    const dir = makeTempDir('fnet-sh5b-locale-');
    fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'fnet.yml'), `name: sh5b-locale\nfeatures:\n  runtime:\n    type: rust\n`, 'utf8');
    fs.writeFileSync(
      path.join(dir, 'fnet', 'flows.yaml'),
      `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - time::format::f:\n                timestamp: 1736937000000\n                format: locale\n`,
      'utf8'
    );
    const gen = spawnSync(process.execPath, [CLI_ENTRY, 'build', '--mode', 'file'], {
      cwd: dir,
      encoding: 'utf8',
      env: makeChildEnv({ CARGO_TARGET_DIR: SHARED_CARGO_TARGET }),
      timeout: 60_000,
    });
    expect(gen.status).not.toBe(0);
    expect(`${gen.stdout}\n${gen.stderr}`).toContain("format: 'locale' is not supported in Rust flows");
  }, 60_000);

  test('env:: ops, additive env: layering, null-unset, parallel/fork isolation, and per-run exitCode', () => {
    const readEnv = (k) => `bun -e "process.stdout.write(process.env['${k}'] === undefined ? '<UNSET>' : process.env['${k}'])"`;
    const scriptOutFile = path.join(makeTempDir('fnet-sh5b-script-'), 'env.txt');
    const payload = {
      env: { E_ROOT: 'r0', E_OVER: 'r0', E_PROC_DROP: null, E_SET_NULL: null },
      commands: [
        { 'env::get::root_proc_drop': 'E_PROC_DROP' },
        { 'env::set::s1': ['E_SET_NULL', 'setval'] },
        { 'env::get::after_set_null': 'E_SET_NULL' },
        { 'env::exists::ex_yes': 'E_SET_NULL' },
        { 'env::list::lst': 'E_ROOT' },
        { 'env::delete::del1': 'E_SET_NULL' },
        { 'env::delete::del2': 'E_SET_NULL' },
        { 'env::exists::ex_no': 'E_SET_NULL' },
        {
          env: { E_MID: 'm1', E_OVER: 'm1' },
          steps: [
            {
              env: { E_INNER: 'i2', E_ROOT: null },
              steps: [
                { command: readEnv('E_MID'), captureName: 'in_mid' },
                { command: readEnv('E_OVER'), captureName: 'in_over' },
                { command: readEnv('E_INNER'), captureName: 'in_inner' },
                { command: readEnv('E_ROOT'), captureName: 'in_root_dropped' },
                { 'env::get::in_get_root': 'E_ROOT' },
              ],
            },
            { command: readEnv('E_ROOT'), captureName: 'mid_root_restored' },
            { command: readEnv('E_INNER'), captureName: 'mid_inner_gone' },
            {
              env: { E_SCRIPT: 'from-script' },
              useScript: true,
              steps: [
                `printf "%s|%s" "$E_MID" "$E_SCRIPT" > ${JSON.stringify(scriptOutFile)}`,
              ],
            },
          ],
        },
        {
          parallel: [
            {
              env: { E_BRANCH: 'bA' },
              steps: [
                { 'env::get::par_a': 'E_BRANCH' },
              ],
            },
            {
              env: { E_BRANCH: 'bB' },
              steps: [
                { 'env::get::par_b': 'E_BRANCH' },
              ],
            },
          ],
        },
        {
          fork: [
            {
              env: { E_FORK: 'f1' },
              steps: [{ 'env::get::fk1': 'E_FORK' }],
            },
          ],
        },
        { command: readEnv('E_FORK'), captureName: 'after_fork_gone' },
        { 'env::get::after_outer_root': 'E_ROOT' },
      ],
    };
    const envVars = { E_PROC_DROP: 'procval' };
    const rsRes = runPayload('rust', rustDyn, payload, { env: envVars });
    expect(rsRes.$.root_proc_drop).toBeNull();
    expect(rsRes.$.after_set_null).toBe('setval');
    expect(rsRes.$.ex_yes).toBe(true);
    expect(rsRes.$.lst).toEqual({ E_ROOT: 'r0' });
    expect(rsRes.$.del1).toEqual({ name: 'E_SET_NULL', deleted: true });
    expect(rsRes.$.del2).toEqual({ name: 'E_SET_NULL', deleted: false });
    expect(rsRes.$.ex_no).toBe(false);
    expect(rsRes.in_mid.items[0].stdout).toBe('m1');
    expect(rsRes.in_over.items[0].stdout).toBe('m1');
    expect(rsRes.in_inner.items[0].stdout).toBe('i2');
    expect(rsRes.in_root_dropped.items[0].stdout).toBe('<UNSET>');
    expect(rsRes.$.in_get_root).toBeNull();
    expect(rsRes.mid_root_restored.items[0].stdout).toBe('r0');
    expect(rsRes.mid_inner_gone.items[0].stdout).toBe('<UNSET>');
    if (!IS_WIN) {
      expect(fs.readFileSync(scriptOutFile, 'utf8')).toBe('m1|from-script');
    }
    expect(rsRes.$.par_a).toBe('bA');
    expect(rsRes.$.par_b).toBe('bB');
    expect(rsRes.$.fk1).toBe('f1');
    expect(rsRes.after_fork_gone.items[0].stdout).toBe('<UNSET>');
    expect(rsRes.$.after_outer_root).toBe('r0');

    if (MERGED_SHELL_FLOW) {
      if (!IS_WIN) fs.rmSync(scriptOutFile, { force: true });
      const sfRes = runMergedShellFlow(payload, { env: envVars });
      expect(sfRes.$.root_proc_drop).toBeNull();
      expect(sfRes.$.after_set_null).toBe('setval');
      expect(sfRes.in_mid.items[0].stdout).toBe('m1');
      expect(sfRes.in_root_dropped.items[0].stdout).toBe('<UNSET>');
      expect(sfRes.mid_root_restored.items[0].stdout).toBe('r0');
      expect(sfRes.mid_inner_gone.items[0].stdout).toBe('<UNSET>');
      if (!IS_WIN) {
        expect(fs.readFileSync(scriptOutFile, 'utf8')).toBe('m1|from-script');
      }
      expect(sfRes.$.par_a).toBe('bA');
      expect(sfRes.$.par_b).toBe('bB');
      expect(sfRes.after_fork_gone.items[0].stdout).toBe('<UNSET>');
    }

    // Per-run exitCode keeps first non-zero failure on stop; continue stays 0
    const firstFail = {
      onError: 'stop',
      commands: [{ 'assert::equal::a': ['x', 'y'] }],
    };
    const rFail = runPayload('rust', rustDyn, firstFail, { expectFail: true });
    expect(rFail.exitCode).toBe(1);
    const rOk = runPayload('rust', rustDyn, {
      onError: 'continue',
      commands: [{ 'assert::equal::a': ['x', 'y'] }],
    });
    expect(rOk.exitCode).toBe(0);
    if (MERGED_SHELL_FLOW) {
      expect(runMergedShellFlow(firstFail, { expectFail: true }).exitCode).toBe(1);
      expect(runMergedShellFlow({ onError: 'continue', commands: [{ 'assert::equal::a': ['x', 'y'] }] }).exitCode).toBe(0);
    }
  }, 60_000);

  test('file:: ops (roundtrip, non-UTF-8 lossy, missing/dir errors, cwd vs wdir)', () => {
    const cwdDir = makeTempDir('fnet-sh5b-cwd-');
    const wdirOnly = makeTempDir('fnet-sh5b-wdir-');
    fs.writeFileSync(path.join(cwdDir, 'in-cwd.txt'), 'from-cwd', 'utf8');
    fs.writeFileSync(path.join(cwdDir, 'bad.bin'), Buffer.from([0x61, 0xff, 0xfe, 0x62]));
    fs.mkdirSync(path.join(cwdDir, 'sub'));
    fs.writeFileSync(path.join(wdirOnly, 'only-wdir.txt'), 'nope', 'utf8');

    const payload = {
      wdir: wdirOnly,
      commands: [
        { 'file::read::cwd_rel': 'in-cwd.txt' },
        { 'file::exists::wdir_rel': 'only-wdir.txt' },
        { 'file::write::w': { path: 'out.txt', content: 'abc' } },
        { 'file::exists::e1': 'out.txt' },
        { 'file::read::r': 'out.txt' },
        { 'file::copy::cp': { from: 'out.txt', to: 'out2.txt' } },
        { 'file::read::r2': 'out2.txt' },
        { 'file::read::bad': 'bad.bin' },
        { 'file::list::ls': '.' },
        { 'file::delete::d': 'out2.txt' },
        { 'file::exists::e2': 'out2.txt' },
        { 'assert::exists::ax': 'in-cwd.txt' },
      ],
    };
    const rsRes = runPayload('rust', rustDyn, payload, { cwd: cwdDir });
    expect(rsRes.$.cwd_rel).toBe('from-cwd');
    expect(rsRes.$.wdir_rel).toBe(false);
    expect(rsRes.$.e1).toBe(true);
    expect(rsRes.$.r).toBe('abc');
    expect(rsRes.$.r2).toBe('abc');
    expect(rsRes.$.bad).toBe('a\uFFFD\uFFFDb');
    expect(Array.isArray(rsRes.$.ls)).toBe(true);
    expect(rsRes.$.ls).toContain('in-cwd.txt');
    expect(rsRes.$.e2).toBe(false);
    expect(rsRes.$.ax.passed).toBe(true);

    const rsMissing = runPayload('rust', rustDyn, { commands: [{ 'file::read::r': path.join(cwdDir, 'missing.txt') }] }, { expectFail: true });
    expect(rsMissing.error?.message || '').toContain('File read failed:');

    const rsDir = runPayload('rust', rustDyn, { commands: [{ 'file::read::r': path.join(cwdDir, 'sub') }] }, { expectFail: true });
    expect(rsDir.error?.message || '').toContain('File read failed:');

    if (MERGED_SHELL_FLOW) {
      const sfRes = runMergedShellFlow(payload, { cwd: cwdDir });
      expect(sfRes.$.cwd_rel).toBe('from-cwd');
      expect(sfRes.$.wdir_rel).toBe(false);
      expect(sfRes.$.bad).toBe('a\uFFFD\uFFFDb');
      expect(sfRes.$.e2).toBe(false);
    }
  }, 60_000);

  test('http:: ops (GET/POST/PUT/DELETE, headers, 404/500 as results, refused & timeout)', async () => {
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/ok') {
          return new Response(JSON.stringify({ ok: true, method: req.method }), {
            headers: { 'content-type': 'application/json', 'x-custom': 'yes' },
          });
        }
        if (url.pathname === '/echo') {
          return new Response(await req.text(), {
            headers: {
              'content-type': req.headers.get('content-type') || 'text/plain',
              'x-hdr': req.headers.get('x-hdr') || '',
            },
          });
        }
        if (url.pathname === '/404') return new Response('nope', { status: 404, statusText: 'Not Found' });
        if (url.pathname === '/500') return new Response('boom', { status: 500, statusText: 'Internal Server Error' });
        if (url.pathname === '/slow') {
          await new Promise((resolve) => {
            const t = setTimeout(resolve, 2500);
            req.signal?.addEventListener('abort', () => {
              clearTimeout(t);
              resolve();
            }, { once: true });
          });
          return new Response('late');
        }
        return new Response('ok');
      },
    });
    try {
      const baseUrl = `http://127.0.0.1:${server.port}`;
      const payload = {
        commands: [
          { 'http::get::g': `${baseUrl}/ok` },
          { 'http::post::p': { url: `${baseUrl}/echo`, headers: { 'X-Hdr': 'v1' }, body: { a: 1 } } },
          { 'http::put::u': { url: `${baseUrl}/echo`, body: 'plain' } },
          { 'http::delete::d': `${baseUrl}/ok` },
          { 'http::get::r404': `${baseUrl}/404` },
          { 'http::get::r500': `${baseUrl}/500` },
        ],
      };
      const rsRes = await runPayloadAsync(rustDyn.binPath, rustDyn.dir, payload);
      expect(rsRes.$.g.status).toBe(200);
      expect(JSON.parse(rsRes.$.g.body)).toEqual({ ok: true, method: 'GET' });
      expect(rsRes.$.g.headers['x-custom']).toBe('yes');
      expect(rsRes.$.p.status).toBe(200);
      expect(rsRes.$.p.headers['x-hdr']).toBe('v1');
      expect(rsRes.$.u.body).toBe('plain');
      expect(JSON.parse(rsRes.$.d.body)).toEqual({ ok: true, method: 'DELETE' });
      expect(rsRes.$.r404.status).toBe(404);
      expect(rsRes.$.r404.body).toBe('nope');
      expect(rsRes.$.r500.status).toBe(500);
      expect(rsRes.$.r500.body).toBe('boom');

      if (MERGED_SHELL_FLOW) {
        const sf = (await import(MERGED_SHELL_FLOW)).default;
        const sfRes = await sf(structuredClone(payload));
        expect(sfRes.$.g.status).toBe(rsRes.$.g.status);
        expect(sfRes.$.g.body).toEqual(rsRes.$.g.body);
        expect(sfRes.$.p.headers['x-hdr']).toBe('v1');
        expect(sfRes.$.r404.status).toBe(404);
        expect(sfRes.$.r500.status).toBe(500);
      }

      // Connection refused (ephemeral closed port)
      const closed = Bun.serve({ port: 0, fetch: () => new Response('') });
      const closedPort = closed.port;
      closed.stop(true);
      const rsRefused = await runPayloadAsync(rustDyn.binPath, rustDyn.dir, {
        commands: [{ 'http::get::r': `http://127.0.0.1:${closedPort}/x` }],
      });
      expect(rsRefused.exitCode).toBe(1);
      expect(rsRefused.error?.message || '').toContain('HTTP GET failed');

      // Timeout
      const rsTimeout = await runPayloadAsync(rustDyn.binPath, rustDyn.dir, {
        timeout: '250ms',
        commands: [{ 'http::get::r': `${baseUrl}/slow` }],
      });
      expect(rsTimeout.exitCode).toBe(124);
    } finally {
      server.stop(true);
    }
  }, 60_000);

  test('fixed-seed differential run (120 flows, Rust vs FNET_MERGED_SHELL_FLOW when set)', async () => {
    if (!MERGED_SHELL_FLOW) return;
    const sf = (await import(MERGED_SHELL_FLOW)).default;
    let s = 42 >>> 0;
    const rnd = () => {
      s = (s + 0x6D2B79F5) >>> 0;
      let t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = (a) => a[Math.floor(rnd() * a.length)];
    const strs = ['a', '', 'abc abc', ' x ', 'a,b,,c', 'A1b2', 'aaa', 'x\ny', '$1', 'foo.bar', 'ÇİĞ', '{"a":[1,{"b":null}]}', '[1,2.50,"x"]', '-0.0', '1e3', 'true', 'null', ' {"z":1,"y":"q"} '];
    const regexes = ['a', 'b*', '(a)(b)?', '(?<n>a)', '[a-c]+', '^', '$', '\\b', '\\d', '(?=b)', '.', '(a)|(b)', '\\s', 'a{2}', 'x*?', '[^a]', '(?:a|b)c', '(\\w)\\1', '(?<!a)b', '\\$', 'é', '(?i:a)', '\\p{L}', '[\\w-]'];
    const reps = ['', 'x', '$1', '$2', '$&$&', '$$', '[$`]', "[$']", '$<n>', '$0', '$10', '$01', '\\n', '$', '{$1}'];
    const flgs = ['g', '', 'gi', 'i', 'gm', 'gs', 'gu', 'y', 'gy', 'gv', 'd', 'gg', 'z'];
    const paths = ['a', 'a.0', 'a.1.b', 'a.length', 'b', '0', 'z', 'y', 'a.1', 'length', 'a.b.c'];
    const mkIn = () => pick([() => pick(strs), () => '{{who}}', () => '<{{$.v0}}>', () => '{{$.v1}}', () => pick([1, 0, 2.5, true, false, null]), () => [pick(strs), pick([1, null, 'q'])]])();
    const mk = () => {
      const n = 'v' + Math.floor(rnd() * 3);
      const t = pick(['parse', 'stringify', 'get', 'upper', 'lower', 'trim', 'replace', 'replace', 'split', 'join', 'pipe']);
      switch (t) {
        case 'parse': return { [`json::parse::${n}`]: mkIn() };
        case 'stringify': return { [`json::stringify::${n}`]: pick([mkIn, () => `{{$.${pick(['v0', 'v1', 'v2'])}${pick(['', '.' + pick(paths)])}}}`])() };
        case 'get': return { [`json::get::${n}`]: `$.${pick(['v0', 'v1', 'v2'])}.${pick(paths)}` };
        case 'upper': case 'lower': case 'trim': return { [`txt::${t}::${n}`]: mkIn() };
        case 'replace': {
          const o = { input: mkIn(), search: pick(regexes), replace: pick(reps) };
          if (rnd() < 0.5) o.flags = pick(flgs);
          return { [`txt::replace::${n}`]: o };
        }
        case 'split': {
          const o = { input: mkIn() };
          if (rnd() < 0.6) o.delimiter = pick([',', '', ' ', 'a', '{{who}}', 1]);
          return { [`txt::split::${n}`]: o };
        }
        case 'join': {
          const o = { input: pick([mkIn, () => `{{$.${pick(['v0', 'v1', 'v2'])}}}`, () => '{{ $.v0.a }}'])() };
          if (rnd() < 0.6) o.delimiter = pick(['-', '', '{{who}}', 0]);
          return { [`txt::join::${n}`]: o };
        }
        case 'pipe':
          return { [`pipe::${n}`]: [pick(["echo '[1,2]'", "echo ' a B '", "echo ''"]), pick(['json::parse::p', 'txt::trim::p', 'txt::upper::p']), pick(['json::stringify::q', 'txt::lower::q'])] };
      }
    };
    const cases = Array.from({ length: 120 }, (_, i) => Array.from({ length: 1 + Math.floor(rnd() * 4) }, mk));
    const diffs = [];
    for (let i = 0; i < cases.length; i += 8) {
      const batch = await Promise.all(cases.slice(i, i + 8).map(async (commands, j) => {
        const p = { commands, context: { who: 'Ada' }, onError: 'continue' };
        const b = normalizeDiffRecord(await sf(structuredClone(p)));
        const r = normalizeDiffRecord(await runPayloadAsync(rustDyn.binPath, rustDyn.dir, p));
        return { idx: i + j, commands, b, r };
      }));
      for (const row of batch) {
        if (row.b !== row.r) diffs.push(row);
      }
    }
    expect(diffs).toEqual([]);
  }, 120_000);

  test('review regressions: file::copy same-file/symlink, non-string paths, time:: edge cases, env:: order/sharing, assert::, http:: BOM/é/codes, build-time unknown op, nested filled', async () => {
    // 15. Build-time unknown op refusal (e.g. hash::sha1)
    const badOpDir = makeTempDir('fnet-sh5b-badop-');
    fs.mkdirSync(path.join(badOpDir, 'fnet'), { recursive: true });
    fs.writeFileSync(path.join(badOpDir, 'fnet.yml'), `name: sh5b-badop\nfeatures:\n  runtime:\n    type: rust\n`, 'utf8');
    fs.writeFileSync(
      path.join(badOpDir, 'fnet', 'flows.yaml'),
      `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - hash::sha1::h: "x"\n`,
      'utf8'
    );
    const badOpGen = spawnSync(process.execPath, [CLI_ENTRY, 'build', '--mode', 'file'], {
      cwd: badOpDir,
      encoding: 'utf8',
      env: makeChildEnv({ CARGO_TARGET_DIR: SHARED_CARGO_TARGET }),
      timeout: 60_000,
    });
    expect(badOpGen.status).not.toBe(0);
    expect(`${badOpGen.stdout}\n${badOpGen.stderr}`).toContain("unknown hash operation 'sha1'");

    // 1 & 3 & 13. file::copy same file / symlink / non-string paths / Node error codes
    const fdir = makeTempDir('fnet-sh5b-freg-');
    fs.writeFileSync(path.join(fdir, 'a.txt'), 'keep-me', 'utf8');
    fs.writeFileSync(path.join(fdir, '5'), 'five', 'utf8');
    fs.mkdirSync(path.join(fdir, 'sub'));
    if (!IS_WIN) {
      fs.symlinkSync(path.join(fdir, 'a.txt'), path.join(fdir, 'a-link.txt'));
    }
    const fRes = runPayload('rust', rustDyn, {
      onError: 'continue',
      commands: [
        { 'file::copy::same1': { from: 'a.txt', to: 'a.txt' } },
        { 'file::copy::same2': { from: 'a.txt', to: './sub/../a.txt' } },
        ...(!IS_WIN ? [{ 'file::copy::same_sym': { from: 'a.txt', to: 'a-link.txt' } }] : []),
        { 'file::read::after': 'a.txt' },
        { 'file::delete::bad_num': 5 },
        { 'file::read::bad_arr': ['a.txt'] },
        { 'file::read::five_ok': '5' },
        { 'file::read::missing': 'nope.txt' },
      ],
    }, { cwd: fdir });
    expect(fRes.$.after).toBe('keep-me');
    expect(fRes.$.five_ok).toBe('five');
    expect(fRes.errors.some((e) => e.command === 'file::delete' && e.message.includes('must be of type string'))).toBe(true);
    expect(fRes.errors.some((e) => e.command === 'file::read' && e.message.includes('must be of type string'))).toBe(true);
    expect(fRes.errors.some((e) => e.command === 'file::read' && e.message.includes('ENOENT:') && e.message.includes('nope.txt'))).toBe(true);

    // 2, 7, 10, 11, 12, 16. time:: parse/format/add edges + IANA zone name
    const tRes = runPayload('rust', rustDyn, {
      onError: 'continue',
      env: { TZ: 'America/New_York' },
      commands: [
        { 'time::parse::bad_m13': '2026-13' },
        { 'time::parse::bad_m00': '2026-00' },
        { 'time::parse::bad_t10': '2026-12-25T10' },
        { 'time::parse::bad_s60': '2026-12-25T10:00:60' },
        { 'time::parse::t24': '2026-12-25T24:00:00Z' },
        { 'time::parse::num': 2026 },
        { 'time::format::unpad_y': { timestamp: -62000000000000, format: 'YYYY' } },
        { 'time::format::tz_win': { timestamp: 1736937000000, format: 'time' } },
        { 'time::format::bad_fmt_null': { timestamp: 1735000000000, format: null } },
        { 'time::format::bad_fmt_num': { timestamp: 1735000000000, format: 5 } },
        { 'time::add::hex': { timestamp: '0x10', amount: '0b11' } },
        { 'time::add::oct': { timestamp: '0o7', amount: 1 } },
        { 'time::add::inf_bad': { timestamp: 'inf', amount: 1 } },
      ],
    }, { env: { TZ: 'America/New_York' } });
    expect(tRes.$.bad_m13).toBeUndefined();
    expect(tRes.$.bad_m00).toBeUndefined();
    expect(tRes.$.bad_t10).toBeUndefined();
    expect(tRes.$.bad_s60).toBeUndefined();
    expect(tRes.$.t24).toBe(Date.parse('2026-12-26T00:00:00Z'));
    expect(tRes.$.num).toBe(2026);
    expect(tRes.$.unpad_y).toBe('5');
    expect(tRes.$.tz_win).toBe('05:30:00 GMT-0500 (America/New_York)');
    expect(tRes.$.bad_fmt_null).toBeUndefined();
    expect(tRes.$.bad_fmt_num).toBeUndefined();
    expect(tRes.$.hex).toBe(19);
    expect(tRes.$.oct).toBe(8);
    expect(tRes.$.inf_bad).toBeUndefined();

    // 4 & 5. env::list insertion order + nested block without env: shares parent step_env Arc
    const eRes = runPayload('rust', rustDyn, {
      commands: [
        { 'env::set::a': ['FZZ', '1'] },
        { 'env::set::b': ['FZA', '2'] },
        { 'env::set::c': ['FZM', '3'] },
        { 'env::list::order': 'FZ*' },
        {
          env: { SHARED_B: '1' },
          steps: [
            { steps: [{ 'env::delete::del_b': 'SHARED_B' }] },
            { 'env::exists::still_there': 'SHARED_B' },
          ],
        },
      ],
    });
    expect(Object.keys(eRes.$.order)).toEqual(['FZZ', 'FZA', 'FZM']);
    expect(eRes.$.still_there).toBe(false);

    // 6, 8, 9. assert:: scalar-only contains, failed prefix for bad pair, JS number formatting, typeof null
    const aRes = runPayload('rust', rustDyn, {
      onError: 'continue',
      commands: [
        { 'assert::contains::obj_needle': [[{ a: 1 }], { a: 1 }] },
        { 'assert::contains::arr_needle': [[[1]], [1]] },
        { 'assert::contains::num_ok': [[1, 2], 1] },
        { 'assert::equal::bad_null': null },
        { 'assert::gt::big_fail': [1e21, 1e22] },
        { 'assert::exists::empty': '' },
      ],
    }, { cwd: fdir });
    expect(aRes.$.obj_needle.passed).toBe(false);
    expect(aRes.$.arr_needle.passed).toBe(false);
    expect(aRes.$.num_ok.passed).toBe(true);
    expect(aRes.$.empty.passed).toBe(true);
    expect(aRes.errors.some((e) => e.message.includes('Assertion failed (equal): Expected [actual, expected] array. Got: object'))).toBe(true);
    expect(aRes.errors.some((e) => e.message.includes('1e+21'))).toBe(true);

    // 13 & 14. http:: BOM stripping, ISO-8859-1 header, empty URL, ECONNREFUSED without URL
    const srv = Bun.serve({
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === '/bom') return new Response(new Uint8Array([0xef, 0xbb, 0xbf, 0x61]));
        if (u.pathname === '/hdr') return new Response(req.headers.get('x-u') || '');
        return new Response('ok');
      },
    });
    try {
      const baseUrl = `http://127.0.0.1:${srv.port}`;
      const hRes = await runPayloadAsync(rustDyn.binPath, rustDyn.dir, {
        onError: 'continue',
        commands: [
          { 'http::get::bom': `${baseUrl}/bom` },
          { 'http::get::hdr': { url: `${baseUrl}/hdr`, headers: { 'X-U': 'é' } } },
          { 'http::get::empty': '' },
          { 'http::get::refused': 'http://127.0.0.1:1/secret?k=v' },
          { 'http::get::bad_hdr': { url: `${baseUrl}/ok`, headers: { 'X-NL': 'a\nb' } } },
        ],
      });
      expect(hRes.$.bom.body).toBe('a');
      expect(hRes.$.hdr.status).toBe(200);
      expect(hRes.errors.some((e) => e.message.includes('GET requires: url'))).toBe(true);
      expect(hRes.errors.some((e) => e.message.includes('ECONNREFUSED') && !e.message.includes('secret'))).toBe(true);
      expect(hRes.errors.some((e) => e.message.includes('Invalid header value for "X-NL"') && !e.message.includes('a\nb'))).toBe(true);
    } finally {
      srv.stop(true);
    }

    // Nested no-double-templating + pipe:: strict {{x!}} before first step + json::stringify inside steps:
    const tFile = path.join(fdir, 'tpl.txt');
    const neverFile = path.join(fdir, 'never.txt');
    fs.writeFileSync(tFile, '{{k}}', 'utf8');
    const nRes = runPayload('rust', rustDyn, {
      context: { k: 'SECRET', lst: [1] },
      onError: 'continue',
      commands: [
        { 'file::read::q': tFile },
        { 'json::parse::obj': '{"a":1}' },
        { steps: [{ 'txt::trim::s1': '{{$.q}}' }, { steps: [{ 'txt::trim::s2': '{{$.q}}' }] }, { 'json::stringify::os': '{{$.obj}}' }] },
        { parallel: [{ 'txt::trim::par': '{{$.q}}' }] },
        { 'retry::2': { 'txt::trim::rt': '{{$.q}}' } },
        { 'each::i::lst': [{ steps: [{ 'txt::trim::es': '{{$.q}}' }] }] },
        { 'pipe::pp': [`cat ${JSON.stringify(tFile)}`, 'txt::trim::tmp_p'] },
        { 'pipe::strict_fail': [`touch ${JSON.stringify(neverFile)}`, 'echo {{missing!}}'] },
      ],
    });
    expect(nRes.$.s1).toBe('{{k}}');
    expect(nRes.$.s2).toBe('{{k}}');
    expect(nRes.$.os).toBe('{\n  "a": 1\n}');
    expect(nRes.$.par).toBe('{{k}}');
    expect(nRes.$.rt).toBe('{{k}}');
    expect(nRes.$.es).toBe('{{k}}');
    expect(nRes.$.pp).toBe('{{k}}');
    expect(fs.existsSync(neverFile)).toBe(false);
  }, 120_000);

  test('parallel: and fork: isolate branch step_env copies (5 cases from branch env review)', () => {
    const later = [{ steps: ['sleep 0.2', { 'env::exists::e': 'B' }, { 'env::get::g': 'B' }] }];
    const cases = {
      parDel: [{ env: { B: '1' }, parallel: [{ 'env::delete::d': 'B' }, ...later] }],
      parSet: [{ env: { B: '1' }, parallel: [{ 'env::set::d': ['B', '2'] }, ...later] }],
      forkDel: [{ env: { B: '1' }, steps: [{ fork: [{ 'env::delete::d': 'B' }] }, 'sleep 0.2', { 'env::exists::e': 'B' }] }],
      forkOwn: [{ env: { B: '1' }, steps: [{ fork: [...later] }, { 'env::delete::d': 'B' }, 'sleep 0.4'] }],
      topParBranchSteps: [{ env: { B: '1' }, steps: [{ parallel: [{ steps: [{ 'env::delete::d': 'B' }] }] }, { 'env::exists::e': 'B' }] }],
    };
    for (const [name, commands] of Object.entries(cases)) {
      const r = runPayload('rust', rustDyn, { commands });
      if (MERGED_SHELL_FLOW) {
        const b = runMergedShellFlow({ commands });
        expect([r.$?.e, r.$?.g], name).toEqual([b.$?.e, b.$?.g]);
      }
      // Sibling/group env must stay isolated (and wait — env::delete in parDel hits overlay so g is checked via exists/overlay).
      if (name === 'parDel') expect(r.$.e, name).toBe(true);
      if (name === 'parSet') expect([r.$.e, r.$.g], name).toEqual([true, '1']);
      if (name === 'forkDel') expect(r.$.e, name).toBe(true);
      if (name === 'forkOwn') expect([r.$.e, r.$.g], name).toEqual([true, '1']);
      if (name === 'topParBranchSteps') expect(r.$.e, name).toBe(true);
    }
  }, 60_000);

  test('non-UTF-8 env var does not panic or leak value in shell: or call: bin: (Unix)', () => {
    if (IS_WIN) return;
    const py = spawnSync('python3', [
      '-c',
      `import os, sys; os.execve(sys.argv[1], sys.argv[1:], {**{k.encode(): v.encode() for k, v in os.environ.items()}, b'FNET_NON_UTF8': b'a\\xffb'})`,
      rustDyn.binPath,
      '--stdout-format',
      'json',
      '--json',
      JSON.stringify({ payload: { commands: [{ 'env::get::bad': 'FNET_NON_UTF8' }] } }),
    ], { cwd: rustDyn.dir, encoding: 'utf8', timeout: 30_000 });
    expect(py.status).toBe(0);
    expect(py.stderr).not.toContain('panicked');
    expect(JSON.parse(py.stdout).$.bad).toBe('a\uFFFDb');

    // Also test call: bin: (env-and-stdio.rs.njk validate_and_merge_env)
    const callBin = buildRustShellRunner(
      'sh5b-nonutf8-bin',
      `main:\n  steps:\n    - r:\n        call: bin:echo-nonexistent\n        env:\n          SAFE_VAR: "ok"\n`
    );
    const py2 = spawnSync('python3', [
      '-c',
      `import os, sys; os.execve(sys.argv[1], sys.argv[1:], {**{k.encode(): v.encode() for k, v in os.environ.items()}, b'FNET_NON_UTF8': b's\\xffsecret'})`,
      callBin.binPath,
      '--stdout-format',
      'json',
    ], { cwd: callBin.dir, encoding: 'utf8', timeout: 30_000 });
    expect(py2.stderr).not.toContain('panicked');
    expect(`${py2.stdout}\n${py2.stderr}`).not.toContain('secret');
  }, 180_000);
});
