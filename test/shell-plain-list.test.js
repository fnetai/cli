import { describe, test, expect, afterAll } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(REPO_ROOT, 'src', 'fnet-cli', 'index.js');
const REPO_NODE_MODULES = path.join(REPO_ROOT, 'node_modules');

describe('shell: plain YAML list lowers to commands: (#351)', () => {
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

  function buildFileProject(name, flowsYaml, runtime = 'bun', extraBuildArgs = []) {
    const dir = makeTempDir(`fnet-351-${name}-`);
    fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'fnet.yml'),
      `name: ${name}\nfeatures:\n  app: false\n  print_steps: false\n  s::runtime.type: ${runtime}\n`,
      'utf8'
    );
    fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
    const res = spawnSync(process.execPath, [FNET_CLI, 'build', '--mode', 'file', ...extraBuildArgs], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 30_000,
    });
    return { dir, res };
  }

  function runBuiltBunFlow(dir) {
    const wsDir = path.join(dir, '.workspace', 'bun');
    const wsNm = path.join(wsDir, 'node_modules');
    if (!fs.existsSync(wsNm)) {
      fs.symlinkSync(REPO_NODE_MODULES, wsNm, 'junction');
    }
    const res = spawnSync(
      process.execPath,
      [
        '-e',
        "const { default: Engine } = await import('./src/default/index.js'); const out = await new Engine().run(); process.stdout.write(JSON.stringify(out));",
      ],
      {
        cwd: wsDir,
        encoding: 'utf8',
        timeout: 30_000,
      }
    );
    if (res.status !== 0) {
      throw new Error(`runBuiltBunFlow failed (${res.status}):\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
    }
    return res;
  }

  test('Bun executes every command in a bare shell: list sequentially and captures outputs', () => {
    const workDir = makeTempDir('fnet-351-work-');
    const logFile = path.join(workDir, 'order.log');
    const appendScript = path.join(workDir, 'append.js');
    fs.writeFileSync(
      appendScript,
      `const fs = require('node:fs'); fs.appendFileSync(${JSON.stringify(logFile)}, process.argv[2] + '\\n'); process.stdout.write(process.argv[2]);\n`,
      'utf8'
    );
    const bunExe = JSON.stringify(process.execPath);
    const scriptArg = JSON.stringify(appendScript);

    const flowsYaml = `main:
  steps:
    - run_list:
        shell:
          - "capture::first::${bunExe.replace(/"/g, '\\"')} ${scriptArg.replace(/"/g, '\\"')} alpha"
          - "capture::second::${bunExe.replace(/"/g, '\\"')} ${scriptArg.replace(/"/g, '\\"')} beta"
        result: out
    - done:
        return: v::out
`;
    const { dir, res } = buildFileProject('bun-list', flowsYaml, 'bun', ['--emit-ir']);
    expect(res.status).toBe(0);

    const ir = JSON.parse(fs.readFileSync(path.join(dir, '.workspace', 'bun', 'flow.ir.json'), 'utf8'));
    expect(ir.nodes['/main/run_list'].payload.shorthand).toBe('shell');
    expect(Array.isArray(ir.nodes['/main/run_list'].payload.args.commands)).toBe(true);
    expect(ir.nodes['/main/run_list'].payload.args.commands).toHaveLength(2);

    const run = runBuiltBunFlow(dir);
    expect(run.status).toBe(0);
    const json = JSON.parse(run.stdout.trim());
    expect(json.exitCode).toBe(0);
    expect(json.first.items[0].stdout).toBe('alpha');
    expect(json.second.items[0].stdout).toBe('beta');
    expect(json.$.first.items[0].stdout).toBe('alpha');
    expect(json.$.second.items[0].stdout).toBe('beta');
    expect(fs.readFileSync(logFile, 'utf8')).toBe('alpha\nbeta\n');
  }, 60_000);

  test('Bun merges sibling args: (env, onError) with a bare shell: list and handles empty shell: []', () => {
    const workDir = makeTempDir('fnet-351-merge-');
    const envScript = path.join(workDir, 'env.js');
    fs.writeFileSync(envScript, `process.stdout.write(process.env.FNET_351_VAL || '');\n`, 'utf8');
    const bunExe = JSON.stringify(process.execPath);
    const scriptArg = JSON.stringify(envScript);

    const flowsYaml = `main:
  steps:
    - with_args:
        shell:
          - capture::env_out: "${bunExe.replace(/"/g, '\\"')} ${scriptArg.replace(/"/g, '\\"')}"
          - "capture::second::echo ok"
        args:
          env:
            FNET_351_VAL: merged-42
        result: merged
    - empty_list:
        shell: []
        result: empty
    - done:
        return:
          merged: v::merged
          empty: v::empty
`;
    const { dir, res } = buildFileProject('bun-merge', flowsYaml, 'bun');
    expect(res.status).toBe(0);

    const run = runBuiltBunFlow(dir);
    expect(run.status).toBe(0);
    const json = JSON.parse(run.stdout.trim());
    expect(json.merged.exitCode).toBe(0);
    expect(json.merged.env_out.items[0].stdout).toBe('merged-42');
    expect(json.merged.second.items[0].stdout.trim()).toBe('ok');
    expect(json.empty).toEqual({ exitCode: 0 });
  }, 60_000);

  test('other npm-block shorthands (e.g. prompt:) preserve positional array args unchanged', () => {
    const flowsYaml = `main:
  steps:
    - ask:
        prompt:
          - - { name: guest, message: Your name? }
            - { name: note, message: Note? }
        result: party
    - done:
        return: v::party
`;
    const { dir, res } = buildFileProject('prompt-array', flowsYaml, 'bun', ['--emit-ir']);
    expect(res.status).toBe(0);
    const ir = JSON.parse(fs.readFileSync(path.join(dir, '.workspace', 'bun', 'flow.ir.json'), 'utf8'));
    expect(ir.nodes['/main/ask'].payload.lib.name).toBe('npm:@fnet/prompt');
    expect(Array.isArray(ir.nodes['/main/ask'].payload.args)).toBe(true);
    expect(ir.nodes['/main/ask'].payload.args).toHaveLength(1);
    expect(Array.isArray(ir.nodes['/main/ask'].payload.args[0])).toBe(true);
  }, 60_000);

  test('Rust lowers bare shell: list to commands: and still refuses unsupported forms inside it', () => {
    const okYaml = `main:
  steps:
    - s:
        shell:
          - "capture::a::echo alpha"
          - "capture::b::echo beta"
        result: out
    - done:
        return: v::out
`;
    const { dir, res } = buildFileProject('rust-list-ok', okYaml, 'rust', ['--emit-ir']);
    expect(res.status).toBe(0);
    const ir = JSON.parse(fs.readFileSync(path.join(dir, '.workspace', 'rust', 'flow.ir.json'), 'utf8'));
    expect(Array.isArray(ir.nodes['/main/s'].payload.args.commands)).toBe(true);
    expect(ir.nodes['/main/s'].payload.args.commands).toEqual([
      'capture::a::echo alpha',
      'capture::b::echo beta',
    ]);

    const badYaml = `main:
  steps:
    - s:
        shell:
          - filemap:
              target: out
`;
    const { res: badRes } = buildFileProject('rust-list-bad', badYaml, 'rust');
    expect(badRes.status).not.toBe(0);
    expect(`${badRes.stderr}\n${badRes.stdout}`).toContain('filemap:');
  }, 60_000);
});
