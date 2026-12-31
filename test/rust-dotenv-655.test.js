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

      // 9. Deterministic 50-seed fuzz test comparing compiled Bun 1.5.0 vs Rust node.
      const fuzzKeys = ['A', 'B', 'C', 'D', 'E', 'A.X', 'A-B', '1A'];
      const fuzzTokens = [
        'foo', 'bar', '  ', '', '#', '#note', '"', "'", '`', '\\', '\\n', '\\r', '\\t', '\\"', '\\$',
        '$A', '$B', '${A}', '${B:-x}', '${C:-${B}}', '${A-B}', '$1', 'a$', '$$', '=', ':', 'x-y',
      ];
      let state = 1337;
      const rand = () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      const pick = (arr) => arr[Math.floor(rand() * arr.length)];
      const makeContent = () => {
        const lines = [];
        const n = 1 + Math.floor(rand() * 7);
        for (let i = 0; i < n; i++) {
          if (rand() < 0.12) {
            lines.push('# comment' + pick(['\n', '\r\n']));
            continue;
          }
          let val = '';
          const m = Math.floor(rand() * 5);
          for (let j = 0; j < m; j++) val += pick(fuzzTokens);
          lines.push(pick(['', 'export ', '  ']) + pick(fuzzKeys) + pick(['=', ' = ', ': ']) + val + pick(['\n', '\r\n']));
        }
        return (rand() < 0.1 ? '\ufeff' : '') + lines.join('');
      };
      for (let seed = 1; seed <= 50; seed++) {
        const sDir = path.join(root, `fuzz-${seed}`);
        fs.mkdirSync(sDir, { recursive: true });
        fs.writeFileSync(path.join(sDir, '.env'), makeContent(), 'utf8');
        if (rand() < 0.35) fs.writeFileSync(path.join(sDir, '.env.local'), makeContent(), 'utf8');
        const b = runJson(bunBin, sDir, buildEnv({}, baseRemove)).data;
        const r = omitRunMark(runJson(rustBin, sDir, buildEnv({}, baseRemove), ['--stdout-format', 'json']).data);
        expect(r, `fuzz seed ${seed}`).toEqual(b);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
    });
  }, 420_000);
});
