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

    // Depth > 120 falls back to code form instead of hitting serde_json's 128 recursion limit.
    let deep = 1;
    for (let i = 0; i < 130; i++) deep = [deep];
    const deepCode = emitRustExpr(deep);
    expect(deepCode).not.toContain('LazyLock');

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
    println!("{}", serde_json::json!({ "bits": bits, "keys": keys, "arrOk": arr_ok, "unsafeIsFloat": unsafe_is_float }));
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
          nums: e::v::nums.len()
          strs: e::v::strs.len()
          rows: e::v::rows.len()
          keys: e::v::bigObj.keys().len()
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
