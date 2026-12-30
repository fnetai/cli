import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FNET_CLI = path.resolve(import.meta.dir, '..', 'dist', 'fnet', 'index.js');

function buildProject(runtime, flowYaml) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `fnet-except-warn-${runtime}-`));
  try {
    fs.writeFileSync(
      path.join(dir, 'fnet.yml'),
      `name: ex-warn-${runtime}\nfeatures:\n  runtime:\n    type: ${runtime}\n  app: false\n  cli: false\n`,
      'utf8'
    );
    fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowYaml, 'utf8');
    const res = Bun.spawnSync([process.execPath, FNET_CLI, 'build', '--mode', 'file'], {
      cwd: dir,
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, NO_COLOR: '1' },
    });
    return {
      status: res.exitCode,
      stdout: res.stdout.toString('utf8'),
      stderr: res.stderr.toString('utf8'),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('except: without try: warning (#639)', () => {
  const strayFlow = `main:
  steps:
    - s_assign:
        assign:
          - a: 1
        except:
          assign:
            - e1: 1
    - s_steps:
        steps:
          - inner:
              assign:
                - b: 2
        except:
          assign:
            - e2: 2
    - s_par:
        parallel:
          - p1:
              assign:
                - c: 3
        except:
          assign:
            - e3: 3
    - s_try_assign:
        assign:
          - d: 4
        try:
          assign:
            - d2: 5
    - s_try_steps:
        steps:
          - inner2:
              assign:
                - e: 6
        try:
          assign:
            - e2: 7
    - s_try_par:
        parallel:
          - p2:
              assign:
                - f: 8
        try:
          assign:
            - f2: 9
    - done:
        return: ok
`;

  const validFlow = `main:
  steps:
    - ok_try:
        try:
          assign:
            - a: 1
        except:
          assign:
            - e1: 1
    - ok_onerror:
        assign:
          - b: 2
        onerror:
          assign:
            - e2: 2
    - done:
        return: ok
`;

  for (const rt of ['bun', 'rust']) {
    test(`${rt}: warns with flow and step path for assign:, steps:, and parallel: with stray except:`, () => {
      const r = buildProject(rt, strayFlow);
      expect({ status: r.status, stderr: r.stderr }).toMatchObject({ status: 0 });
      const out = r.stdout + r.stderr;
      expect(out).toContain("step /main/s_assign has 'except' without 'try'");
      expect(out).toContain("step /main/s_steps has 'except' without 'try'");
      expect(out).toContain("step /main/s_par has 'except' without 'try'");
      expect(out).toContain("step /main/s_try_assign has 'try' without 'except'");
      expect(out).toContain("step /main/s_try_steps has 'try' without 'except'");
      expect(out).toContain("step /main/s_try_par has 'try' without 'except'");
    }, 60_000);

    test(`${rt}: does not warn for valid try/except or onerror:`, () => {
      const r = buildProject(rt, validFlow);
      expect({ status: r.status, stderr: r.stderr }).toMatchObject({ status: 0 });
      expect(r.stdout + r.stderr).not.toContain("'except' without 'try'");
    }, 60_000);
  }
});
