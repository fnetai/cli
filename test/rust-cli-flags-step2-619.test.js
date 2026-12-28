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

const CARGO_TARGET = resolveTestCargoTargetDir('fnet-rust-step2-619-target-');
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

function buildRustNode(name, input, extraFeatures = {}) {
  const dir = makeTempDir(`fnet-s2-${name}-`, {
    'fnode.yml': JSON.stringify({
      name: `s2-${name}`,
      ...(input !== undefined ? { input } : {}),
      features: { runtime: { type: 'rust' }, cli: { enabled: true }, ...extraFeatures },
    }),
    'src/index.rs': 'use serde_json::Value;\npub fn default(a: Value) -> Result<Value, Box<dyn std::error::Error>> { Ok(Value::String(a.to_string())) }\n',
  });
  const res = spawnSync(process.execPath, [FNODE_CLI, 'build', '--dev'], {
    cwd: dir,
    env: { ...process.env, CARGO_TARGET_DIR: CARGO_TARGET.dir },
    encoding: 'utf8',
    timeout: 180_000,
  });
  expect(res.status, `${name}: ${res.stdout}\n${res.stderr}`).toBe(0);
  return { dir, bin: path.join(dir, '.workspace', 'rust', '.bin', `s2-${name}${EXE_EXT}`) };
}

function run(bin, args) {
  return spawnSync(bin, args, { encoding: 'utf8' });
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Rust CLI flags step 2 (#619)', () => {
  test.if(HAS_CARGO)('help=schema prints JSON even with validate_input: false, -h/-V/--help/--version win, -- stops parsing, --stdout-format requires value, and longest-match find_schema_node works', () => {
    const schema = {
      type: 'object',
      properties: {
        name: { type: 'string' },
        help: { type: 'string' },
        version: { type: 'string' },
        h: { type: 'string' },
        V: { type: 'string' },
        'a.b': { type: 'object', properties: { c: { type: 'string' } } },
      },
      required: ['name'],
    };
    const { dir, bin } = buildRustNode('help-meta', schema, { runtime: { type: 'rust', validate_input: false } });

    // --help=schema prints exact JSON schema even with validate_input: false
    const hs = run(bin, ['--help=schema']);
    expect(hs.status, hs.stderr).toBe(0);
    expect(JSON.parse(hs.stdout)).toEqual(schema);

    // -h, --help, -V, --version win over declared properties of the same name
    expect(run(bin, ['-h']).status).toBe(0);
    expect(run(bin, ['--help']).stdout).toContain('--help=schema');
    expect(run(bin, ['-V']).stdout).toContain('s2-help-meta');
    expect(run(bin, ['--version']).stdout).toContain('s2-help-meta');

    // -- stops parsing silently
    const dd = run(bin, ['--name', 'Ada', '--', '--name', 'Ignored', 'pos']);
    expect(dd.status, dd.stderr).toBe(0);
    expect(JSON.parse(dd.stdout)).toEqual({ name: 'Ada' });
    expect(dd.stderr).toBe('');

    // --stdout-format missing value fails cleanly (including before another --flag)
    const sf1 = run(bin, ['--name', 'Ada', '--stdout-format']);
    expect(sf1.status).toBe(1);
    expect(sf1.stderr).toContain('Missing value for --stdout-format');
    const sf2 = run(bin, ['--stdout-format', '--name', 'Ada']);
    expect(sf2.status).toBe(1);
    expect(sf2.stderr).toContain('Missing value for --stdout-format');

    // Generated find_schema_node uses longest match first for a.b -> c
    const cliRs = fs.readFileSync(path.join(dir, '.workspace', 'rust', 'src', 'bin', 'cli.rs'), 'utf8');
    expect(cliRs).toContain("rfind('.')");

    // Project without input: prints {} for --help=schema
    const empty = buildRustNode('help-empty', undefined);
    const emptyHs = run(empty.bin, ['--help=schema']);
    expect(emptyHs.status).toBe(0);
    expect(JSON.parse(emptyHs.stdout)).toEqual({});
  }, 240_000);
});
