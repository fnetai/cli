// Fast parity test keeping @fnet/end-tree, @fnet/shell-flow, process-spec.json, and Rust constants equal (GAP-8).
// Written alongside Design I; run once after maintainer review.
import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import nunjucks from 'nunjucks';
import { SPEC, childEnv, marks } from '@fnet/end-tree';
import { parseShellTimeout } from '@fnet/shell-flow';

const ROOT = path.resolve(import.meta.dir, '..');
const processSpec = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'builder', 'common', 'process-spec.json'), 'utf8'));

describe('Process parity (GAP-8)', () => {
  test('process-spec.json matches @fnet/end-tree SPEC and Rust constants.rs.njk renders every constant', () => {
    expect(SPEC).toEqual(processSpec);
    const tpl = fs.readFileSync(
      path.join(ROOT, 'template', 'fnet', 'rust', 'src', 'call_bin', 'process', 'constants.rs.njk'),
      'utf8'
    );
    const rendered = nunjucks.renderString(tpl, { rust: { processSpec } });
    expect(rendered).toContain(`Duration::from_millis(${processSpec.GRACE})`);
    expect(rendered).toContain(`Duration::from_millis(${processSpec.LOOK})`);
    expect(rendered).toContain(`Duration::from_millis(${processSpec.TWICE})`);
    expect(rendered).toContain(`Duration::from_millis(${processSpec.SETTLE_WAIT})`);
    expect(rendered).toContain(`Duration::from_millis(${processSpec.HEARD_WINDOW})`);
    expect(rendered).toContain(`const KILL_TRIES: usize = ${processSpec.KILL_TRIES};`);
    expect(rendered).toContain(`const FNET_RUNS_ENV: &str = "${processSpec.FNET_RUNS_ENV}";`);
    expect(rendered).toContain(`const FNET_RUNS_SEP: &str = "${processSpec.FNET_RUNS_SEP}";`);
    expect(rendered).toContain(`const MEETING_PREFIX: &str = "${processSpec.MEETING_PREFIX}";`);
    expect(rendered).toContain(`const EXIT_SIGINT: i32 = ${processSpec.SIGNALS.SIGINT};`);
    expect(rendered).toContain(`const EXIT_SIGTERM: i32 = ${processSpec.SIGNALS.SIGTERM};`);
    expect(rendered).toContain(`const EXIT_SIGHUP: i32 = ${processSpec.SIGNALS.SIGHUP};`);
    expect(rendered).toContain(`const EXIT_SIGQUIT: i32 = ${processSpec.SIGNALS.SIGQUIT};`);

    const pipesTpl = fs.readFileSync(
      path.join(ROOT, 'template', 'fnet', 'rust', 'src', 'call_bin', 'process', 'pipes.rs.njk'),
      'utf8'
    );
    const renderedPipes = nunjucks.renderString(pipesTpl, { rust: { processSpec } });
    expect(renderedPipes).toContain(`const FNET_RUN_FDS_ENV: &str = "${processSpec.FNET_RUN_FDS_ENV}";`);
    expect(renderedPipes).toContain(`const FNET_RUN_FDS_SEP: &str = "${processSpec.FNET_RUN_FDS_SEP}";`);
    expect(renderedPipes).toContain(`const FNET_RUN_FD_KV: char = '${processSpec.FNET_RUN_FD_KV}';`);
  });

  test('FNET_RUNS deduplicates repeated marks and preserves topmost order', () => {
    const prev = process.env.FNET_RUNS;
    try {
      process.env.FNET_RUNS = 'topmost-1';
      const first = marks(['step-a']);
      const tokens1 = first.split(':');
      expect(tokens1[0]).toBe('topmost-1');
      expect(tokens1).toContain('step-a');
      const env = childEnv({}, ['step-a', 'step-b', 'step-a']);
      const tokens2 = env.FNET_RUNS.split(':');
      expect(tokens2[0]).toBe('topmost-1');
      expect(new Set(tokens2).size).toBe(tokens2.length);
      expect(tokens2.at(-1)).toBe('step-b');
    } finally {
      if (prev === undefined) delete process.env.FNET_RUNS;
      else process.env.FNET_RUNS = prev;
    }
  });

  test('parseShellTimeout matches Rust parse_shell_timeout_secs contract (seconds by default, reversing #512)', () => {
    expect(typeof parseShellTimeout).toBe('function');
    expect(parseShellTimeout(0)).toBeNull();
    expect(parseShellTimeout(-1)).toBeNull();
    expect(parseShellTimeout(2)).toEqual({ ms: 2000, label: '2s' });
    expect(parseShellTimeout('2')).toEqual({ ms: 2000, label: '2s' });
    expect(parseShellTimeout('250ms')).toEqual({ ms: 250, label: '250ms' });
    expect(parseShellTimeout('1.5s')).toEqual({ ms: 1500, label: '1.5s' });
    expect(parseShellTimeout('1m')).toEqual({ ms: 60000, label: '1m' });
  });
});
