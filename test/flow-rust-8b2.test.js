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
      `main:\n  steps:\n    - c:\n        from: src:math\n        call: use:e::nope\n`,
      {
        name: 'missing-fn',
        files: { 'src/math.rs': 'pub fn double(x: i64) -> i64 { x * 2 }\n' },
      }
    );
    const r2 = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: missingFn, encoding: 'utf8' });
    expect(r2.status).not.toBe(0);
    expect(`${r2.stderr}\n${r2.stdout}`).toContain("no public Rust function 'pub [async] fn nope(...)' was found");
  });

  test('zero-diff guard: flows without call:bin/pipeline/shell omit call_bin.rs and tokio process feature', () => {
    const plain = makeProject(`main:\n  steps:\n    - hi:\n        return: { ok: true }\n`, { name: 'plain-guard' });
    const r = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: plain, encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(fs.existsSync(path.join(plain, '.workspace', 'src', 'call_bin.rs'))).toBe(false);
    const cargo = fs.readFileSync(path.join(plain, '.workspace', 'Cargo.toml'), 'utf8');
    expect(cargo).not.toContain('"process"');
    expect(cargo).not.toContain('"signal"');

    const withBin = makeProject(`main:\n  steps:\n    - c:\n        call: bin:my-tool\n        return: v::out\n`, { name: 'with-bin' });
    const r2 = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: withBin, encoding: 'utf8' });
    expect(r2.status).toBe(0);
    expect(fs.existsSync(path.join(withBin, '.workspace', 'src', 'call_bin.rs'))).toBe(true);
    const cargo2 = fs.readFileSync(path.join(withBin, '.workspace', 'Cargo.toml'), 'utf8');
    expect(cargo2).toContain('"process"');
    expect(cargo2).toContain('"signal"');
  });

  test('shell: shorthand builds natively in Rust (with IR shorthand: "shell") while other npm: blocks remain refused', () => {
    const shellDir = makeProject(`main:\n  steps:\n    - s:\n        shell: "capture::hi::echo ok"\n        result: out\n    - done:\n        return: v::out\n`, { name: 'shell-shorthand' });
    const r = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file', '--emit-ir'], { cwd: shellDir, encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(fs.existsSync(path.join(shellDir, '.workspace', 'src', 'call_bin.rs'))).toBe(true);
    const ir = JSON.parse(fs.readFileSync(path.join(shellDir, '.workspace', 'flow.ir.json'), 'utf8'));
    expect(ir.nodes['/main/s'].payload.shorthand).toBe('shell');

    // Other npm-block shorthands (e.g. config:) are still strictly refused on Rust!
    const cfgDir = makeProject(`main:\n  steps:\n    - c:\n        config: app\n`, { name: 'config-refused' });
    const r2 = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: cfgDir, encoding: 'utf8' });
    expect(r2.status).not.toBe(0);
    expect(`${r2.stderr}\n${r2.stdout}`).toContain('cannot call npm packages');
  });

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
  });
});
