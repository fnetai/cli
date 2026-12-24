import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createContext } from '../src/fnet-cli/context.js';
import FlowFrontend, {
  parseExprIR,
  isExprIR,
  substituteMarkers,
} from '../src/builder/flow-frontend/index.js';
import { emitJsExpr, BUN_MARKER_MAP } from '../src/builder/runtimes/bun/lower-ir.js';
import { emitRustExpr } from '../src/builder/runtimes/rust/lower-ir.js';

const CLI_ENTRY = path.resolve(import.meta.dir, '../src/fnet-cli/index.js');
const FIXTURES_DIR = path.resolve(import.meta.dir, 'fixtures/flow-ir');
const FIXTURE_NAMES = [
  'control-flow-and-exprs',
  'errors-async-and-io',
  'calls-bins-and-forms',
];

const ALL_21_STEP_KINDS = [
  'assign',
  'call',
  'for',
  'form',
  'http',
  'modules',
  'new',
  'next',
  'output',
  'parallel',
  'pipeline',
  'raise',
  'receive',
  'retry',
  'return',
  'schedule',
  'signal',
  'steps',
  'switch',
  'tryexcept',
  'wait',
];

const ALL_7_EXPR_KINDS = ['e', 'f', 'for', 'm', 'object', 'raw-e', 'v'];

const TMP_DIRS = [];

function makeFixtureProject(fixtureName) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `fnet-8a2-ir-${fixtureName}-`)));
  TMP_DIRS.push(dir);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'widget.js'), 'export class Widget {}\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'src', 'confirm-form.js'),
    'export default function ConfirmForm() { return null; }\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ir-fixture-${fixtureName}\nfeatures:\n  s::runtime.type: bun\n`,
    'utf8'
  );
  fs.copyFileSync(
    path.join(FIXTURES_DIR, `${fixtureName}.yaml`),
    path.join(dir, 'fnet', 'flows.yaml')
  );
  return dir;
}

async function compileIRStandalone(dir) {
  const origCwd = process.cwd();
  process.chdir(dir);
  try {
    const context = await createContext({ mode: 'file', emitIr: true }, { build: true });
    const frontend = new FlowFrontend(context);
    await frontend.compile({ buildMode: false });
    await frontend.resolve();
    return frontend.buildIR();
  } finally {
    process.chdir(origCwd);
  }
}

function collectExprKinds(val, acc) {
  if (!val || typeof val !== 'object') return;
  if (Array.isArray(val)) {
    for (const item of val) collectExprKinds(item, acc);
    return;
  }
  if (isExprIR(val)) acc.add(val.$expr);
  for (const child of Object.values(val)) collectExprKinds(child, acc);
}

function assertValidIRGraph(ir) {
  expect(ir.version).toBe(1);
  // Must round-trip through JSON with zero circular references
  expect(JSON.parse(JSON.stringify(ir))).toEqual(ir);
  const nodeKeys = new Set(Object.keys(ir.nodes));

  for (const flowKey of ir.flows) {
    expect(nodeKeys.has(flowKey)).toBe(true);
  }

  for (const [key, node] of Object.entries(ir.nodes)) {
    expect(node.indexKey).toBe(key);
    if (node.entryStep !== undefined && node.entryStep !== null) {
      expect(nodeKeys.has(node.entryStep)).toBe(true);
    }
    if (node.next !== undefined && node.next !== null) {
      expect(nodeKeys.has(node.next)).toBe(true);
    }
    for (const childKey of node.children || []) {
      expect(nodeKeys.has(childKey)).toBe(true);
    }
    if (node.kind === 'tryexcept') {
      if (node.payload.tryNode !== null) expect(nodeKeys.has(node.payload.tryNode)).toBe(true);
      if (node.payload.exceptNode !== null) expect(nodeKeys.has(node.payload.exceptNode)).toBe(true);
    }
  }
}

afterAll(() => {
  for (const d of TMP_DIRS) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe('Phase 8a.2: ExprIR parsing, marker substitution & Bun lowering', () => {
  test('parses every ExprIR kind and lowers back to exact Bun JS expressions', () => {
    expect(parseExprIR('v::user.name')).toEqual({ $expr: 'v', path: 'user.name' });
    expect(emitJsExpr(parseExprIR('v::user.name'))).toBe('v.user.name');

    expect(parseExprIR('for::item.id')).toEqual({ $expr: 'for', path: 'item.id' });
    expect(emitJsExpr(parseExprIR('for::item.id'))).toBe('c.for.item.id');

    expect(parseExprIR('m::double(21)')).toEqual({ $expr: 'm', path: 'double(21)' });
    expect(emitJsExpr(parseExprIR('m::double(21)'))).toBe('(c.module?.double(21)||flow.module?.double(21))');

    expect(parseExprIR('f::email')).toEqual({ $expr: 'f', path: 'email' });
    expect(emitJsExpr(parseExprIR('f::email'))).toBe('c.form.email');

    const embedded = parseExprIR("e::v::a + m::fn(for::x) + 'see v::a' + (count-v::b)");
    expect(embedded).toEqual({
      $expr: 'e',
      source: "v::a + m::fn(for::x) + 'see v::a' + (count-v::b)",
    });
    expect(emitJsExpr(embedded)).toBe(
      "v.a + (c.module?.fn||flow.module?.fn)(c.for.x) + 'see v::a' + (count-v.b)"
    );

    const rawObj = parseExprIR({ 'e::sum': '1 + 2', label: 'v::name' });
    // H1: new e:: keys move after plain keys (matching base delete-and-set order)
    expect(Object.keys(rawObj)).toEqual(['label', 'sum']);
    expect(rawObj).toEqual({
      label: { $expr: 'v', path: 'name' },
      sum: { $expr: 'raw-e', source: '1 + 2' },
    });
    expect(emitJsExpr(rawObj)).toBe('{"label":v.name,"sum":1 + 2}');

    // M1: e:: key overwriting a plain key of the same name keeps the e:: value in place
    const overwritten = parseExprIR({ 'e::a': '1 + 1', a: 5 });
    expect(overwritten).toEqual({ a: { $expr: 'raw-e', source: '1 + 1' } });
    expect(emitJsExpr(overwritten)).toBe('{"a":1 + 1}');

    // M2: YAML !!timestamp Date values serialize to ISO strings in IR and emit JSON strings
    const ts = new Date('2020-01-02T03:04:05.000Z');
    expect(parseExprIR(ts)).toBe('2020-01-02T03:04:05.000Z');
    expect(emitJsExpr(parseExprIR(ts))).toBe('"2020-01-02T03:04:05.000Z"');

    // #348: YAML !!timestamp Date under an e:: object key also lowers to UTC ISO string (or null if invalid)
    const eDate = parseExprIR({ 'e::when': ts, 'e::bad': new Date('invalid') });
    expect(eDate).toEqual({ when: '2020-01-02T03:04:05.000Z', bad: null });
    expect(emitJsExpr(eDate)).toBe('{"when":"2020-01-02T03:04:05.000Z","bad":null}');
    const rustDateExpr = emitRustExpr(eDate);
    expect(rustDateExpr).toContain('"2020-01-02T03:04:05.000Z"');
    expect(rustDateExpr).not.toContain('GMT');
    const eDateOverwrite = parseExprIR({ 'e::when': ts, when: 'fallback' });
    expect(eDateOverwrite).toEqual({ when: '2020-01-02T03:04:05.000Z' });

    // L2: own __proto__ keys are encoded via tagged object entries without prototype mutation
    const protoInput = Object.defineProperty({ keep: 1 }, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const protoIr = parseExprIR(protoInput);
    expect(protoIr).toEqual({
      $expr: 'object',
      entries: [
        ['keep', 1],
        ['__proto__', { polluted: true }],
      ],
    });
    expect(emitJsExpr(protoIr)).toBe('{"keep":1,"__proto__":{"polluted":true}}');

    // e::__proto__ is dropped (matches base no-op; prevents runtime prototype mutation from flow data)
    const eProto = parseExprIR({ a: 1, 'e::__proto__': '{ polluted: true }', b: 2 });
    expect(eProto).toEqual({ a: 1, b: 2 });
    expect(emitJsExpr(eProto)).toBe('{"a":1,"b":2}');

    const escaped = parseExprIR({ $expr: 'user-value', count: 'v::n' });
    expect(escaped).toEqual({
      $expr: 'object',
      entries: [
        ['$expr', 'user-value'],
        ['count', { $expr: 'v', path: 'n' }],
      ],
    });
    expect(emitJsExpr(escaped)).toBe('{"$expr":"user-value","count":v.n}');

    // Non-ExprIR plain objects return false from isExprIR
    expect(isExprIR({ $expr: 'unknown' })).toBe(false);
    expect(isExprIR(null)).toBe(false);
    expect(isExprIR(['v'])).toBe(false);
  });

  test('substituteMarkers preserves JS string, template, and regex literals and supports custom backend marker maps', () => {
    // Bun marker map preserves string/template/regex literals untouched and dash subtraction
    const jsSource = "v::x + 'v::keep' + `for::keep ${v::y}` + /m::keep/.source + (count-v::total)";
    expect(substituteMarkers(jsSource, BUN_MARKER_MAP)).toBe(
      "v.x + 'v::keep' + `for::keep ${v.y}` + /m::keep/.source + (count-v.total)"
    );

    // Custom backend marker map substitutes only unquoted markers and keeps surrounding expression verbatim
    const customLowered = substituteMarkers("v::items.length > for::min && 'v::literal' !== v::tag", {
      v: 'vars["{stmt}"]',
      for: 'loop_vars["{stmt}"]',
    });
    expect(customLowered).toBe('vars["items"].length > loop_vars["min"] && \'v::literal\' !== vars["tag"]');
  });
});

describe('Phase 8a.2: FlowProgramIR golden snapshots & --emit-ir CLI', () => {
  test('all 3 golden fixtures match committed .ir.json byte-for-byte and cover all 21 step kinds & all 7 ExprIR kinds', async () => {
    const seenStepKinds = new Set();
    const seenExprKinds = new Set();

    for (const name of FIXTURE_NAMES) {
      const dir = makeFixtureProject(name);
      const ir = await compileIRStandalone(dir);
      assertValidIRGraph(ir);

      const expected = fs.readFileSync(path.join(FIXTURES_DIR, `${name}.ir.json`), 'utf8');
      const actual = JSON.stringify(ir, null, 2) + '\n';
      expect(actual).toBe(expected);

      for (const node of Object.values(ir.nodes)) {
        if (node.kind !== 'workflow' && node.kind !== 'subworkflow') {
          seenStepKinds.add(node.kind);
        }
        collectExprKinds(node, seenExprKinds);
      }
    }

    expect([...seenStepKinds].sort()).toEqual(ALL_21_STEP_KINDS);
    expect([...seenExprKinds].sort()).toEqual(ALL_7_EXPR_KINDS);
  });

  test('fnet build --mode file --emit-ir writes byte-identical .workspace/flow.ir.json and omits it without --emit-ir', () => {
    const dir = makeFixtureProject('calls-bins-and-forms');
    const irFile = path.join(dir, '.workspace', 'bun', 'flow.ir.json');

    // Normal build without --emit-ir must NOT write flow.ir.json (preserves 246/246 zero-diff)
    const normalRun = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], {
      cwd: dir,
      encoding: 'utf8',
    });
    expect(normalRun.status).toBe(0);
    expect(fs.existsSync(irFile)).toBe(false);

    // Build with --emit-ir writes .workspace/flow.ir.json matching golden snapshot byte-for-byte
    const irRun = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file', '--emit-ir'], {
      cwd: dir,
      encoding: 'utf8',
    });
    expect(irRun.status).toBe(0);
    expect(fs.existsSync(irFile)).toBe(true);

    const expected = fs.readFileSync(path.join(FIXTURES_DIR, 'calls-bins-and-forms.ir.json'), 'utf8');
    expect(fs.readFileSync(irFile, 'utf8')).toBe(expected);
  }, 60_000);

  test('fnet build --mode bpmn --emit-ir also writes .workspace/flow.ir.json', () => {
    const dir = makeFixtureProject('errors-async-and-io');
    const irFile = path.join(dir, '.workspace', 'bun', 'flow.ir.json');

    const r = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'bpmn', '--emit-ir'], {
      cwd: dir,
      encoding: 'utf8',
    });
    expect(r.status).toBe(0);
    expect(fs.existsSync(irFile)).toBe(true);

    const expected = fs.readFileSync(path.join(FIXTURES_DIR, 'errors-async-and-io.ir.json'), 'utf8');
    expect(fs.readFileSync(irFile, 'utf8')).toBe(expected);
  }, 60_000);
});
