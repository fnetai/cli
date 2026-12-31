import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(REPO_ROOT, 'dist', 'fnode', 'index.js');
const FNET_CLI = path.join(REPO_ROOT, 'dist', 'fnet', 'index.js');
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;
const testIfCargo = HAS_CARGO ? test : test.skip;

function mkTemp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function withCargoTarget(fn) {
  const ct = resolveTestCargoTargetDir('fnet-655-cargo-');
  const env = { ...process.env, CARGO_TARGET_DIR: ct.dir };
  return Promise.resolve()
    .then(() => fn(env))
    .finally(() => ct.cleanup());
}

function buildEnv(extra = {}, remove = []) {
  const env = { ...process.env };
  for (const k of remove) delete env[k];
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

function compileBunYardstick(dir, keys) {
  const jsPath = path.join(dir, 'yardstick.js');
  const outPath = path.join(dir, process.platform === 'win32' ? 'yardstick.exe' : 'yardstick');
  fs.writeFileSync(
    jsPath,
    `const keys = ${JSON.stringify(keys)};
const out = {};
for (const k of keys) {
  if (Object.prototype.hasOwnProperty.call(process.env, k)) out[k] = process.env[k];
}
console.log(JSON.stringify(out));
`,
    'utf8'
  );
  const r = spawnSync(process.execPath, ['build', '--compile', jsPath, '--outfile', outPath], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (r.status !== 0) throw new Error(`Bun yardstick compile failed:\n${r.stdout}\n${r.stderr}`);
  return outPath;
}

function buildRustEnvDumperNode(dir, keys, cargoEnv) {
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnode.yml'),
    `name: env-dump-655
features:
  s::runtime.type: rust
  cli:
    enabled: true
`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'src', 'index.rs'),
    `use serde_json::{json, Map, Value};
pub fn default(_input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    let keys = ${JSON.stringify(keys)};
    let mut map = Map::new();
    for k in keys {
        if let Some(v) = std::env::var_os(k) {
            map.insert(k.to_string(), json!(v.to_string_lossy().into_owned()));
        }
    }
    Ok(Value::Object(map))
}
`,
    'utf8'
  );
  const r = spawnSync(process.execPath, [FNODE_CLI, 'build'], {
    cwd: dir,
    encoding: 'utf8',
    env: cargoEnv,
    timeout: 300_000,
  });
  if (r.status !== 0) throw new Error(`Rust node build failed:\n${r.stdout}\n${r.stderr}`);
  const exe = path.join(
    dir,
    '.workspace',
    'rust',
    '.bin',
    process.platform === 'win32' ? 'env-dump-655.exe' : 'env-dump-655'
  );
  if (!fs.existsSync(exe)) throw new Error(`Missing built Rust binary at ${exe}`);
  return exe;
}

function runJson(bin, cwd, env, args = []) {
  const r = spawnSync(bin, args, { cwd, env, encoding: 'utf8', timeout: 15_000 });
  if (r.status !== 0) {
    throw new Error(`Command failed (${bin}, rc=${r.status}):\nstdout=${r.stdout}\nstderr=${r.stderr}`);
  }
  return { data: JSON.parse(r.stdout.trim()), stdout: r.stdout, stderr: r.stderr };
}

async function runJsonAsync(bin, cwd, env, args = []) {
  const proc = Bun.spawn([bin, ...args], { cwd, env, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, status] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (status !== 0) {
    throw new Error(`Command failed (${bin}, rc=${status}):\nstdout=${stdout}\nstderr=${stderr}`);
  }
  return { data: JSON.parse(stdout.trim()), stdout, stderr };
}

describe('fnetai/cli#655: Rust reads .env files matching Bun 1.5.0', () => {
  testIfCargo('matches compiled Bun 1.5.0 yardstick on full #655 table, E2/E3 modes, E4/E4a/E5a/E6, secrets:, and shell:', async () => {
    await withCargoTarget(async (cargoEnv) => {
    const root = mkTemp('fnet-655-main-');
    try {
      const keys = [
        'T_TRAIL', 'T_CMT', 'T_NO_SPACE_CMT', 'T_DQ_CMT', 'T_DQ_TAIL', 'T_BT',
        'T_ESC_N', 'T_ESC_T', 'T_ESC_R', 'T_ESC_Q', 'T_SQ_ESC', 'T_ML',
        'T_EXP', 'T_LEAD', 'T_SPACED', 'T_COLON', 'T_EMPTY', 'T_EQ', 'T_DUP',
        'A.X', 'A-B', '1A', '@A', 'A B', 'T_NO_EQ', 'T_HASH', 'T_HASH_SP', 'T_SQ_DUP',
        'T_BOM', 'T_VAR', 'T_BRACED', 'T_DQ_VAR', 'T_BT_VAR', 'T_SQ_VAR', 'T_ESC_VAR',
        'T_DFLT', 'T_DFLT_NEST', 'T_DFLT_SET', 'T_EMPTY_REF', 'T_SELF', 'T_END_DOL',
        'T_DIG_VAR', 'T_VAR_DASH', 'T_BRACED_DASH', 'T_BRACED_NONE_DASH', 'T_FWD',
        'LATER', 'T_FROM_LOCAL', 'T_LOCAL_SEES_ENV', 'T_UNCLOSED', 'AFTER_UNCLOSED',
        'T_CR_END', 'B', 'NODE_ENV', 'BUN_ENV', 'PROC_EMPTY', 'PROC_WIN',
        'MODE_SRC', 'LOCAL_SRC', 'PARENT_ONLY', 'BIN_DIR_ONLY', 'FNET_RUNS',
        'SENTINEL_KEY', 'BAD_UTF8', 'AFTER_BAD', 'MIX_CASE', 'mix_case',
        'T_BS_SQ', 'T_BS_DQ', 'T_BS_BT', 'T_BS_UNQUOTED', 'T_COLON_NOBLANK', 'export',
        'T_LONE_CR', 'T_EMPTY_BRACE', 'T_UNCLOSED_BRACE',
        'T_A', 'T_B', 'T_C', 'T_D', 'T_a', 'T_.x', 'T_-y', 'T_1', 'T_P',
      ];

      const bunDir = path.join(root, 'bun-yard');
      const rustDir = path.join(root, 'rust-node');
      fs.mkdirSync(bunDir, { recursive: true });
      fs.mkdirSync(rustDir, { recursive: true });

      const bunBin = compileBunYardstick(bunDir, keys);
      const rustBin = buildRustEnvDumperNode(rustDir, keys, cargoEnv);

      // Clean base environment (remove mode vars and all test keys).
      const baseRemove = [...keys, 'NODE_ENV', 'BUN_ENV', 'FNET_RUNS'];

      // 1. Full #655 table + BOM + CRLF + cross-file + open quote at EOF.
      const tableDir = path.join(root, 'case-table');
      fs.mkdirSync(tableDir, { recursive: true });
      fs.writeFileSync(
        path.join(tableDir, '.env.local'),
        '\ufeffT_BOM=bomval\r\nT_LOCAL_SEES_ENV=$T_FROM_LOCAL\r\nB=z\r\nMIX_CASE=upper\r\n',
        'utf8'
      );
      fs.writeFileSync(
        path.join(tableDir, '.env'),
        [
          'T_TRAIL=a b  c   ',
          'T_CMT=abc # note',
          'T_NO_SPACE_CMT=ab#cd',
          'T_DQ_CMT="x y # z"  ',
          'T_DQ_TAIL="abc" tail',
          'T_BT=`b "q" \'r\'`',
          'T_ESC_N="one\\ntwo"',
          'T_ESC_T="one\\ttwo"',
          'T_ESC_R="a\\rb"',
          'T_ESC_Q="a\\"b"',
          'T_SQ_ESC=\'one\\ntwo\'',
          'T_ML="line1',
          'line2"',
          'export T_EXP=yes',
          '  T_LEAD=lead',
          'T_SPACED = spaced',
          'T_COLON: colon',
          'T_EMPTY=',
          'T_EQ=a=b=c',
          'T_DUP=1',
          'T_DUP=2',
          'A.X=dot',
          'A-B=dash',
          '1A=digit',
          '@A=at',
          'A B=space',
          'T_NO_EQ',
          'T_HASH=#x',
          'T_HASH_SP= #x',
          'T_SQ_DUP=\'it\'\'s\'',
          'T_VAR=$B',
          'T_BRACED=${B}',
          'T_DQ_VAR="$B"',
          'T_BT_VAR=`$B`',
          'T_SQ_VAR=\'$B\'',
          'T_ESC_VAR=\\$B',
          'T_DFLT=${NONE:-dflt}',
          'T_DFLT_NEST=${NONE:-${B}}',
          'T_DFLT_SET=${B:-x}',
          'T_EMPTY_REF=[$NONE]',
          'T_SELF=$T_SELF',
          'T_END_DOL=a$',
          'T_DIG_VAR=$1',
          'T_VAR_DASH=$B-C',
          'T_BRACED_DASH=${B-C}',
          'T_BRACED_NONE_DASH=${NONE-x}',
          'T_FWD=$LATER',
          'LATER=laterval',
          'T_FROM_LOCAL=$B',
          'NODE_ENV=production',
          'PROC_EMPTY=fromfile',
          'PROC_WIN=fromfile',
          'FNET_RUNS=old',
          'mix_case=lower',
          'T_UNCLOSED="abc',
          'AFTER_UNCLOSED=stillread',
        ].join('\r\n') + '\r\nT_CR_END=lastline',
        'utf8'
      );

      const tableEnv = buildEnv({ PROC_EMPTY: '', PROC_WIN: 'fromproc' }, baseRemove);
      const bunTable = runJson(bunBin, tableDir, tableEnv).data;
      const rustTable = runJson(rustBin, tableDir, tableEnv, ['--stdout-format', 'json']).data;
      // Rust's own root_process::stamp_run_env() appends `:<run_id>` right after load_dotenv(),
      // proving `.env`'s `FNET_RUNS=old` was loaded before the run mark was stamped (E5a).
      expect(bunTable.FNET_RUNS).toBe('old');
      expect(rustTable.FNET_RUNS).toMatch(/^old:[0-9a-f]+$/);
      const { FNET_RUNS: _bf, ...bunRest } = bunTable;
      const { FNET_RUNS: _rf, ...rustRest } = rustTable;
      expect(rustRest).toEqual(bunRest);
      expect(rustTable.PROC_EMPTY).toBe('');
      expect(rustTable.PROC_WIN).toBe('fromproc');

      const omitRunMark = (obj) => {
        const { FNET_RUNS: _ignore, ...rest } = obj;
        return rest;
      };

      // 2. Open quote followed by another `"` on a later line (multiline span).
      const spanDir = path.join(root, 'case-span');
      fs.mkdirSync(spanDir, { recursive: true });
      fs.writeFileSync(
        path.join(spanDir, '.env'),
        'T_UNCLOSED="abc\nAFTER_UNCLOSED=mid\nT_DQ_VAR="end\nT_TRAIL=after\n',
        'utf8'
      );
      const bunSpan = runJson(bunBin, spanDir, buildEnv({}, baseRemove)).data;
      const rustSpan = runJson(rustBin, spanDir, buildEnv({}, baseRemove), ['--stdout-format', 'json']).data;
      expect(omitRunMark(rustSpan)).toEqual(bunSpan);

      // 3. E2: only cwd counts (parent folder and binary folder ignored).
      const parentDir = path.join(root, 'case-parent');
      const childDir = path.join(parentDir, 'child');
      fs.mkdirSync(childDir, { recursive: true });
      fs.writeFileSync(path.join(parentDir, '.env'), 'PARENT_ONLY=parent\n', 'utf8');
      fs.writeFileSync(path.join(path.dirname(rustBin), '.env'), 'BIN_DIR_ONLY=bindir\n', 'utf8');
      fs.writeFileSync(path.join(path.dirname(bunBin), '.env'), 'BIN_DIR_ONLY=bindir\n', 'utf8');
      const bunE2 = runJson(bunBin, childDir, buildEnv({}, baseRemove)).data;
      const rustE2 = runJson(rustBin, childDir, buildEnv({}, baseRemove), ['--stdout-format', 'json']).data;
      expect(omitRunMark(rustE2)).toEqual(bunE2);
      expect(rustE2.PARENT_ONLY).toBeUndefined();
      expect(rustE2.BIN_DIR_ONLY).toBeUndefined();

      // 4. E3: mode matrix (no mode, development, production, test, unknown, BUN_ENV, empty BUN_ENV over NODE_ENV=production).
      const modeDir = path.join(root, 'case-mode');
      fs.mkdirSync(modeDir, { recursive: true });
      fs.writeFileSync(path.join(modeDir, '.env.development.local'), 'MODE_SRC=dev.local\n', 'utf8');
      fs.writeFileSync(path.join(modeDir, '.env.production.local'), 'MODE_SRC=prod.local\n', 'utf8');
      fs.writeFileSync(path.join(modeDir, '.env.test.local'), 'MODE_SRC=test.local\n', 'utf8');
      fs.writeFileSync(path.join(modeDir, '.env.local'), 'LOCAL_SRC=env.local\n', 'utf8');
      fs.writeFileSync(path.join(modeDir, '.env.development'), 'MODE_SRC=dev\n', 'utf8');
      fs.writeFileSync(path.join(modeDir, '.env.production'), 'MODE_SRC=prod\n', 'utf8');
      fs.writeFileSync(path.join(modeDir, '.env.test'), 'MODE_SRC=test\n', 'utf8');
      fs.writeFileSync(path.join(modeDir, '.env'), 'MODE_SRC=base\nLOCAL_SRC=base\n', 'utf8');

      for (const extra of [
        {},
        { NODE_ENV: 'development' },
        { NODE_ENV: 'production' },
        { NODE_ENV: 'test' },
        { NODE_ENV: 'staging' },
        { BUN_ENV: 'production' },
        { BUN_ENV: 'test', NODE_ENV: 'production' },
        { BUN_ENV: '', NODE_ENV: 'production' },
      ]) {
        const env = buildEnv(extra, baseRemove);
        const b = runJson(bunBin, modeDir, env).data;
        const r = runJson(rustBin, modeDir, env, ['--stdout-format', 'json']).data;
        expect(omitRunMark(r), JSON.stringify(extra)).toEqual(b);
      }

      // 5. E4: directory named `.env`, named pipe (FIFO) named `.env` (non-blocking), unreadable `.env` (POSIX).
      const dirEnv = path.join(root, 'case-dir-env');
      fs.mkdirSync(path.join(dirEnv, '.env'), { recursive: true });
      const rDir = runJson(rustBin, dirEnv, buildEnv({}, baseRemove), ['--stdout-format', 'json']);
      expect(rDir.stderr).toBe('');
      expect(omitRunMark(rDir.data)).toEqual({});

      if (process.platform !== 'win32') {
        const fifoDir = path.join(root, 'case-fifo');
        fs.mkdirSync(fifoDir, { recursive: true });
        spawnSync('mkfifo', [path.join(fifoDir, '.env')]);
        const t0 = Date.now();
        const rFifo = runJson(rustBin, fifoDir, buildEnv({}, baseRemove), ['--stdout-format', 'json']);
        expect(Date.now() - t0).toBeLessThan(3_000);
        expect(rFifo.stderr).toBe('');
      }

      // 6. E4a & E6: invalid UTF-8 becomes U+FFFD, NUL byte in value leaves key out without panic, sentinel never leaks.
      const badDir = path.join(root, 'case-bad');
      fs.mkdirSync(badDir, { recursive: true });
      const sentinel = 'SENTINEL_SECRET_655_DO_NOT_PRINT';
      const badBuf = Buffer.concat([
        Buffer.from('BAD_UTF8=hi'),
        Buffer.from([0xff]),
        Buffer.from('ok\n'),
        Buffer.from(`SENTINEL_KEY=${sentinel}\0tail\n`),
        Buffer.from('AFTER_BAD=alive\n'),
      ]);
      fs.writeFileSync(path.join(badDir, '.env'), badBuf);
      const rBad = runJson(rustBin, badDir, buildEnv({}, baseRemove), ['--stdout-format', 'json']);
      expect(rBad.data.BAD_UTF8).toBe('hi\uFFFDok');
      expect(rBad.data.SENTINEL_KEY).toBeUndefined();
      expect(rBad.data.AFTER_BAD).toBe('alive');
      expect(rBad.stdout + rBad.stderr).not.toContain(sentinel);

      // 7. E1: Rust flow `secrets:` and `shell:` step child process both see `.env`.
      const flowDir = path.join(root, 'rust-flow');
      fs.mkdirSync(path.join(flowDir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(flowDir, 'fnet.yml'),
        `name: env-flow-655
secrets:
  api_key:
    description: API key from .env
features:
  s::runtime.type: rust
  cli:
    enabled: true
`,
        'utf8'
      );
      const shellCmd = process.platform === 'win32'
        ? 'echo %API_KEY%^|%CHILD_VAL%'
        : 'printf "%s|%s" "$API_KEY" "$CHILD_VAL"';
      fs.writeFileSync(
        path.join(flowDir, 'src', 'index.yml'),
        `main:
  steps:
    - read:
        shell: '${shellCmd}'
        result: out
    - done:
        return: v::out
`,
        'utf8'
      );
      const fb = spawnSync(process.execPath, [FNET_CLI, 'build'], {
        cwd: flowDir,
        encoding: 'utf8',
        env: cargoEnv,
        timeout: 300_000,
      });
      expect(fb.status, fb.stdout + fb.stderr).toBe(0);
      const flowBin = path.join(
        flowDir,
        '.workspace',
        'rust',
        '.bin',
        process.platform === 'win32' ? 'env-flow-655.exe' : 'env-flow-655'
      );
      const flowRunDir = path.join(root, 'flow-run');
      fs.mkdirSync(flowRunDir, { recursive: true });
      fs.writeFileSync(path.join(flowRunDir, '.env'), 'API_KEY=sec-655\nCHILD_VAL=from-dotenv\n', 'utf8');
      const fr = spawnSync(flowBin, ['--stdout-format', 'json'], {
        cwd: flowRunDir,
        encoding: 'utf8',
        env: buildEnv({}, ['API_KEY', 'CHILD_VAL']),
        timeout: 15_000,
      });
      expect(fr.status, fr.stdout + fr.stderr).toBe(0);
      expect(fr.stdout).toContain('sec-655|from-dotenv');

      // 8. E1: Rust node `secrets:` reads `api_key` from `.env` and redacts it on returned errors.
      const secNodeDir = path.join(root, 'rust-sec-node');
      fs.mkdirSync(path.join(secNodeDir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(secNodeDir, 'fnode.yml'),
        `name: env-sec-655
secrets:
  api_key:
    description: API key loaded from .env
features:
  s::runtime.type: rust
  cli:
    enabled: true
`,
        'utf8'
      );
      fs.writeFileSync(
        path.join(secNodeDir, 'src', 'index.rs'),
        `use serde_json::{json, Value};
use crate::{Context, FlowError};
pub fn default(input: Value, ctx: &Context) -> Result<Value, FlowError> {
    let val = ctx.secret("api_key")?;
    if input.get("fail").and_then(Value::as_bool) == Some(true) {
        return Err(FlowError::new(format!("boom with {val}")));
    }
    Ok(json!({ "matched": val == "sec-655", "len": val.len() }))
}
`,
        'utf8'
      );
      const sb = spawnSync(process.execPath, [FNODE_CLI, 'build'], {
        cwd: secNodeDir,
        encoding: 'utf8',
        env: cargoEnv,
        timeout: 300_000,
      });
      expect(sb.status, sb.stdout + sb.stderr).toBe(0);
      const secBin = path.join(
        secNodeDir,
        '.workspace',
        'rust',
        '.bin',
        process.platform === 'win32' ? 'env-sec-655.exe' : 'env-sec-655'
      );
      const srOk = runJson(secBin, flowRunDir, buildEnv({}, ['API_KEY']), ['--stdout-format', 'json']);
      expect(srOk.data).toEqual({ matched: true, len: 7 });
      const srFail = spawnSync(secBin, ['--json', '{"fail":true}', '--cli-error-format', 'json'], {
        cwd: flowRunDir,
        encoding: 'utf8',
        env: buildEnv({}, ['API_KEY']),
        timeout: 15_000,
      });
      expect(srFail.status).not.toBe(0);
      expect(srFail.stdout + srFail.stderr).not.toContain('sec-655');
      expect(srFail.stdout + srFail.stderr).toContain('[secret api_key]');

      // 9. Explicit Bun 1.5.0 env_loader.rs parser edge cases.
      const edgesDir = path.join(root, 'case-parser-edges');
      fs.mkdirSync(edgesDir, { recursive: true });
      fs.writeFileSync(
        path.join(edgesDir, '.env'),
        [
          'B=z',
          "T_BS_SQ='C:\\data\\'",
          'T_BS_UNQUOTED=C:\\data\\',
          'T_BS_DQ="C:\\\\data\\\\"',
          'T_BS_BT=`C:\\\\data\\\\`',
          'T_COLON_NOBLANK:1',
          'export = 1',
          'T_LONE_CR="a\rb"',
          'T_EMPTY_BRACE=${}',
          'T_UNCLOSED_BRACE=${B',
        ].join('\n') + '\n',
        'utf8'
      );
      const bunEdges = runJson(bunBin, edgesDir, buildEnv({}, baseRemove)).data;
      const rustEdges = omitRunMark(runJson(rustBin, edgesDir, buildEnv({}, baseRemove), ['--stdout-format', 'json']).data);
      expect(rustEdges).toEqual(bunEdges);
      expect(rustEdges.T_COLON_NOBLANK).toBeUndefined();
      expect(rustEdges.export).toBe('1');
      expect(rustEdges.T_BS_UNQUOTED).toBe('C:\\data\\');
      expect(rustEdges.T_BS_DQ).toBe('C:\\\\data\\\\');
      expect(rustEdges.T_LONE_CR).toBe('a\nb');

      // 10. Deterministic 250-seed randomized 2-file fuzz suite comparing compiled Bun 1.5.0 vs Rust node.
      const fuzzTokens = [
        'a', 'b c', ' ', '  ', '\t', '"', '"', "'", "'", '`', '#', ' #', '$', '\\', '\\$',
        '\\n', '\\r', '\\t', '\\"', '\\\\', '${', '}', ':-', '-', 'T_A', 'T_B', '$T_A',
        '${T_B}', '${T_C:-d}', '${T_Z:-${T_A}}', '${T_Z:-', '$T_P', '=', ':', 'ü', '.',
        '1', '\r\n', '\r', '$1', '{', '$$', '$T_A.x', '[', ']', '$T_a', 'export ',
      ];
      const fuzzNames = ['T_A', 'T_B', 'T_C', 'T_D', 'T_a', 'T_A', 'T_B', 'T_.x', 'T_-y', 'T_1'];
      const fuzzSeps = ['=', '=', '=', '=', ' = ', ': ', ':', '= ', ' ='];
      const makeRng = (s) => () => {
        s |= 0;
        s = (s + 0x6d2b79f5) | 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      const FUZZ_SEEDS = 250;
      const BATCH_SIZE = 4;
      for (let base = 0; base < FUZZ_SEEDS; base += BATCH_SIZE) {
        const tasks = [];
        for (let seed = base; seed < Math.min(base + BATCH_SIZE, FUZZ_SEEDS); seed++) {
          const rand = makeRng(seed * 7919 + 13);
          const pick = (arr) => arr[Math.floor(rand() * arr.length)];
          const makeFile = () => {
            let t = rand() < 0.05 ? '\ufeff' : '';
            const k = 1 + Math.floor(rand() * 6);
            for (let i = 0; i < k; i++) {
              t += pick(['', '', '', 'export ', ' ', '\t', '# ']);
              t += pick(fuzzNames) + pick(fuzzSeps);
              const q = rand() < 0.4 ? pick(['"', "'", '`']) : '';
              t += q;
              const m = Math.floor(rand() * 5);
              for (let j = 0; j < m; j++) t += pick(fuzzTokens);
              t += q;
              t += pick(['\n', '\n', '\n', '\r\n', ' \n', ' # c\n', ' tail\n']);
            }
            return rand() < 0.2 ? t.trimEnd() : t;
          };
          const sDir = path.join(root, `fuzz-${seed}`);
          fs.mkdirSync(sDir, { recursive: true });
          const a = makeFile();
          const b = rand() < 0.4 ? makeFile() : null;
          fs.writeFileSync(path.join(sDir, '.env'), a, 'utf8');
          if (b !== null) fs.writeFileSync(path.join(sDir, '.env.local'), b, 'utf8');
          const extra = {};
          if (rand() < 0.5) extra.T_P = pick(['', 'proc', 'p$T_A', 'x"y']);
          if (rand() < 0.2) extra.T_B = 'given';
          const sEnv = buildEnv(extra, baseRemove);
          tasks.push(
            Promise.all([
              runJsonAsync(bunBin, sDir, sEnv),
              runJsonAsync(rustBin, sDir, sEnv, ['--stdout-format', 'json']),
            ]).then(([bRes, rRes]) => {
              expect(omitRunMark(rRes.data), `fuzz seed ${seed}\nextra=${JSON.stringify(extra)}\n.env=${JSON.stringify(a)}\n.env.local=${JSON.stringify(b)}`).toEqual(bRes.data);
            })
          );
        }
        await Promise.all(tasks);
      }

      // 11. `fnode cli` and `fnode cli:dev` with `.env` placed beside `fnode.yml` (not in `.workspace/rust`).
      expect(fs.existsSync(path.join(rustDir, '.workspace', 'rust', '.env'))).toBe(false);
      fs.writeFileSync(path.join(rustDir, '.env'), 'T_TRAIL=beside-project-file\n', 'utf8');
      const cliEnv = buildEnv({ CARGO_TARGET_DIR: cargoEnv.CARGO_TARGET_DIR }, baseRemove);
      const cliRes = spawnSync(process.execPath, [FNODE_CLI, 'cli', '--', '--stdout-format', 'json'], {
        cwd: rustDir,
        env: cliEnv,
        encoding: 'utf8',
        timeout: 60_000,
      });
      expect(cliRes.status, `fnode cli failed:\nstdout=${cliRes.stdout}\nstderr=${cliRes.stderr}`).toBe(0);
      expect(JSON.parse(cliRes.stdout.trim()).T_TRAIL).toBe('beside-project-file');

      const cliDevRes = spawnSync(process.execPath, [FNODE_CLI, 'cli:dev', '--', '--stdout-format', 'json'], {
        cwd: rustDir,
        env: cliEnv,
        encoding: 'utf8',
        timeout: 180_000,
      });
      expect(cliDevRes.status, `fnode cli:dev failed:\nstdout=${cliDevRes.stdout}\nstderr=${cliDevRes.stderr}`).toBe(0);
      expect(JSON.parse(cliDevRes.stdout.trim()).T_TRAIL).toBe('beside-project-file');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
    });
  }, 420_000);
});
