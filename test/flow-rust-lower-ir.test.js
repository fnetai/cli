import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseExprIR } from '../src/builder/flow-frontend/expr-ir.js';
import {
  rustLiteralRanges,
  substituteRustMarkers,
  emitRustExpr,
  emitRustKeyExpr,
} from '../src/builder/runtimes/rust/lower-ir.js';
import {
  parseRustMemberPath,
  formatInvalidMemberPathError,
  formatDashDigitWarning,
} from '../src/builder/runtimes/rust/member-path.js';

const CLI_ENTRY = path.resolve(import.meta.dir, '../src/fnet-cli/index.js');
const TMP_DIRS = [];

function makeProject(flowsYaml, runtime = 'rust', name = 'rust-flow-unit') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `fnet-8b1-unit-${runtime}-`)));
  TMP_DIRS.push(dir);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  runtime:\n    type: ${runtime}\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  return dir;
}

afterAll(() => {
  for (const d of TMP_DIRS) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe('Phase 8b.1: Rust literal-safe lexer & ExprIR lowering', () => {
  test('rustLiteralRanges protects comments, nested block comments, raw strings, byte/C strings, and char literals without misclassifying lifetimes', () => {
    const src = [
      'let c = \'"\'; // v::in_line_comment',
      'let x = /* outer /* nested v::in_nested */ v::in_block */ v::real;',
      'let s = "v::in_str \\"still v::in_str\\"";',
      'let bs = b"v::in_bytes";',
      'let cs = c"v::in_cstr";',
      'let r1 = r"v::in_raw";',
      'let r2 = r#"a "quote" v::in_raw_hash"#;',
      'let r3 = br##"a "# v::in_braw "##;',
      "let ch = '\\''; let ch2 = '😀'; let bch = b'\"';",
      "fn f<'a>(s: &'a str) -> &'static str { let _ = \"v::after_lifetime\"; s }",
      'let res = v::user.id.as_i64().unwrap() + count-v::total.as_i64().unwrap();',
    ].join('\n');

    const ranges = rustLiteralRanges(src);
    expect(ranges.length).toBeGreaterThanOrEqual(11);

    const lowered = substituteRustMarkers(src);
    // Protected occurrences MUST stay verbatim
    expect(lowered).toContain('// v::in_line_comment');
    expect(lowered).toContain('/* outer /* nested v::in_nested */ v::in_block */');
    expect(lowered).toContain('"v::in_str \\"still v::in_str\\""');
    expect(lowered).toContain('b"v::in_bytes"');
    expect(lowered).toContain('c"v::in_cstr"');
    expect(lowered).toContain('r"v::in_raw"');
    expect(lowered).toContain('r#"a "quote" v::in_raw_hash"#');
    expect(lowered).toContain('br##"a "# v::in_braw "##');
    expect(lowered).toContain('"v::after_lifetime"');
    // Unprotected markers MUST be substituted (infallible inside e:: so they work inside Rust closures!)
    expect(lowered).toContain('flow.get_var("real")');
    expect(lowered).toContain(
      'flow.get_var_steps("user", &[crate::core::flow_engine::MemberStep::key("id")]).as_i64().unwrap()'
    );
    expect(lowered).toContain('count-flow.get_var("total").as_i64().unwrap()');
  });

  test('substituteRustMarkers leaves standard Rust paths untouched, handles dotted/indexed paths & works inside closures without `?`', () => {
    const src = 'std::cmp::max(v::items[0].as_i64().unwrap(), for::row.count.as_i64().unwrap()) + serde_json::json!(1).as_i64().unwrap()';
    const lowered = substituteRustMarkers(src);
    expect(lowered).toBe(
      'std::cmp::max(flow.get_var_steps("items", &[crate::core::flow_engine::MemberStep::index(0)]).as_i64().unwrap(), flow.get_for_steps("row", &[crate::core::flow_engine::MemberStep::key("count")]).as_i64().unwrap()) + serde_json::json!(1).as_i64().unwrap()'
    );

    // N2: dotted/indexed markers inside Rust closures must NOT emit `?`
    const closureSrc = 'vec![1, 2, 3].into_iter().map(|x| x + v::cfg.offset.as_i64().unwrap_or(0)).collect::<Vec<_>>()';
    const loweredClosure = substituteRustMarkers(closureSrc);
    expect(loweredClosure).toBe(
      'vec![1, 2, 3].into_iter().map(|x| x + flow.get_var_steps("cfg", &[crate::core::flow_engine::MemberStep::key("offset")]).as_i64().unwrap_or(0)).collect::<Vec<_>>()'
    );
    expect(loweredClosure).not.toContain('?');

    // Turbofish method calls on path markers must not swallow the method name
    expect(substituteRustMarkers('v::text.as_str().unwrap().parse::<i64>().unwrap()')).toBe(
      'flow.get_var("text").as_str().unwrap().parse::<i64>().unwrap()'
    );
  });

  test('substituteRustMarkers rewrites m:: module calls with zero, single, and multiple args without extra braces', () => {
    const opts = { resolveModule: (name) => (name === 'double' ? 'mod_double' : name === 'add' ? 'mod_add' : null) };
    expect(substituteRustMarkers('m::double(21)', opts)).toBe(
      'mod_double(flow, ctx, vec![WrapValue(Some(21)).into_flow_opt()?.unwrap_or(serde_json::Value::Null)]).await?.unwrap_or(serde_json::Value::Null)'
    );
    expect(substituteRustMarkers('m::double()', opts)).toBe(
      'mod_double(flow, ctx, Vec::new()).await?.unwrap_or(serde_json::Value::Null)'
    );
    expect(substituteRustMarkers('m::add(v::a, for::b)', opts)).toBe(
      'mod_add(flow, ctx, vec![WrapValue(Some(flow.get_var("a"))).into_flow_opt()?.unwrap_or(serde_json::Value::Null), WrapValue(Some(flow.get_for("b"))).into_flow_opt()?.unwrap_or(serde_json::Value::Null)]).await?.unwrap_or(serde_json::Value::Null)'
    );
    // Low 1: mixing m:: with surrounding Rust expressions must NOT emit wrapping braces
    expect(emitRustExpr(parseExprIR('e::m::double(21).as_i64().unwrap() + 1'), opts)).toBe(
      'WrapValue(Some(mod_double(flow, ctx, vec![WrapValue(Some(21)).into_flow_opt()?.unwrap_or(serde_json::Value::Null)]).await?.unwrap_or(serde_json::Value::Null).as_i64().unwrap() + 1)).into_flow_opt()?'
    );
    expect(emitRustExpr(parseExprIR('e::if true { m::double(21) } else { serde_json::json!(0) }'), opts)).toBe(
      'WrapValue(Some(if true { mod_double(flow, ctx, vec![WrapValue(Some(21)).into_flow_opt()?.unwrap_or(serde_json::Value::Null)]).await?.unwrap_or(serde_json::Value::Null) } else { serde_json::json!(0) })).into_flow_opt()?'
    );
    expect(() => substituteRustMarkers('m::missing(1)', opts)).toThrow("Module 'm::missing' is not in scope");
  });

  test('emitRustExpr lowers every ExprIR kind cleanly to Option<Value>, avoids doubled braces, and refuses form expressions (f::)', () => {
    expect(emitRustExpr(parseExprIR(null))).toBe('Some(serde_json::Value::Null)');
    expect(emitRustExpr(parseExprIR(true))).toBe('Some(serde_json::Value::Bool(true))');
    expect(emitRustExpr(parseExprIR(42))).toBe('Some(serde_json::json!(42_i64))');
    expect(emitRustExpr(parseExprIR(3.5))).toBe('Some(serde_json::json!(3.5_f64))');
    expect(emitRustExpr(parseExprIR(-0))).toBe('Some(serde_json::json!(-0.0_f64))');
    expect(emitRustExpr(parseExprIR('hello'))).toBe('Some(serde_json::Value::String("hello".to_string()))');
    expect(emitRustExpr(parseExprIR('v::user.id'))).toBe(
      'flow.get_var_steps_opt("user", &[crate::core::flow_engine::MemberStep::key("id")])?'
    );
    expect(emitRustExpr(parseExprIR('for::item.name'))).toBe(
      'flow.get_for_steps_opt("item", &[crate::core::flow_engine::MemberStep::key("name")])?'
    );
    expect(emitRustExpr(parseExprIR('e::1 + 2'))).toBe('WrapValue(Some(1 + 2)).into_flow_opt()?');
    // M8: block expression already wrapped in `{ ... }` must not be double-wrapped `{ { ... } }`
    expect(emitRustExpr(parseExprIR('e::{ let x = 1; x + 2 }'))).toBe('WrapValue(Some({ let x = 1; x + 2 })).into_flow_opt()?');
    expect(emitRustExpr(parseExprIR(new Date('2020-01-02T03:04:05.000Z')))).toBe(
      'Some(serde_json::Value::String("2020-01-02T03:04:05.000Z".to_string()))'
    );

    const objIr = parseExprIR({ 'e::sum': '1 + 2', label: 'v::name', 'e::__proto__': '{ polluted: true }' });
    const objRs = emitRustExpr(objIr);
    expect(objRs).toContain('if let Some(__v) = flow.get_var_opt("name") { __m.insert("label".to_string(), __v); }');
    expect(objRs).toContain('if let Some(__v) = WrapValue(Some(1 + 2)).into_flow_opt()? { __m.insert("sum".to_string(), __v); }');
    expect(objRs).not.toContain('__proto__');

    expect(emitRustKeyExpr('plain')).toBe('"plain"');
    expect(emitRustKeyExpr(parseExprIR('v::k'))).toBe('crate::core::flow_engine::value_to_key_opt((flow.get_var_opt("k")).as_ref())');

    expect(() => emitRustExpr(parseExprIR('f::email'))).toThrow("Form expression 'f::email' is not supported");
  });

  test('parseRustMemberPath handles optional chaining, quotes, escapes, backticks, dashes, warnings, and refusals', () => {
    expect(parseRustMemberPath('s ')).toEqual({ ok: true, root: 's', steps: [], dashDigitNames: [] });
    expect(parseRustMemberPath('first-name')).toEqual({ ok: true, root: 'first-name', steps: [], dashDigitNames: [] });
    expect(parseRustMemberPath('n-1')).toEqual({ ok: true, root: 'n-1', steps: [], dashDigitNames: ['n-1'] });
    expect(parseRustMemberPath('o.n-1')).toEqual({
      ok: true,
      root: 'o',
      steps: [{ kind: 'key', value: 'n-1', optional: false }],
      dashDigitNames: ['n-1'],
    });
    expect(parseRustMemberPath('a.0')).toEqual({
      ok: true,
      root: 'a',
      steps: [{ kind: 'index', value: 0, optional: false }],
      dashDigitNames: [],
    });
    expect(parseRustMemberPath('o.1x')).toEqual({
      ok: true,
      root: 'o',
      steps: [{ kind: 'key', value: '1x', optional: false }],
      dashDigitNames: [],
    });
    expect(parseRustMemberPath('o?.b?.[0]')).toEqual({
      ok: true,
      root: 'o',
      steps: [
        { kind: 'key', value: 'b', optional: true },
        { kind: 'index', value: 0, optional: true },
      ],
      dashDigitNames: [],
    });
    expect(parseRustMemberPath("o['x]y']")).toEqual({
      ok: true,
      root: 'o',
      steps: [{ kind: 'key', value: 'x]y', optional: false }],
      dashDigitNames: [],
    });
    expect(parseRustMemberPath('o[`b`]')).toEqual({
      ok: true,
      root: 'o',
      steps: [{ kind: 'key', value: 'b', optional: false }],
      dashDigitNames: [],
    });
    expect(parseRustMemberPath("o['a\\nb\\x21\\u0041\\u{1F600}']")).toEqual({
      ok: true,
      root: 'o',
      steps: [{ kind: 'key', value: 'a\nb!A😀', optional: false }],
      dashDigitNames: [],
    });
    expect(parseRustMemberPath('a[-1]')).toEqual({
      ok: true,
      root: 'a',
      steps: [{ kind: 'key', value: '-1', optional: false }],
      dashDigitNames: [],
    });
    expect(parseRustMemberPath('a[-0]')).toEqual({
      ok: true,
      root: 'a',
      steps: [{ kind: 'index', value: 0, optional: false }],
      dashDigitNames: [],
    });
    for (const bad of ['', '-n', 'first-', 'a--b', 'o.@type', 'o.a b', 'o.a\\ b', 'o[`${x}`]', 'a[01]', 'a[]', 'a[i]', 'a[v.i]', 'a[v::i]', 'a[0', "o['b", "n == 2", 'n + 1', 's.toUpperCase()']) {
      expect(parseRustMemberPath(bad).ok, bad).toBe(false);
    }
    expect(formatInvalidMemberPathError({ kind: 'v', rawPath: 'o.@type', location: 'Step /main/x' })).toBe(
      "Step /main/x: 'v::o.@type' is not a path. After v:: a Rust flow reads a name, then .key, [0] or ['any key'], each also with ?. before it. Anything else is an e:: expression, which is Rust code here."
    );
    expect(formatDashDigitWarning({ kind: 'v', rawPath: 'n-1', name: 'n-1', location: 'Step /main/x' })).toBe(
      "Step /main/x: 'v::n-1' reads the variable or key named 'n-1'; to subtract, write an 'e::' expression (which is Rust code here)."
    );
  });
});

describe('Phase 8b.1: RustFlowBuilder file generation, refusals & BPMN/IR parity', () => {
  test('refuses npm:, node:, misspelled subflows, non-exported modules, form:, new:, and receive: with clear build-time errors', () => {
    const cases = [
      ['npm:lodash', `main:\n  steps:\n    - c:\n        call: npm:lodash\n`, 'cannot call npm packages'],
      ['node:fs', `main:\n  steps:\n    - c:\n        call: node:fs\n`, 'cannot call Node.js built-ins'],
      ['typo-subflow', `main:\n  steps:\n    - c:\n        call: mispelled_sub\nhelper:\n  steps:\n    - h:\n        return: 1\n`, 'Available flows: main, helper'],
      ['non-exported-mod', `main:\n  steps:\n    - def:\n        modules:\n          priv:\n            return: 1\n    - use:\n        return: e::m::priv()\n`, "Module 'm::priv' is not in scope"],
      ['form:', `main:\n  steps:\n    - f:\n        form: login\n`, "uses 'form:'"],
      ['new:', `main:\n  steps:\n    - n:\n        new: []\n        from: widget\n        import: Widget\n`, "uses 'new:'"],
      ['receive:', `main:\n  steps:\n    - w:\n        receive:\n          message: paid\n`, "uses 'receive:'"],
    ];

    for (const [label, flowsYaml, expectedMsg] of cases) {
      const dir = makeProject(flowsYaml, 'rust', `refuse-${label.replace(/[^a-z0-9]/g, '')}`);
      const r = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: dir, encoding: 'utf8' });
      expect(r.status).not.toBe(0);
      expect(`${r.stderr}\n${r.stdout}`).toContain(expectedMsg);
    }
  }, 60_000);

  test('fnet build --mode file --bpmn --emit-ir generates Cargo workspace and identical BPMN to Bun (golden rule)', () => {
    const flowsYaml = `main:
  params:
    - x: 1
  steps:
    - decide:
        if::v::x:
          assign:
            - label: yes
        else:
          assign:
            - label: no
    - guard:
        try:
          call: helper
          args:
            n: v::x
          result: out
        except:
          assign:
            - out: 0
    - finish:
        return:
          label: v::label
          out: v::out
helper:
  params:
    - n
  steps:
    - done:
        return: v::n
`;

    const rustDir = makeProject(flowsYaml, 'rust', 'bpmn-parity-flow');
    const bunDir = makeProject(flowsYaml, 'bun', 'bpmn-parity-flow');

    const rRust = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file', '--bpmn', '--emit-ir'], {
      cwd: rustDir,
      encoding: 'utf8',
    });
    expect(rRust.status).toBe(0);

    const rBun = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file', '--bpmn', '--emit-ir'], {
      cwd: bunDir,
      encoding: 'utf8',
    });
    expect(rBun.status).toBe(0);

    // BPMN golden rule: Rust flow and Bun flow emit byte-identical fnet/flows.bpmn
    const rustBpmn = fs.readFileSync(path.join(rustDir, 'fnet', 'flows.bpmn'), 'utf8');
    const bunBpmn = fs.readFileSync(path.join(bunDir, 'fnet', 'flows.bpmn'), 'utf8');
    expect(rustBpmn).toBe(bunBpmn);

    // IR parity: identical nodes/flows/libs except project.runtime ('rust' vs 'bun')
    const rustIr = JSON.parse(fs.readFileSync(path.join(rustDir, '.workspace', 'rust', 'flow.ir.json'), 'utf8'));
    const bunIr = JSON.parse(fs.readFileSync(path.join(bunDir, '.workspace', 'bun', 'flow.ir.json'), 'utf8'));
    expect(rustIr.project.runtime).toBe('rust');
    expect(bunIr.project.runtime).toBe('bun');
    expect({ ...rustIr, project: { ...rustIr.project, runtime: null } }).toEqual({
      ...bunIr,
      project: { ...bunIr.project, runtime: null },
    });

    // Generated Cargo workspace files exist
    expect(fs.existsSync(path.join(rustDir, '.workspace', 'rust', 'Cargo.toml'))).toBe(true);
    expect(fs.existsSync(path.join(rustDir, '.workspace', 'rust', 'src', 'lib.rs'))).toBe(true);
    expect(fs.existsSync(path.join(rustDir, '.workspace', 'rust', 'src', 'bin', 'cli.rs'))).toBe(true);
    expect(fs.existsSync(path.join(rustDir, '.workspace', 'rust', 'src', 'flow_core.rs'))).toBe(true);
    expect(fs.existsSync(path.join(rustDir, '.workspace', 'rust', 'src', 'flow_engine.rs'))).toBe(true);
    expect(fs.existsSync(path.join(rustDir, '.workspace', 'rust', 'src', 'flows', 'mod.rs'))).toBe(true);
  }, 60_000);
});
