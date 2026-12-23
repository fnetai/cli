import { describe, test, expect, afterAll } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(REPO_ROOT, 'src', 'fnet-cli', 'index.js');
const SHARED_TARGET_DIR = path.join(os.tmpdir(), 'fnet-rust-shell-list-target');

describe('Bun–Rust twin: shell: plain YAML list (#351)', () => {
  const tmpDirs = [];

  function makeTempDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  }

  afterAll(() => {
    for (const dir of tmpDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });

  function buildRustFlow(name, flowsYaml) {
    const dir = makeTempDir(`fnet-351-rs-${name}-`);
    fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'fnet.yml'),
      `name: ${name}\nfeatures:\n  app: false\n  print_steps: false\n  s::runtime.type: rust\n`,
      'utf8'
    );
    fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');

    const gen = spawnSync(process.execPath, [FNET_CLI, 'build', '--mode', 'file'], {
      cwd: dir,
      encoding: 'utf8',
    });
    if (gen.status !== 0) {
      throw new Error(`rust fnet build failed (${gen.status}):\n${gen.stdout}\n${gen.stderr}`);
    }

    const wsDir = path.join(dir, '.workspace', 'rust');
    const cargo = spawnSync('cargo', ['build', '--bin', name], {
      cwd: wsDir,
      encoding: 'utf8',
      env: { ...process.env, CARGO_TARGET_DIR: SHARED_TARGET_DIR },
    });
    if (cargo.status !== 0) {
      throw new Error(`cargo build failed (${cargo.status}):\n${cargo.stdout}\n${cargo.stderr}`);
    }
    const ext = process.platform === 'win32' ? '.exe' : '';
    return { dir, binPath: path.join(SHARED_TARGET_DIR, 'debug', `${name}${ext}`) };
  }

  function buildBunFlow(name, flowsYaml) {
    const dir = makeTempDir(`fnet-351-bun-${name}-`);
    fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'fnet.yml'),
      `name: ${name}\nfeatures:\n  app: false\n  print_steps: false\n  s::runtime.type: bun\n`,
      'utf8'
    );
    fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');

    const gen = spawnSync(process.execPath, [FNET_CLI, 'build'], {
      cwd: dir,
      encoding: 'utf8',
    });
    if (gen.status !== 0) {
      throw new Error(`bun fnet build failed (${gen.status}):\n${gen.stdout}\n${gen.stderr}`);
    }
    return { dir, entry: path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js') };
  }

  test('Bun and Rust produce identical JSON for bare shell: list, merged args:, and empty shell: []', () => {
    const workDir = makeTempDir('fnet-351-twin-work-');
    const echoScript = path.join(workDir, 'echo-val.js');
    fs.writeFileSync(
      echoScript,
      `process.stdout.write((process.env.FNET_351_ENV || '') + ':' + (process.argv[2] || ''));\n`,
      'utf8'
    );
    const bunExe = JSON.stringify(process.execPath).replace(/"/g, '\\"');
    const scriptArg = JSON.stringify(echoScript).replace(/"/g, '\\"');

    const flowsYaml = `main:
  steps:
    - plain_list:
        shell:
          - "capture::a::${bunExe} ${scriptArg} one"
          - "capture::b::${bunExe} ${scriptArg} two"
        result: r_list
    - list_with_args:
        shell:
          - capture::c: "${bunExe} ${scriptArg} three"
        args:
          env:
            FNET_351_ENV: ok
        result: r_args
    - empty_list:
        shell: []
        result: r_empty
    - finish:
        return:
          r_list: v::r_list
          r_args: v::r_args
          r_empty: v::r_empty
`;

    const { binPath } = buildRustFlow('rs-shell-list', flowsYaml);
    const { entry } = buildBunFlow('bun-shell-list', flowsYaml);

    const rs = spawnSync(binPath, ['--stdout-format', 'json'], { encoding: 'utf8' });
    const bn = spawnSync(process.execPath, [entry, '--stdout-format', 'json'], { encoding: 'utf8' });

    if (rs.status !== 0) throw new Error(`rust failed (${rs.status}): ${rs.stderr}`);
    if (bn.status !== 0) throw new Error(`bun failed (${bn.status}): ${bn.stderr}`);

    const rsJson = JSON.parse(rs.stdout.trim());
    const bnJson = JSON.parse(bn.stdout.trim());
    expect(rsJson).toEqual(bnJson);
    expect(rsJson.r_list.a.items[0].stdout).toBe(':one');
    expect(rsJson.r_list.b.items[0].stdout).toBe(':two');
    expect(rsJson.r_args.c.items[0].stdout).toBe('ok:three');
    expect(rsJson.r_empty).toEqual({ exitCode: 0 });
  }, 180_000);
});
