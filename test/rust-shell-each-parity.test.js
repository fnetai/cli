import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const BIN_FNET = path.join(REPO_ROOT, 'bin', 'fnet');
const EXE = process.platform === 'win32' ? '.exe' : '';

function stripQuotes(text) {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
}

describe('Rust shell: each:: nesting, outer context, and StepFormError parity', () => {
  test('all 5 each:: forms, outer context, and missing strict template match @fnet/shell-flow 0.8.0', () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rs-each-')));
    const home = path.join(tmp, 'home');
    fs.mkdirSync(home, { recursive: true });
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      RUSTUP_HOME: process.env.RUSTUP_HOME || path.join(os.homedir(), '.rustup'),
      CARGO_HOME: process.env.CARGO_HOME || path.join(os.homedir(), '.cargo'),
      NO_COLOR: '1',
    };
    const flowDir = path.join(tmp, 'flow');
    fs.mkdirSync(path.join(flowDir, 'fnet'), { recursive: true });
    fs.writeFileSync(
      path.join(flowDir, 'fnet.yml'),
      'name: rs-each-parity\nfeatures:\n  runtime:\n    type: rust\n  app: false\n  cli: true\n  print_steps: false\n',
      'utf8'
    );

    const cases = [
      {
        name: 'commands',
        yaml: '    - s:\n        shell:\n          context: { xs: [1, 2] }\n          commands:\n            - each::it::xs:\n                - echo "item [{{it}}]"\n',
        code: 0,
        expected: ['item [1]', 'item [2]'],
      },
      {
        name: 'steps',
        yaml: '    - s:\n        shell:\n          context: { xs: [1, 2] }\n          commands:\n            - steps:\n                - each::it::xs:\n                    - echo "item [{{it}}]"\n',
        code: 0,
        expected: ['item [1]', 'item [2]'],
      },
      {
        name: 'parallel',
        yaml: '    - s:\n        shell:\n          context: { xs: [1, 2] }\n          commands:\n            - parallel:\n                - each::it::xs:\n                    - echo "item [{{it}}]"\n',
        code: 0,
        expected: ['item [1]', 'item [2]'],
        sort: true,
      },
      {
        name: 'nested',
        yaml: '    - s:\n        shell:\n          context: { xs: [1, 2] }\n          commands:\n            - each::o::xs:\n                - each::it::xs:\n                    - echo "[{{o}}{{it}}]"\n',
        code: 0,
        expected: ['[11]', '[12]', '[21]', '[22]'],
      },
      {
        name: 'strict',
        yaml: '    - s:\n        shell:\n          context: { xs: [1, 2] }\n          commands:\n            - each::it::xs:\n                - echo "{{it!}}"\n',
        code: 0,
        expected: ['1', '2'],
      },
      {
        name: 'outer-context',
        yaml: '    - s:\n        shell:\n          context: { xs: [1, 2] }\n          commands:\n            - context: { prefix: PRE }\n              steps:\n                - each::it::xs:\n                    - echo "{{prefix}}-{{it}}"\n',
        code: 0,
        expected: ['PRE-1', 'PRE-2'],
      },
      {
        name: 'missing-strict',
        yaml: '    - s:\n        shell:\n          context: { a: 1 }\n          commands:\n            - echo "{{missing!}}"\n          onError: stop\n',
        code: 1,
        stderrContains: 'Required template variable not found: missing',
      },
      {
        name: 'use-script-spaced-temp',
        yaml: '    - s:\n        shell:\n          commands:\n            - steps:\n                - echo RUST_SPACED_TMP_OK\n              useScript: true\n          onError: stop\n',
        code: 0,
        expected: ['RUST_SPACED_TMP_OK'],
        spacedTemp: true,
      },
      {
        name: 'use-script-capture-exact',
        yaml: '    - s:\n        shell:\n          commands:\n            - steps:\n                - echo CAPTURED_ONLY\n              useScript: true\n              captureName: cap\n          onError: stop\n        result: res\n    - done:\n        return: v::res.cap.stdout\n',
        code: 0,
        args: ['--stdout-format', 'json'],
        exactJsonTrimmed: 'CAPTURED_ONLY',
        spacedTemp: true,
      },
    ];

    try {
      const binPath = path.join(flowDir, '.workspace', 'rust', '.bin', `rs-each-parity${EXE}`);
      const spacedTmp = path.join(tmp, 'temp with space');
      fs.mkdirSync(spacedTmp, { recursive: true });
      for (const c of cases) {
        fs.writeFileSync(path.join(flowDir, 'fnet', 'flows.yaml'), `main:\n  steps:\n${c.yaml}`, 'utf8');
        const b = spawnSync(process.execPath, [BIN_FNET, 'build', '--dev'], { cwd: flowDir, env, encoding: 'utf8', timeout: 180_000 });
        expect(b.status, `${c.name} build: ${b.stderr || b.stdout}`).toBe(0);
        const runEnv = c.spacedTemp ? { ...env, TEMP: spacedTmp, TMP: spacedTmp, TMPDIR: spacedTmp } : env;
        const r = spawnSync(binPath, c.args || [], { cwd: flowDir, env: runEnv, encoding: 'utf8', timeout: 30_000 });
        expect(r.status, `${c.name} run: stdout=${r.stdout} stderr=${r.stderr}`).toBe(c.code);
        if (c.exactJsonTrimmed !== undefined) {
          expect(JSON.parse(r.stdout).replace(/\r\n/g, '\n').trim(), c.name).toBe(c.exactJsonTrimmed);
        }
        if (c.expected) {
          const got = stripQuotes(r.stdout);
          expect(c.sort ? [...got].sort() : got, c.name).toEqual(c.sort ? [...c.expected].sort() : c.expected);
        }
        if (c.stderrContains) {
          expect(r.stderr, c.name).toContain(c.stderrContains);
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 180_000);

  test('warns at build time on unknown/mistyped when: guards without leaking values', () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rs-when-warn-')));
    const home = path.join(tmp, 'home');
    fs.mkdirSync(home, { recursive: true });
    const env = { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: '1' };
    const flowDir = path.join(tmp, 'flow');
    fs.mkdirSync(path.join(flowDir, 'fnet'), { recursive: true });
    fs.writeFileSync(
      path.join(flowDir, 'fnet.yml'),
      'name: rs-when-warn\nfeatures:\n  runtime:\n    type: rust\n  app: false\n  cli: true\n',
      'utf8'
    );
    const cases = [
      { yaml: 'when: { equals: ["SECRET_VAL", "2"] }', match: 'when: does not know "equals"' },
      { yaml: 'when: { exist: "/nope-secret-path" }', match: 'when: does not know "exist"' },
      { yaml: 'when: [{ equal: ["1", "2"] }]', match: 'when: does not take a list' },
      { yaml: 'when: { equal: ["1", "1"], exits: "/nope-secret-path" }', match: 'multiple keys' },
      { yaml: 'when: { not: { equal: ["1", "1"] } }', match: '"not" does not take an object or list' },
    ];
    try {
      for (const c of cases) {
        fs.writeFileSync(
          path.join(flowDir, 'fnet', 'flows.yaml'),
          `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - ${c.yaml}\n              command: echo RAN\n`,
          'utf8'
        );
        const r = spawnSync(process.execPath, [BIN_FNET, 'build', '--mode', 'file'], {
          cwd: flowDir,
          env,
          encoding: 'utf8',
          timeout: 60_000,
        });
        expect(r.status, r.stderr + r.stdout).toBe(0);
        const combined = r.stdout + r.stderr;
        expect(combined, c.yaml).toContain(c.match);
        expect(combined).toContain('Known: equal, not, contains, gt, gte, lt, lte, exists.');
        expect(combined).not.toContain('SECRET_VAL');
        expect(combined).not.toContain('/nope-secret-path');
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);
});
