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

const CARGO_TARGET = resolveTestCargoTargetDir('fnet-rust-jsonmerge-target-');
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

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Rust --json deep-merge and non-object drop warning (fnetai/cli#253)', () => {
  test.if(HAS_CARGO)('deep-merges dotted and whole-object CLI flags over --json, replaces arrays, preserves lone non-object, and warns once on drop', () => {
    const dir = makeTempDir('fnet-rust-deepmerge-', {
      'fnode.yml': 'name: merge-demo\nfeatures:\n  s::runtime.type: rust\n',
      'src/index.rs': `use serde_json::Value;
pub fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    Ok(input)
}
`,
    });

    expect(runFnode(dir, ['build', '--dev']).status).toBe(0);
    const binPath = path.join(dir, '.workspace', 'rust', '.bin', `merge-demo${EXE_EXT}`);

    // 1. Dotted nested flags deep-merge into nested objects from --json; arrays are replaced
    const dotted = spawnSync(
      binPath,
      ['--json', '{"opts":{"a":1,"b":{"x":1,"y":2}},"tags":["a","b"]}', '--opts.b.x', '9', '--tags', 'c', '--stdout-format', 'json'],
      { encoding: 'utf8' }
    );
    expect(dotted.status).toBe(0);
    expect(JSON.parse(dotted.stdout)).toEqual({ opts: { a: 1, b: { x: 9, y: 2 } }, tags: 'c' });

    // 2. Whole-object flag (--opts '{"a":5}') also deep-merges into --json nested object
    const wholeObj = spawnSync(
      binPath,
      ['--json', '{"opts":{"a":1,"b":2}}', '--opts', '{"a":5}', '--stdout-format', 'json'],
      { encoding: 'utf8' }
    );
    expect(wholeObj.status).toBe(0);
    expect(JSON.parse(wholeObj.stdout)).toEqual({ opts: { a: 5, b: 2 } });

    // 3. Lone non-object --json passes through unchanged with zero warnings
    const loneArr = spawnSync(binPath, ['--json', '[1,2,3]', '--stdout-format', 'json'], { encoding: 'utf8' });
    expect(loneArr.status).toBe(0);
    expect(JSON.parse(loneArr.stdout)).toEqual([1, 2, 3]);
    expect(loneArr.stderr).toBe('');

    // 4. Non-object --json combined with CLI flags (including untyped numeric coercion) logs stderr warning ONCE
    const dropped = spawnSync(binPath, ['--json', '[1,2,3]', '--name', 'Ada', '--count', '5', '--stdout-format', 'json'], { encoding: 'utf8' });
    expect(dropped.status).toBe(0);
    expect(JSON.parse(dropped.stdout)).toEqual({ name: 'Ada', count: 5 });
    const warnMatches = dropped.stderr.match(/Warning: non-object --json value ignored/g) || [];
    expect(warnMatches.length).toBe(1);

    // 5. Pipeline mode does not emit a spurious non-object --json warning
    const pipeNoWarn = spawnSync(binPath, ['--cli-mode', 'pipeline', '--pipeline-mode', 'full', '--json', '[1,2,3]'], {
      input: '{"ok":true}',
      encoding: 'utf8',
    });
    expect(pipeNoWarn.status).toBe(0);
    expect(pipeNoWarn.stderr).not.toContain('Warning: non-object --json');
  }, 180_000);
});
