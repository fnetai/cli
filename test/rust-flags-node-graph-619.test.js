import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const EXE_EXT = process.platform === 'win32' ? '.exe' : '';
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;

const CARGO_TARGET = resolveTestCargoTargetDir('fnet-rust-graph619-target-');
const TMP_DIRS = CARGO_TARGET.owned ? [CARGO_TARGET.dir] : [];

function makeTempDir(prefix, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_DIRS.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

function runFnode(cwd, args) {
  return spawnSync(process.execPath, [FNODE_CLI, ...args], {
    cwd,
    env: { ...process.env, CARGO_TARGET_DIR: CARGO_TARGET.dir },
    encoding: 'utf8',
    timeout: 180_000,
  });
}

function buildPair(name, input) {
  const pair = {};
  for (const rt of ['bun', 'rust']) {
    const files = {
      'fnode.yml': JSON.stringify({
        name: `ng-${name}-${rt}`,
        input,
        features: { runtime: { type: rt }, cli: { enabled: true }, ...(rt === 'bun' ? { app: false } : {}) },
      }),
    };
    if (rt === 'bun') {
      files['src/index.js'] = 'export default async (a) => JSON.stringify(a);\n';
    } else {
      files['src/index.rs'] = 'use serde_json::Value;\npub fn default(a: Value) -> Result<Value, Box<dyn std::error::Error>> { Ok(Value::String(a.to_string())) }\n';
    }
    const dir = makeTempDir(`fnet-ng-${name}-${rt}-`, files);
    const build = runFnode(dir, ['build', '--dev']);
    expect(build.status, `${name}/${rt}: ${build.stdout}\n${build.stderr}`).toBe(0);
    if (rt === 'rust') {
      expect(build.stderr).not.toContain('dead_code');
      expect(build.stderr).not.toContain('never constructed');
    }
    pair[rt] = rt === 'bun'
      ? [process.execPath, path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js')]
      : [path.join(dir, '.workspace', 'rust', '.bin', `ng-${name}-rust${EXE_EXT}`)];
  }
  return pair;
}

function runBin(cmd, args) {
  return spawnSync(cmd[0], [...cmd.slice(1), ...args], { encoding: 'utf8' });
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Layered node-graph flag parsing & help on Bun and Rust (#619)', () => {
  test.if(HAS_CARGO)('covers faults 1a, 1b, 1c, 2 (cycles), 4 (root $ref json), and 5 (default behind $ref)', () => {
    // 1a: properties beside $ref (Bun still uses @fnet/args parserOptions until step 3, so --a.q 5 is Rust-only for now)
    const beside = buildPair('beside', {
      type: 'object',
      properties: { a: { $ref: '#/$defs/x', properties: { q: { type: 'string' } } } },
      $defs: { x: { type: 'object', properties: { p: { type: 'integer' } } } },
    });
    for (const rt of ['bun', 'rust']) {
      const rp = runBin(beside[rt], ['--a.p', '5']);
      expect(rp.status, `${rt} --a.p: ${rp.stderr}`).toBe(0);
      expect(JSON.parse(rp.stdout)).toEqual({ a: { p: 5 } });
    }
    const rqRust = runBin(beside.rust, ['--a.q', '5']);
    expect(rqRust.status, rqRust.stderr).toBe(0);
    expect(JSON.parse(rqRust.stdout)).toEqual({ a: { q: '5' } });
    const rqBun = runBin(beside.bun, ['--a.q', '5']);
    expect(rqBun.status).toBe(1);
    expect(rqBun.stderr).toContain('must be string');

    // 1b + 5: $ref through def with minimum and default behind $ref
    const bound = buildPair('bound', {
      type: 'object',
      properties: { a: { $ref: '#/$defs/x', description: 'A' } },
      $defs: { x: { $ref: '#/$defs/y', minimum: 1, default: 7 }, y: { type: 'integer' } },
    });
    for (const rt of ['bun', 'rust']) {
      const r3 = runBin(bound[rt], ['--a', '3']);
      expect(r3.status, `${rt} --a 3: ${r3.stderr}`).toBe(0);
      expect(JSON.parse(r3.stdout)).toEqual({ a: 3 });

      const r0 = runBin(bound[rt], ['--a', '0']);
      expect(r0.status, `${rt} --a 0`).toBe(1);

      const re = runBin(bound[rt], []);
      expect(re.status, `${rt} empty: ${re.stderr}`).toBe(0);
      expect(JSON.parse(re.stdout)).toEqual({});
    }
    const boundHelp = runBin(bound.rust, ['--help']);
    expect(boundHelp.status).toBe(0);
    expect(boundHelp.stdout).toMatch(/--a <integer>\s+A/);
    expect(boundHelp.stdout).not.toContain('[default: 7]');

    // 1c: root $ref beside properties (Bun still uses @fnet/args parserOptions until step 3, so --z 5 is Rust-only for now)
    const rootRefProps = buildPair('rootprops', {
      $ref: '#/$defs/r',
      properties: { z: { type: 'string' } },
      $defs: { r: { type: 'object', properties: { b: { type: 'integer' } } } },
    });
    const rRootRust = runBin(rootRefProps.rust, ['--b', '1', '--z', '5']);
    expect(rRootRust.status, rRootRust.stderr).toBe(0);
    expect(JSON.parse(rRootRust.stdout)).toEqual({ b: 1, z: '5' });
    const rRootBun = runBin(rootRefProps.bun, ['--b', '1', '--z', '5']);
    expect(rRootBun.status).toBe(1);
    expect(rRootBun.stderr).toContain('must be string');
    const rootRefHelp = runBin(rootRefProps.rust, ['--help']);
    expect(rootRefHelp.stdout).toContain('--z <string>');
    expect(rootRefHelp.stdout).toContain('--b <integer>');

    // 2: typed flags below a cycle (--t.next.name 5, --t.next.next.name 5)
    const cyc = buildPair('cyc', {
      type: 'object',
      properties: { t: { $ref: '#/$defs/t' } },
      $defs: {
        t: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            n: { type: 'integer' },
            next: { $ref: '#/$defs/t' },
          },
        },
      },
    });
    for (const rt of ['bun', 'rust']) {
      const r1 = runBin(cyc[rt], ['--t.next.name', '5']);
      expect(r1.status, `${rt} --t.next.name: ${r1.stderr}`).toBe(0);
      expect(JSON.parse(r1.stdout)).toEqual({ t: { next: { name: '5' } } });

      const r2 = runBin(cyc[rt], ['--t.next.next.name', '5']);
      expect(r2.status, `${rt} --t.next.next.name: ${r2.stderr}`).toBe(0);
      expect(JSON.parse(r2.stdout)).toEqual({ t: { next: { next: { name: '5' } } } });
    }

    // 4: root $ref declaring json property disables global --json flag on both runtimes
    const jsonRoot = buildPair('jsonroot', {
      $ref: '#/$defs/r',
      $defs: { r: { type: 'object', properties: { json: { type: 'boolean' }, b: { type: 'integer' } } } },
    });
    for (const rt of ['bun', 'rust']) {
      const rj = runBin(jsonRoot[rt], ['--json']);
      expect(rj.status, `${rt} --json: ${rj.stderr}`).toBe(0);
      expect(JSON.parse(rj.stdout)).toEqual({ json: true });

      const rjb = runBin(jsonRoot[rt], ['--json', 'true', '--b', '1']);
      expect(rjb.status, `${rt} --json true --b 1: ${rjb.stderr}`).toBe(0);
      expect(JSON.parse(rjb.stdout)).toEqual({ json: true, b: 1 });
    }
    const jsonHelp = runBin(jsonRoot.rust, ['--help']);
    expect(jsonHelp.stdout).not.toContain('--json <json>');

    // 5: pure $ref def with default behind $ref
    const puredef = buildPair('puredef', {
      type: 'object',
      properties: { a: { $ref: '#/$defs/x' } },
      $defs: { x: { type: 'integer', default: 7 } },
    });
    for (const rt of ['bun', 'rust']) {
      const r = runBin(puredef[rt], []);
      expect(r.status, `${rt}: ${r.stderr}`).toBe(0);
      expect(JSON.parse(r.stdout)).toEqual({});
    }
    expect(runBin(puredef.rust, ['--help']).stdout).not.toContain('[default: 7]');
  }, 240_000);

  test.if(HAS_CARGO)('Rust builds with zero dead_code warnings on empty/propertyless schemas and escapes control chars in prop names', () => {
    for (const [label, input] of [
      ['empty', undefined],
      ['noprops', { type: 'object' }],
      ['ctrl', { type: 'object', properties: { 'a\u0007b\b': { type: 'string' }, 'dot.ted': { type: 'string' } } }],
    ]) {
      const files = {
        'fnode.yml': JSON.stringify({
          name: `ng-edge-${label}`,
          ...(input !== undefined ? { input } : {}),
          features: { runtime: { type: 'rust' }, cli: { enabled: true } },
        }),
        'src/index.rs': 'use serde_json::Value;\npub fn default(a: Value) -> Result<Value, Box<dyn std::error::Error>> { Ok(Value::String(a.to_string())) }\n',
      };
      const dir = makeTempDir(`fnet-ng-${label}-`, files);
      const build = runFnode(dir, ['build', '--dev']);
      expect(build.status, `${label}: ${build.stdout}\n${build.stderr}`).toBe(0);
      expect(build.stderr).not.toContain('dead_code');
      expect(build.stderr).not.toContain('never constructed');
      if (label === 'ctrl') {
        const cliRs = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'src', 'bin', 'cli.rs'), 'utf8');
        expect(cliRs).toContain('\\u{7}');
        expect(cliRs).toContain('\\u{8}');
        expect(cliRs).not.toContain('\\b');
        expect(cliRs).not.toContain('\\u0007');
      }
    }
  }, 240_000);
});
