import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { emitRustExpr } from '../src/builder/runtimes/rust/lower-ir.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function f64BitsHex(n) {
  const buf = new ArrayBuffer(8);
  const dv = new DataView(buf);
  dv.setFloat64(0, n, false);
  return dv.getBigUint64(0, false).toString(16).padStart(16, '0');
}

describe('Rust constant array/object LazyLock lowering (#598)', () => {
  test('unit: threshold, raw-string escaping, $expr: object, depth > 120, mixed arrays, and f:: error', () => {
    // Small constant array (< 16 nodes) stays inline without LazyLock, and drops redundant unwrap_or.
    const small = emitRustExpr([1, 2, 3]);
    expect(small).not.toContain('LazyLock');
    expect(small).not.toContain('.unwrap_or(serde_json::Value::Null)');

    // Large constant array (>= 16 nodes) uses LazyLock<serde_json::Value>.
    const big = emitRustExpr(Array.from({ length: 20 }, (_, i) => i));
    expect(big).toContain('std::sync::LazyLock<serde_json::Value>');
    expect(big).toContain('serde_json::from_str');

    // Strings containing `"#` pick enough `#` delimiters so raw string cannot terminate early.
    const tricky = emitRustExpr(Array.from({ length: 18 }, (_, i) => `a"#b"##c_${i}`));
    expect(tricky).toContain('r###"');

    // Unsafe integers and -0 stay floating-point tokens in JSON text.
    const specials = emitRustExpr([
      -0,
      9007199254740993,
      -9007199254740993,
      5e-324,
      1.7976931348623157e308,
      0.1 + 0.2,
      undefined,
      NaN,
      Infinity,
      null,
      true,
      false,
      1, 2, 3, 4, 5,
    ]);
    expect(specials).toContain('-0.0');
    expect(specials).toContain('9007199254740992.0');
    expect(specials).toContain('5e-324');
    expect(specials).toContain('1.7976931348623157e+308');

    // $expr: 'object' with constant entries qualifies as a constant.
    const exprObj = {
      $expr: 'object',
      entries: Array.from({ length: 20 }, (_, i) => [`k${i}`, i]),
    };
    const objCode = emitRustExpr(exprObj);
    expect(objCode).toContain('std::sync::LazyLock<serde_json::Value>');

    // Depth > 120 falls back to code form at the outer levels so no single LazyLock exceeds serde_json's 128 limit.
    let deep = 1;
    for (let i = 0; i < 130; i++) deep = [deep];
    const deepCode = emitRustExpr(deep);
    expect(deepCode.startsWith('Some(serde_json::Value::Array(')).toBe(true);
    const innerMatch = deepCode.match(/serde_json::from_str\(r#"([^"]+)"#\)/);
    expect(innerMatch).toBeTruthy();
    expect((innerMatch[1].match(/\[/g) || []).length).toBeLessThanOrEqual(121);

    // f:: inside an array is NOT treated as constant and still throws.
    expect(() => emitRustExpr([{ $expr: 'f', path: 'login' }, ...Array.from({ length: 20 }, (_, i) => i)])).toThrow(
      /f::login/
    );
  });

  test('bit-exact float parity (-0, subnormals, max f64, 0.1+0.2, unsafe ints, 2000 seeded doubles) and key order', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-598-bits-'));
    try {
      const rnd = mulberry32(59801);
      const specials = [
        -0,
        0,
        5e-324,
        1.7976931348623157e308,
        -1.7976931348623157e308,
        0.1 + 0.2,
        Number.MAX_SAFE_INTEGER,
        Number.MIN_SAFE_INTEGER,
        9007199254740994,
        -9007199254740994,
      ];
      for (let i = 0; i < 2000; i++) {
        const exp = Math.floor(rnd() * 600) - 300;
        const mant = (rnd() * 2 - 1) * 10;
        const n = mant * Math.pow(10, exp);
        if (Number.isFinite(n)) specials.push(n);
      }

      const payload = {
        nums: specials,
        ordered: { z: 1, a: 2, m: 3, drop: undefined, keepNull: null },
        arrWithUndef: [1, undefined, null, NaN, Infinity, -Infinity, ...Array.from({ length: 16 }, (_, i) => i)],
      };
      const expectedBits = specials.map(f64BitsHex);

      // Verify serialized JSON + Rust LazyLock parses to identical IEEE-754 bits using flownet's serde_json features.
      const rustExpr = emitRustExpr(payload);
      expect(rustExpr).toContain('std::sync::LazyLock<serde_json::Value>');

      // Also test lone surrogates (value & key), control chars, quotes, `"#`, U+2028, astral chars, and depths 119..122
      // in both small (< 16 nodes, inline) and large (>= 16 nodes, LazyLock) forms in ONE compiled program.
      const smallLone = { '\uD800k': '\uD800x', tail: '\uDC00y' };
      const bigLone = { '\uD800k': '\uD800x', tail: '\uDC00y' };
      for (let i = 0; i < 18; i++) bigLone[`p${i}`] = i;

      const makeNested = (depth, leaf) => {
        let cur = leaf;
        for (let i = 0; i < depth; i++) cur = [cur];
        return cur;
      };
      const randomStrings = [
        'plain',
        'line\nbreak\r\n\t\b\f\0',
        'quotes " and \\ backslashes',
        'raw"#close"##more"###end',
        'sep\u2028and\u2029here',
        'astral🚀𝄞😀end',
        'lone\uD800mid\uDC00end',
      ];
      const genRandVal = (depth) => {
        const pick = Math.floor(rnd() * (depth < 4 ? 7 : 4));
        if (pick === 0) return randomStrings[Math.floor(rnd() * randomStrings.length)];
        if (pick === 1) {
          const r = Math.floor(rnd() * 6);
          if (r === 0) return -0;
          if (r === 1) return 5e-324;
          if (r === 2) return 1e21;
          if (r === 3) return 9007199254740994;
          if (r === 4) return Math.floor((rnd() * 2 - 1) * 1e6);
          return (rnd() * 2 - 1) * Math.pow(10, Math.floor(rnd() * 200) - 100);
        }
        if (pick === 2) return rnd() < 0.5 ? true : false;
        if (pick === 3) return rnd() < 0.5 ? null : undefined;
        if (pick === 4) return rnd() < 0.2 ? [] : Array.from({ length: Math.floor(rnd() * 4) }, () => genRandVal(depth + 1));
        if (pick === 5) return rnd() < 0.2 ? {} : Object.fromEntries(Array.from({ length: Math.floor(rnd() * 4) }, (_, idx) => [`${randomStrings[Math.floor(rnd() * randomStrings.length)]}_${idx}`, genRandVal(depth + 1)]));
        return { $expr: 'object', entries: [[`k_${Math.floor(rnd() * 10)}`, genRandVal(depth + 1)]] };
      };
      const fuzzItems = Array.from({ length: 240 }, () => genRandVal(0));
      const fuzzExprs = {
        smallLone,
        bigLone,
        d119: makeNested(119, 'ok119'),
        d120: makeNested(120, 'ok120'),
        d121: makeNested(121, 'ok121'),
        d122: makeNested(122, 'ok122'),
        fuzzItems,
      };
      const normalizeBun = (v) => {
        if (v === undefined || (typeof v === 'number' && !Number.isFinite(v))) return null;
        if (typeof v === 'number') return Object.is(v, -0) ? -0 : v;
        if (typeof v === 'string') return v.toWellFormed();
        if (Array.isArray(v)) return v.map(normalizeBun);
        if (v && typeof v === 'object') {
          if (v.$expr === 'object') {
            const out = {};
            for (const [k, val] of v.entries) {
              if (val !== undefined) out[String(k).toWellFormed()] = normalizeBun(val);
            }
            return out;
          }
          const out = {};
          for (const [k, val] of Object.entries(v)) {
            if (val !== undefined) out[String(k).toWellFormed()] = normalizeBun(val);
          }
          return out;
        }
        return v;
      };

      const rustSmallLone = emitRustExpr(smallLone);
      const rustBigLone = emitRustExpr(bigLone);
      expect(rustSmallLone).not.toContain('LazyLock');
      expect(rustBigLone).toContain('LazyLock');
      const rustD119 = emitRustExpr(fuzzExprs.d119);
      const rustD120 = emitRustExpr(fuzzExprs.d120);
      const rustD121 = emitRustExpr(fuzzExprs.d121);
      const rustD122 = emitRustExpr(fuzzExprs.d122);
      const rustFuzz = emitRustExpr(fuzzExprs.fuzzItems);

      const cargoToml = `[package]
name = "const_bits_598"
version = "0.1.0"
edition = "2021"

[dependencies]
serde_json = { version = "1", features = ["preserve_order", "float_roundtrip"] }
`;
      const mainRs = `fn main() {
    let val: serde_json::Value = (${rustExpr}).unwrap();
    let nums = val["nums"].as_array().unwrap();
    let bits: Vec<String> = nums.iter().map(|v| format!("{:016x}", v.as_f64().unwrap().to_bits())).collect();
    let keys: Vec<&str> = val["ordered"].as_object().unwrap().keys().map(|s| s.as_str()).collect();
    let arr_ok = val["arrWithUndef"][1].is_null() && val["arrWithUndef"][2].is_null() && val["arrWithUndef"][3].is_null() && val["arrWithUndef"][4].is_null() && val["arrWithUndef"][5].is_null();
    let unsafe_is_float = nums[8].is_f64() && nums[9].is_f64();
    let small_lone: serde_json::Value = (${rustSmallLone}).unwrap();
    let big_lone: serde_json::Value = (${rustBigLone}).unwrap();
    let d119: serde_json::Value = (${rustD119}).unwrap();
    let d120: serde_json::Value = (${rustD120}).unwrap();
    let d121: serde_json::Value = (${rustD121}).unwrap();
    let d122: serde_json::Value = (${rustD122}).unwrap();
    let fuzz: serde_json::Value = (${rustFuzz}).unwrap();
    println!("{}", serde_json::json!({
        "bits": bits,
        "keys": keys,
        "arrOk": arr_ok,
        "unsafeIsFloat": unsafe_is_float,
        "smallLone": small_lone,
        "bigLone": big_lone,
        "d119": d119,
        "d120": d120,
        "d121": d121,
        "d122": d122,
        "fuzz": fuzz,
    }));
}
`;
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'Cargo.toml'), cargoToml, 'utf8');
      fs.writeFileSync(path.join(tmp, 'src', 'main.rs'), mainRs, 'utf8');

      const cargoTarget = process.env.CARGO_TARGET_DIR || process.env.FNET_TEST_CARGO_TARGET_DIR;
      const env = cargoTarget ? { ...process.env, CARGO_TARGET_DIR: cargoTarget } : process.env;
      const run = spawnSync('cargo', ['run', '--quiet'], { cwd: tmp, env, encoding: 'utf8', timeout: 180_000 });
      expect(run.status, run.stderr).toBe(0);
      const parsed = JSON.parse(run.stdout.trim());
      expect(parsed.keys).toEqual(['z', 'a', 'm', 'keepNull']);
      expect(parsed.arrOk).toBe(true);
      expect(parsed.unsafeIsFloat).toBe(true);
      expect(parsed.bits).toEqual(expectedBits);
      expect(parsed.smallLone).toEqual(normalizeBun(smallLone));
      expect(parsed.bigLone).toEqual(normalizeBun(bigLone));
      expect(parsed.bigLone['\uFFFDk']).toBe(parsed.smallLone['\uFFFDk']);
      expect(parsed.bigLone.tail).toBe(parsed.smallLone.tail);
      expect(parsed.d119).toEqual(fuzzExprs.d119);
      expect(parsed.d120).toEqual(fuzzExprs.d120);
      expect(parsed.d121).toEqual(fuzzExprs.d121);
      expect(parsed.d122).toEqual(fuzzExprs.d122);
      expect(parsed.fuzz).toEqual(normalizeBun(fuzzExprs.fuzzItems));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 180_000);

  test('2,000-item constant list builds cleanly in Rust release mode across all 4 shapes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-598-rel-'));
    try {
      const nums = Array.from({ length: 2000 }, (_, i) => i);
      const strs = Array.from({ length: 2000 }, (_, i) => `item_${i}`);
      const rows = Array.from({ length: 500 }, (_, i) => ({ a: i, b: i + 1, c: `s${i}`, d: i % 2 === 0 }));
      const bigObj = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`k${i}`, i]));

      const flowsYaml = `main:
  steps:
    - s1:
        assign:
          - nums: ${JSON.stringify(nums)}
          - strs: ${JSON.stringify(strs)}
          - rows: ${JSON.stringify(rows)}
          - bigObj: ${JSON.stringify(bigObj)}
        return:
          nums: e::v::nums.as_array().unwrap().len()
          strs: e::v::strs.as_array().unwrap().len()
          rows: e::v::rows.as_array().unwrap().len()
          keys: e::v::bigObj.as_object().unwrap().len()
`;
      fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'fnet.yml'),
        'name: const-rel-598\nfeatures:\n  runtime:\n    type: rust\n  cli:\n    enabled: true\n',
        'utf8'
      );
      fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');

      const gen = spawnSync(process.execPath, [FNET_CLI, 'build', '--mode', 'file'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 60_000,
      });
      expect(gen.status, gen.stdout + gen.stderr).toBe(0);
      const ws = path.join(dir, '.workspace', 'rust');
      const t0 = performance.now();
      const cargo = spawnSync('cargo', ['build', '--release', '--lib'], {
        cwd: ws,
        encoding: 'utf8',
        timeout: 180_000,
      });
      const elapsedSec = (performance.now() - t0) / 1000;
      expect(cargo.status, cargo.stderr).toBe(0);
      console.log(`[#598] 2,000-item x4 shapes cargo build --release --lib: ${elapsedSec.toFixed(2)}s`);
      expect(elapsedSec).toBeLessThan(30);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 240_000);
});
