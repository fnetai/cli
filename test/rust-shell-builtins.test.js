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

function runPayload(rt, built, payload, { expectFail = false } = {}) {
  const cmd = rt === 'rust' ? built.binPath : process.execPath;
  const args = rt === 'rust'
    ? ['--stdout-format', 'json', '--json', JSON.stringify({ payload })]
    : [built.entry, '--stdout-format', 'json', '--json', JSON.stringify({ payload })];
  const res = spawnSync(cmd, args, {
    cwd: built.dir,
    encoding: 'utf8',
    env: makeChildEnv(),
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

function runMergedShellFlow(payload, { expectFail = false } = {}) {
  const code = `
    import sf from ${JSON.stringify(MERGED_SHELL_FLOW)};
    const res = await sf(${JSON.stringify(payload)});
    console.log(JSON.stringify(res));
  `;
  const res = spawnSync(process.execPath, ['-e', code], {
    encoding: 'utf8',
    env: makeChildEnv(),
    timeout: 30_000,
  });
  const expectedStatus = expectFail ? 1 : 0;
  if (res.status !== expectedStatus) {
    throw new Error(`merged shell-flow exited ${res.status} (expected ${expectedStatus}):\nstdout=${res.stdout}\nstderr=${res.stderr}`);
  }
  return JSON.parse(res.stdout);
}

function canonicalize(v) {
  if (Array.isArray(v)) return v.map(canonicalize);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonicalize(v[k])]));
  }
  return v;
}

function normalizeDiffRecord(x) {
  const clean = JSON.parse(JSON.stringify(x));
  const m = clean.error?.message;
  return JSON.stringify({
    code: clean.exitCode,
    $: canonicalize(clean.$ ?? {}),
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
  test('dynamic shell: builds both Rust (with json, txt, regress) and Bun runners', () => {
    rustDyn = buildRustShellRunner('sh5b-dyn', DYN_FLOWS);
    expect(rustDyn.cargoToml).toContain('regress = ');
    expect(rustDyn.callBinRs).toContain('fn op_json_parse');
    expect(rustDyn.callBinRs).toContain('fn op_txt_upper');
    bunDyn = buildBunShellRunner('sh5b-dyn', DYN_FLOWS);
  }, 240_000);

  test('per-family and per-crate gating omits unused families and regress', () => {
    const echoOnly = generateRustShellProject(
      'sh5b-echo-only',
      `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - echo: "hi"\n`
    );
    expect(echoOnly.cargoToml).not.toContain('regress');
    expect(echoOnly.callBinRs).not.toContain('fn op_json_parse');
    expect(echoOnly.callBinRs).not.toContain('fn op_txt_upper');

    const jsonOnly = generateRustShellProject(
      'sh5b-json-only',
      `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - json::parse::obj: '{"x":1}'\n`
    );
    expect(jsonOnly.cargoToml).not.toContain('regress');
    expect(jsonOnly.callBinRs).toContain('fn op_json_parse');
    expect(jsonOnly.callBinRs).not.toContain('fn op_txt_upper');

    const txtUpperOnly = generateRustShellProject(
      'sh5b-txt-only',
      `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - txt::upper::u: "hi"\n`
    );
    expect(txtUpperOnly.cargoToml).not.toContain('regress');
    expect(txtUpperOnly.callBinRs).not.toContain('fn op_json_parse');
    expect(txtUpperOnly.callBinRs).toContain('fn op_txt_upper');
  }, 60_000);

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
});
