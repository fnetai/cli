import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { validateRequiredStepFields } from '../src/builder/flow-frontend/ir.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');

function mkFlowDir(prefix, flowsYaml, runtime) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: req-fields-599\nfeatures:\n  runtime:\n    type: ${runtime}\n  cli:\n    enabled: true\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  return dir;
}

describe('shared required step field validation (#599)', () => {
  test('validateRequiredStepFields enforces every Bun block-views need() field with exact wording', () => {
    const child = { indexKey: '/main/s/c', virtual: false };
    const cases = [
      [{ indexKey: '/main/h', type: 'http', context: { transform: {} } }, 'Step /main/h (http) has no http'],
      [{ indexKey: '/main/h', type: 'http', context: { transform: { http: {} } } }, 'Step /main/h (http) has no http.url'],
      [{ indexKey: '/main/h', type: 'http', context: { transform: { http: { url: 'x' } } } }, 'Step /main/h (http) has no http.method'],
      [{ indexKey: '/main/h', type: 'http', context: { transform: { http: { url: 'x', method: 'GET' } } } }, 'Step /main/h (http) has no http.headers'],
      [{ indexKey: '/main/h', type: 'http', context: { transform: { http: { url: 'x', method: 'GET', headers: {} } } } }, 'Step /main/h (http) has no http.timeout'],
      [{ indexKey: '/main/p', type: 'pipeline', context: {} }, 'Step /main/p (pipeline) has no binaryName'],
      [{ indexKey: '/main/p', type: 'pipeline', context: { binaryName: 'ls' } }, 'Step /main/p (pipeline) has no pipelineFormat'],
      [{ indexKey: '/main/f', type: 'for', context: { transform: {} } }, 'Step /main/f (for) has no for'],
      [{ indexKey: '/main/f', type: 'for', context: { transform: { for: {} } } }, 'Step /main/f (for) has no for.as'],
      [{ indexKey: '/main/f', type: 'for', context: { transform: { for: { as: 'i' } } } }, 'Step /main/f (for) has no for.in'],
      [{ indexKey: '/main/par', type: 'parallel', context: { transform: {} } }, 'Step /main/par (parallel) has no strategy'],
      [{ indexKey: '/main/r', type: 'retry', context: { transform: {} }, childs: [child] }, 'Step /main/r (retry) has no retry'],
      [{ indexKey: '/main/r', type: 'retry', context: { transform: { retry: {} } }, childs: [] }, 'Step /main/r (retry) has no child'],
      [{ indexKey: '/main/r', type: 'retry', context: { transform: { retry: {} } }, childs: [child] }, 'Step /main/r (retry) has no retry.attempts'],
      [{ indexKey: '/main/r', type: 'retry', context: { transform: { retry: { attempts: 2 } } }, childs: [child] }, 'Step /main/r (retry) has no retry.delay'],
      [{ indexKey: '/main/r', type: 'retry', context: { transform: { retry: { attempts: 2, delay: 0 } } }, childs: [child] }, 'Step /main/r (retry) has no retry.backoff'],
      [{ indexKey: '/main/s', type: 'schedule', context: { transform: {} }, childs: [child] }, 'Step /main/s (schedule) has no schedule'],
      [{ indexKey: '/main/s', type: 'schedule', context: { transform: { schedule: {} } }, childs: [] }, 'Step /main/s (schedule) has no child'],
      [{ indexKey: '/main/s', type: 'schedule', context: { transform: { schedule: {} } }, childs: [child] }, 'Step /main/s (schedule) has no schedule.cron'],
      [{ indexKey: '/main/s', type: 'schedule', context: { transform: { schedule: { cron: '* * * * *' } } }, childs: [child] }, 'Step /main/s (schedule) has no schedule.enabled'],
      [{ indexKey: '/main/e', type: 'raise', context: { transform: {} } }, 'Step /main/e (raise) has no raise'],
      [{ indexKey: '/main/t', type: 'tryexcept', context: {} }, 'Step /main/t (tryexcept) has no try child'],
      [{ indexKey: '/main/t', type: 'tryexcept', context: { try: child } }, 'Step /main/t (tryexcept) has no except child'],
      [{ indexKey: '/main/c', type: 'call', context: { transform: { import: 'pkg' }, lib: { atom: { protocol: 'npm:' } } } }, 'Step /main/c (call) has no call export name'],
    ];

    for (const [node, expected] of cases) {
      expect(() => validateRequiredStepFields(node)).toThrow(expected);
    }

    // Dynamic pipeline errors skip binaryName/pipelineFormat checks.
    expect(() => validateRequiredStepFields({ indexKey: '/main/p', type: 'pipeline', context: { pipelineDynamicError: 'boom' } })).not.toThrow();
    // call with from + import does not require call export name.
    expect(() => validateRequiredStepFields({ indexKey: '/main/c', type: 'call', context: { transform: { from: 'a', import: 'b' }, lib: { atom: { protocol: 'npm:' } } } })).not.toThrow();
  });

  test('every need() call in Bun block-views.js has a matching need() call in shared ir.js', () => {
    const bunSrc = fs.readFileSync(path.join(ROOT, 'src', 'builder', 'runtimes', 'bun', 'block-views.js'), 'utf8');
    const irSrc = fs.readFileSync(path.join(ROOT, 'src', 'builder', 'flow-frontend', 'ir.js'), 'utf8');
    expect(bunSrc).toMatch(/import\s*\{\s*need\s*\}\s*from\s*['"]\.\.\/\.\.\/flow-frontend\/ir\.js['"]/);
    expect(bunSrc).not.toMatch(/function\s+need\s*\(/);

    const extractNeedPairs = (src) => {
      const pairs = new Set();
      const re = /\bneed\(\s*[^,]+,\s*'([^']+)'\s*,\s*[^,)]+(?:,\s*'([^']+)')?\s*\)/g;
      for (const m of src.matchAll(re)) {
        pairs.add(`${m[1]}|${m[2] || m[1]}`);
      }
      return pairs;
    };

    const bunPairs = extractNeedPairs(bunSrc);
    const irPairs = extractNeedPairs(irSrc);
    expect(bunPairs.size).toBeGreaterThanOrEqual(15);
    const missing = [...bunPairs].filter((p) => !irPairs.has(p)).sort();
    expect(missing).toEqual([]);
  });

  test('Bun and Rust both refuse for: without for.in with the exact same message', () => {
    const flowsYaml = `main:
  steps:
    - each:
        for:
          as: i
          steps:
            - s:
                assign:
                  - x: v::i
`;
    const outputs = {};
    for (const runtime of ['bun', 'rust']) {
      const dir = mkFlowDir(`fnet-599-${runtime}-`, flowsYaml, runtime);
      try {
        const res = spawnSync(process.execPath, [FNET_CLI, 'build', '--mode', 'file'], {
          cwd: dir,
          encoding: 'utf8',
          timeout: 60_000,
        });
        expect(res.status).not.toBe(0);
        outputs[runtime] = `${res.stdout}\n${res.stderr}`;
        expect(outputs[runtime]).toContain('Step /main/each (for) has no for.in');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});
