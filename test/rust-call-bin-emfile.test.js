// Rust counterpart tests for fnetai/cli#567: verify format_spawn_io_error maps EAGAIN/ENOMEM/ENFILE/EMFILE
// and that real lowered ulimit -Hn reports PipelineError / BinaryCallError with code "EMFILE".
import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const FBIN_CLI = path.join(ROOT, 'src', 'fbin-cli', 'index.js');
const IS_WIN = process.platform === 'win32';
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;

const cargoTarget = resolveTestCargoTargetDir('fnet-567-rust-target-');
const tmpDirs = cargoTarget.owned ? [cargoTarget.dir] : [];

function makeTmp(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe('Rust pipeline: and call: bin: EMFILE errno mapping (fnetai/cli#567)', () => {
  test('env-and-stdio.rs.njk maps EAGAIN (Linux 11 / BSD+macOS 35), ENOMEM (12), ENFILE (23), EMFILE (24)', () => {
    const src = fs.readFileSync(
      path.join(ROOT, 'template', 'fnet', 'rust', 'src', 'call_bin', 'env-and-stdio.rs.njk'),
      'utf8'
    );
    expect(src).toContain('11 => "EAGAIN"');
    expect(src).toContain('35 => "EAGAIN"');
    expect(src).toContain('12 => "ENOMEM"');
    expect(src).toContain('23 => "ENFILE"');
    expect(src).toContain('24 => "EMFILE"');
  });

  test.skipIf(IS_WIN || !HAS_CARGO)('real ulimit -Hn: Rust pipeline: and call: bin: report EMFILE with matching error names', () => {
    const dir = makeTmp('fnet-567-rust-');
    const fakeHome = path.join(dir, 'home');
    const helper = path.join(dir, 'slow-callee.sh');
    fs.writeFileSync(helper, '#!/bin/sh\nsleep 1\nprintf \'{"ok":true}\\n\'\n', { mode: 0o755 });
    const inst = spawnSync(process.execPath, [FBIN_CLI, 'install', '--source', helper, '--name', 'rsemfilecallee', '--force', '--yes'], {
      env: { ...process.env, HOME: fakeHome },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(inst.status, inst.stderr).toBe(0);
    const metaPath = path.join(fakeHome, '.fnet', 'metadata', 'binaries.json');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (meta.binaries?.rsemfilecallee) meta.binaries.rsemfilecallee.protocols = ['call/1'];
    else if (meta.rsemfilecallee) meta.rsemfilecallee.protocols = ['call/1'];
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));

    // Pipeline flow
    const pipeProj = path.join(dir, 'pipe-proj');
    fs.mkdirSync(path.join(pipeProj, 'fnet'), { recursive: true });
    fs.writeFileSync(path.join(pipeProj, 'fnet.yml'), 'name: emfile-pipe-rs\nfeatures:\n  runtime:\n    type: rust\n  cli:\n    enabled: true\n');
    const pipeBranches = Array.from({ length: 40 }, (_, i) => [
      `              - p${i}:`,
      '                  pipeline: /bin/sh',
      '                  args: ["-c", "sleep 1; echo {}"]',
      '                  result: r',
    ].join('\n')).join('\n');
    fs.writeFileSync(
      path.join(pipeProj, 'fnet', 'flows.yaml'),
      [
        'main:',
        '  steps:',
        '    - run:',
        '        try:',
        '          parallel:',
        pipeBranches,
        '        except:',
        '          return:',
        '            name: e::error["name"].clone()',
        '            code: e::error["code"].clone()',
        '            message: e::error["message"].clone()',
        '',
      ].join('\n')
    );

    const env = { ...process.env, CARGO_TARGET_DIR: cargoTarget.dir, RUSTFLAGS: '-D warnings' };
    const pb = spawnSync(process.execPath, [FNET_CLI, 'build', '--dev'], { cwd: pipeProj, env, encoding: 'utf8', timeout: 240_000 });
    expect(pb.status, pb.stderr).toBe(0);
    const pipeBin = path.join(pipeProj, '.workspace', 'rust', '.bin', 'emfile-pipe-rs');
    const pr = spawnSync(
      'sh',
      ['-c', 'ulimit -Sn 64; ulimit -Hn 64; exec "$0" --stdout-format json', pipeBin],
      { cwd: pipeProj, encoding: 'utf8', timeout: 30_000 }
    );
    expect(pr.status, pr.stderr || pr.stdout).toBe(0);
    const pipeErr = JSON.parse(pr.stdout);
    expect(pipeErr.name, pr.stdout).toBe('PipelineError');
    expect(pipeErr.code, pr.stdout).toBe('EMFILE');

    // call: bin: flow
    const binProj = path.join(dir, 'bin-proj');
    fs.mkdirSync(path.join(binProj, 'fnet'), { recursive: true });
    fs.writeFileSync(path.join(binProj, 'fnet.yml'), 'name: emfile-bin-rs\nfeatures:\n  runtime:\n    type: rust\n  cli:\n    enabled: true\n');
    const binBranches = Array.from({ length: 40 }, (_, i) => [
      `              - c${i}:`,
      '                  call: bin:rsemfilecallee',
      '                  result: r',
    ].join('\n')).join('\n');
    fs.writeFileSync(
      path.join(binProj, 'fnet', 'flows.yaml'),
      [
        'main:',
        '  steps:',
        '    - run:',
        '        try:',
        '          parallel:',
        binBranches,
        '        except:',
        '          return:',
        '            name: e::error["name"].clone()',
        '            code: e::error["code"].clone()',
        '            message: e::error["message"].clone()',
        '',
      ].join('\n')
    );

    const bb = spawnSync(process.execPath, [FNET_CLI, 'build', '--dev'], { cwd: binProj, env, encoding: 'utf8', timeout: 240_000 });
    expect(bb.status, bb.stderr).toBe(0);
    const binBin = path.join(binProj, '.workspace', 'rust', '.bin', 'emfile-bin-rs');
    const br = spawnSync(
      'sh',
      ['-c', 'ulimit -Sn 64; ulimit -Hn 64; exec "$0" --stdout-format json', binBin],
      { cwd: binProj, env: { ...process.env, HOME: fakeHome }, encoding: 'utf8', timeout: 30_000 }
    );
    expect(br.status, br.stderr || br.stdout).toBe(0);
    const binErr = JSON.parse(br.stdout);
    expect(binErr.name, br.stdout).toBe('BinaryCallError');
    expect(binErr.code, br.stdout).toBe('EMFILE');
  }, 240_000);
});
