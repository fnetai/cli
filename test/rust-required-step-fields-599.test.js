import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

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
  test('absent vs null vs valid matrix matches main Bun exit codes on both Bun and Rust', () => {
    // Expected build exit codes measured against main (4e7008fb) on Bun.
    const matrix = [
      ['raise_null', 'main:\n  steps:\n    - s:\n        raise: null\n', 0, null],
      ['raise_empty', 'main:\n  steps:\n    - s:\n        raise:\n', 0, null],
      ['raise_valid', 'main:\n  steps:\n    - s:\n        raise: boom\n', 0, null],
      ['for_in_absent', 'main:\n  steps:\n    - s:\n        for:\n          as: i\n          steps:\n            - a: { assign: [{ x: 1 }] }\n', 1, 'Step /main/s (for) has no for.in'],
      ['for_in_null', 'main:\n  steps:\n    - s:\n        for:\n          as: i\n          in: null\n          steps:\n            - a: { assign: [{ x: 1 }] }\n', 0, null],
      ['for_in_valid', 'main:\n  steps:\n    - s:\n        for:\n          as: i\n          in: [1, 2]\n          steps:\n            - a: { assign: [{ x: 1 }] }\n', 0, null],
      ['http_url_absent', 'main:\n  steps:\n    - s:\n        http: {}\n', 1, 'requires a url property'],
      ['http_url_null', 'main:\n  steps:\n    - s:\n        http:\n          url: null\n', 1, 'requires a url property'],
      ['http_method_null', 'main:\n  steps:\n    - s:\n        http:\n          url: http://127.0.0.1:1\n          method: null\n', 0, null],
      ['http_headers_null', 'main:\n  steps:\n    - s:\n        http:\n          url: http://127.0.0.1:1\n          headers: null\n', 0, null],
      ['http_timeout_null', 'main:\n  steps:\n    - s:\n        http:\n          url: http://127.0.0.1:1\n          timeout: null\n', 0, null],
      ['par_strategy_null', 'main:\n  steps:\n    - s:\n        strategy: null\n        parallel:\n          - a: { assign: [{ x: 1 }] }\n', 0, null],
      ['retry_attempts_null', 'main:\n  steps:\n    - s:\n        retry:\n          attempts: null\n        assign: [{ x: 1 }]\n', 0, null],
      ['retry_delay_null', 'main:\n  steps:\n    - s:\n        retry:\n          attempts: 2\n          delay: null\n        assign: [{ x: 1 }]\n', 0, null],
      ['retry_backoff_null', 'main:\n  steps:\n    - s:\n        retry:\n          attempts: 2\n          backoff: null\n        assign: [{ x: 1 }]\n', 0, null],
      ['sched_cron_null', 'main:\n  steps:\n    - s:\n        schedule:\n          cron: null\n        assign: [{ x: 1 }]\n', 1, 'requires a valid cron expression'],
      ['sched_enabled_null', 'main:\n  steps:\n    - s:\n        schedule:\n          cron: "* * * * *"\n          enabled: null\n        assign: [{ x: 1 }]\n', 0, null],
      ['try_except_null', 'main:\n  steps:\n    - s:\n        try:\n          steps:\n            - a: { assign: [{ x: 1 }] }\n        except: null\n', 1, 'Step /main/s (tryexcept) has no except child'],
    ];

    for (const [name, flowsYaml, expectedRc, expectedSub] of matrix) {
      for (const runtime of ['bun', 'rust']) {
        const dir = mkFlowDir(`fnet-599-${name}-${runtime}-`, flowsYaml, runtime);
        try {
          const res = spawnSync(process.execPath, [FNET_CLI, 'build', '--mode', 'file'], {
            cwd: dir,
            encoding: 'utf8',
            timeout: 60_000,
          });
          const out = `${res.stdout}\n${res.stderr}`;
          expect(res.status, `${name} (${runtime}): ${out}`).toBe(expectedRc);
          if (expectedSub) expect(out, `${name} (${runtime})`).toContain(expectedSub);
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }
    }
  }, 120_000);
});
