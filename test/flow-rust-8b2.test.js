import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { inspectRustFn } from '../src/builder/runtimes/rust/flow-codegen.js';

const CLI_ENTRY = path.resolve(import.meta.dir, '../src/fnet-cli/index.js');
const TMP_DIRS = [];

function makeProject(flowsYaml, { runtime = 'rust', name = 'rust-8b2-unit', files = {} } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `fnet-${name}-`)));
  TMP_DIRS.push(dir);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  app: false\n  print_steps: false\n  s::runtime.type: ${runtime}\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

afterAll(() => {
  for (const d of TMP_DIRS) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe('Phase 8b.2: Rust function signature inspection & build-time validation', () => {
  test('inspectRustFn detects sync/async, Result, typed params, &Context, and ignores comments/strings', () => {
    const src = `
      // pub async fn default(x: i32) -> Result<i32, String> {}
      const FAKE: &str = "pub fn add(a: String) -> String";
      /* /* pub fn default() */ */
      pub async fn default(input: serde_json::Value, ctx: &crate::Context) -> Result<serde_json::Value, crate::FlowError> {
          Ok(input)
      }
      pub fn add(a: i64, b: i64) -> i64 { a + b }
      pub(crate) fn greet<T: ToString>(name: String) -> std::result::Result<String, Box<dyn std::error::Error>> {
          Ok(name)
      }
    `;

    const defSig = inspectRustFn(src, 'default');
    expect(defSig).not.toBeNull();
    expect(defSig.isAsync).toBe(true);
    expect(defSig.returnsResult).toBe(true);
    expect(defSig.params).toHaveLength(2);
    expect(defSig.params[0].isValue).toBe(true);
    expect(defSig.params[1].isContext).toBe(true);

    const addSig = inspectRustFn(src, 'add');
    expect(addSig).not.toBeNull();
    expect(addSig.isAsync).toBe(false);
    expect(addSig.returnsResult).toBe(false);
    expect(addSig.params.map((p) => [p.name, p.typeText])).toEqual([
      ['a', 'i64'],
      ['b', 'i64'],
    ]);

    const greetSig = inspectRustFn(src, 'greet');
    expect(greetSig).not.toBeNull();
    expect(greetSig.returnsResult).toBe(true);
    expect(greetSig.params[0].name).toBe('name');

    expect(inspectRustFn(src, 'missing')).toBeNull();
  });

  test('refuses missing src: module or missing exported Rust function at build time', () => {
    const missingMod = makeProject(`main:\n  steps:\n    - c:\n        call: src:nope\n`, { name: 'missing-mod' });
    const r1 = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: missingMod, encoding: 'utf8' });
    expect(r1.status).not.toBe(0);
    expect(`${r1.stderr}\n${r1.stdout}`).toContain("neither src/nope.rs nor src/nope/mod.rs was found");

    const missingFn = makeProject(
      `main:\n  steps:\n    - c:\n        import: src:math\n        call: nope\n`,
      {
        name: 'missing-fn',
        files: { 'src/math.rs': 'pub fn double(x: i64) -> i64 { x * 2 }\n' },
      }
    );
    const r2 = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: missingFn, encoding: 'utf8' });
    expect(r2.status).not.toBe(0);
    expect(`${r2.stderr}\n${r2.stdout}`).toContain("no public Rust function 'pub [async] fn nope(...)' was found");
  }, 60_000);

  test('refuses from: src:/crate: without import:, name collisions, &str/generic/nested/#[cfg(test)] fns, and skips unrelated broken src/', () => {
    // 1. from: src:m + call: f is refused and points to import:
    const fromDir = makeProject(
      `main:\n  steps:\n    - c:\n        from: src:math\n        call: double\n`,
      {
        name: 'from-refused',
        files: { 'src/math.rs': 'pub fn double(x: i64) -> i64 { x * 2 }\n' },
      }
    );
    const rFrom = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: fromDir, encoding: 'utf8' });
    expect(rFrom.status).not.toBe(0);
    expect(`${rFrom.stderr}\n${rFrom.stdout}`).toContain("import: src:math");

    // 2. Collisions: src/m.rs + src/m/mod.rs
    const col1 = makeProject(`main:\n  steps:\n    - c:\n        call: src:m\n`, {
      name: 'col-mod-rs',
      files: {
        'src/m.rs': 'pub fn default() -> i64 { 1 }\n',
        'src/m/mod.rs': 'pub fn default() -> i64 { 2 }\n',
      },
    });
    const rCol1 = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: col1, encoding: 'utf8' });
    expect(rCol1.status).not.toBe(0);
    expect(`${rCol1.stderr}\n${rCol1.stdout}`).toContain('collision');

    // 3. Collisions: my-mod.rs + my_mod.rs
    const col2 = makeProject(`main:\n  steps:\n    - c:\n        call: src:my-mod\n`, {
      name: 'col-hyphen',
      files: {
        'src/my-mod.rs': 'pub fn default() -> i64 { 1 }\n',
        'src/my_mod.rs': 'pub fn default() -> i64 { 2 }\n',
      },
    });
    const rCol2 = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: col2, encoding: 'utf8' });
    expect(rCol2.status).not.toBe(0);
    expect(`${rCol2.stderr}\n${rCol2.stdout}`).toContain('collision');

    // 4. Collisions: flow named m + src/m.rs
    const col3 = makeProject(
      `main:\n  steps:\n    - hi:\n        return: 1\nm:\n  steps:\n    - s:\n        return: 2\n`,
      {
        name: 'col-flow-src',
        files: { 'src/m.rs': 'pub fn default() -> i64 { 3 }\n' },
      }
    );
    const rCol3 = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: col3, encoding: 'utf8' });
    expect(rCol3.status).not.toBe(0);
    expect(`${rCol3.stderr}\n${rCol3.stdout}`).toContain("Name collision between flow 'm'");

    // 5. &str parameter -> suggests String
    const refStr = makeProject(
      `main:\n  steps:\n    - c:\n        import: src:s\n        call: greet\n        args: "hi"\n`,
      {
        name: 'ref-str',
        files: { 'src/s.rs': 'pub fn greet(name: &str) -> String { name.to_string() }\n' },
      }
    );
    const rRefStr = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: refStr, encoding: 'utf8' });
    expect(rRefStr.status).not.toBe(0);
    expect(`${rRefStr.stderr}\n${rRefStr.stdout}`).toContain("'String'");

    // 6. Generic fn -> clear build message
    const genDir = makeProject(
      `main:\n  steps:\n    - c:\n        import: src:g\n        call: id\n        args: 1\n`,
      {
        name: 'gen-fn',
        files: { 'src/g.rs': 'pub fn id<T>(x: T) -> T { x }\n' },
      }
    );
    const rGen = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: genDir, encoding: 'utf8' });
    expect(rGen.status).not.toBe(0);
    expect(`${rGen.stderr}\n${rGen.stdout}`).toContain('generic Rust function');

    // 7. Nested impl/mod fn -> clear build message
    const nestedDir = makeProject(
      `main:\n  steps:\n    - c:\n        import: src:n\n        call: run\n`,
      {
        name: 'nested-fn',
        files: { 'src/n.rs': 'pub struct S;\nimpl S { pub fn run() -> i64 { 1 } }\n' },
      }
    );
    const rNested = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: nestedDir, encoding: 'utf8' });
    expect(rNested.status).not.toBe(0);
    expect(`${rNested.stderr}\n${rNested.stdout}`).toContain("inside an 'impl' or nested 'mod'");

    // 8. #[cfg(test)] fn -> clear build message
    const cfgTestDir = makeProject(
      `main:\n  steps:\n    - c:\n        import: src:t\n        call: only_test\n`,
      {
        name: 'cfg-test-fn',
        files: { 'src/t.rs': '#[cfg(test)]\npub fn only_test() -> i64 { 1 }\n' },
      }
    );
    const rCfgTest = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: cfgTestDir, encoding: 'utf8' });
    expect(rCfgTest.status).not.toBe(0);
    expect(`${rCfgTest.stderr}\n${rCfgTest.stdout}`).toContain('#[cfg(test)]');

    // 8b. Non-Serialize local struct return type -> pre-cargo message suggesting #[derive(serde::Serialize)]
    const nonSerDir = makeProject(
      `main:\n  steps:\n    - c:\n        import: src:ns\n        call: make_raw\n`,
      {
        name: 'non-ser-ret',
        files: {
          'src/ns.rs': 'pub struct RawBox { pub n: i64 }\npub fn make_raw() -> RawBox { RawBox { n: 1 } }\n',
        },
      }
    );
    const rNonSer = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: nonSerDir, encoding: 'utf8' });
    expect(rNonSer.status).not.toBe(0);
    expect(`${rNonSer.stderr}\n${rNonSer.stdout}`).toContain('serde::Serialize');

    // 9. Only referenced src/ modules are staged: unrelated broken src/broken.rs is ignored
    const selective = makeProject(
      `main:\n  steps:\n    - c:\n        call: src:good\n        return: 1\n`,
      {
        name: 'selective-src',
        files: {
          'src/good.rs': 'pub fn default() -> i64 { 42 }\n',
          'src/broken.rs': 'this is not valid rust {{{{\n',
        },
      }
    );
    const rSel = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: selective, encoding: 'utf8' });
    expect(rSel.status).toBe(0);
    expect(fs.existsSync(path.join(selective, '.workspace', 'rust', 'src', 'user_src', 'good.rs'))).toBe(false);
    expect(fs.existsSync(path.join(selective, '.workspace', 'rust', 'src', 'user_src', 'broken.rs'))).toBe(false);
    const userSrcMod = fs.readFileSync(path.join(selective, '.workspace', 'rust', 'src', 'user_src', 'mod.rs'), 'utf8');
    expect(userSrcMod).toContain('#[path = "../../../../src/good.rs"]');
    expect(userSrcMod).toContain('pub mod good;');
    expect(userSrcMod).not.toContain('broken');
  }, 60_000);

  test('shell: refuses unsupported Step 5b @fnet/shell-flow forms at build time with actionable messages', () => {
    const refusedCases = [
      ['json::', `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - json::parse::out: "{}"\n`, 'json::'],
      ['txt::', `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - txt::uppercase::out: "hi"\n`, 'txt::'],
      ['file::', `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - file::read::out: "a.txt"\n`, 'file::'],
      ['http::', `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - http::get::out: "https://example.com"\n`, 'http::'],
      ['encode::', `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - encode::base64::out: "hi"\n`, 'encode::'],
      ['decode::', `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - decode::base64::out: "aGk="\n`, 'decode::'],
      ['hash::', `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - hash::sha256::out: "hi"\n`, 'hash::'],
      ['time::', `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - time::now::out: ""\n`, 'time::'],
      ['assert::', `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - assert::equal::ok: "a,a"\n`, 'assert::'],
      ['env::', `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - env::get::out: "HOME"\n`, 'env::'],
      ['prompt::', `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - prompt::confirm::ok: "Continue?"\n`, 'prompt::'],
      ['filemap:', `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - filemap:\n                target: out\n`, 'filemap:'],
      ['pause:', `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - pause: true\n`, 'pause:'],
      ['pipe:: with Step 5b builtin', `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - pipe::res:\n                - "printf hi"\n                - "txt::uppercase::u"\n`, 'txt::'],
      ['empty object entry', `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - {}\n`, 'command'],
    ];

    for (const [label, flowsYaml, expectedFragment] of refusedCases) {
      const dir = makeProject(flowsYaml, { name: `sh-ref-${label.replace(/[^a-z0-9]/gi, '')}` });
      const res = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: dir, encoding: 'utf8' });
      expect(res.status).not.toBe(0);
      const out = `${res.stderr}\n${res.stdout}`;
      expect(out).toContain(expectedFragment);
      expect(out).toContain('not supported in Rust flows yet');
    }
  }, 30_000);

  test('zero-diff guard: flows without call:bin/pipeline/shell/src omit call_bin.rs, tokio process/signal, extra blank lines, and extra fnet.yml flags', () => {
    const plain = makeProject(`main:\n  steps:\n    - hi:\n        return: { ok: true }\n`, { name: 'plain-guard' });
    const r = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: plain, encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(fs.existsSync(path.join(plain, '.workspace', 'rust', 'src', 'call_bin.rs'))).toBe(false);
    expect(fs.existsSync(path.join(plain, '.workspace', 'rust', 'src', 'user_src'))).toBe(false);
    const cargo = fs.readFileSync(path.join(plain, '.workspace', 'rust', 'Cargo.toml'), 'utf8');
    expect(cargo).not.toContain('"process"');
    expect(cargo).not.toContain('"signal"');
    expect(cargo).not.toContain('sha2');
    // Zero-bloat byte-identical checks: no extra blank lines in flow_core.rs and no false flags in fnet.yml
    const flowCore = fs.readFileSync(path.join(plain, '.workspace', 'rust', 'src', 'flow_core.rs'), 'utf8');
    expect(flowCore).toContain('#[path = "flow_engine.rs"]\npub mod flow_engine;\n\n#[path = "flows/mod.rs"]\npub mod flows;');
    const fnetYml = fs.readFileSync(path.join(plain, '.workspace', 'rust', 'fnet.yml'), 'utf8');
    expect(fnetYml).not.toContain('flowNeedsProcess');
    expect(fnetYml).not.toContain('flowNeedsCallBin');
    expect(fnetYml).not.toContain('flowNeedsShell');
    expect(fnetYml).not.toContain('flowHasUserSrc');
    const cliRs = fs.readFileSync(path.join(plain, '.workspace', 'rust', 'src', 'bin', 'cli.rs'), 'utf8');
    expect(cliRs).not.toContain('get_shell_exit_code');
    const engineRs = fs.readFileSync(path.join(plain, '.workspace', 'rust', 'src', 'flow_engine.rs'), 'utf8');
    expect(engineRs).not.toContain('CancelToken');

    // pipeline:-only flow adds tokio process/signal, but MUST NOT add sha2 crate or shell runner (F5/Step 5a gating)
    const pipeOnly = makeProject(`main:\n  steps:\n    - p:\n        pipeline: echo\n        format: text\n        return: v::out\n`, { name: 'pipe-only-guard' });
    const rPipe = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: pipeOnly, encoding: 'utf8' });
    expect(rPipe.status).toBe(0);
    const cargoPipe = fs.readFileSync(path.join(pipeOnly, '.workspace', 'rust', 'Cargo.toml'), 'utf8');
    expect(cargoPipe).toContain('"process"');
    expect(cargoPipe).toContain('"signal"');
    expect(cargoPipe).not.toContain('sha2');
    expect(fs.readFileSync(path.join(pipeOnly, '.workspace', 'rust', 'fnet.yml'), 'utf8')).not.toContain('flowNeedsShell');
    expect(fs.readFileSync(path.join(pipeOnly, '.workspace', 'rust', 'src', 'call_bin.rs'), 'utf8')).not.toContain('pub async fn run_shell');
    expect(fs.readFileSync(path.join(pipeOnly, '.workspace', 'rust', 'src', 'bin', 'cli.rs'), 'utf8')).not.toContain('get_shell_exit_code');

    const withBin = makeProject(`main:\n  steps:\n    - c:\n        call: bin:my-tool\n        return: v::out\n`, { name: 'with-bin' });
    const r2 = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: withBin, encoding: 'utf8' });
    expect(r2.status).toBe(0);
    expect(fs.existsSync(path.join(withBin, '.workspace', 'rust', 'src', 'call_bin.rs'))).toBe(true);
    const cargo2 = fs.readFileSync(path.join(withBin, '.workspace', 'rust', 'Cargo.toml'), 'utf8');
    expect(cargo2).toContain('"process"');
    expect(cargo2).toContain('"signal"');
    expect(cargo2).toContain('sha2');
    expect(fs.readFileSync(path.join(withBin, '.workspace', 'rust', 'fnet.yml'), 'utf8')).not.toContain('flowNeedsShell');
    expect(fs.readFileSync(path.join(withBin, '.workspace', 'rust', 'src', 'call_bin.rs'), 'utf8')).not.toContain('pub async fn run_shell');
  }, 60_000);

  test('shell: shorthand builds natively in Rust (with IR shorthand: "shell") while other npm: blocks remain refused', () => {
    const shellDir = makeProject(`main:\n  steps:\n    - s:\n        shell: "capture::hi::echo ok"\n        result: out\n    - done:\n        return: v::out\n`, { name: 'shell-shorthand' });
    const r = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file', '--emit-ir'], { cwd: shellDir, encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(fs.existsSync(path.join(shellDir, '.workspace', 'rust', 'src', 'call_bin.rs'))).toBe(true);
    const ir = JSON.parse(fs.readFileSync(path.join(shellDir, '.workspace', 'rust', 'flow.ir.json'), 'utf8'));
    expect(ir.nodes['/main/s'].payload.shorthand).toBe('shell');

    // Other npm-block shorthands (e.g. config:) are still strictly refused on Rust!
    const cfgDir = makeProject(`main:\n  steps:\n    - c:\n        config: app\n`, { name: 'config-refused' });
    const r2 = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: cfgDir, encoding: 'utf8' });
    expect(r2.status).not.toBe(0);
    expect(`${r2.stderr}\n${r2.stdout}`).toContain('cannot call npm packages');
  }, 60_000);

  test('BPMN golden rule holds for call: bin: and pipeline: between Bun and Rust', () => {
    const flowsYaml = `main:
  steps:
    - a:
        call: bin:tax-calc
        args:
          amount: 100
        result: tax
    - b:
        pipeline: jq
        args: ["-c", "."]
        input: v::tax
        result: out
    - done:
        return: v::out
`;
    const rustDir = makeProject(flowsYaml, { runtime: 'rust', name: 'bpmn-8b2' });
    const bunDir = makeProject(flowsYaml, { runtime: 'bun', name: 'bpmn-8b2' });

    const r1 = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file', '--bpmn'], { cwd: rustDir, encoding: 'utf8' });
    const r2 = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file', '--bpmn'], { cwd: bunDir, encoding: 'utf8' });
    expect(r1.status).toBe(0);
    expect(r2.status).toBe(0);
    expect(fs.readFileSync(path.join(rustDir, 'fnet', 'flows.bpmn'), 'utf8'))
      .toBe(fs.readFileSync(path.join(bunDir, 'fnet', 'flows.bpmn'), 'utf8'));
  }, 30_000);
});
