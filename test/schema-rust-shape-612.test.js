/**
 * Bun-only shape & regex-translator tests for fnetai/cli#612 Rust `own` validator.
 * Runs zero cargo/rustc commands so it stays in the fast Bun-only lane.
 */
import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { createPartialEnv, renderPartialFile } from '../src/builder/common/render-template.js';
import { decide } from '../src/builder/schema/decide.js';
import { hasUnguardedSameValueCycle, parseRustMultipleOfDivisor } from '../src/builder/schema/read.js';
import { buildSchemaModel } from '../src/builder/schema/model.js';
import { buildRustSchemaView, lowerRustSchemaModel, rustStringLit, rustJsonExpr } from '../src/builder/runtimes/rust/schema-view.js';
import { translateJsRegexToRust } from '../src/builder/runtimes/rust/regex-translate.js';

const ROOT = path.resolve(import.meta.dir, '..');
const RUST_TPL_DIR = path.join(ROOT, 'template', 'fnode', 'rust');
const RUST_VALIDATE_INDEX = path.join(RUST_TPL_DIR, 'src/bin/cli/core/validate/index.rs.njk');

async function renderRustOwn(schema, modelOverride) {
  const schemaView = buildRustSchemaView({
    schema,
    model: modelOverride,
    decision: { mode: 'own', reasons: [] },
    mcpNeedsValidation: false,
    needsFormats: false,
  });
  const env = createPartialEnv(RUST_TPL_DIR);
  return renderPartialFile(
    RUST_VALIDATE_INDEX,
    env,
    { schemaView },
    'src/bin/cli/core/validate/index.rs.njk'
  );
}

describe('Rust own validator shape (#612)', () => {
  test('renders type (single, array, integer) and required inside mod __fnet_validate_own', async () => {
    const code = await renderRustOwn({
      type: 'object',
      required: ['name', 'count'],
    });
    expect(code).toContain('mod __fnet_validate_own');
    expect(code).toContain('use serde_json::Value;');
    expect(code).not.toContain('use super::*;');
    expect(code).toContain('fn validate_input_value(input: &mut Value) -> Result<(), String>');
    expect(code).toContain('if d.is_object()');
    expect(code).toContain('if !obj.contains_key("name")');
    expect(code).toContain('if !obj.contains_key("count")');
    // singleGroupType places the object type error in the else branch.
    expect(code).toContain('} else {');
    expect(code).toContain('keyword: "type"');
    expect(code).toContain('message: Cow::Borrowed("must be object")');
    expect(code).toContain('keyword: "required"');
    expect(code).toContain('("missingProperty", Cow::Borrowed("name"))');

    const intCode = await renderRustOwn({ type: ['integer', 'null'] });
    expect(intCode).toContain('f.is_finite() && f.fract() == 0.0');
    expect(intCode).toContain('d.is_null()');
    expect(intCode).toContain('("type", Cow::Borrowed("[\\"integer\\",\\"null\\"]"))');
  });

  test('renders all 28 rule kinds with OnceLock constants/regexes and Cow errors', async () => {
    const full = {
      $defs: { s: { type: 'string', minLength: 1 } },
      type: 'object',
      const: { a: 1 },
      enum: [{ a: 1 }, 'ok', 2, null, true],
      minProperties: 1,
      maxProperties: 10,
      required: ['s'],
      additionalProperties: { type: 'number', minimum: 0, maximum: 9, exclusiveMinimum: -1, exclusiveMaximum: 10, multipleOf: 0.1 },
      properties: {
        s: { $ref: '#/$defs/s', pattern: '^\\d+$', format: 'email', default: 'a@b.co' },
        arr: { type: 'array', minItems: 1, maxItems: 5, prefixItems: [{ type: 'string' }], items: { type: 'integer', format: 'int32' }, uniqueItems: true },
        obj: { type: 'object', additionalProperties: false },
      },
      patternProperties: { '^x': { type: 'string', maxLength: 5 } },
      dependentRequired: { s: ['arr'] },
      allOf: [{ type: 'object' }],
      anyOf: [{ type: 'object' }, { type: 'null' }],
      oneOf: [{ required: ['s'] }, { required: ['z'] }],
      not: { const: false },
      if: { required: ['s'] },
      then: { type: 'object' },
      else: false,
    };
    const dec = decide({ schema: full, runtime: 'rust' });
    expect(dec.mode).toBe('own');
    const code = await renderRustOwn(full);
    expect(code).toContain('Cow<\'static, str>');
    expect(code).toContain('fn __regex_at(idx: usize)');
    expect(code).toContain('RegexBuilder::new(p)');
    expect(code).toContain('size_limit(32 * 1024 * 1024)');
    expect(code).toContain('fn __const_val(idx: usize)');
    expect(code).not.toContain('serde_json::from_str::<Value>("');
    expect(code).toContain('__mul_of(');
    expect(code).toContain('__dup(');
    expect(code).toContain('__any_of(');
    expect(code).toContain('__one_of(');
    expect(code).toContain('__extra_keys(');
    expect(code).toContain('__esc(');
    expect(code).toContain('__fmt_email');
    expect(code).toContain('matches!(d, Value::Number(n) if __fmt_int32(n))');
    expect(code).toContain('__eq(');
    expect(code).toContain('boolean schema is false');

    const intDefCode = await renderRustOwn({ type: 'object', properties: { n: { type: 'integer', default: 2 } } });
    expect(intDefCode).toContain('Value::from(2_i64)');
    expect(intDefCode).not.toContain('Value::from(2.0_f64)');

    // Rust needsRegex is false when only non-regex formats (int32/int64/ipv6) are used.
    const noRegexView = buildRustSchemaView({
      schema: { type: 'object', properties: { n: { type: 'integer', format: 'int32' }, ip: { type: 'string', format: 'ipv6' } } },
      decision: { mode: 'own', reasons: [] },
    });
    expect(noRegexView.own.needsRegex).toBe(false);
    expect(noRegexView.own.helpers.formatsCore).toBe(true);
    expect(noRegexView.own.helpers.formatsRegex).toBe(false);
  });

  test('Rust regex routing (regress for lookaround, backrefs, and format regex), oversized multipleOf divisor, unguarded $ref cycles, rx.mjs cases', () => {
    const fmtRegexDecision = decide({ schema: { format: 'regex' }, runtime: 'rust' });
    expect(fmtRegexDecision.mode).toBe('own');
    const fmtRegexView = buildRustSchemaView({ schema: { format: 'regex' }, decision: fmtRegexDecision });
    expect(fmtRegexView.own.needsRegress).toBe(true);
    expect(fmtRegexView.own.needsRegex).toBe(false);
    expect(fmtRegexView.own.helpers.formatsRegress).toBe(true);

    for (const pat of ['(?=.*\\d)[a-z\\d]+', '(a)\\1', '(?<g>a)\\k<g>', '(?<!\\d)(?<g>a|b)?\\1\\k<g>']) {
      const d = decide({ schema: { pattern: pat }, runtime: 'rust' });
      expect(d.mode, pat).toBe('own');
      const v = buildRustSchemaView({ schema: { pattern: pat }, decision: d });
      expect(v.own.needsRegress, pat).toBe(true);
      expect(v.own.regressRegexes.length, pat).toBe(1);
    }

    expect(parseRustMultipleOfDivisor(0.1)).toEqual({ digits: '1', exp: -1 });
    expect(parseRustMultipleOfDivisor(2)).toEqual({ digits: '2', exp: 0 });
    expect(parseRustMultipleOfDivisor(1.5)).toEqual({ digits: '15', exp: -1 });
    expect(parseRustMultipleOfDivisor(1.2345678901234567)).toEqual({ digits: '12345678901234567', exp: -16 });

    expect(hasUnguardedSameValueCycle({ not: { anyOf: [{ $ref: '#' }] } })).toBe(true);
    expect(hasUnguardedSameValueCycle({ allOf: [{ $ref: '#' }] })).toBe(true);
    expect(hasUnguardedSameValueCycle({ properties: { child: { $ref: '#' } } })).toBe(false);
    expect(hasUnguardedSameValueCycle({ items: { $ref: '#' } })).toBe(false);
    const cycDecision = decide({ schema: { not: { anyOf: [{ $ref: '#' }] } }, runtime: 'rust' });
    expect(cycDecision.mode).toBe('error');
    expect(cycDecision.errorMessage).toContain('unguarded recursive $ref cycle on Rust');
    expect(cycDecision.errorMessage).toContain('features.runtime.validate_input: false');

    // rx.mjs regressions
    expect(translateJsRegexToRust('^[]$').ok).toBe(false);
    expect(translateJsRegexToRust('^[^]$').ok).toBe(false);
    expect(translateJsRegexToRust('^[ --~]+$')).toEqual({ ok: true, pattern: '^[ -\\-\\~]+$' });
    expect(translateJsRegexToRust('^[+--a]$')).toEqual({ ok: true, pattern: '^[+-\\-a]$' });
    expect(translateJsRegexToRust('^[a-c-e]$')).toEqual({ ok: true, pattern: '^[a-c\\-e]$' });
    expect(translateJsRegexToRust('((a{100})){100}').ok).toBe(false);
    expect(translateJsRegexToRust('((a{100})+){100}').ok).toBe(false);
    expect(translateJsRegexToRust('(?:[^a]{64}[^b]{64}[^c]{64}[^d]{64}){64}').ok).toBe(false);
    expect(translateJsRegexToRust('[\\w-]')).toEqual({ ok: true, pattern: '[0-9A-Za-z_\\-]' });
    expect(translateJsRegexToRust('[\\-a]')).toEqual({ ok: true, pattern: '[\\-a]' });
    expect(translateJsRegexToRust('a{2}?')).toEqual({ ok: true, pattern: 'a{2}?' });
    expect(translateJsRegexToRust('(|a)')).toEqual({ ok: true, pattern: '(|a)' });
  });

  test('unknown rule kind fails closed via rule.unhandledKind', async () => {
    const model = buildSchemaModel({ type: 'string' });
    model.places[0].groups[0].rules.push({ kind: 'bogusKind' });
    const schemaView = {
      mode: 'own',
      needsFormats: false,
      own: lowerRustSchemaModel(model),
    };
    const env = createPartialEnv(RUST_TPL_DIR);
    await expect(
      renderPartialFile(RUST_VALIDATE_INDEX, env, { schemaView }, 'src/bin/cli/core/validate/index.rs.njk')
    ).rejects.toThrow(/Unknown key "unhandledKind"/);
  });

  test('rustStringLit and rustJsonExpr escape hard strings and lone surrogates safely', async () => {
    expect(rustStringLit('a"b\\c\nd\re\tf\0\x07\b\f\u2028\u2029')).toBe(
      '"a\\"b\\\\c\\nd\\re\\tf\\0\\u{7}\\u{8}\\u{c}\\u{2028}\\u{2029}"'
    );
    expect(rustStringLit('\ud800')).toBe('"\\u{fffd}"');
    expect(rustStringLit('\udc00')).toBe('"\\u{fffd}"');
    expect(rustStringLit('👍')).toBe('"\\u{1f44d}"');
    expect(rustJsonExpr({ a: 1, __proto__: { x: 2 } })).toContain('serde_json::from_str::<Value>(');

    const hardKeys = ['a"b', 'a\\b', 'a\nb', 'a\r\t\0', '{{x}}', '{% if %}', '{# c #}', 'a/b~c', '__proto__'];
    const code = await renderRustOwn({ type: 'object', required: hardKeys });
    for (const k of hardKeys) {
      expect(code).toContain(`obj.contains_key(${rustStringLit(k)})`);
    }
  });
});

describe('JS-to-Rust allowlist regex translator (#612)', () => {
  test('translates \\d, \\w, \\s, dot, escapes, and neutralizes class set operators', () => {
    expect(translateJsRegexToRust('^\\d{4}-\\d{2}-\\d{2}$')).toEqual({
      ok: true,
      pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$',
    });
    expect(translateJsRegexToRust('^\\w+$')).toEqual({
      ok: true,
      pattern: '^[0-9A-Za-z_]+$',
    });
    expect(translateJsRegexToRust('\\D\\W')).toEqual({
      ok: true,
      pattern: '[^0-9][^0-9A-Za-z_]',
    });
    expect(translateJsRegexToRust('\\bfoo\\b')).toEqual({
      ok: true,
      pattern: '(?-u:\\b)foo(?-u:\\b)',
    });
    expect(translateJsRegexToRust('\\Bfoo')).toEqual({
      ok: true,
      pattern: '(?-u:\\B)foo',
    });
    expect(translateJsRegexToRust('^.$')).toEqual({
      ok: true,
      pattern: '^[^\\n\\r\\u{2028}\\u{2029}]$',
    });
    const ws = translateJsRegexToRust('^\\s+$');
    expect(ws.ok).toBe(true);
    expect(ws.pattern).toContain('\\u{feff}');
    expect(ws.pattern).not.toContain('\\u{0085}');
    expect(ws.pattern).not.toContain('\\u{85}');

    const cls = translateJsRegexToRust('[[a&~-]');
    expect(cls.ok).toBe(true);
    expect(cls.pattern).toBe('[\\[a\\&\\~\\-]');

    expect(translateJsRegexToRust('\\/\\v\\f\\0')).toEqual({
      ok: true,
      pattern: '/\\x0b\\x0c\\x00',
    });
    expect(translateJsRegexToRust('\\u{1f600}')).toEqual({
      ok: true,
      pattern: '\\u{1f600}',
    });
    expect(translateJsRegexToRust('👍')).toEqual({
      ok: true,
      pattern: '\\u{1f44d}',
    });
  });

  test('rejects lookaround, backrefs, quantified \\b/\\B, \\p{}, unknown escapes, and large repetitions', () => {
    const rejected = [
      '(?=a)b',
      '(?!a)b',
      '(?<=a)b',
      '(?<!a)b',
      '(?<name>a)',
      '(a)\\1',
      '\\k<x>',
      'a\\b{2}',
      'a\\B{1,2}',
      '\\p{Letter}',
      '\\P{Number}',
      '\\q',
      '\\01',
      '[\\D]',
      '(a{1000}){1000}',
      '(a{100}){100}',
      'a{300}',
      'a{5,2}',
      '{foo}',
      'abc\\',
      '(abc',
      'abc)',
      '[abc',
      '\ud800',
    ];
    for (const pat of rejected) {
      const res = translateJsRegexToRust(pat);
      expect(res.ok, `expected rejection for ${JSON.stringify(pat)}, got ${JSON.stringify(res)}`).toBe(false);
    }
  });

  test('fallback formats.rs.njk uses ASCII [0-9] instead of Unicode \\d', () => {
    const src = fs.readFileSync(path.join(RUST_TPL_DIR, 'src/bin/cli/core/validate/formats.rs.njk'), 'utf8');
    expect(src).not.toContain('\\d');
    expect(src).toContain('([0-9]{4})-([0-9]{2})-([0-9]{2})');
  });

  test('format regexes avoid Unicode (?i) except url (which matches Ajv /u)', () => {
    for (const rel of [
      'src/bin/cli/core/validate/formats.rs.njk',
      'src/bin/cli/core/validate/own/helpers/formats-regex.rs.njk',
    ]) {
      const src = fs.readFileSync(path.join(RUST_TPL_DIR, rel), 'utf8');
      const matches = src.match(/\(\?i\)/g) || [];
      expect(matches.length, rel).toBe(1);
      expect(src, rel).toContain('r"(?i)^(?:https?|ftp)://');
    }
  });

  test('memo helper is emitted only for cyclic multi-branch $ref targets', async () => {
    const plainCode = await renderRustOwn({ type: 'object', properties: { a: { type: 'string' } } });
    expect(plainCode).not.toContain('__Memo');
    expect(plainCode).not.toContain('__memo_run');

    const exprSchema = {
      $defs: {
        b1: { type: 'object', required: ['op'], properties: { op: { const: 'not' }, arg: { $ref: '#/$defs/e' }, tag: { default: 'x' } } },
        b2: { type: 'object', required: ['op'], properties: { op: { const: 'neg' }, arg: { $ref: '#/$defs/e' } } },
        e: {
          oneOf: [{ $ref: '#/$defs/b1' }, { $ref: '#/$defs/b2' }],
        },
      },
      $ref: '#/$defs/e',
    };
    const memoCode = await renderRustOwn(exprSchema);
    expect(memoCode).toContain('struct __Memo');
    expect(memoCode).toContain('fn __memo_run(');
    expect(memoCode).toContain('__memo_one_of(');
    expect(memoCode).toContain('__m.bump();');
    expect(memoCode).not.toContain('fn __one_of(');

    const disjointSchema = {
      $defs: {
        e: {
          oneOf: [
            { type: 'object', properties: { left: { $ref: '#/$defs/e' } } },
            { type: 'object', properties: { right: { $ref: '#/$defs/e' } } },
          ],
        },
      },
      $ref: '#/$defs/e',
    };
    const disjointCode = await renderRustOwn(disjointSchema);
    expect(disjointCode).not.toContain('struct __Memo');

    // Disjoint same-place pairs stay unmarked; cross-rule same-value/child overlaps get marked.
    const unmarked = [
      { $defs: { e: { type: 'object', properties: { left: { $ref: '#/$defs/e' }, right: { $ref: '#/$defs/e' } } } }, $ref: '#/$defs/e' },
      { $defs: { e: { type: 'object', properties: { arg: { $ref: '#/$defs/e' } }, additionalProperties: { $ref: '#/$defs/e' } } }, $ref: '#/$defs/e' },
      { $defs: { e: { type: 'array', prefixItems: [{ $ref: '#/$defs/e' }], items: { $ref: '#/$defs/e' } } }, $ref: '#/$defs/e' },
    ];
    for (const s of unmarked) {
      expect(await renderRustOwn(s), JSON.stringify(s)).not.toContain('struct __Memo');
    }
    const marked = [
      { $defs: { e: { type: 'object', properties: { arg: { $ref: '#/$defs/e' } }, anyOf: [{ properties: { arg: { $ref: '#/$defs/e' } } }] } }, $ref: '#/$defs/e' },
      { $defs: { e: { type: 'object', properties: { arg: { $ref: '#/$defs/e' } }, not: { properties: { arg: { $ref: '#/$defs/e' } } } } }, $ref: '#/$defs/e' },
      { $defs: { e: { type: 'object', properties: { arg: { $ref: '#/$defs/e' } }, if: { properties: { arg: { $ref: '#/$defs/e' } } }, then: { type: 'object' } } }, $ref: '#/$defs/e' },
    ];
    for (const s of marked) {
      expect(await renderRustOwn(s), JSON.stringify(s)).toContain('struct __Memo');
    }
  });
});
